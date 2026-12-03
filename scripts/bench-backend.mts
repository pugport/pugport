/**
 * Backend load benchmark: starts the real backend (src/server/main.ts) on synthetic owner-scale data in a temporary
 * folder, drives a fixed desktop-like HTTP + SSE load with a mocked Codex executor, and reports event-loop
 * utilization (read inside the backend over the Chrome DevTools Protocol) and client-side response times.
 * No model requests, accounts or network: the backend runs under PUGPORT_UNDER_TEST. See docs/PERFORMANCE.md.
 *
 *   node --import tsx scripts/bench-backend.mts [--duration 120] [--warmup 30] [--rate 1] [--scale 1] [--tasks 3]
 *     [--sse 2] [--root <checkout>] [--out <file.json>] [--label <text>] [--cpu-profile] [--no-cdp] [--keep]
 *   node --import tsx scripts/bench-backend.mts --aggregate <result.json>...
 */
import { fork, execFileSync, type ChildProcess } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
import { setTimeout as delay } from 'node:timers/promises';

export type Options = {
  duration: number;
  warmup: number;
  rate: number;
  scale: number;
  tasks: number;
  sse: number;
  root: string;
  out?: string;
  label?: string;
  cpuProfile: boolean;
  cdp: boolean;
  keep: boolean;
  aggregate: string[];
};

const here = dirname(fileURLToPath(import.meta.url));

export const defaults: Options = {
  duration: 120,
  warmup: 30,
  rate: 1,
  scale: 1,
  tasks: 3,
  sse: 2,
  root: resolve(here, '..'),
  cpuProfile: false,
  cdp: true,
  keep: false,
  aggregate: [],
};

export function parseOptions(argv: readonly string[]): Options {
  const options: Options = { ...defaults, aggregate: [] };
  const number = (name: string, value: string | undefined, min: number, max: number) => {
    const parsed = Number(value);
    if (!(parsed >= min && parsed <= max)) throw new Error(`--${name} must be between ${min} and ${max}`);
    return parsed;
  };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    const next = () => argv[++index];
    if (arg === '--duration') options.duration = number('duration', next(), 1, 3600);
    else if (arg === '--warmup') options.warmup = number('warmup', next(), 0, 600);
    else if (arg === '--rate') options.rate = number('rate', next(), 0.1, 20);
    else if (arg === '--scale') options.scale = number('scale', next(), 0.01, 20);
    else if (arg === '--tasks') options.tasks = Math.round(number('tasks', next(), 0, 8));
    else if (arg === '--sse') options.sse = Math.round(number('sse', next(), 0, 16));
    else if (arg === '--root') options.root = resolve(next() ?? '');
    else if (arg === '--out') options.out = resolve(next() ?? '');
    else if (arg === '--label') options.label = next();
    else if (arg === '--cpu-profile') options.cpuProfile = true;
    else if (arg === '--no-cdp') options.cdp = false;
    else if (arg === '--keep') options.keep = true;
    else if (arg === '--aggregate') options.aggregate.push(...argv.slice(index + 1).map((file) => resolve(file)));
    else throw new Error(`Unknown option ${arg}`);
    if (arg === '--aggregate') break;
  }
  if (options.cpuProfile && !options.cdp) throw new Error('--cpu-profile needs the CDP session (drop --no-cdp)');
  return options;
}

/** Nearest-rank percentile of an ascending array. */
export function percentile(sorted: readonly number[], p: number) {
  if (!sorted.length) return NaN;
  return sorted[Math.min(sorted.length, Math.max(1, Math.ceil((p / 100) * sorted.length))) - 1]!;
}

export function latencySummary(samples: readonly number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  const round = (value: number) => Math.round(value * 100) / 100;
  return {
    count: sorted.length,
    p50: round(percentile(sorted, 50)),
    p95: round(percentile(sorted, 95)),
    p99: round(percentile(sorted, 99)),
    max: round(sorted.at(-1) ?? NaN),
    mean: round(sorted.reduce((sum, value) => sum + value, 0) / sorted.length),
  };
}

/** Median and spread across repeated runs. */
export function spread(values: readonly number[]) {
  const sorted = values.filter(Number.isFinite).sort((a, b) => a - b);
  const middle = sorted.length >> 1;
  const median = sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
  return { n: sorted.length, median, min: sorted[0] ?? NaN, max: sorted.at(-1) ?? NaN };
}

export function inspectorUrl(output: string) {
  return /ws:\/\/127\.0\.0\.1:\d+\/[\w-]+/.exec(output)?.[0];
}

/** Counts one stream's complete SSE frames by event name; frames may arrive split across chunks. */
export function sseCounter(counts: Record<string, number> = {}) {
  let pending = '';
  let scanned = 0;
  return {
    counts,
    push(text: string) {
      pending += text;
      let end: number;
      while ((end = pending.indexOf('\n\n', scanned)) >= 0) {
        const name = /^event: (\S+)/.exec(pending)?.[1] ?? (pending.startsWith(':') ? 'comment' : 'message');
        counts[name] = (counts[name] ?? 0) + 1;
        pending = pending.slice(end + 2);
        scanned = 0;
      }
      scanned = Math.max(0, pending.length - 1);
    },
  };
}

// Intervals come from the clients: src/electron/tray.ts, src/electron/backend.ts, src/ui/ui-update.ts,
// src/ui/ConversationPanel.tsx, src/ui/ConversationWorkPanel.tsx and src/ui/ConversationTurn.tsx.
export const pollers = [
  { group: 'state', everyMs: 2000, path: () => '/api/state' },
  { group: 'tray', everyMs: 4000, path: () => '/api/tray' },
  { group: 'health', everyMs: 15_000, path: () => '/api/health' },
  { group: 'ui-release', everyMs: 10_000, path: () => '/api/ui-release' },
  { group: 'extensions', everyMs: 5000, path: () => '/api/extensions?language=en' },
  { group: 'work', everyMs: 5000, path: (open: string) => `/api/conversations/${open}/work` },
  { group: 'work', everyMs: 5000, path: (open: string) => `/api/conversations/${open}/work/peers` },
] as const;
export const task = { deltas: 80, deltaMs: 50, presentationEveryMs: 500, pauseMs: 1000, browseEveryMs: 3000 };

const mockCodex = (deltas: number, deltaMs: number) => `
import { createInterface } from 'node:readline';
const send = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
const notify = (method, params) => send({ method, params });
const threadId = 'bench-thread-' + process.pid;
let turn = 0;
createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line);
  if (message.method === 'initialize') return send({ id: message.id, result: {} });
  if (message.method === 'initialized') return;
  if (message.method === 'account/read') return send({ id: message.id, result: { account: { type: 'chatgpt' }, requiresOpenaiAuth: true } });
  if (message.method === 'model/list') return send({ id: message.id, result: { data: [{ model: 'bench-model', displayName: 'Bench', supportedReasoningEfforts: ['low', 'medium', 'high'], defaultReasoningEffort: 'medium' }] } });
  if (message.method === 'account/rateLimits/read') return send({ id: message.id, result: { rateLimitsByLimitId: { bench: { primary: { usedPercent: 10, resetsAt: Math.floor(Date.now() / 1000) + 3600, windowDurationMins: 300 } } } } });
  if (message.method === 'thread/start' || message.method === 'thread/resume') return send({ id: message.id, result: { thread: { id: threadId } } });
  if (message.method === 'turn/start') {
    const turnId = 'bench-turn-' + ++turn;
    send({ id: message.id, result: { turn: { id: turnId, status: 'inProgress' } } });
    notify('turn/started', { threadId, turn: { id: turnId, status: 'inProgress' } });
    let sent = 0;
    const timer = setInterval(() => {
      if (sent++ < ${deltas}) return notify('item/agentMessage/delta', { threadId, turnId, itemId: 'reply', delta: 'Synthetic streamed text. ' });
      clearInterval(timer);
      notify('item/completed', { threadId, turnId, item: { id: 'reply', type: 'agentMessage', text: 'Synthetic streamed text. '.repeat(${deltas}) } });
      notify('turn/completed', { threadId, turn: { id: turnId, status: 'completed' } });
    }, ${deltaMs});
    return;
  }
  if (message.method === 'turn/interrupt') return send({ id: message.id, result: {} });
  if (message.id !== undefined) send({ id: message.id, result: {} });
});
`;

// Same seam as tests/human-message-http.test.ts: a fixed machine reading keeps the mocked runs from being held for
// this computer's momentary CPU load, so the load shape does not depend on other work on the machine.
const launcher = `
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
const root = process.env.PUGPORT_BENCH_SOURCE;
const { Controller } = await import(pathToFileURL(join(root, 'src/server/controller.ts')).href);
Controller.prototype.machineReading = () => ({ totalBytes: 32 * 1024 ** 3, cpus: 8, cpuPercent: 20, availableMemoryBytes: 16 * 1024 ** 3, sampledAt: Date.now() });
await import(pathToFileURL(join(root, 'src/server/main.ts')).href);
`;

class Cdp {
  private id = 0;
  private waiting = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
  private constructor(private socket: WebSocket) {
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(String(event.data));
      const pending = this.waiting.get(message.id);
      if (!pending) return;
      this.waiting.delete(message.id);
      if (message.error) pending.reject(new Error(message.error.message));
      else pending.resolve(message.result);
    });
  }
  static async connect(url: string) {
    const socket = new WebSocket(url);
    await new Promise((done, fail) => {
      socket.addEventListener('open', done, { once: true });
      socket.addEventListener('error', () => fail(new Error('CDP connection failed')), { once: true });
    });
    return new Cdp(socket);
  }
  send(method: string, params: object = {}): Promise<any> {
    const id = ++this.id;
    this.socket.send(JSON.stringify({ id, method, params }));
    return new Promise((resolve, reject) => this.waiting.set(id, { resolve, reject }));
  }
  async evaluate<T>(expression: string): Promise<T> {
    const reply = await this.send('Runtime.evaluate', { expression, returnByValue: true });
    if (reply.exceptionDetails) throw new Error(reply.exceptionDetails.exception?.description ?? 'evaluate failed');
    return reply.result.value as T;
  }
  close() {
    this.socket.close();
  }
}

// Evaluated inside the backend's main thread. Nothing is installed until the benchmark connects.
const probe = {
  ready: 'globalThis.__pugportBenchReady = performance.eventLoopUtilization(), true',
  start: `(() => {
    const { monitorEventLoopDelay } = process.getBuiltinModule('node:perf_hooks');
    const delay = monitorEventLoopDelay({ resolution: 10 });
    const elu = performance.eventLoopUtilization();
    const warmup = globalThis.__pugportBenchReady ? performance.eventLoopUtilization(elu, globalThis.__pugportBenchReady).utilization : null;
    delay.enable();
    globalThis.__pugportBench = { elu, last: elu, cpu: process.cpuUsage(), delay };
    return warmup;
  })()`,
  interval: `(() => {
    const bench = globalThis.__pugportBench;
    const now = performance.eventLoopUtilization();
    const value = performance.eventLoopUtilization(now, bench.last).utilization;
    bench.last = now;
    return value;
  })()`,
  stop: `(() => {
    const bench = globalThis.__pugportBench;
    const elu = performance.eventLoopUtilization(bench.elu);
    const cpu = process.cpuUsage(bench.cpu);
    const d = bench.delay;
    d.disable();
    // The histogram records whole timer periods; report only the delay beyond its 10 ms resolution.
    const ms = (ns) => Math.max(0, Math.round(ns / 1e4 - 1000) / 100);
    delete globalThis.__pugportBench;
    delete globalThis.__pugportBenchReady;
    return JSON.stringify({
      elu,
      cpu,
      delay: { mean: ms(d.mean), p50: ms(d.percentile(50)), p90: ms(d.percentile(90)), p99: ms(d.percentile(99)), max: ms(d.max) },
      memory: process.memoryUsage(),
    });
  })()`,
};

type Profile = {
  nodes: { id: number; callFrame: { functionName: string; url: string; lineNumber: number } }[];
  samples: number[];
  timeDeltas: number[];
};

export function topSelfTime(profile: Profile, root: string, limit = 15) {
  const frames = new Map(profile.nodes.map((node) => [node.id, node.callFrame]));
  const totals = new Map<string, number>();
  let total = 0;
  profile.samples.forEach((id, index) => {
    const frame = frames.get(id);
    const ms = (profile.timeDeltas[index] ?? 0) / 1000;
    total += ms;
    if (!frame) return;
    let url = frame.url.startsWith('file://') ? fileURLToPath(frame.url) : frame.url;
    if (url.startsWith(root)) url = relative(root, url);
    const name = frame.functionName || '(anonymous)';
    const key = url ? `${name} ${url}:${frame.lineNumber + 1}` : name;
    totals.set(key, (totals.get(key) ?? 0) + ms);
  });
  return [...totals]
    .sort((a, b) => b[1] - a[1])
    .slice(0, limit)
    .map(([frame, ms]) => ({ frame, ms: Math.round(ms), percent: Math.round((ms / total) * 1000) / 10 }));
}

function machine() {
  const cpus = os.cpus();
  return {
    cpuModel: cpus[0]?.model ?? 'unknown',
    cpus: cpus.length,
    memoryGiB: Math.round(os.totalmem() / 1024 ** 3),
    os: `${os.type()} ${os.release()}`,
    arch: os.arch(),
    node: process.version,
  };
}

function git(root: string, args: string[]) {
  try {
    return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return undefined;
  }
}

async function seed(options: Options, directory: string, mockCli: string) {
  const load = (file: string) => import(pathToFileURL(join(options.root, 'src/server', file)).href);
  const [{ Store }, { WorkspaceStore }, { nativeCliProviders }, { seedOwnerScaleData }] = await Promise.all([
    load('store.ts'),
    load('workspace-store.ts'),
    import(pathToFileURL(join(options.root, 'src/shared/provider-registry.ts')).href),
    import('../tests/helpers/owner-scale-data.ts'),
  ]);
  const data = join(directory, 'data');
  const store = new Store(data);
  const counts = seedOwnerScaleData(store, new WorkspaceStore(store.db), directory, options.scale);
  for (let i = 0; i < counts.projects; i++) mkdirSync(join(directory, `p${i}`));
  mkdirSync(join(directory, 'home'));
  store.setConfig('targets', [
    {
      id: 'bench-codex',
      provider: 'codex',
      label: 'Benchmark mock',
      command: process.execPath,
      args: [mockCli],
      environment: 'native',
      enabled: true,
      commandDiscovery: 'fixed',
    },
    ...((nativeCliProviders as string[] | undefined) ?? ['claude', 'grok', 'cursor', 'gemini'])
      .filter((provider) => provider !== 'codex')
      .map((provider) => ({
        id: `${provider}-native`,
        provider,
        label: 'Disabled',
        command: 'unused',
        environment: 'native',
        enabled: false,
        commandDiscovery: 'fixed',
      })),
  ]);
  if (nativeCliProviders) store.setConfig('nativeCliFactoryMigration', { providers: nativeCliProviders });
  store.setConfig('settings', {
    architectureProvider: 'codex',
    designProvider: 'codex',
    routineProvider: 'codex',
    updateCheck: false,
  });
  store.close();
  return { data, counts };
}

function cleanEnvironment() {
  const environment = { ...process.env };
  for (const key of Object.keys(environment))
    if (/^(?:COMBORUNNER|AGENT_STUDIO|PUGPORT)_/i.test(key) || /API_KEY$/i.test(key)) delete environment[key];
  return environment;
}

async function start(options: Options, directory: string, data: string) {
  const file = join(directory, 'launch-backend.mjs');
  writeFileSync(file, launcher);
  const child = fork(file, [], {
    cwd: options.root,
    execArgv: ['--import', 'tsx', ...(options.cdp ? ['--inspect=127.0.0.1:0'] : [])],
    env: {
      ...cleanEnvironment(),
      PUGPORT_UNDER_TEST: '1',
      PUGPORT_BENCH_SOURCE: options.root,
      COMBORUNNER_ROOT: directory,
      COMBORUNNER_DATA_DIR: data,
      COMBORUNNER_SECRETS_DIR: join(directory, 'secrets'),
      COMBORUNNER_MEMORY_DIR: join(directory, 'memory'),
      COMBORUNNER_PORT: '0',
      HOME: join(directory, 'home'),
      USERPROFILE: join(directory, 'home'),
      CODEX_HOME: join(directory, 'home', '.codex'),
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const log = { text: '', markers: { slowState: 0, slowStateHttp: 0, lag: 0 } };
  const read = (chunk: Buffer) => {
    const text = String(chunk);
    log.markers.slowState += text.split('[slow-state]').length - 1;
    log.markers.slowStateHttp += text.split('[slow-state-http]').length - 1;
    log.markers.lag += text.split('[lag]').length - 1;
    log.text = (log.text + text).slice(-20_000);
  };
  child.stdout!.on('data', read);
  child.stderr!.on('data', read);
  const session = await new Promise<{ port: number; token: string; owner: string }>((done, fail) => {
    let token = '';
    let owner = '';
    const timer = setTimeout(() => {
      child.kill();
      fail(new Error(`Backend did not start:\n${log.text.slice(-3000)}`));
    }, 120_000);
    child.once('exit', (code) => fail(new Error(`Backend exited ${code}:\n${log.text.slice(-3000)}`)));
    child.on('message', (message: { type?: string; token?: string; owner?: string; port?: number }) => {
      if (message.type === 'session') ({ token = '', owner = '' } = message);
      if (message.type === 'ready' && message.port) {
        clearTimeout(timer);
        done({ port: message.port, token, owner });
      }
    });
  });
  return { child, log, ...session, inspector: options.cdp ? inspectorUrl(log.text) : undefined };
}

async function stop(child: ChildProcess) {
  if (child.exitCode !== null) return;
  const exited = new Promise((done) => child.once('exit', done));
  if (child.connected) child.send('shutdown');
  else child.kill();
  const timer = setTimeout(() => child.kill('SIGKILL'), 15_000);
  await exited;
  clearTimeout(timer);
}

export async function runBenchmark(options: Options) {
  const directory = realpathSync.native(mkdtempSync(join(os.tmpdir(), 'pugport-bench-')));
  const cleanup: { child?: ChildProcess; cdp?: Cdp } = {};
  try {
    return await measure(options, directory, cleanup);
  } finally {
    cleanup.cdp?.close();
    if (cleanup.child) await stop(cleanup.child);
    if (!options.keep) rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

async function measure(options: Options, directory: string, cleanup: { child?: ChildProcess; cdp?: Cdp }) {
  const mockCli = join(directory, 'mock-codex.mjs');
  writeFileSync(mockCli, mockCodex(task.deltas, task.deltaMs));
  const loadBefore = os.loadavg();
  const startedAt = new Date().toISOString();
  const { data, counts } = await seed(options, directory, mockCli);
  const backend = await start(options, directory, data);
  cleanup.child = backend.child;
  const base = `http://127.0.0.1:${backend.port}`;
  const headers = {
    'content-type': 'application/json',
    'x-agent-token': backend.token,
    'x-pugport-owner': backend.owner,
  };
  const cdp = backend.inspector ? await Cdp.connect(backend.inspector) : undefined;
  cleanup.cdp = cdp;
  if (options.cdp && !cdp) throw new Error('No inspector URL in the backend output');
  await cdp?.evaluate(probe.ready);

  const samples = new Map<string, number[]>();
  const errors: Record<string, number> = {};
  const skipped: Record<string, number> = {};
  const measured = { start: Infinity, end: Infinity };
  let running = true;
  const inFlight = new Set<Promise<unknown>>();
  const request = async (group: string, path: string, init: RequestInit = {}, parse = false) => {
    const started = performance.now();
    let ok = false;
    let body: ArrayBuffer | undefined;
    const pending = fetch(base + path, { ...init, headers, signal: AbortSignal.timeout(30_000) }).then(
      async (response) => {
        body = await response.arrayBuffer();
        ok = response.ok;
      },
      () => undefined,
    );
    inFlight.add(pending);
    await pending;
    inFlight.delete(pending);
    if (started >= measured.start && started < measured.end) {
      const list = samples.get(group) ?? samples.set(group, []).get(group)!;
      list.push(performance.now() - started);
      if (!ok) errors[group] = (errors[group] ?? 0) + 1;
    }
    return parse && ok && body ? JSON.parse(Buffer.from(body).toString('utf8')) : undefined;
  };

  const create = async (path: string, body: object) => {
    const response = await fetch(base + path, { method: 'POST', headers, body: JSON.stringify(body) });
    if (!response.ok) throw new Error(`POST ${path} failed: ${await response.text()}`);
    return ((await response.json()) as { id: string }).id;
  };
  // Task and work routes take UUIDs, so these conversations are created through HTTP like the UI's, not seeded.
  const taskConversations: string[] = [];
  for (let index = 1; index <= Math.max(1, options.tasks); index++) {
    const projectId = await create('/api/projects', {
      path: join(directory, `task-project-${index}`),
      createDirectory: true,
    });
    taskConversations.push(await create('/api/conversations', { projectId, title: `Benchmark conversation ${index}` }));
  }
  const open = taskConversations[0]!;
  const timers: ReturnType<typeof setInterval>[] = [];
  pollers.forEach((poller, index) => {
    let busy = false;
    const every = poller.everyMs / options.rate;
    const tick = () => {
      if (!running) return;
      if (busy) {
        skipped[poller.group] = (skipped[poller.group] ?? 0) + 1;
        return;
      }
      busy = true;
      void request(poller.group, poller.path(open)).finally(() => (busy = false));
    };
    // Spread first requests so pollers with the same interval do not fire together.
    const first = setTimeout(
      () => {
        if (!running) return;
        tick();
        timers.push(setInterval(tick, every));
      },
      (index * every) / pollers.length,
    );
    timers.push(first);
  });

  const sseEvents: Record<string, number> = {};
  let sseBytes = 0;
  const closeStreams = new AbortController();
  const streams = Array.from({ length: options.sse }, async () => {
    const decoder = new TextDecoder();
    const sse = sseCounter(sseEvents);
    try {
      const response = await fetch(base + '/api/events', { headers, signal: closeStreams.signal });
      for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
        const now = performance.now();
        if (now < measured.start || now >= measured.end) continue;
        sseBytes += chunk.byteLength;
        sse.push(decoder.decode(chunk, { stream: true }));
      }
    } catch {
      /* Closed at the end of the run. */
    }
  });

  let sent = 0;
  const workflows = new Set<string>();
  const loops = taskConversations.slice(0, options.tasks).map(async (conversation, index) => {
    await delay((index * (task.deltas * task.deltaMs + task.pauseMs)) / Math.max(1, options.tasks));
    while (running) {
      const reply = await request(
        'send',
        `/api/conversations/${conversation}/messages`,
        {
          method: 'POST',
          body: JSON.stringify({
            content: `Synthetic benchmark task ${++sent}`,
            mode: 'chat',
            queue: true,
            provider: 'codex',
            runtimeId: 'bench-codex',
            executionPolicy: 'cli-only',
            allowExecutorFallback: false,
            autoEscalate: false,
          }),
        },
        true,
      );
      const id: string | undefined = reply?.workflow?.id;
      if (id) workflows.add(id);
      const until = performance.now() + task.deltas * task.deltaMs + task.pauseMs;
      while (running && id && performance.now() < until) {
        await request('presentation', `/api/workflows/${id}/presentation`);
        await delay(task.presentationEveryMs / options.rate);
      }
      if (!running) break;
      await request('conversation', `/api/conversations/${conversation}`);
      await delay(task.pauseMs);
    }
  });

  const browsing = (async () => {
    for (let step = 0; running; step++) {
      await delay(task.browseEveryMs / options.rate);
      if (!running) break;
      const id = `c${(step * 7) % Math.max(1, counts.conversations - 1)}`;
      const history = await request('conversation', `/api/conversations/${id}`, {}, true);
      const latest = (history?.workflows ?? [])
        .filter((workflow: { deletedAt?: string; delegation?: unknown }) => !workflow.deletedAt && !workflow.delegation)
        .sort((a: { createdAt: string }, b: { createdAt: string }) => b.createdAt.localeCompare(a.createdAt))[0];
      if (latest) await request('conversation', `/api/conversations/${id}/presentations?workflows=${latest.id}`);
    }
  })();

  const clientElu = { start: performance.eventLoopUtilization() };
  await delay(options.warmup * 1000);
  const warmupElu = cdp ? await cdp.evaluate<number | null>(probe.start) : null;
  if (options.cpuProfile) {
    await cdp!.send('Profiler.enable');
    await cdp!.send('Profiler.setSamplingInterval', { interval: 1000 });
    await cdp!.send('Profiler.start');
  }
  clientElu.start = performance.eventLoopUtilization();
  measured.start = performance.now();
  measured.end = measured.start + options.duration * 1000;
  const intervals: number[] = [];
  while (performance.now() < measured.end) {
    await delay(Math.min(5000, measured.end - performance.now()));
    if (cdp && measured.end - performance.now() > 1000) intervals.push(await cdp.evaluate<number>(probe.interval));
  }
  const inside = cdp ? JSON.parse(await cdp.evaluate<string>(probe.stop)) : undefined;
  const profile: Profile | undefined = options.cpuProfile ? (await cdp!.send('Profiler.stop')).profile : undefined;
  const client = performance.eventLoopUtilization(clientElu.start).utilization;
  running = false;
  timers.forEach((timer) => clearInterval(timer));
  closeStreams.abort();
  await Promise.race([Promise.allSettled([...inFlight]), delay(30_000)]);
  await Promise.allSettled([...loops, browsing, ...streams]);

  const outcomes: Record<string, number> = {};
  for (const conversation of taskConversations.slice(0, options.tasks)) {
    const history = await fetch(`${base}/api/conversations/${conversation}`, { headers }).then((r) => r.json());
    for (const workflow of history.workflows ?? [])
      if (workflows.has(workflow.id)) outcomes[workflow.status] = (outcomes[workflow.status] ?? 0) + 1;
  }

  const all = [...samples.values()].flat();
  const intervalSpread = spread(intervals);
  const result = {
    version: 1,
    label: options.label,
    startedAt,
    commit: git(options.root, ['rev-parse', '--short', 'HEAD']),
    commitDate: git(options.root, ['log', '-1', '--format=%cs']),
    dirty: !!git(options.root, ['status', '--porcelain', '--untracked-files=no']),
    source: basename(options.root),
    options: { ...options, root: undefined, out: undefined, aggregate: undefined },
    load: { pollers: pollers.map(({ group, everyMs, path }) => ({ group, everyMs, path: path(':open') })), task },
    data: counts,
    machine: { ...machine(), loadAverage: { before: loadBefore, after: os.loadavg() } },
    backend: inside && {
      elu: Math.round(inside.elu.utilization * 10_000) / 100,
      eluIntervals: {
        everyMs: 5000,
        median: Math.round(intervalSpread.median * 10_000) / 100,
        min: Math.round(intervalSpread.min * 10_000) / 100,
        max: Math.round(intervalSpread.max * 10_000) / 100,
        n: intervalSpread.n,
        series: intervals.map((value) => Math.round(value * 10_000) / 100),
      },
      warmupElu: warmupElu === null ? null : Math.round(warmupElu * 10_000) / 100,
      cpuPercent: Math.round(((inside.cpu.user + inside.cpu.system) / 1000 / (options.duration * 1000)) * 10_000) / 100,
      delayMs: inside.delay,
      rssMiB: Math.round(inside.memory.rss / 1024 ** 2),
      heapUsedMiB: Math.round(inside.memory.heapUsed / 1024 ** 2),
      logMarkers: backend.log.markers,
    },
    http: {
      overall: latencySummary(all),
      groups: Object.fromEntries([...samples].sort().map(([group, values]) => [group, latencySummary(values)])),
      errors,
      skipped,
      requestsPerSecond: Math.round((all.length / options.duration) * 10) / 10,
    },
    sse: { connections: options.sse, bytes: sseBytes, events: sseEvents },
    tasks: { sent: workflows.size, outcomes },
    clientElu: Math.round(client * 10_000) / 100,
    cpuProfile: profile && { top: topSelfTime(profile, options.root) },
  };
  const out =
    options.out ??
    resolve('reports', `bench-backend-${startedAt.replace(/[:.]/g, '-')}-${result.commit ?? 'unknown'}.json`);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, JSON.stringify(result, null, 2) + '\n');
  if (profile) writeFileSync(out.replace(/\.json$/, '') + '.cpuprofile', JSON.stringify(profile));
  return { result, out };
}

type Result = Awaited<ReturnType<typeof runBenchmark>>['result'];

function report(result: Result, out: string) {
  const line = (name: string, value: ReturnType<typeof latencySummary>) =>
    `  ${name.padEnd(14)} n=${String(value.count).padStart(5)}  p50 ${value.p50.toFixed(1).padStart(7)}  p95 ${value.p95
      .toFixed(1)
      .padStart(7)}  p99 ${value.p99.toFixed(1).padStart(7)}  max ${value.max.toFixed(1).padStart(7)} ms`;
  const backend = result.backend;
  console.log(
    [
      `PugPort backend benchmark  ${result.commit ?? '?'}${result.dirty ? '+dirty' : ''}  ${result.startedAt}`,
      `  data: ${result.data.projects} projects, ${result.data.workflows} tasks, ${result.data.runs} runs; ` +
        `load: rate ${result.options.rate}, ${result.options.tasks} mocked tasks, ${result.options.sse} SSE; ` +
        `${result.options.warmup}s warm-up + ${result.options.duration}s measured`,
      `  machine: ${result.machine.cpuModel}, ${result.machine.cpus} CPUs, ${result.machine.memoryGiB} GiB, ` +
        `${result.machine.os}, Node ${result.machine.node}, load ${result.machine.loadAverage.before
          .map((value) => value.toFixed(2))
          .join(' ')}`,
      backend
        ? `  event loop: ELU ${backend.elu}% (5 s windows ${backend.eluIntervals.min}-${backend.eluIntervals.max}%, ` +
          `median ${backend.eluIntervals.median}%), warm-up ${backend.warmupElu}%, process CPU ${backend.cpuPercent}%, ` +
          `delay p50 ${backend.delayMs.p50} / p99 ${backend.delayMs.p99} / max ${backend.delayMs.max} ms`
        : '  event loop: not measured (--no-cdp)',
      `  HTTP (${result.http.requestsPerSecond} req/s, client ELU ${result.clientElu}%):`,
      line('overall', result.http.overall),
      ...Object.entries(result.http.groups).map(([group, value]) => line(group, value)),
      `  errors ${JSON.stringify(result.http.errors)}, skipped ticks ${JSON.stringify(result.http.skipped)}`,
      `  SSE ${result.sse.bytes} bytes ${JSON.stringify(result.sse.events)}; tasks ${result.tasks.sent} ${JSON.stringify(result.tasks.outcomes)}`,
      ...(result.cpuProfile
        ? [
            '  CPU profile, top self time:',
            ...result.cpuProfile.top.map((item) => `    ${item.percent}% ${item.frame}`),
          ]
        : []),
      `  JSON: ${out}`,
    ].join('\n'),
  );
}

export function aggregate(results: Result[]) {
  const pick = (read: (result: Result) => number | undefined) => spread(results.map((r) => read(r) ?? NaN));
  return {
    runs: results.length,
    commits: [...new Set(results.map((r) => r.commit))],
    elu: pick((r) => r.backend?.elu),
    eluIntervalMax: pick((r) => r.backend?.eluIntervals.max),
    delayP99: pick((r) => r.backend?.delayMs.p99),
    p50: pick((r) => r.http.overall.p50),
    p95: pick((r) => r.http.overall.p95),
    p99: pick((r) => r.http.overall.p99),
    stateP99: pick((r) => r.http.groups.state?.p99),
    loadAverage: results.map((r) => r.machine.loadAverage.before[0]),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const options = parseOptions(process.argv.slice(2));
  if (options.aggregate.length) {
    const results = options.aggregate.map((file) => JSON.parse(readFileSync(file, 'utf8')) as Result);
    console.log(JSON.stringify(aggregate(results), null, 2));
  } else {
    const { result, out } = await runBenchmark(options);
    report(result, out);
  }
}
