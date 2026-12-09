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
  pins: ReturnType<typeof runtimePinTable>;
  /** Loads a runtime's package folder; tests stand in a fake engine here. */
  load: (id: RuntimeId, folder: string) => unknown;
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
  pins: runtimePinTable(),
  load: (_id, folder) => ownRequire(folder),
});
let options = defaults();

/** Tests only: replace parts of the environment. Returns a function that restores the previous one. */
export function configureRuntimes(partial: Partial<Options>): () => void {
  const previous = options;
  options = { ...options, ...partial };
  inflight.clear();
  return () => {
    options = previous;
    inflight.clear();
  };
}

const nameOf = (id: RuntimeId) => runtimeDefinition(id).name as string;
const pinOf = (id: RuntimeId): Pin | undefined => runtimePin(id, options.target, options.pins);
const enginesDirectory = (id: RuntimeId) => join(runtimeRoot(options.appRoot), 'engines', id);
const statusFile = (id: RuntimeId) => join(enginesDirectory(id), '.status.json');
const marker = '.pugport-runtime.json';

/** The verified folder for the pinned version, if one is complete. */
function downloadedFolder(id: RuntimeId): string | undefined {
  const pin = pinOf(id);
  if (!pin) return;
  const folder = join(enginesDirectory(id), runtimeFolderName(pin));
  try {
    const recorded = JSON.parse(readFileSync(join(folder, marker), 'utf8')) as { sha256?: string };
    return recorded.sha256 === pin.sha256 ? folder : undefined;
  } catch {
    return undefined;
  }
}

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

export class RuntimeMissing extends Error {
  constructor(readonly runtime: RuntimeId) {
    super(`${nameOf(runtime)} 运行库还没有下载。`);
  }
}

/** Loads the runtime's package from the app or from its verified download; never starts a download. */
export function requireRuntime<T>(id: RuntimeId): T {
  const found = source(id);
  if (!found) throw new RuntimeMissing(id);
  // The package's own folder, by absolute path: resolution never wanders into folders above it.
  return options.load(id, found.folder) as T;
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
  const found = source(id);
  const pin = pinOf(id);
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
};

/**
 * Makes the runtime loadable, downloading it if needed. Concurrent callers share one download. The signal only stops
 * this caller from waiting; the download itself carries on for anyone else who needs it.
 */
export function ensureRuntime(id: RuntimeId, { progress, signal, automatic }: EnsureOptions = {}): Promise<void> {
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
      try {
        writeSync(handle, JSON.stringify({ pid: process.pid, thread: threadId }));
      } finally {
        closeSync(handle);
      }
      const touch = () => {
        try {
          const now = new Date(options.now());
          utimesSync(lock, now, now);
        } catch {
          /* A lock someone else broke is theirs now. */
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
        rmSync(lock, { force: true });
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
  return plain(
    `${name} 运行库（约 ${size}）下载失败：连不上 ${new URL(options.downloadRoot).host}，请检查网络后重试。`,
  );
}

async function fetchAndInstall(id: RuntimeId, pin: Pin, directory: string, report: (progress: Progress) => void) {
  const part = join(directory, `.download-${randomUUID()}.part`);
  const staging = join(directory, `.staging-${randomUUID()}`);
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
    // Holding the lock, so any other partial download or staging folder is left over from one that was cut off.
    for (const name of readdirSync(directory))
      if (/^\.(?:download|staging)-/.test(name))
        await rm(join(directory, name), { recursive: true, force: true, maxRetries: 2 });
    let response: Response;
    try {
      response = await options.fetch(runtimeUrl(pin, options.downloadRoot), {
        signal: AbortSignal.timeout(15 * 60_000),
      });
    } catch (error) {
      throw downloadError(id, error);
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
        if (received > limit) return done(new RuntimeDownloadProblem('too-large'));
        update('downloading', received, total);
        done(null, chunk);
      },
    });
    try {
      await pipeline(Readable.fromWeb(response.body as never), counter, createWriteStream(part, { flags: 'wx' }));
    } catch (error) {
      throw error instanceof RuntimeDownloadProblem ? error : downloadError(id, error);
    }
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
        JSON.stringify({ id, version: pin.version, target: pin.target, sha256: pin.sha256 }),
      );
      const folder = join(directory, runtimeFolderName(pin));
      // A folder without a matching marker is a damaged copy: replace it.
      if (existsSync(folder) && !downloadedFolder(id)) rmSync(folder, { recursive: true, force: true });
      if (!existsSync(folder)) renameSync(staging, folder);
    } catch (error) {
      throw downloadError(id, error);
    }
    writeStatus(id, { phase: 'ready' });
    report({ phase: 'installing', message: `${nameOf(id)} 运行库已就绪。` });
    removeOtherVersions(id, directory, runtimeFolderName(pin));
  } catch (error) {
    const plain = downloadError(id, error);
    writeStatus(id, { phase: 'failed', error: plain.message.slice(0, 300) });
    throw plain;
  } finally {
    await Promise.all([rm(part, { force: true }), rm(staging, { recursive: true, force: true, maxRetries: 2 })]);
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
    void ensureRuntime(id).catch(() => undefined);
    res.status(202).json({ runtime: runtimeState(id) });
  });
}
