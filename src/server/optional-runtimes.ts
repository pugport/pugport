import type { Express } from 'express';
import { randomUUID } from 'node:crypto';
import {
  closeSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { threadId } from 'node:worker_threads';
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import {
  RUNTIME_DOWNLOAD_ROOT,
  runtimeDefinition,
  runtimePinTable,
  runtimeFolderName,
  runtimePin,
  runtimeUrl,
  sha256,
  tarEntries,
} from '../../scripts/optional-runtimes.mjs';
import { runtimeRoot } from '../../scripts/runtime-paths.mjs';
import { runtimeTarget } from './platform/runtime-target.ts';
import { megabytes, runtimeIds, type RuntimeId, type RuntimeState } from '../shared/optional-runtimes.ts';

/*
 * ONNX Runtime, sherpa-onnx and OpenCV are not part of a release package (scripts/optional-runtimes.mjs). The first
 * time a feature needs one, it comes from PugPort's download host and is checked against the SHA-256 the app pins
 * before anything is unpacked. Only a complete, verified copy is ever renamed into the folder this module loads from,
 * so a partial download is never loaded. Threads and processes that need the same runtime at once share one download
 * through a lock file; the one downloading writes its progress next to it for the others and for the interface.
 */

type Pin = NonNullable<ReturnType<typeof runtimePin>>;
type Progress = Pick<RuntimeState, 'phase' | 'receivedBytes' | 'totalBytes'> & { message: string };
type Status = {
  sha256: string;
  phase: RuntimeState['phase'] | 'ready';
  receivedBytes?: number;
  totalBytes?: number;
  error?: string;
  updatedAt: string;
};

const gunzipAsync = promisify(gunzip);
const ownRequire = createRequire(import.meta.url);

type Options = {
  appRoot: string;
  target: { platform: string; arch: string };
  /** Where the app itself carries the runtime's package, if it does (development checkouts, offline packages). */
  bundled: (entry: string) => string | undefined;
  fetch: typeof fetch;
  downloadRoot: string;
  now: () => number;
  /** How long a lock may go without its holder touching it before another download takes over. */
  staleLockMs: number;
  pollMs: number;
  /** How long a download may receive nothing before it is given up. */
  stallMs: number;
  /** Retries of the final rename while something holds the new files (Windows antivirus). */
  renameAttempts: number;
  rename: (from: string, to: string) => void;
  pins: ReturnType<typeof runtimePinTable>;
  /** Loads a runtime's package folder; tests stand in a fake engine here. */
  load: (id: RuntimeId, folder: string) => unknown;
  /** How long a complete folder's file check is trusted while its record stays the same. */
  verifyCacheMs: number;
};
// Two levels above this file, both as source (src/server) and as the bundles in dist/server.
const appRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const defaults = (): Options => ({
  appRoot,
  target: runtimeTarget(),
  // Only the app's own node_modules: never a package some other folder above it happens to hold.
  bundled: (entry) => {
    const folder = join(appRoot, 'node_modules', ...entry.split('/'));
    return existsSync(join(folder, 'package.json')) ? folder : undefined;
  },
  fetch: (...args) => fetch(...args),
  // A test build can point at a local copy; the pinned SHA-256 still decides what is accepted.
  downloadRoot: process.env.PUGPORT_RUNTIME_DOWNLOAD_ROOT || RUNTIME_DOWNLOAD_ROOT,
  now: Date.now,
  staleLockMs: 30_000,
  pollMs: 500,
  stallMs: 60_000,
  renameAttempts: 20,
  rename: renameSync,
  verifyCacheMs: 2000,
  pins: runtimePinTable(),
  load: (_id, folder) => ownRequire(folder),
});
let options = defaults();

/** Tests only: replace parts of the environment. Returns a function that restores the previous one. */
export function configureRuntimes(partial: Partial<Options>): () => void {
  const previous = options;
  options = { ...options, ...partial };
  inflight.clear();
  verified.clear();
  return () => {
    options = previous;
    inflight.clear();
    verified.clear();
  };
}

const nameOf = (id: RuntimeId) => runtimeDefinition(id).name as string;
const pinOf = (id: RuntimeId): Pin | undefined => runtimePin(id, options.target, options.pins);
const enginesDirectory = (id: RuntimeId) => join(runtimeRoot(options.appRoot), 'engines', id);
const statusFile = (id: RuntimeId) => join(enginesDirectory(id), '.status.json');
const marker = '.pugport-runtime.json';

/**
 * The verified folder for the pinned version, if it is complete: its record names this archive, and every file the
 * archive held is still there at its size. A file removed or cut short afterwards (an antivirus quarantining a
 * library, a disk cleaner) makes it incomplete, and the next use downloads it again.
 */
function downloadedFolder(id: RuntimeId): string | undefined {
  const pin = pinOf(id);
  if (!pin) return;
  const folder = join(enginesDirectory(id), runtimeFolderName(pin));
  // Checking every file on each job or state read would stat a hundred files; a check stays good for a moment as long
  // as the record itself is untouched (removing the record takes effect at once).
  const record = statSync(join(folder, marker), { throwIfNoEntry: false });
  if (!record) return undefined;
  const key = `${record.ino}:${record.mtimeMs}:${record.size}`;
  const cached = verified.get(folder);
  if (cached?.key === key && options.now() - cached.at < options.verifyCacheMs) return folder;
  verified.delete(folder);
  try {
    const recorded = JSON.parse(readFileSync(join(folder, marker), 'utf8')) as {
      sha256?: string;
      files?: Array<[string, number]>;
    };
    if (recorded.sha256 !== pin.sha256 || !Array.isArray(recorded.files) || !recorded.files.length) return undefined;
    for (const [path, size] of recorded.files)
      if (statSync(join(folder, ...path.split('/')), { throwIfNoEntry: false })?.size !== size) return undefined;
    verified.set(folder, { key, at: options.now() });
    return folder;
  } catch {
    return undefined;
  }
}
const verified = new Map<string, { key: string; at: number }>();

/**
 * A downloaded copy that would not load gets one repair (a fresh download) per pin. If the new copy will not load
 * either, the cause is not the files (an AppLocker or WDAC rule, a missing system library): the folder stays, the
 * error is kept here, and nothing downloads again until a person retries from Settings or reinstalls the component.
 */
type LoadFailure = { sha256: string; repairs: number; error?: string; at: string };
const loadFailureFile = (id: RuntimeId) => join(enginesDirectory(id), '.load-failure.json');
function readLoadFailure(id: RuntimeId): LoadFailure | undefined {
  try {
    const value = JSON.parse(readFileSync(loadFailureFile(id), 'utf8')) as LoadFailure;
    return value.sha256 === pinOf(id)?.sha256 ? value : undefined;
  } catch {
    return undefined;
  }
}
function writeLoadFailure(id: RuntimeId, value: Omit<LoadFailure, 'sha256' | 'at'>) {
  const pin = pinOf(id);
  if (!pin) return;
  try {
    writeFileSync(
      loadFailureFile(id),
      JSON.stringify({ ...value, sha256: pin.sha256, at: new Date(options.now()).toISOString() }),
    );
  } catch {
    /* Without the file the worst case is one more repair. */
  }
}
const clearLoadFailure = (id: RuntimeId) => rmSync(loadFailureFile(id), { force: true });

function source(id: RuntimeId): { kind: 'bundled' | 'downloaded'; folder: string } | undefined {
  const bundled = options.bundled(runtimeDefinition(id).entry);
  if (bundled) return { kind: 'bundled', folder: bundled };
  const folder = downloadedFolder(id);
  return folder
    ? { kind: 'downloaded', folder: join(folder, 'node_modules', ...runtimeDefinition(id).entry.split('/')) }
    : undefined;
}

export const runtimeReady = (id: RuntimeId) => !!source(id);

/** A runtime could not be made ready (offline, failed download, not published for this platform). */
export class RuntimeUnavailable extends Error {
  constructor(
    readonly runtime: RuntimeId,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
  }
}

/** A downloaded runtime that would not load; its record is gone, so the next use downloads it again. */
export class RuntimeDamaged extends Error {
  constructor(
    readonly runtime: RuntimeId,
    options?: { cause?: unknown },
  ) {
    super(
      `${nameOf(runtime)} 运行库的文件不完整或无法加载（可能被安全软件隔离），已标记为重新下载，请再试一次。`,
      options,
    );
  }
}

/** A downloaded runtime that still would not load after its one repair; nothing downloads again on its own. */
export class RuntimeLoadFailed extends RuntimeUnavailable {}

const loadFailedMessage = (id: RuntimeId, cause: string) =>
  `${nameOf(id)} 运行库无法加载（${cause}）。重新下载一次后仍然如此，不会再自动下载；可在设置 › 组件里重试。`;

export class RuntimeMissing extends Error {
  constructor(readonly runtime: RuntimeId) {
    super(`${nameOf(runtime)} 运行库还没有下载。`);
  }
}

/** Loads the runtime's package from the app or from its verified download; never starts a download. */
export function requireRuntime<T>(id: RuntimeId): T {
  const found = source(id);
  if (!found) throw new RuntimeMissing(id);
  let loaded: T;
  try {
    // The package's own folder, by absolute path: resolution never wanders into folders above it.
    loaded = options.load(id, found.folder) as T;
  } catch (error) {
    if (found.kind !== 'downloaded') throw error;
    const failure = readLoadFailure(id);
    if (!failure?.repairs) {
      // The first failure of this pin: drop the folder's record so the next ensureRuntime replaces it, once.
      writeLoadFailure(id, { repairs: 1 });
      const pin = pinOf(id);
      if (pin) rmSync(join(enginesDirectory(id), runtimeFolderName(pin), marker), { force: true });
      throw new RuntimeDamaged(id, { cause: error });
    }
    const cause = `${(error as NodeJS.ErrnoException)?.code ?? ''} ${(error as Error)?.message ?? String(error)}`
      .trim()
      .replace(/\s+/g, ' ')
      .slice(0, 160);
    writeLoadFailure(id, { repairs: failure.repairs, error: loadFailedMessage(id, cause) });
    throw new RuntimeLoadFailed(id, loadFailedMessage(id, cause), { cause: error });
  }
  // A copy that loads again (after its repair) earns a fresh repair for some later damage.
  if (found.kind === 'downloaded' && existsSync(loadFailureFile(id))) clearLoadFailure(id);
  return loaded;
}

/** Ensures and loads a runtime; a downloaded copy that will not load is downloaded once more before giving up. */
export async function loadRuntime<T>(id: RuntimeId, ensure: EnsureOptions = {}): Promise<T> {
  await ensureRuntime(id, ensure);
  try {
    return requireRuntime<T>(id);
  } catch (error) {
    if (!(error instanceof RuntimeDamaged)) throw error;
    await ensureRuntime(id, { ...ensure, automatic: false });
    return requireRuntime<T>(id);
  }
}

/**
 * Removes a downloaded runtime when the last component that needed it is uninstalled. One that is still loaded
 * somewhere (Windows keeps DLLs locked) may stay in part; it is then no longer complete and is downloaded again
 * on its next use. The app's own copy is never touched.
 */
export async function removeRuntime(id: RuntimeId) {
  if (options.bundled(runtimeDefinition(id).entry) || inflight.has(id)) return;
  await rm(enginesDirectory(id), { recursive: true, force: true, maxRetries: 3 }).catch(() => undefined);
}

function readStatus(id: RuntimeId): Status | undefined {
  try {
    const value = JSON.parse(readFileSync(statusFile(id), 'utf8')) as Status;
    return value.sha256 === pinOf(id)?.sha256 ? value : undefined;
  } catch {
    return undefined;
  }
}

function writeStatus(id: RuntimeId, status: Omit<Status, 'sha256' | 'updatedAt'>) {
  const pin = pinOf(id);
  if (!pin) return;
  try {
    const file = statusFile(id);
    const temporary = `${file}.${threadId}.${process.pid}.tmp`;
    writeFileSync(
      temporary,
      JSON.stringify({ ...status, sha256: pin.sha256, updatedAt: new Date(options.now()).toISOString() }),
    );
    renameSync(temporary, file);
  } catch {
    /* Progress is for display; the download itself does not depend on it. */
  }
}

export function runtimeState(id: RuntimeId): RuntimeState {
  const pin = pinOf(id);
  const loadFailed = readLoadFailure(id)?.error;
  if (loadFailed)
    return {
      id,
      name: nameOf(id),
      ready: false,
      available: true,
      ...(pin ? { downloadBytes: pin.downloadBytes } : {}),
      phase: 'failed',
      error: loadFailed,
    };
  const found = source(id);
  const status = found ? undefined : readStatus(id);
  const busy = status && ['downloading', 'verifying', 'installing'].includes(status.phase);
  // A download whose holder vanished (the app quit mid-way) is not still running.
  const stale = busy && options.now() - Date.parse(status.updatedAt) > options.staleLockMs;
  return {
    id,
    name: nameOf(id),
    ready: !!found,
    ...(found ? { source: found.kind } : {}),
    available: !!found || !!pin,
    ...(pin ? { downloadBytes: pin.downloadBytes } : {}),
    phase: !status || status.phase === 'ready' || stale ? 'idle' : status.phase,
    ...(status && !stale && status.phase !== 'ready'
      ? {
          ...(status.receivedBytes !== undefined ? { receivedBytes: status.receivedBytes } : {}),
          ...(status.totalBytes !== undefined ? { totalBytes: status.totalBytes } : {}),
          ...(status.error ? { error: status.error } : {}),
          updatedAt: status.updatedAt,
        }
      : {}),
  };
}

export const runtimeStates = () => runtimeIds.map(runtimeState);

/** The pinned download size for messages, since the exact archive is only known on arrival. */
const sizeOf = (id: RuntimeId) => megabytes(pinOf(id)?.downloadBytes ?? 0);

const inflight = new Map<RuntimeId, { promise: Promise<void>; listeners: Set<(progress: Progress) => void> }>();
/** Background callers wait this long after a failure before trying again on their own; a person can retry at once. */
const automaticRetryMs = 2 * 60_000;

export type EnsureOptions = {
  progress?: (progress: Progress) => void;
  signal?: AbortSignal;
  /** Started by a feature rather than by a person: a recent failure is reported again instead of retried. */
  automatic?: boolean;
  /** Asked for by a person (a retry in Settings, installing the component): forget an earlier load failure. */
  fresh?: boolean;
};

/**
 * Makes the runtime loadable, downloading it if needed. Concurrent callers share one download. The signal only stops
 * this caller from waiting; the download itself carries on for anyone else who needs it.
 */
export function ensureRuntime(
  id: RuntimeId,
  { progress, signal, automatic, fresh }: EnsureOptions = {},
): Promise<void> {
  if (fresh) clearLoadFailure(id);
  else {
    const failed = readLoadFailure(id)?.error;
    if (failed) return Promise.reject(new RuntimeLoadFailed(id, failed));
  }
  if (source(id)) return Promise.resolve();
  const pin = pinOf(id);
  if (!pin)
    return Promise.reject(
      new RuntimeUnavailable(
        id,
        `${nameOf(id)} 运行库没有为这台电脑的系统（${options.target.platform}-${options.target.arch}）发布。`,
      ),
    );
  if (automatic && !inflight.has(id)) {
    const last = readStatus(id);
    if (last?.phase === 'failed' && options.now() - Date.parse(last.updatedAt) < automaticRetryMs)
      return Promise.reject(new RuntimeUnavailable(id, last.error ?? `${nameOf(id)} 运行库下载失败。`));
  }
  let running = inflight.get(id);
  if (running) {
    if (progress) running.listeners.add(progress);
  } else {
    // Listening before the download starts: its first report goes out before anything waits.
    const listeners = new Set<(progress: Progress) => void>(progress ? [progress] : []);
    const entry = {
      listeners,
      promise: download(id, pin, (value) => {
        for (const listener of listeners) listener(value);
      }),
    };
    inflight.set(id, entry);
    void entry.promise
      .finally(() => {
        if (inflight.get(id) === entry) inflight.delete(id);
      })
      .catch(() => undefined);
    running = entry;
  }
  const current = running;
  const detach = () => progress && current.listeners.delete(progress);
  if (!signal) return current.promise.finally(detach);
  return new Promise<void>((resolveWait, reject) => {
    const stop = () => {
      detach();
      reject(new Error('installation-interrupted'));
    };
    if (signal.aborted) return stop();
    signal.addEventListener('abort', stop, { once: true });
    current.promise.then(
      () => {
        signal.removeEventListener('abort', stop);
        detach();
        resolveWait();
      },
      (error: unknown) => {
        signal.removeEventListener('abort', stop);
        detach();
        reject(error);
      },
    );
  });
}

const delay = (ms: number) => new Promise((done) => setTimeout(done, ms));

async function download(id: RuntimeId, pin: Pin, report: (progress: Progress) => void): Promise<void> {
  const directory = enginesDirectory(id);
  try {
    mkdirSync(directory, { recursive: true });
  } catch (error) {
    throw new RuntimeUnavailable(
      id,
      `${nameOf(id)} 运行库无法保存到 ${directory}（${(error as NodeJS.ErrnoException).code}）。`,
    );
  }
  const lock = join(directory, '.lock');
  const waitingSince = options.now();
  for (;;) {
    if (downloadedFolder(id)) return;
    let handle: number | undefined;
    try {
      handle = openSync(lock, 'wx');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST')
        throw new RuntimeUnavailable(
          id,
          `${nameOf(id)} 运行库无法保存到 ${directory}（${(error as NodeJS.ErrnoException).code}）。`,
        );
    }
    if (handle !== undefined) {
      const token = randomUUID();
      try {
        writeSync(handle, JSON.stringify({ pid: process.pid, thread: threadId, token }));
      } finally {
        closeSync(handle);
      }
      // A holder that stalled past the quiet period may have lost the lock to another download: it then neither
      // touches nor removes a lock that is no longer its own.
      const own = () => {
        try {
          return (JSON.parse(readFileSync(lock, 'utf8')) as { token?: string }).token === token;
        } catch {
          return false;
        }
      };
      const touch = () => {
        if (!own()) return;
        try {
          const now = new Date(options.now());
          utimesSync(lock, now, now);
        } catch {
          /* Released meanwhile. */
        }
      };
      touch();
      const heartbeat = setInterval(touch, Math.max(1000, options.staleLockMs / 6));
      heartbeat.unref();
      try {
        await fetchAndInstall(id, pin, directory, report);
        return;
      } finally {
        clearInterval(heartbeat);
        if (own()) rmSync(lock, { force: true });
      }
    }
    // Another thread or process is downloading: follow its progress until it finishes, fails or goes quiet.
    const status = readStatus(id);
    if (status?.phase === 'failed' && Date.parse(status.updatedAt) >= waitingSince && !existsSync(lock))
      throw new RuntimeUnavailable(id, status.error ?? `${nameOf(id)} 运行库下载失败。`);
    if (status && ['downloading', 'verifying', 'installing'].includes(status.phase))
      report({
        phase: status.phase as Progress['phase'],
        message: progressMessage(id, status.phase as Progress['phase'], status.receivedBytes, status.totalBytes),
        ...(status.receivedBytes !== undefined ? { receivedBytes: status.receivedBytes } : {}),
        ...(status.totalBytes !== undefined ? { totalBytes: status.totalBytes } : {}),
      });
    try {
      if (options.now() - statSync(lock).mtimeMs > options.staleLockMs || holderGone(lock))
        rmSync(lock, { force: true });
    } catch {
      /* Released between the two checks. */
    }
    await delay(options.pollMs);
  }
}

/** A lock left by a process that no longer runs (the app was quit or crashed mid-download) is free at once. */
function holderGone(lock: string) {
  try {
    const { pid } = JSON.parse(readFileSync(lock, 'utf8')) as { pid?: number };
    if (!Number.isSafeInteger(pid) || pid === process.pid) return false;
    process.kill(pid!, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

function progressMessage(id: RuntimeId, phase: Progress['phase'], received?: number, total?: number) {
  if (phase === 'verifying') return `正在校验 ${nameOf(id)} 运行库。`;
  if (phase === 'installing') return `正在解压 ${nameOf(id)} 运行库。`;
  if (!total) return `正在下载 ${nameOf(id)} 运行库。`;
  return `正在下载 ${nameOf(id)} 运行库（${megabytes(received ?? 0)} / ${megabytes(total)}）。`;
}

type Problem = 'missing' | 'status' | 'too-large' | 'damaged' | 'mismatch' | 'format';
/** What went wrong with the download itself; downloadError turns it into a sentence. */
class RuntimeDownloadProblem extends Error {
  constructor(
    readonly problem: Problem,
    readonly status = 0,
  ) {
    super(problem);
  }
}

/** Plain words for what went wrong, each a whole sentence (so it translates); never a stack. */
function downloadError(id: RuntimeId, error: unknown): RuntimeUnavailable {
  if (error instanceof RuntimeUnavailable) return error;
  const [name, size] = [nameOf(id), sizeOf(id)];
  const code = (error as NodeJS.ErrnoException)?.code ?? (error as { cause?: NodeJS.ErrnoException })?.cause?.code;
  const plain = (message: string) => new RuntimeUnavailable(id, message, { cause: error });
  if (error instanceof RuntimeDownloadProblem)
    return plain(
      {
        missing: `${name} 运行库（约 ${size}）下载失败：下载服务器上没有这个版本（HTTP 404）。`,
        status: `${name} 运行库（约 ${size}）下载失败：下载服务器返回 HTTP ${error.status}，请稍后重试。`,
        'too-large': `${name} 运行库（约 ${size}）下载失败：文件比预期大，已丢弃。`,
        damaged: `${name} 运行库（约 ${size}）校验未通过：下载的文件不完整或已损坏，已丢弃，请重试。`,
        mismatch: `${name} 运行库（约 ${size}）校验未通过：下载的文件和这个版本的 PugPort 要求的不一致，已丢弃，请重试。`,
        format: `${name} 运行库（约 ${size}）校验未通过：文件格式不对，已丢弃。`,
      }[error.problem],
    );
  if (code === 'ENOSPC') return plain(`${name} 运行库（约 ${size}）下载失败：磁盘空间不足。`);
  if (code && /^E(?:ACCES|PERM|ROFS)$/.test(code))
    return plain(`${name} 运行库（约 ${size}）下载失败：无法写入运行库文件夹（${code}）。`);
  if ((error as Error)?.name === 'TimeoutError')
    return plain(`${name} 运行库（约 ${size}）下载超时，请检查网络后重试。`);
  // fetch reports a refused, unresolved or dropped connection as a TypeError with the system error as its cause.
  const network =
    (error instanceof TypeError && /fetch failed|terminated|network|socket/i.test(error.message)) ||
    (!!code &&
      /^(?:E(?:CONNREFUSED|CONNRESET|CONNABORTED|NOTFOUND|AI_AGAIN|TIMEDOUT|HOSTUNREACH|NETUNREACH|PIPE)|UND_ERR_)/.test(
        code,
      ));
  if (network)
    return plain(
      `${name} 运行库（约 ${size}）下载失败：连不上 ${new URL(options.downloadRoot).host}，请检查网络后重试。`,
    );
  const cause = `${code ? `${code} ` : ''}${error instanceof Error ? error.message : String(error)}`.slice(0, 160);
  return plain(`${name} 运行库（约 ${size}）下载失败：${cause}`);
}

async function fetchAndInstall(id: RuntimeId, pin: Pin, directory: string, report: (progress: Progress) => void) {
  const part = join(directory, `.download-${randomUUID()}.part`);
  const staging = join(directory, `.staging-${randomUUID()}`);
  // A download may take as long as a slow link needs; one that receives nothing for a while is given up.
  const quiet = new AbortController();
  let stall: NodeJS.Timeout | undefined;
  const arm = () => {
    clearTimeout(stall);
    stall = setTimeout(() => quiet.abort(new DOMException('No data arrived', 'TimeoutError')), options.stallMs);
    stall.unref();
  };
  let lastWrite = 0;
  // A few times a second at most: listeners (a component installation) save what they hear.
  const update = (phase: Progress['phase'], receivedBytes?: number, totalBytes?: number, force = false) => {
    if (!force && options.now() - lastWrite <= 300) return;
    lastWrite = options.now();
    report({
      phase,
      message: progressMessage(id, phase, receivedBytes, totalBytes),
      ...(receivedBytes !== undefined ? { receivedBytes } : {}),
      ...(totalBytes !== undefined ? { totalBytes } : {}),
    });
    writeStatus(id, { phase, receivedBytes, totalBytes });
  };
  try {
    // Written before anything waits, so whoever asked sees the download start at once.
    update('downloading', 0, pin.downloadBytes, true);
    // Holding the lock, so a partial download or staging folder that has been quiet that long was cut off.
    for (const name of readdirSync(directory)) {
      if (!/^\.(?:download|staging)-/.test(name)) continue;
      const changed = statSync(join(directory, name), { throwIfNoEntry: false })?.mtimeMs ?? 0;
      if (options.now() - changed > options.staleLockMs)
        await rm(join(directory, name), { recursive: true, force: true, maxRetries: 2 });
    }
    arm();
    let response: Response;
    try {
      response = await options.fetch(runtimeUrl(pin, options.downloadRoot), { signal: quiet.signal });
    } catch (error) {
      throw downloadError(id, quiet.signal.aborted ? quiet.signal.reason : error);
    }
    if (!response.ok || !response.body)
      throw new RuntimeDownloadProblem(response.status === 404 ? 'missing' : 'status', response.status);
    const declared = Number(response.headers.get('content-length'));
    const total = declared > 0 ? declared : pin.downloadBytes;
    // Compressed data is never larger than the archive it holds by more than gzip's framing.
    const limit = pin.bytes + 1024 * 1024;
    let received = 0;
    const counter = new Transform({
      transform(chunk: Buffer, _encoding, done) {
        received += chunk.length;
        arm();
        if (received > limit) return done(new RuntimeDownloadProblem('too-large'));
        update('downloading', received, total);
        done(null, chunk);
      },
    });
    try {
      await pipeline(Readable.fromWeb(response.body as never), counter, createWriteStream(part, { flags: 'wx' }));
    } catch (error) {
      if (error instanceof RuntimeDownloadProblem) throw error;
      throw downloadError(id, quiet.signal.aborted ? quiet.signal.reason : error);
    }
    clearTimeout(stall);
    update('verifying', received, total, true);
    let archive: Buffer;
    try {
      archive = await gunzipAsync(await readFile(part), { maxOutputLength: pin.bytes + 1 });
    } catch {
      throw new RuntimeDownloadProblem('damaged');
    }
    if (archive.length !== pin.bytes || sha256(archive) !== pin.sha256) throw new RuntimeDownloadProblem('mismatch');
    update('installing', received, total, true);
    let entries: ReturnType<typeof tarEntries>;
    try {
      entries = tarEntries(archive);
    } catch {
      throw new RuntimeDownloadProblem('format');
    }
    try {
      for (const entry of entries) {
        const file = join(staging, ...entry.path.split('/'));
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, entry.bytes, { mode: entry.mode, flag: 'wx' });
      }
      writeFileSync(
        join(staging, marker),
        JSON.stringify({
          id,
          version: pin.version,
          target: pin.target,
          sha256: pin.sha256,
          files: entries.map((entry) => [entry.path, entry.bytes.length]),
        }),
      );
      const folder = join(directory, runtimeFolderName(pin));
      // A folder without a matching, complete record is a damaged copy: replace it.
      if (existsSync(folder) && !downloadedFolder(id))
        await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      if (!existsSync(folder)) await renameWhenFree(staging, folder);
    } catch (error) {
      throw downloadError(id, error);
    }
    writeStatus(id, { phase: 'ready' });
    report({ phase: 'installing', message: `${nameOf(id)} 运行库已就绪。` });
    removeOtherVersions(id, directory, runtimeFolderName(pin));
  } catch (error) {
    // Another download that took over a lock this one held too long may have finished the job meanwhile.
    if (downloadedFolder(id)) return;
    const plain = downloadError(id, error);
    writeStatus(id, { phase: 'failed', error: plain.message.slice(0, 300) });
    throw plain;
  } finally {
    clearTimeout(stall);
    await Promise.all([rm(part, { force: true }), rm(staging, { recursive: true, force: true, maxRetries: 2 })]);
  }
}

/**
 * Windows antivirus software opens fresh DLLs to scan them and briefly blocks renaming their folder; a few seconds
 * of retries ride that out. Other errors, and the same ones after that, are real.
 */
async function renameWhenFree(from: string, to: string) {
  for (let attempt = 0; ; attempt++) {
    try {
      options.rename(from, to);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? '';
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(code) || attempt >= options.renameAttempts) throw error;
      await delay(250);
    }
  }
}

/** Versions an earlier app pinned. One still loaded elsewhere (Windows keeps its DLLs locked) stays until next time. */
function removeOtherVersions(id: RuntimeId, directory: string, keep: string) {
  let entries: string[] = [];
  try {
    entries = readdirSync(directory);
  } catch {
    return;
  }
  for (const name of entries) {
    if (name === keep || name.startsWith('.')) continue;
    void rm(join(directory, name), { recursive: true, force: true }).catch(() => undefined);
  }
}

/** Mount only behind the main server's localhost/origin/session-token checks. */
export function runtimeRoutes(app: Express) {
  app.get('/api/runtimes', (_req, res) => res.json({ runtimes: runtimeStates() }));
  app.post('/api/runtimes/:id', (req, res) => {
    // The app's own name for it, never the request's string: the id names folders on disk.
    const id = runtimeIds.find((known) => known === req.params.id);
    if (!id) return res.status(400).json({ error: '未知运行库。' });
    const state = runtimeState(id);
    if (!state.available) return res.status(409).json({ error: `${state.name} 运行库没有为这台电脑的系统发布。` });
    // Started by a person: always tries now, even right after a failure.
    void ensureRuntime(id, { fresh: true }).catch(() => undefined);
    res.status(202).json({ runtime: runtimeState(id) });
  });
}
