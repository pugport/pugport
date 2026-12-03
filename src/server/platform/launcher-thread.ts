import { EventEmitter } from 'node:events';
import { constants } from 'node:os';
import { join } from 'node:path';
import { finished, Readable, Writable } from 'node:stream';
import { SHARE_ENV, Worker } from 'node:worker_threads';
import type { ChildProcessWithoutNullStreams, SpawnOptions } from 'node:child_process';
import { guardLaunchArguments, spawnSync } from './test-process.ts';
import { currentHost, type Host } from './host.ts';
import { createLaunchRelay } from './launcher-relay.ts';
import { createSpawnLock, releaseSpawnLockOf, useSpawnLock } from './spawn-lock.ts';

/**
 * Windows: creating a process holds the calling thread until CreateProcess returns. With real-time virus scanning that
 * is about 0.7 s for one CLI on a scanned PC and several seconds on a loaded runner, and on the backend's thread it
 * stalled every HTTP and SSE request for that long at each task start. Once the backend turns this on, adapters' CLI
 * launches are created on launcher threads instead, one process per thread, so creating one CLI never holds the output,
 * input or stop of another (see Lane). The process is still this process's child (same process tree, same
 * taskkill /t), and its pipes are relayed to an object with the ChildProcess surface the adapters use.
 * macOS and Linux keep launching on the calling thread: there the launch returns in milliseconds.
 */

type Output = 'stdout' | 'stderr';
export type LaunchError = {
  name?: string;
  message: string;
  code?: string;
  errno?: number;
  syscall?: string;
  path?: string;
  spawnargs?: string[];
};
export type LaunchRequest = {
  command: string;
  args: string[];
  options: Pick<SpawnOptions, 'cwd' | 'env' | 'windowsHide' | 'windowsVerbatimArguments' | 'detached'>;
};
export type HostMessage =
  | ({ op: 'spawn'; id: number } & LaunchRequest)
  | { op: 'write'; id: number; seq: number; chunk: Uint8Array }
  | { op: 'end'; id: number; seq: number }
  | { op: 'destroy-stdin'; id: number }
  | { op: 'kill'; id: number; signal: NodeJS.Signals | number }
  | { op: 'flow'; id: number; stream: Output; paused: boolean }
  | { op: 'discard'; id: number; stream: Output };
export type WorkerMessage =
  | { ev: 'spawn'; id: number; pid: number }
  | { ev: 'error'; id: number; error: LaunchError; exitCode?: number | null; thrown?: boolean }
  | { ev: 'data'; id: number; stream: Output; chunk: Uint8Array }
  | { ev: 'eof'; id: number; stream: Output }
  | { ev: 'ack'; id: number; seq: number; error?: LaunchError }
  | { ev: 'stdin-error'; id: number; error: LaunchError }
  | { ev: 'exit'; id: number; code: number | null; signal: NodeJS.Signals | null }
  | { ev: 'close'; id: number; code: number | null; signal: NodeJS.Signals | null };

function revive(value: LaunchError): Error {
  const error = new Error(value.message);
  if (value.name && value.name !== 'Error') error.name = value.name;
  for (const key of ['code', 'errno', 'syscall', 'path', 'spawnargs'] as const)
    if (value[key] !== undefined) Object.assign(error, { [key]: value[key] });
  return error;
}

function closedPipe(): Error {
  return Object.assign(new Error('runtime-process-closed'), { code: 'EPIPE' });
}

/** As ChildProcess.kill does on the caller's thread: an unknown signal throws there, before anything is sent. */
function validSignal(signal: NodeJS.Signals | number): NodeJS.Signals | number {
  if (signal === 0) return signal;
  if (typeof signal === 'number' && Object.values(constants.signals).includes(signal)) return signal;
  if (typeof signal === 'string' && Object.hasOwn(constants.signals, signal.toUpperCase()))
    return signal.toUpperCase() as NodeJS.Signals;
  throw Object.assign(new TypeError(`Unknown signal: ${String(signal)}`), { code: 'ERR_UNKNOWN_SIGNAL' });
}

/** A process whose launcher thread is gone: nothing relays it any more, so stop it, with its whole tree on Windows. */
function stopOrphan(pid: number) {
  if (process.platform === 'win32')
    try {
      // TerminateProcess alone ends only this process: for a .cmd wrapper that is cmd.exe, and the CLI under it would
      // keep running. Rare path (the thread died or was closed with processes left), so it may wait for taskkill here.
      spawnSync(
        join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe'),
        ['/pid', String(pid), '/t', '/f'],
        { stdio: 'ignore', windowsHide: true, timeout: 5000 },
      );
    } catch {
      /* Fall through to the direct stop. */
    }
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    /* Already gone. */
  }
}

/** The piped ChildProcess surface adapters use, for a process created on the launcher thread. */
export class ThreadChildProcess extends EventEmitter {
  pid: number | undefined;
  readonly stdin: Writable;
  readonly stdout: Readable;
  readonly stderr: Readable;
  readonly stdio: [Writable, Readable, Readable];
  readonly spawnfile: string;
  readonly spawnargs: string[];
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;
  readonly connected = false;
  /** Settles once the launcher thread has created the process or failed to. */
  readonly launched: Promise<void>;
  #settle!: () => void;
  #seq = 0;
  #acks = new Map<number, (error?: Error | null) => void>();
  #paused = { stdout: false, stderr: false };
  #ended = { stdout: false, stderr: false };
  #failed = false;
  #closing = false;
  #refed = true;

  constructor(
    private host: LauncherHost,
    readonly id: number,
    request: LaunchRequest,
  ) {
    super();
    this.spawnfile = request.command;
    this.spawnargs = [request.command, ...request.args];
    this.launched = new Promise((resolve) => (this.#settle = resolve));
    const self = this;
    this.stdin = new Writable({
      write(chunk: Buffer, _encoding, callback) {
        self.#call({ op: 'write', id, seq: 0, chunk: new Uint8Array(chunk) }, callback);
      },
      writev(chunks, callback) {
        self.#call(
          { op: 'write', id, seq: 0, chunk: new Uint8Array(Buffer.concat(chunks.map(({ chunk }) => chunk as Buffer))) },
          callback,
        );
      },
      final(callback) {
        self.#call({ op: 'end', id, seq: 0 }, callback);
      },
      destroy(error, callback) {
        host.post({ op: 'destroy-stdin', id });
        callback(error);
      },
    });
    const output = (stream: Output) =>
      new Readable({
        read: () => {
          if (!this.#paused[stream]) return;
          this.#paused[stream] = false;
          host.post({ op: 'flow', id, stream, paused: false });
        },
        destroy: (error, callback) => {
          if (!this.#ended[stream]) host.post({ op: 'discard', id, stream });
          callback(error);
        },
      });
    this.stdout = output('stdout');
    this.stderr = output('stderr');
    this.stdio = [this.stdin, this.stdout, this.stderr];
  }

  #call(message: Extract<HostMessage, { seq: number }>, callback: (error?: Error | null) => void) {
    const seq = ++this.#seq;
    this.#acks.set(seq, callback);
    const sent =
      message.op === 'write'
        ? this.host.post({ ...message, seq }, [message.chunk.buffer as ArrayBuffer])
        : this.host.post({ ...message, seq });
    if (sent) return;
    this.#acks.delete(seq);
    this.#pipeClosed(callback);
  }

  /**
   * Fails a stdin call whose pipe is gone. The stream is destroyed first, as Node's ChildProcess destroys stdin when the
   * process ends: a failed write or end on a live Writable emits 'error' on it, which crashes a caller that never
   * listens there (git's captureGit only ends stdin), while on a destroyed one the callback alone gets the error.
   */
  #pipeClosed(callback: (error?: Error | null) => void) {
    this.stdin.destroy();
    callback(closedPipe());
  }

  /** As Node's ChildProcess does when the process ends: stdin goes now, and unread output is resumed after the event. */
  #exited(emit: () => void) {
    this.stdin.destroy();
    emit();
    // Nobody listens to that output, so 'close' still comes.
    process.nextTick(() => {
      for (const stream of [this.stdout, this.stderr]) if (stream.readableFlowing === null) stream.resume();
    });
  }

  receive(message: WorkerMessage) {
    switch (message.ev) {
      case 'spawn':
        this.pid = message.pid;
        this.#settle();
        this.emit('spawn');
        return;
      case 'error':
        if (this.pid === undefined) this.#failed = true;
        if (message.exitCode !== undefined && this.exitCode === null) this.exitCode = message.exitCode;
        this.#settle();
        this.emit('error', revive(message.error));
        // The call itself threw on the launcher thread: there is no process and no further event.
        if (message.thrown) this.#finish(null, null, -1);
        return;
      case 'data': {
        const stream = this[message.stream];
        if (stream.destroyed) return;
        const chunk = Buffer.from(message.chunk.buffer, message.chunk.byteOffset, message.chunk.byteLength);
        if (!stream.push(chunk) && !this.#paused[message.stream]) {
          this.#paused[message.stream] = true;
          this.host.post({ op: 'flow', id: this.id, stream: message.stream, paused: true });
        }
        return;
      }
      case 'eof':
        this.#ended[message.stream] = true;
        if (!this[message.stream].destroyed) this[message.stream].push(null);
        return;
      case 'ack': {
        const callback = this.#acks.get(message.seq);
        this.#acks.delete(message.seq);
        callback?.(message.error ? revive(message.error) : null);
        return;
      }
      case 'stdin-error':
        if (!this.stdin.destroyed) this.stdin.destroy(revive(message.error));
        return;
      case 'exit':
        this.exitCode = message.code;
        this.signalCode = message.signal;
        this.#exited(() => this.emit('exit', message.code, message.signal));
        return;
      case 'close':
        this.#finish(message.code, message.signal);
    }
  }

  /** The launcher thread ended without reporting this process's end. */
  lost() {
    if (this.#closing) return;
    this.#settle();
    // A launch that never reported a process: like a failed spawn, it gets 'error' and 'close' but never 'exit'.
    const created = this.pid !== undefined;
    if (!created) this.#failed = true;
    const running = created && this.exitCode === null && this.signalCode === null;
    // Its pipes went with the thread; nothing here can stop it otherwise.
    if (running) stopOrphan(this.pid!);
    if (this.listenerCount('error')) this.emit('error', new Error('runtime-process-closed'));
    this.#finish(null, null, -1, running);
  }

  #finish(code: number | null, signal: NodeJS.Signals | null, fallbackCode?: number, emitExit = false) {
    if (this.#closing) return;
    this.#closing = true;
    this.host.forget(this.id);
    if (this.exitCode === null && this.signalCode === null) {
      this.exitCode = code ?? (signal ? null : (fallbackCode ?? null));
      this.signalCode = signal;
    }
    const pending = [...this.#acks.values()];
    this.#acks.clear();
    for (const callback of pending) this.#pipeClosed(callback);
    for (const stream of ['stdout', 'stderr'] as const)
      if (!this.#ended[stream] && !this[stream].destroyed) {
        this.#ended[stream] = true;
        this[stream].push(null);
      }
    this.#exited(() => {
      if (emitExit) this.emit('exit', this.exitCode, this.signalCode);
    });
    const drained = [this.stdout, this.stderr].map(
      (stream) => new Promise<void>((resolve) => finished(stream, () => resolve())),
    );
    void Promise.all(drained).then(() => this.emit('close', code ?? this.exitCode, signal));
  }

  kill(requested: NodeJS.Signals | number = 'SIGTERM'): boolean {
    const signal = validSignal(requested);
    if (this.#failed || this.#closing || this.exitCode !== null || this.signalCode !== null) return false;
    this.host.post({ op: 'kill', id: this.id, signal });
    this.killed = true;
    return true;
  }

  ref() {
    this.#refed = true;
    this.host.updateRef();
  }

  unref() {
    this.#refed = false;
    this.host.updateRef();
  }

  get refed() {
    return this.#refed;
  }

  asChildProcess(): ChildProcessWithoutNullStreams {
    return this as unknown as ChildProcessWithoutNullStreams;
  }
}

/**
 * One launcher thread. It creates one process at a time and relays only that process: creating a process holds the
 * thread that makes it, and the process's handle and pipes stay on that thread, so a thread that relayed a running CLI
 * while creating the next one would freeze that CLI's output, input and stop for the whole creation.
 */
type Lane = {
  worker?: Worker;
  /** What this thread was asked before it was ready, kept to take over on the calling thread if it never loads. */
  unready?: HostMessage[];
  /** Once this thread could not load: the launch it never took, relayed on the calling thread instead. */
  local?: (message: HostMessage) => void;
  /** The process it is creating or relaying (at most one). */
  children: Set<number>;
  /** Ended on purpose while idle: its exit means nothing. */
  retired?: boolean;
};

/** Idle threads kept for the next launches, so a task start does not wait for a thread to load; more are ended. */
const SPARE_THREADS = 2;

class LauncherHost {
  /** A thread ended before it was ready (it could not load): launch on the calling thread as before. */
  broken = false;
  #lanes = new Set<Lane>();
  #laneOf = new Map<number, Lane>();
  #children = new Map<number, ThreadChildProcess>();
  #next = 0;
  /** One process creation at a time across this thread and every launcher thread (spawn-lock.ts). */
  readonly spawnLock: SharedArrayBuffer | undefined;

  constructor(
    private entry?: string,
    serialized = true,
  ) {
    this.spawnLock = serialized ? createSpawnLock() : undefined;
    // The launches this thread still makes directly take it too (test-process.ts, and #takeOver's relay).
    useSpawnLock(this.spawnLock);
  }

  spawn(command: string, args: string[], options: SpawnOptions): ChildProcessWithoutNullStreams {
    const stdio = options.stdio;
    if (!Array.isArray(stdio) || stdio.length !== 3 || stdio.some((value) => value !== 'pipe') || options.shell)
      throw new Error('The launcher thread only creates processes with three pipes and no shell.');
    // Checked and rewritten here, on the calling thread, exactly as a direct launch would be.
    const [file, argv, settings] = guardLaunchArguments([command, args, options]) as [string, string[], SpawnOptions];
    const request: LaunchRequest = {
      command: file,
      args: argv,
      options: {
        cwd: settings.cwd,
        env: settings.env && { ...settings.env },
        windowsHide: settings.windowsHide,
        windowsVerbatimArguments: settings.windowsVerbatimArguments,
        detached: settings.detached,
      },
    };
    const id = ++this.#next;
    const child = new ThreadChildProcess(this, id, request);
    // A thread with nothing to do, or a new one: never one that is relaying another CLI.
    let lane = [...this.#lanes].find((candidate) => candidate.children.size === 0 && candidate.worker);
    if (!lane) {
      lane = { children: new Set() };
      this.#lanes.add(lane);
      this.#start(lane);
    }
    lane.children.add(id);
    this.#laneOf.set(id, lane);
    this.#children.set(id, child);
    this.updateRef();
    this.post({ op: 'spawn', id, ...request });
    return child.asChildProcess();
  }

  /** False when the process this message is for has already been reported closed or lost. */
  post(message: HostMessage, transfer?: ArrayBuffer[]): boolean {
    const lane = this.#children.has(message.id) ? this.#laneOf.get(message.id) : undefined;
    if (!lane) return false;
    if (lane.local) {
      lane.local(message);
      return true;
    }
    const worker = lane.worker;
    if (!worker) return false;
    if (lane.unready) {
      // Kept whole (not transferred) until the thread is ready, in case this thread has to replay it.
      lane.unready.push(message);
      worker.postMessage(message);
    } else worker.postMessage(message, transfer);
    return true;
  }

  forget(id: number) {
    this.#children.delete(id);
    const lane = this.#laneOf.get(id);
    this.#laneOf.delete(id);
    lane?.children.delete(id);
    this.updateRef();
    if (!lane || lane.children.size || !lane.worker) return;
    // Idle now: kept for the next launch, unless enough threads are already waiting.
    const idle = [...this.#lanes].filter((candidate) => candidate.children.size === 0 && candidate.worker);
    if (idle.length > SPARE_THREADS) this.#retire(lane);
  }

  #retire(lane: Lane) {
    lane.retired = true;
    this.#lanes.delete(lane);
    const worker = lane.worker;
    lane.worker = undefined;
    void worker?.terminate();
  }

  /** A live child keeps the backend running, as its own handle would; an idle thread does not. */
  updateRef() {
    for (const lane of this.#lanes) {
      const worker = lane.worker;
      if (!worker) continue;
      if ([...lane.children].some((id) => this.#children.get(id)?.refed)) worker.ref();
      else worker.unref();
    }
  }

  #start(lane: Lane): Worker {
    const source = import.meta.filename.endsWith('.ts');
    const entry =
      this.entry ??
      new URL(source ? './launcher-thread-worker.ts' : './launcher-thread-worker.js', import.meta.url).href;
    // Runs as CommonJS or as a module: a worker inherits the parent's flags, --input-type included.
    const worker = new Worker(
      `const { workerData } = process.getBuiltinModule('node:worker_threads');
      (async () => {
        if (workerData.tsx) {
          const { tsImport } = await import(workerData.tsx);
          await tsImport(workerData.entry, workerData.parent);
        } else await import(workerData.entry);
      })().catch(error => { throw error; });`,
      {
        eval: true,
        env: SHARE_ENV,
        // From source, the worker loads TypeScript through the same tsx as this module, wherever the process started.
        workerData: {
          tsx: source ? import.meta.resolve('tsx/esm/api') : undefined,
          entry,
          parent: import.meta.url,
          spawnLock: this.spawnLock,
        },
      },
    );
    // Read now: once the thread has exited, threadId is -1.
    const thread = worker.threadId;
    // A thread ended in the middle of a creation never released the lock.
    worker.once('exit', () => releaseSpawnLockOf(this.spawnLock, thread));
    lane.unready = [];
    worker.on('message', (message: WorkerMessage | { ev: 'ready' }) => {
      if (message.ev === 'ready') {
        if (lane.worker === worker) lane.unready = undefined;
        return;
      }
      this.#children.get(message.id)?.receive(message);
    });
    // 'exit' always follows 'error', after every message the thread sent has been delivered.
    worker.on('error', () => {});
    worker.on('exit', () => {
      if (lane.retired || lane.worker !== worker) return;
      lane.worker = undefined;
      this.#lanes.delete(lane);
      const unready = lane.unready;
      lane.unready = undefined;
      if (unready) return this.#takeOver(lane, unready);
      for (const id of [...lane.children]) this.#children.get(id)?.lost();
    });
    lane.worker = worker;
    return worker;
  }

  /** The thread never loaded, so it handled none of these: replay them here, in order, and launch here from now on. */
  #takeOver(lane: Lane, requests: HostMessage[]) {
    this.broken = true;
    // Delivered a turn later, as the thread's messages were: a launch that throws still reports after it returns.
    const relay = createLaunchRelay((message) => setImmediate(() => this.#children.get(message.id)?.receive(message)));
    lane.local = relay;
    for (const message of requests) if (this.#children.has(message.id)) relay(message);
  }

  async close() {
    const workers = [...this.#lanes].flatMap((lane) => {
      lane.retired = true;
      const worker = lane.worker;
      lane.worker = undefined;
      return worker ? [worker] : [];
    });
    this.#lanes.clear();
    for (const child of [...this.#children.values()]) child.lost();
    this.#children.clear();
    this.#laneOf.clear();
    await Promise.all(workers.map((worker) => worker.terminate()));
    // Unless the threads were turned on again meanwhile, with a lock of their own.
    if (!host) useSpawnLock(undefined);
  }
}

let host: LauncherHost | undefined;

/**
 * The backend turns this on once. It only matters on Windows, so elsewhere it does nothing (tests pass a Windows host
 * to check the same relay on every CI system).
 */
export function useLauncherThread(
  system: Pick<Host, 'platform'> = currentHost(),
  // serializeCreation: false only lets a test show the inherited-handle race the lock prevents (spawn-lock.ts).
  options: { workerEntry?: string; serializeCreation?: boolean } = {},
): void {
  if (system.platform !== 'win32') return;
  host ??= new LauncherHost(options.workerEntry, options.serializeCreation ?? true);
}

/** After the owned processes have stopped: ends the threads. A process one still relays is stopped with it. */
export async function closeLauncherThread(): Promise<void> {
  const current = host;
  host = undefined;
  await current?.close();
}

/** The launch function to use instead of child_process.spawn, while the launcher thread is on. */
export function launcherThreadSpawn():
  ((command: string, args: string[], options: SpawnOptions) => ChildProcessWithoutNullStreams) | undefined {
  const current = host;
  return current && !current.broken ? (command, args, options) => current.spawn(command, args, options) : undefined;
}

/** Waits until a launch the thread may still be making has a process ID or has failed. */
export function launchSettled(child: ChildProcessWithoutNullStreams): Promise<void> | undefined {
  return child instanceof ThreadChildProcess ? child.launched : undefined;
}
