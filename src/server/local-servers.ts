import { setTimeout as sleep } from 'node:timers/promises';
import { apiPreset, type LocalServerView } from '../shared/api-providers.ts';
import type { RuntimeTarget } from '../shared/types.ts';
import type { Host } from './platform/host.ts';
import { localModelCard } from './platform/local-models.ts';
import {
  localServerInstall,
  localServerLauncher,
  localServerName,
  registeredAtLogin,
  type LocalServerLauncher,
} from './platform/local-servers.ts';

/** A large local model (Qwen4-35B, about 58 GB) takes 15–60 s to load; twice the slow end before giving up. */
export const localServerStartMs = 120_000;
/** Ollama unloads a model after 5 minutes without requests by default; LM Studio and oMLX by their own settings. */
const warmMs = 5 * 60_000;
const claimMs = 10 * 60_000;
/** How long quitting PugPort may wait for the servers it started to stop. */
export const localServerCloseMs = 5_000;

export type LocalServerStart = {
  server: string;
  address: string;
  launcher: string;
  command: string[];
  startedAt: string;
  readyAt: string;
  seconds: number;
};

export type LocalServerCheck =
  | { state: 'ready'; claim: () => LocalServerStart | undefined }
  | { state: 'starting'; text: string }
  | { state: 'failed'; text: string };

/** A server PugPort started, kept in the database so a restarted PugPort still stops it. */
export type SavedLocalServer = {
  card: Pick<RuntimeTarget, 'id' | 'label' | 'apiProvider' | 'apiBaseUrl'>;
  launcher: LocalServerLauncher;
  used: number;
};

type Owned = { card: RuntimeTarget; launcher: LocalServerLauncher; used: number };

type Plan = { launcher: LocalServerLauncher } | { problem: string; install?: LocalServerView['install'] };

type Attempt = {
  card: RuntimeTarget;
  /** Absent: a server PugPort did not start, waited for while it loads its model (see awaitLoad). */
  launcher?: LocalServerLauncher;
  started: number;
  done: Promise<void>;
  settled?: true;
  error?: string;
  record?: LocalServerStart;
  /** The launcher found it already running (still loading): the user's, never PugPort's to stop. */
  theirs?: true;
  claimed?: true;
  /** It answers and is loading the model it loads at startup; the start ends when that is done. */
  loading?: true;
  /** Tasks that waited for this start: each records it once, or reads why it failed. */
  waiters: Set<string>;
};

type Options = {
  host: Host;
  answers: (card: RuntimeTarget) => Promise<boolean>;
  /** Still loading the model it loads at startup, or 'busy' (see localServerLoading); absent: ready once it answers. */
  loading?: (card: RuntimeTarget) => Promise<boolean | 'busy'>;
  settings: () => { autoStart: boolean; idleStopMinutes: number };
  changed?: () => void;
  stopped?: (address: string) => void;
  saved?: { load: () => Record<string, SavedLocalServer>; save: (servers: Record<string, SavedLocalServer>) => void };
  now?: () => number;
  timeoutMs?: number;
  pollMs?: number;
};

export const localServerAddress = (card: Pick<RuntimeTarget, 'apiProvider' | 'apiBaseUrl'>) =>
  card.apiBaseUrl ?? apiPreset(card.apiProvider)?.endpoint?.baseUrl ?? '';

function failure(error: unknown): string {
  const value = error as { stderr?: unknown; stdout?: unknown; message?: unknown; killed?: boolean };
  if (value?.killed) return '超时';
  const text = [value?.stderr, value?.stdout, value?.message].find(
    (item): item is string => typeof item === 'string' && !!item.trim(),
  );
  return (
    text
      ?.trim()
      .split(/\r?\n/)
      .filter((line) => line.trim())
      .at(-1)
      ?.slice(0, 300) ?? '未知错误'
  );
}

/**
 * Starts the server behind a local model card on this Mac when the user picks that card and it does not answer,
 * once per address however many tasks wait for it, and stops a server it started after it sat unused.
 */
export class LocalServers {
  private readonly attempts = new Map<string, Attempt>();
  private readonly owned = new Map<string, Owned>();
  /** When each server last answered a request to its model. */
  private readonly heard = new Map<string, number>();
  private sweeping = false;
  private closed = false;
  private readonly now: () => number;
  private readonly timeoutMs: number;

  constructor(private readonly options: Options) {
    this.now = options.now ?? Date.now;
    this.timeoutMs = options.timeoutMs ?? localServerStartMs;
    const saved = Object.entries(options.saved?.load() ?? {});
    for (const [address, { card, launcher, used }] of saved) {
      const name = localServerName(card, options.host);
      const current = name ? localServerLauncher(name, options.host) : undefined;
      // A stop command is never taken from the database: only one this Mac would use for that server today.
      if (current && JSON.stringify(current) === JSON.stringify(launcher) && localServerAddress(card) === address)
        this.owned.set(address, { card: card as RuntimeTarget, launcher: current, used });
    }
    if (this.owned.size !== saved.length) this.persist();
  }

  private persist() {
    if (this.closed || !this.options.saved) return;
    const entry = (
      { id, label, apiProvider, apiBaseUrl }: RuntimeTarget,
      launcher: LocalServerLauncher,
      used: number,
    ) => ({
      card: { id, label, apiProvider, apiBaseUrl },
      launcher,
      used,
    });
    const servers: Record<string, SavedLocalServer> = {};
    // A start still under way is saved too, so a PugPort that quits or crashes meanwhile still stops what it started.
    for (const [address, attempt] of this.attempts)
      if (!attempt.settled && attempt.launcher)
        servers[address] = entry(attempt.card, attempt.launcher, attempt.started);
    for (const [address, owned] of this.owned) servers[address] = entry(owned.card, owned.launcher, owned.used);
    this.options.saved.save(servers);
  }

  private serverLabel(card: RuntimeTarget) {
    const name = localServerName(card, this.options.host);
    return name ? localServerInstall[name].label : card.label;
  }

  private plan(card: RuntimeTarget): Plan {
    const address = localServerAddress(card);
    const name = localServerName(card, this.options.host);
    if (!name)
      return {
        problem: `本机地址 ${address} 没有回应。PugPort 不知道是哪个程序提供这个地址，不会替你启动；请先启动它，再试一次。`,
      };
    const launcher = localServerLauncher(name, this.options.host);
    const install = localServerInstall[name];
    if (!launcher)
      return {
        problem: install.command
          ? `本机模型服务 ${address} 没有回应，这台 Mac 上也没找到 ${install.label}。安装：${install.command}，或下载 macOS 应用：${install.url}`
          : `本机模型服务 ${address} 没有回应，这台 Mac 上也没找到 ${install.label}。安装：${install.url}`,
        install: { ...(install.command ? { command: install.command } : {}), url: install.url },
      };
    if (!this.options.settings().autoStart)
      return {
        problem: `本机模型服务 ${address} 没有回应。“需要时自动启动本地模型服务”已关闭：请在设置里打开，或先手动启动 ${install.label}。`,
      };
    return { launcher };
  }

  private startingText(attempt: Pick<Attempt, 'card' | 'launcher' | 'loading'>) {
    return attempt.loading || !attempt.launcher
      ? `${this.serverLabel(attempt.card)} 已启动，正在加载模型…`
      : `正在用 ${attempt.launcher.label} 启动 ${this.serverLabel(attempt.card)}，最多等 ${Math.round(this.timeoutMs / 1000)} 秒…`;
  }

  private begin(card: RuntimeTarget, launcher: LocalServerLauncher): Attempt {
    const attempt = { card, launcher, started: this.now(), waiters: new Set<string>() } as Attempt;
    const address = localServerAddress(card);
    this.attempts.set(address, attempt);
    attempt.done = this.start(attempt, launcher)
      .then(
        (record) => {
          if (attempt.theirs) return;
          attempt.record = record;
          this.owned.set(address, { card, launcher, used: this.now() });
        },
        (error: unknown) => {
          attempt.error = error instanceof Error ? error.message : String(error);
        },
      )
      .finally(() => {
        attempt.settled = true;
        this.persist();
        this.options.changed?.();
      });
    this.persist();
    this.options.changed?.();
    return attempt;
  }

  private async start(attempt: Attempt, launcher: LocalServerLauncher): Promise<LocalServerStart> {
    const { card, started } = attempt;
    const { host, answers } = this.options;
    const server = this.serverLabel(card);
    const address = localServerAddress(card);
    const [file, ...args] = launcher.command;
    try {
      const { stdout, stderr } = await host.run(file!, args, {
        timeout: this.timeoutMs,
        env: { ...host.env, HOMEBREW_NO_AUTO_UPDATE: '1' },
      });
      if (/already running/i.test(`${stdout}\n${stderr}`)) attempt.theirs = true;
    } catch (error) {
      // A launcher can exit with an error after the server came up (Homebrew warnings, an app already open).
      if (!(await answers(card))) throw new Error(`用 ${launcher.label} 启动 ${server} 失败：${failure(error)}`);
    }
    while (!(await answers(card))) {
      if (this.now() - started >= this.timeoutMs)
        throw new Error(
          `已用 ${launcher.label} 启动 ${server}，但 ${Math.round(this.timeoutMs / 1000)} 秒内 ${address} 没有回应。请打开 ${server} 看看是否出错，再试一次。`,
        );
      await sleep(this.options.pollMs ?? 1000);
    }
    // Answering, it is PugPort's to stop from here on, even if its model then does not load in time.
    if (!attempt.theirs) {
      this.owned.set(address, { card, launcher, used: this.now() });
      this.persist();
    }
    // A task started while the server loads its model shares the Mac with that load and can time out; it waits.
    const last = await this.whileLoading(card, started, !attempt.theirs, () => {
      if (attempt.loading) return;
      attempt.loading = true;
      this.options.changed?.();
    });
    const seconds = Math.round(this.timeoutMs / 1000);
    if (last === 'loading')
      throw new Error(
        `已用 ${launcher.label} 启动 ${server}，但 ${seconds} 秒内模型没有加载完。请打开 ${server} 看看是否出错，再试一次。`,
      );
    if (last === 'busy')
      throw new Error(
        `已用 ${launcher.label} 启动 ${server}，但 ${seconds} 秒后它的状态检查仍没有回应，不知道模型是否加载完。请打开 ${server} 看看是否出错，再试一次。`,
      );
    const ready = this.now();
    return {
      server,
      address,
      launcher: launcher.label,
      command: launcher.command,
      startedAt: new Date(started).toISOString(),
      readyAt: new Date(ready).toISOString(),
      seconds: Math.round((ready - started) / 1000),
    };
  }

  /**
   * Waits while the server loads the model it loads at startup: undefined once loaded, else what it last said when
   * `since` plus a start's wait passed. A /health that does not answer within seconds counts as loading only in a
   * start of PugPort's own, which has not seen the model loaded yet; any other server is busy answering, and ready.
   */
  private async whileLoading(card: RuntimeTarget, since: number, ownStart: boolean, onLoading?: () => void) {
    for (;;) {
      const state = await this.options.loading?.(card);
      if (!state || (state === 'busy' && !ownStart)) return undefined;
      onLoading?.();
      if (this.now() - since >= this.timeoutMs) return state === 'busy' ? 'busy' : 'loading';
      await sleep(this.options.pollMs ?? 1000);
    }
  }

  /**
   * A server that answers but was not started by this PugPort (the user's, or one a PugPort since restarted started)
   * may still be loading its model: waited for the same way, and an error when the load outlasts a start's wait.
   */
  async untilLoaded(card: RuntimeTarget) {
    if (!(await this.whileLoading(card, this.now(), false))) return;
    const server = this.serverLabel(card);
    throw new Error(
      `${server} 在 ${Math.round(this.timeoutMs / 1000)} 秒内没有加载完模型。请打开 ${server} 看看是否出错，再试一次。`,
    );
  }

  /** Tasks wait for a server PugPort did not start while it loads its model, as for a start; it never becomes PugPort's. */
  private awaitLoad(card: RuntimeTarget): Attempt {
    const attempt = { card, started: this.now(), theirs: true, loading: true, waiters: new Set<string>() } as Attempt;
    this.attempts.set(localServerAddress(card), attempt);
    attempt.done = this.untilLoaded(card)
      .catch((error: unknown) => {
        attempt.error = error instanceof Error ? error.message : String(error);
      })
      .finally(() => {
        attempt.settled = true;
        this.options.changed?.();
      });
    this.options.changed?.();
    return attempt;
  }

  /** A request to the card's model just got its answer: the model is loaded, for now. */
  answered(card: Pick<RuntimeTarget, 'apiProvider' | 'apiBaseUrl'>) {
    this.heard.set(localServerAddress(card), this.now());
  }

  /**
   * Extra time the next request to the card's model may take. A model that has not answered for a while may have
   * been unloaded (Ollama and LM Studio also load one only on its first request): that request loads it first, which
   * gets as long as a start; none once it answered within the last few minutes.
   */
  loadAllowanceMs(card: Pick<RuntimeTarget, 'apiProvider' | 'apiBaseUrl'>) {
    const last = this.heard.get(localServerAddress(card));
    return last !== undefined && this.now() - last < warmMs ? 0 : this.timeoutMs;
  }

  private running(card: RuntimeTarget) {
    const attempt = this.attempts.get(localServerAddress(card));
    return attempt && !attempt.settled ? attempt : undefined;
  }

  /** A start under way, its model loading included: the server may answer already, but is not ready for a task. */
  starting(card: RuntimeTarget) {
    return !!this.running(card);
  }

  /** The start `waiter` waited for, or one no task has recorded yet, once; for the audit of the run that follows. */
  claim(card: Pick<RuntimeTarget, 'apiProvider' | 'apiBaseUrl'>, waiter = '') {
    const attempt = this.attempts.get(localServerAddress(card));
    if (!attempt?.record || this.now() - Date.parse(attempt.record.readyAt) > claimMs) return undefined;
    if (!attempt.waiters.delete(waiter) && attempt.claimed) return undefined;
    attempt.claimed = true;
    return attempt.record;
  }

  /**
   * For a task about to run on the card: ready, starting (the task waits and asks again) or failed with the reason.
   * `waiter` names the task, so a start it waited for is recorded in its first run and a failure reaches it.
   * `answering`: the card answered its last refresh, so only whether its model is still loading is asked.
   */
  async check(card: RuntimeTarget, waiter = '', answering = false): Promise<LocalServerCheck> {
    const address = localServerAddress(card);
    const previous = this.attempts.get(address);
    if (previous && !previous.settled) {
      previous.waiters.add(waiter);
      return { state: 'starting', text: this.startingText(previous) };
    }
    if (previous?.error && previous.waiters.delete(waiter)) return { state: 'failed', text: previous.error };
    if (answering || (await this.options.answers(card))) {
      // One the user started may still be loading the model it loads at startup; only its own "loading" counts.
      if ((await this.options.loading?.(card)) === true) {
        const attempt = this.awaitLoad(card);
        attempt.waiters.add(waiter);
        return { state: 'starting', text: this.startingText(attempt) };
      }
      this.touch(card);
      return { state: 'ready', claim: () => this.claim(card, waiter) };
    }
    let attempt = this.running(card);
    if (!attempt) {
      const plan = this.plan(card);
      if (!('launcher' in plan)) return { state: 'failed', text: plan.problem };
      attempt = this.begin(card, plan.launcher);
    }
    attempt.waiters.add(waiter);
    return { state: 'starting', text: this.startingText(attempt) };
  }

  async ensure(card: RuntimeTarget): Promise<LocalServerStart | undefined> {
    let attempt = this.running(card);
    if (!attempt) {
      if (await this.options.answers(card)) {
        this.touch(card);
        return undefined;
      }
      attempt = this.running(card);
    }
    if (!attempt) {
      const plan = this.plan(card);
      if (!('launcher' in plan)) throw new Error(plan.problem);
      attempt = this.begin(card, plan.launcher);
    }
    await attempt.done;
    if (attempt.error) throw new Error(attempt.error);
    return attempt.record;
  }

  async preview(card: RuntimeTarget): Promise<{ answering: boolean; starting?: string }> {
    const attempt = this.running(card);
    if (attempt) return { answering: false, starting: this.startingText(attempt) };
    if (await this.options.answers(card))
      return (await this.options.loading?.(card)) === true
        ? { answering: false, starting: `${this.serverLabel(card)} 已启动，正在加载模型…` }
        : { answering: true };
    const plan = this.plan(card);
    return 'launcher' in plan
      ? { answering: false, starting: this.startingText({ card, launcher: plan.launcher }) }
      : { answering: false };
  }

  view(card: RuntimeTarget): LocalServerView | undefined {
    if (!localModelCard(card, this.options.host)) return undefined;
    const attempt = this.attempts.get(localServerAddress(card));
    if (attempt && !attempt.settled) return { starting: this.startingText(attempt) };
    const plan = this.plan(card);
    const owned = this.owned.get(localServerAddress(card));
    const minutes = this.options.settings().idleStopMinutes;
    return {
      ...('launcher' in plan
        ? { launcher: plan.launcher.label }
        : { problem: plan.problem, ...(plan.install ? { install: plan.install } : {}) }),
      ...(owned ? { startedByPugPort: owned.launcher.stop && minutes > 0 ? { idleStopMinutes: minutes } : {} } : {}),
      ...(attempt?.error ? { failed: attempt.error } : {}),
    };
  }

  touch(card: Pick<RuntimeTarget, 'apiProvider' | 'apiBaseUrl'>) {
    const owned = this.owned.get(localServerAddress(card));
    if (!owned) return;
    owned.used = this.now();
    this.persist();
  }

  /** Stops a server PugPort started, unless Homebrew says it is the user's; one that did not stop is kept for later. */
  private async release(address: string, owned: Owned) {
    const { host } = this.options;
    const theirs = await registeredAtLogin(owned.launcher, host, 60_000);
    if (!theirs) {
      const [file, ...args] = owned.launcher.stop!;
      try {
        await host.run(file!, args, { timeout: 60_000, env: { ...host.env, HOMEBREW_NO_AUTO_UPDATE: '1' } });
      } catch {
        owned.used = this.now();
        this.persist();
        return;
      }
    }
    this.owned.delete(address);
    // A stop that outlasted quitting finishes on its own; the saved record goes when a later PugPort finds it gone.
    if (this.closed) return;
    this.persist();
    if (!theirs) this.options.stopped?.(address);
    this.options.changed?.();
  }

  /**
   * Quitting PugPort stops the servers it started, one still loading its model included, unless they are kept running;
   * it waits a few seconds at most.
   */
  async close(budgetMs = localServerCloseMs) {
    if (this.options.settings().idleStopMinutes > 0) {
      const mine = new Map(this.owned);
      for (const [address, { settled, theirs, launcher, card, started }] of this.attempts)
        if (!settled && !theirs && launcher && !mine.has(address)) mine.set(address, { card, launcher, used: started });
      const stops = [...mine]
        .filter(([, owned]) => owned.launcher.stop)
        .map(([address, owned]) => this.release(address, owned));
      await Promise.race([Promise.allSettled(stops), sleep(budgetMs)]);
    }
    this.closed = true;
  }

  /**
   * Stops each server PugPort started that no running task has used for the idle setting. A server that stopped
   * answering in between was stopped or restarted by someone else and is no longer PugPort's to stop.
   * `now`: the user is done with local models, so an unused one is stopped without waiting for the idle setting.
   */
  async sweep(inUse: ReadonlySet<string>, now = false) {
    if (this.sweeping || !this.owned.size) return;
    this.sweeping = true;
    try {
      const minutes = now ? 0 : this.options.settings().idleStopMinutes;
      for (const [address, owned] of [...this.owned]) {
        if (inUse.has(address)) {
          owned.used = this.now();
          this.persist();
          continue;
        }
        if (this.running(owned.card)) continue;
        if (!(await this.options.answers(owned.card))) {
          // Not yet answering within a start's wait may still be loading (a start a quit PugPort left under way).
          if (this.now() - owned.used <= this.timeoutMs) continue;
          this.owned.delete(address);
          this.persist();
          this.options.changed?.();
          continue;
        }
        if (!owned.launcher.stop) continue;
        if (!now && (minutes <= 0 || this.now() - owned.used < minutes * 60_000)) continue;
        await this.release(address, owned);
      }
    } finally {
      this.sweeping = false;
    }
  }
}
