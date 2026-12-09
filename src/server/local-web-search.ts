import { APP_VERSION } from '../shared/identity.ts';
import {
  PageReadError,
  pageTextFromHtml,
  publicUrl,
  readPublicPage,
  type PageReaderDependencies,
} from './web-page-reader.ts';

/**
 * Web search for a turn on a local model, with no cloud AI service anywhere: the local model chooses the keywords,
 * only those go to a plain search engine, and the result pages are read on this computer. The engine is the owner's
 * own SearXNG when one answers (a set address, or one on this computer), otherwise Wikipedia's search API, whose
 * terms allow it. Neither needs an account or a key. Other keyless engines were left out: their terms or robots.txt
 * refuse automated queries (Mojeek, Startpage, Bing, Brave, Qwant), or they answer with a bot check (DuckDuckGo).
 */

export type LocalSearchOptions = { url?: string };
export type LocalSearchEngine = 'searxng' | 'wikipedia';
export type LocalSearchProblem = 'unreachable' | 'not-searxng' | 'json-off' | 'failed';
export type LocalSearchStatus = {
  engine: LocalSearchEngine;
  /** The SearXNG address in use, when the engine is SearXNG. */
  url?: string;
  /** Why the owner's SearXNG is not in use: a code the Settings page words, and the address it concerns. */
  problem?: { reason: LocalSearchProblem; url: string };
};
export type LocalSearchResult = { n: number; title: string; url: string; snippet: string };
export type LocalSearchPage =
  { url: string; title: string; text: string; truncated: boolean } | { url: string; skipped: string };
export type LocalSearchResponse = {
  query: string;
  engine: LocalSearchEngine;
  results: LocalSearchResult[];
  pages: LocalSearchPage[];
  note?: string;
};
export type LocalSearchDependencies = PageReaderDependencies & {
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
};

export const localSearchLimits = {
  queryChars: 200,
  defaultResults: 5,
  maxResults: 8,
  defaultReads: 2,
  maxReads: 3,
  /** Text from each page a search reads, and from a page read on its own. */
  searchPageChars: 5000,
  readPageChars: 15000,
  searchesPerRun: 6,
  readsPerRun: 12,
  searchesPerDay: 100,
  /** Gap between two requests to a search engine, from any turn. */
  engineGapMs: 2000,
  engineTimeoutMs: 10000,
  pageTimeoutMs: 12000,
  robotsTimeoutMs: 5000,
  /** RFC 9309 asks crawlers to read at least 500 KiB of a robots.txt. */
  robotsBytes: 512 * 1024,
  responseBytes: 1024 * 1024,
} as const;

const userAgent = `PugPort/${APP_VERSION} (+https://pugport.com; local web search)`;
const robotsAgent = 'pugport';
const searxngPorts = [8888, 8080];
const detectMs = 60_000;
const robotsMs = 60 * 60_000;

/** Why the owner's SearXNG cannot search, in words for the local model. */
const searxngProblemText: Record<LocalSearchProblem, string> = {
  unreachable: '连不上设好的 SearXNG。',
  'not-searxng': '设好的地址不像 SearXNG。',
  'json-off': 'SearXNG 没有打开 JSON 输出：在它的 settings.yml 的 search.formats 里加上 json。',
  failed: '设好的 SearXNG 刚才搜索失败。',
};

export class LocalSearchError extends Error {
  constructor(
    message: string,
    readonly reason?: LocalSearchProblem,
  ) {
    super(message);
  }
}

/** The address the owner typed for their SearXNG: http(s), no user name or password, no query. */
export function searxngAddress(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 2000)
    throw new LocalSearchError('SearXNG 地址无效。');
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new LocalSearchError('SearXNG 地址无效。');
  }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash)
    throw new LocalSearchError('SearXNG 地址只能是 http(s) 地址，不带用户名、密码或查询参数。');
  return url.href.replace(/\/+$/, '');
}

async function boundedText(response: Response, max: number): Promise<string> {
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const chunk = await reader.read();
    if (chunk.done) break;
    size += chunk.value.byteLength;
    if (size > max) {
      void reader.cancel().catch(() => undefined);
      throw new LocalSearchError('搜索结果太大，已放弃。');
    }
    chunks.push(chunk.value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Snippet text: inline markup (search-match highlights, bold) goes without leaving a gap, as in 「<b>模型</b>介绍」.
 * Each such tag becomes a private-use marker that the text then drops, rather than being cut out of the markup, so no
 * cut can join the text around it into a new tag; the text reading then treats everything left as plain text.
 */
const inlineMark = '\uE000';
const plain = (html: string) =>
  pageTextFromHtml(`<p>${html.replace(/<\/?(?:span|b|strong|em|i|mark|a|u|small|sup|sub)\b[^>]*>/gi, inlineMark)}</p>`)
    .content.replaceAll(inlineMark, '')
    .replace(/\s+/g, ' ')
    .trim();
/** The Wikipedia in the query's script: kana Japanese, hangul Korean, Han Chinese, anything else English. */
const wikipediaHost = (text: string) =>
  /[぀-ヿ]/.test(text)
    ? 'ja.wikipedia.org'
    : /[가-힯]/.test(text)
      ? 'ko.wikipedia.org'
      : /[㐀-鿿]/.test(text)
        ? 'zh.wikipedia.org'
        : 'en.wikipedia.org';

/** RFC 9309 rules for one user agent, from a robots.txt body: longest match wins, allow wins a tie. */
export function robotsRules(body: string, agent = robotsAgent): Array<{ allow: boolean; path: string }> {
  type Group = { agents: string[]; rules: Array<{ allow: boolean; path: string }> };
  const groups: Group[] = [];
  let current: Group | undefined;
  let lastWasAgent = false;
  for (const raw of body.split(/\r\n|\r|\n/)) {
    const line = raw.replace(/#.*$/, '').trim();
    const match = /^([A-Za-z-]+)\s*:\s*(.*)$/.exec(line);
    if (!match) continue;
    const field = match[1]!.toLowerCase(),
      value = match[2]!.trim();
    if (field === 'user-agent') {
      if (!lastWasAgent || !current) groups.push((current = { agents: [], rules: [] }));
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
    } else if ((field === 'allow' || field === 'disallow') && current) {
      lastWasAgent = false;
      if (value) current.rules.push({ allow: field === 'allow', path: value });
    } else lastWasAgent = false;
  }
  const named = groups.filter((group) => group.agents.some((name) => name === agent));
  return (named.length ? named : groups.filter((group) => group.agents.includes('*'))).flatMap((group) => group.rules);
}

export function robotsAllows(rules: Array<{ allow: boolean; path: string }>, url: string): boolean {
  const target = new URL(url);
  const path = `${target.pathname}${target.search}`;
  let best: { allow: boolean; length: number } | undefined;
  for (const rule of rules) {
    const anchored = rule.path.endsWith('$');
    const pattern = (anchored ? rule.path.slice(0, -1) : rule.path)
      .split('*')
      .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
      .join('.*');
    if (!new RegExp(`^${pattern}${anchored ? '$' : ''}`).test(path)) continue;
    const length = rule.path.length;
    if (!best || length > best.length || (length === best.length && rule.allow)) best = { allow: rule.allow, length };
  }
  return best?.allow ?? true;
}

type RunState = { searches: number; reads: number; urls: Set<string> };

export class LocalWebSearch {
  private engineQueue: Promise<unknown> = Promise.resolve();
  private lastEngineAt = 0;
  private detected?: { at: number; key: string; status: LocalSearchStatus };
  private day = { key: '', searches: 0 };
  private runs = new Map<string, RunState>();
  private robots = new Map<string, { at: number; rules: Array<{ allow: boolean; path: string }> | 'unreadable' }>();

  constructor(
    private readonly options: () => LocalSearchOptions,
    private readonly deps: LocalSearchDependencies = {},
  ) {}

  private now() {
    return (this.deps.now ?? Date.now)();
  }
  private get fetchImpl() {
    return this.deps.fetch ?? fetch;
  }

  /** Which engine a search would use now. Looks for SearXNG at most once a minute. */
  async status(signal?: AbortSignal): Promise<LocalSearchStatus> {
    const { url } = this.options();
    const key = url ?? '';
    if (this.detected && this.detected.key === key && this.now() - this.detected.at < detectMs)
      return this.detected.status;
    let problem: LocalSearchStatus['problem'];
    const candidates = url ? [url] : searxngPorts.map((port) => `http://127.0.0.1:${port}`);
    for (const candidate of candidates) {
      const answer = await this.probeSearxng(candidate, signal);
      if (answer === true) {
        const status: LocalSearchStatus = { engine: 'searxng', url: candidate };
        this.detected = { at: this.now(), key, status };
        return status;
      }
      if (url) problem = { reason: answer, url: candidate };
    }
    // A set address stays the engine even when it does not answer: searches then fail rather than go elsewhere.
    const status: LocalSearchStatus = url && problem ? { engine: 'searxng', url, problem } : { engine: 'wikipedia' };
    this.detected = { at: this.now(), key, status };
    return status;
  }

  /** True when a SearXNG answers at this address; otherwise why not, for an address the owner typed. */
  private async probeSearxng(base: string, signal?: AbortSignal): Promise<true | LocalSearchProblem> {
    try {
      const response = await this.fetchImpl(`${base}/config`, {
        redirect: 'error',
        headers: { 'User-Agent': userAgent, Accept: 'application/json' },
        signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(1500)]) : AbortSignal.timeout(1500),
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => undefined);
        return 'not-searxng';
      }
      const config = JSON.parse(await boundedText(response, 2 * 1024 * 1024)) as Record<string, unknown>;
      return Array.isArray(config.engines) && Array.isArray(config.categories) ? true : 'not-searxng';
    } catch (error) {
      return error instanceof SyntaxError ? 'not-searxng' : 'unreachable';
    }
  }

  private run(runId: string): RunState {
    let state = this.runs.get(runId);
    if (!state) {
      state = { searches: 0, reads: 0, urls: new Set() };
      this.runs.set(runId, state);
      // Keep the record of recent runs small.
      while (this.runs.size > 64) this.runs.delete(this.runs.keys().next().value!);
    }
    return state;
  }

  /** One request to a search engine at a time, at least engineGapMs apart, whatever turn asks. */
  private paced<T>(work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const next = this.engineQueue.then(async () => {
      signal?.throwIfAborted();
      const wait = this.lastEngineAt + localSearchLimits.engineGapMs - this.now();
      if (wait > 0) await (this.deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms))))(wait);
      signal?.throwIfAborted();
      try {
        return await work();
      } finally {
        this.lastEngineAt = this.now();
      }
    });
    this.engineQueue = next.catch(() => undefined);
    return next;
  }

  private engineSignal(signal?: AbortSignal) {
    const timeout = AbortSignal.timeout(localSearchLimits.engineTimeoutMs);
    return signal ? AbortSignal.any([signal, timeout]) : timeout;
  }

  private async searxng(base: string, query: string, signal?: AbortSignal) {
    const response = await this.fetchImpl(`${base}/search?${new URLSearchParams({ q: query, format: 'json' })}`, {
      redirect: 'error',
      headers: { 'User-Agent': userAgent, Accept: 'application/json' },
      signal: this.engineSignal(signal),
    });
    if (response.status === 403) {
      void response.body?.cancel().catch(() => undefined);
      throw new LocalSearchError(
        'SearXNG 没有打开 JSON 输出：在它的 settings.yml 的 search.formats 里加上 json。',
        'json-off',
      );
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      throw new LocalSearchError(`SearXNG 回答了 HTTP ${response.status}。`, 'failed');
    }
    const body = JSON.parse(await boundedText(response, localSearchLimits.responseBytes)) as {
      results?: Array<{ title?: unknown; url?: unknown; content?: unknown }>;
    };
    return (Array.isArray(body.results) ? body.results : []).map((item) => ({
      title: typeof item.title === 'string' ? plain(item.title) : '',
      url: typeof item.url === 'string' ? item.url : '',
      snippet: typeof item.content === 'string' ? plain(item.content) : '',
    }));
  }

  private async wikipedia(query: string, count: number, signal?: AbortSignal) {
    const host = wikipediaHost(query);
    const params = new URLSearchParams({
      action: 'query',
      list: 'search',
      srsearch: query,
      srlimit: String(count),
      format: 'json',
      formatversion: '2',
      utf8: '1',
    });
    const response = await this.fetchImpl(`https://${host}/w/api.php?${params}`, {
      redirect: 'error',
      headers: { 'User-Agent': userAgent, Accept: 'application/json' },
      signal: this.engineSignal(signal),
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      throw new LocalSearchError(`维基百科搜索回答了 HTTP ${response.status}。`);
    }
    const body = JSON.parse(await boundedText(response, localSearchLimits.responseBytes)) as {
      query?: { search?: Array<{ title?: unknown; snippet?: unknown }> };
    };
    return (body.query?.search ?? []).flatMap((item) =>
      typeof item.title === 'string'
        ? [
            {
              title: item.title,
              url: `https://${host}/wiki/${encodeURIComponent(item.title.replace(/ /g, '_'))}`,
              snippet: typeof item.snippet === 'string' ? plain(item.snippet) : '',
            },
          ]
        : [],
    );
  }

  private async allowedByRobots(url: string, signal?: AbortSignal): Promise<boolean> {
    const origin = new URL(url).origin;
    let entry = this.robots.get(origin);
    if (!entry || this.now() - entry.at > robotsMs) {
      let rules: Array<{ allow: boolean; path: string }> | 'unreadable';
      try {
        // Read as plain text whatever its type; an empty file has no rules (RFC 9309).
        const page = await readPublicPage(
          `${origin}/robots.txt`,
          {
            ...this.deps,
            timeoutMs: localSearchLimits.robotsTimeoutMs,
            rawText: { maxBytes: localSearchLimits.robotsBytes },
          },
          signal,
        );
        rules = robotsRules(page.content);
      } catch (error) {
        // RFC 9309: a missing robots.txt allows everything; one that cannot be read allows nothing.
        const status = error instanceof PageReadError ? error.status : undefined;
        rules = status !== undefined && status >= 400 && status < 500 ? [] : 'unreadable';
      }
      entry = { at: this.now(), rules };
      this.robots.set(origin, entry);
      while (this.robots.size > 200) this.robots.delete(this.robots.keys().next().value!);
    }
    return entry.rules !== 'unreadable' && robotsAllows(entry.rules, url);
  }

  private async page(url: string, chars: number, signal?: AbortSignal): Promise<LocalSearchPage> {
    try {
      if (!(await this.allowedByRobots(url, signal))) return { url, skipped: '网站的 robots.txt 不允许读取这一页。' };
      const page = await readPublicPage(
        url,
        { ...this.deps, timeoutMs: localSearchLimits.pageTimeoutMs, honourNoIndex: true },
        signal,
      );
      return {
        url: page.url,
        title: page.title,
        text: page.content.slice(0, chars),
        truncated: page.truncated || page.content.length > chars,
      };
    } catch (error) {
      if (signal?.aborted) throw error;
      return { url, skipped: error instanceof PageReadError ? error.message : '读不到这一页。' };
    }
  }

  async search(
    runId: string,
    input: { query?: unknown; count?: unknown; read?: unknown },
    signal?: AbortSignal,
  ): Promise<LocalSearchResponse> {
    const query = typeof input.query === 'string' ? input.query.replace(/\s+/g, ' ').trim() : '';
    if (!query) throw new LocalSearchError('需要搜索关键词。');
    if (query.length > localSearchLimits.queryChars)
      throw new LocalSearchError(`搜索关键词最多 ${localSearchLimits.queryChars} 个字符：只写关键词，不要写整段内容。`);
    const whole = (value: unknown, fallback: number, max: number, min = 1) =>
      Number.isInteger(value) ? Math.min(max, Math.max(min, value as number)) : fallback;
    const count = whole(input.count, localSearchLimits.defaultResults, localSearchLimits.maxResults);
    const state = this.run(runId);
    // Pages read with a search count toward the run's page reads.
    const reads = Math.min(
      whole(input.read, localSearchLimits.defaultReads, localSearchLimits.maxReads, 0),
      Math.max(0, localSearchLimits.readsPerRun - state.reads),
    );
    if (state.searches >= localSearchLimits.searchesPerRun)
      throw new LocalSearchError(`这一轮已经搜索了 ${localSearchLimits.searchesPerRun} 次，用已有结果回答。`);
    const day = new Date(this.now()).toDateString();
    if (this.day.key !== day) this.day = { key: day, searches: 0 };
    if (this.day.searches >= localSearchLimits.searchesPerDay)
      throw new LocalSearchError(`今天的本机搜索已经用满 ${localSearchLimits.searchesPerDay} 次。`);
    state.searches++;
    this.day.searches++;
    const configured = !!this.options().url;
    const status = await this.status(signal);
    // A SearXNG address the owner set is the only engine: when it is down, the search fails and the query goes
    // nowhere else. Without one, a SearXNG found on this computer first, then Wikipedia.
    if (configured && status.problem)
      throw new LocalSearchError(
        `${searxngProblemText[status.problem.reason]}设了 SearXNG 地址时只用它搜索，不会改用维基百科。`,
        status.problem.reason,
      );
    const chain: LocalSearchEngine[] = configured
      ? ['searxng']
      : [...new Set<LocalSearchEngine>([status.engine, 'wikipedia'])];
    const notes: string[] = [];
    let engine: LocalSearchEngine | undefined;
    let found: Array<{ title: string; url: string; snippet: string }> = [];
    for (const candidate of chain) {
      try {
        found = await this.paced(
          () =>
            candidate === 'searxng' ? this.searxng(status.url!, query, signal) : this.wikipedia(query, count, signal),
          signal,
        );
        engine = candidate;
        break;
      } catch (error) {
        if (signal?.aborted) throw error;
        const why = error instanceof LocalSearchError ? error.message : `${candidate} 搜索没有成功。`;
        notes.push(why);
        // Settings shows why the owner's SearXNG was passed over, or why searches fail.
        if (candidate === 'searxng' && this.detected)
          this.detected = {
            ...this.detected,
            status: {
              engine: configured ? 'searxng' : 'wikipedia',
              ...(configured ? { url: status.url! } : {}),
              problem: { reason: (error instanceof LocalSearchError && error.reason) || 'failed', url: status.url! },
            },
          };
      }
    }
    if (!engine)
      throw new LocalSearchError(
        configured ? `${notes.join('')}设了 SearXNG 地址时只用它搜索，不会改用维基百科。` : notes.join(' '),
      );
    const note = notes.length ? `${notes.join(' ')} 这次用的是 ${engine}。` : undefined;
    const seen = new Set<string>();
    const results: LocalSearchResult[] = [];
    for (const item of found) {
      let url: string;
      try {
        url = publicUrl(item.url);
      } catch {
        continue;
      }
      if (seen.has(url)) continue;
      seen.add(url);
      state.urls.add(url);
      results.push({
        n: results.length + 1,
        title: item.title.slice(0, 300),
        url,
        snippet: item.snippet.slice(0, 500),
      });
      if (results.length >= count) break;
    }
    const pages = await Promise.all(
      results.slice(0, reads).map((result) => this.page(result.url, localSearchLimits.searchPageChars, signal)),
    );
    state.reads += pages.length;
    return { query, engine, results, pages, ...(note ? { note } : {}) };
  }

  /** More of one page from this turn's results; never an address the model made up. */
  async read(runId: string, url: unknown, signal?: AbortSignal): Promise<LocalSearchPage> {
    let address: string;
    try {
      address = publicUrl(url);
    } catch {
      throw new LocalSearchError('只能读这一轮搜索结果里的网页。');
    }
    const state = this.run(runId);
    if (!state.urls.has(address)) throw new LocalSearchError('只能读这一轮搜索结果里的网页。');
    if (state.reads >= localSearchLimits.readsPerRun)
      throw new LocalSearchError(`这一轮已经读了 ${localSearchLimits.readsPerRun} 个网页，用已有内容回答。`);
    state.reads++;
    return this.page(address, localSearchLimits.readPageChars, signal);
  }
}
