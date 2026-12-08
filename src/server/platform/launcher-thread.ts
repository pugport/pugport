import { EventEmitter } from 'node:events';
import { constants } from 'node:os';
import { join } from 'node:path';
import { finished, Readable, Writable } from 'node:stream';
import { SHARE_ENV, Worker } from 'node:worker_threads';
import type { ChildProcess, ChildProcessWithoutNullStreams, SpawnOptions } from 'node:child_process';
import { guardLaunchArguments, routeLaunches, spawnSync, type LaunchRouter } from './test-process.ts';
import { currentHost, type Host } from './host.ts';
import { createLaunchRelay } from './launcher-relay.ts';
import { createSpawnLock, recordCreationWindow, releaseSpawnLockOf, useSpawnLock } from './spawn-lock.ts';

/**
 * Windows: creating a process holds the calling thread until CreateProcess returns. With real-time virus scanning that
 * is about 0.7 s for one CLI on a scanned PC and several seconds on a loaded runner, and on the backend's thread it
 * stalled every HTTP and SSE request for that long at each task start. Once the backend turns this on, every
 * asynchronous launch made through test-process.ts (spawn, execFile and fork: the adapters' CLIs, the sandbox helper,
 * git, gh, PowerShell, media decoders and the rest) is created on a launcher thread instead, one process per thread, so
 * creating one process never holds the output, input or stop of another (see Lane). The process is still this
 * process's child (same process tree, same taskkill /t), and its pipes, IPC channel and execFile result are relayed to
 * an object with the ChildProcess surface the callers use.
 * macOS and Linux keep launching on the calling thread: there the launch returns in milliseconds.
 */

type Output = 'stdout' | 'stderr';
type StdioKind = 'pipe' | 'ignore' | 'inherit';
export type LaunchError = {
  name?: string;
  message: string;
  code?: string | number;
  errno?: number;
  syscall?: string;
  path?: string;
  spawnargs?: string[];
  killed?: boolean;
  signal?: NodeJS.Signals | null;
  cmd?: string;
  cause?: unknown;
};
export type LaunchRequest = {
  /** child_process.spawn (the default), execFile (output buffered on the launcher thread) or fork (with IPC). */
  kind?: 'spawn' | 'execFile' | 'fork';
  /** For fork, the module path. */
  command: string;
  args: string[];
  /** Standard input, output and error; three pipes when left out. A fork adds its IPC channel after them. */
  stdio?: [StdioKind, StdioKind, StdioKind];
  options: Pick<
    SpawnOptions,
    'cwd' | 'env' | 'windowsHide' | 'windowsVerbatimArguments' | 'detached' | 'timeout' | 'killSignal'
  > & {
    encoding?: BufferEncoding | 'buffer' | null;
    maxBuffer?: number;
    execPath?: string;
    execArgv?: string[];
    serialization?: 'json';
  };
  /** The caller passed an AbortSignal. It stays on the calling thread; its abort is relayed. */
  signal?: { aborted: boolean; reason?: unknown };
};
export type HostMessage =
  | ({ op: 'spawn'; id: number } & LaunchRequest)
  | { op: 'write'; id: number; seq: number; chunk: Uint8Array }
  | { op: 'end'; id: number; seq: number }
  | { op: 'destroy-stdin'; id: number }
  | { op: 'kill'; id: number; signal: NodeJS.Signals | number }
  | { op: 'flow'; id: number; stream: Output; paused: boolean }
  | { op: 'discard'; id: number; stream: Output }
  | { op: 'watch'; id: number; stream: Output }
  | { op: 'abort'; id: number; reason?: unknown }
  | { op: 'send'; id: number; seq: number; json: string }
  | { op: 'disconnect'; id: number };
export type Captured = string | Uint8Array;
export type WorkerMessage =
  | { ev: 'spawn'; id: number; pid: number; created?: readonly [number, number] }
  | { ev: 'error'; id: number; error: LaunchError; exitCode?: number | null; thrown?: boolean }
  | { ev: 'data'; id: number; stream: Output; chunk: Captured }
  | { ev: 'eof'; id: number; stream: Output }
  | { ev: 'ack'; id: number; seq: number; error?: LaunchError; closed?: boolean }
  | { ev: 'stdin-error'; id: number; error: LaunchError }
  | { ev: 'message'; id: number; value: unknown }
  | { ev: 'disconnect'; id: number }
  | { ev: 'result'; id: number; error?: LaunchError; stdout: Captured; stderr: Captured; killed: boolean }
  | { ev: 'exit'; id: number; code: number | null; signal: NodeJS.Signals | null; killed: boolean }
  | { ev: 'close'; id: number; code: number | null; signal: NodeJS.Signals | null };

type ExecFileCallback = (error: Error | null, stdout: string | Buffer, stderr: string | Buffer) => void;

const ERROR_FIELDS = ['code', 'errno', 'syscall', 'path', 'spawnargs', 'killed', 'signal', 'cmd'] as const;

/** Rebuilds an error sent from the other thread: the same class (Error, RangeError, TypeError), message and fields. */
function revive(value: LaunchError): Error {
  const Kind = value.name === 'RangeError' ? RangeError : value.name === 'TypeError' ? TypeError : Error;
  const error = 'cause' in value ? new Kind(value.message, { cause: value.cause }) : new Kind(value.message);
  if (value.name && value.name !== Kind.name) error.name = value.name;
  for (const key of ERROR_FIELDS) if (value[key] !== undefined) Object.assign(error, { [key]: value[key] });
  return error;
}

function closedPipe(): Error {
  return Object.assign(new Error('runtime-process-closed'), { code: 'EPIPE' });
}

/** A value that can be copied to the other thread, or undefined. */
function cloneable(value: unknown): unknown {
  try {
    return structuredClone(value);
  } catch {
    return undefined;
  }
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

/** execFile's encoding rule: a known text encoding decodes the output, anything else (or 'buffer') keeps bytes. */
function textEncoding(request: LaunchRequest): BufferEncoding | undefined {
  const encoding = request.kind === 'execFile' ? (request.options.encoding ?? 'utf8') : undefined;
  return encoding && encoding !== 'buffer' && Buffer.isEncoding(encoding) ? encoding : undefined;
}

/** The ChildProcess surface callers use, for a process created on the launcher thread. */
export class ThreadChildProcess extends EventEmitter {
  pid: number | undefined;
  readonly stdin: Writable | null;
  readonly stdout: Readable | null;
  readonly stderr: Readable | null;
  readonly stdio: (Writable | Readable | null)[];
  readonly spawnfile: string;
  readonly spawnargs: string[];
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  killed = false;
  connected: boolean;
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
  #encoding: BufferEncoding | undefined;
  #callback: ExecFileCallback | undefined;
  #relayed: boolean;
  #unsignal = () => {};

  constructor(
    private host: LauncherHost,
    readonly id: number,
    request: LaunchRequest,
    callback?: ExecFileCallback,
  ) {
    super();
    const kind = request.kind ?? 'spawn';
    const stdio = request.stdio ?? ['pipe', 'pipe', 'pipe'];
    if (kind === 'fork') {
      const execPath = request.options.execPath ?? process.execPath;
      this.spawnfile = execPath;
      this.spawnargs = [execPath, ...(request.options.execArgv ?? []), request.command, ...request.args];
    } else {
      this.spawnfile = request.command;
      this.spawnargs = [request.command, ...request.args];
    }
    this.connected = kind === 'fork';
    this.#relayed = kind === 'fork' || stdio.includes('pipe');
    this.#encoding = textEncoding(request);
    this.#callback = callback;
    // As execFile's own handler does: an 'error' on its child goes to the callback, never to the process.
    if (kind === 'execFile') this.on('error', () => {});
    this.launched = new Promise((resolve) => (this.#settle = resolve));
    const self = this;
    this.stdin =
      stdio[0] === 'pipe'
        ? new Writable({
            write(chunk: Buffer, _encoding, callback) {
              self.#call({ op: 'write', id, seq: 0, chunk: new Uint8Array(chunk) }, callback);
            },
            writev(chunks, callback) {
              self.#call(
                {
                  op: 'write',
                  id,
                  seq: 0,
                  chunk: new Uint8Array(Buffer.concat(chunks.map(({ chunk }) => chunk as Buffer))),
                },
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
          })
        : null;
    const output = (stream: Output, index: 1 | 2) => {
      if (stdio[index] !== 'pipe') {
        this.#ended[stream] = true;
        return null;
      }
      const readable = new Readable({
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
      if (this.#encoding) readable.setEncoding(this.#encoding);
      if (kind === 'execFile') {
        // execFile reads the output itself, on the launcher thread: it comes here too only once someone listens.
        let watched = false;
        readable.on('newListener', (event: string) => {
          if (watched || (event !== 'data' && event !== 'readable')) return;
          watched = true;
          host.post({ op: 'watch', id, stream });
        });
      }
      return readable;
    };
    this.stdout = output('stdout', 1);
    this.stderr = output('stderr', 2);
    this.stdio =
      kind === 'fork' ? [this.stdin, this.stdout, this.stderr, null] : [this.stdin, this.stdout, this.stderr];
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
    this.stdin?.destroy();
    callback(closedPipe());
  }

  /** The caller's AbortSignal stays here; its abort is sent to the thread, where the launch's own signal aborts. */
  watchSignal(signal: AbortSignal) {
    if (signal.aborted) return;
    const abort = () => this.host.post({ op: 'abort', id: this.id, reason: cloneable(signal.reason) });
    signal.addEventListener('abort', abort, { once: true });
    this.#unsignal = () => signal.removeEventListener('abort', abort);
  }

  #outputs(): Readable[] {
    return [this.stdout, this.stderr].filter((stream): stream is Readable => stream !== null);
  }

  /** As Node's ChildProcess does when the process ends: stdin goes now, and unread output is resumed after the event. */
  #exited(emit: () => void) {
    this.stdin?.destroy();
    emit();
    // Nobody listens to that output, so 'close' still comes.
    process.nextTick(() => {
      for (const stream of this.#outputs()) if (stream.readableFlowing === null) stream.resume();
    });
  }

  #answer(error: Error | null, stdout: Captured, stderr: Captured) {
    const callback = this.#callback;
    this.#callback = undefined;
    const value = (captured: Captured) =>
      typeof captured === 'string' ? captured : Buffer.from(captured.buffer, captured.byteOffset, captured.byteLength);
    callback?.(error, value(stdout), value(stderr));
  }

  #empty(): Captured {
    return this.#encoding ? '' : new Uint8Array(0);
  }

  receive(message: WorkerMessage) {
    switch (message.ev) {
      case 'spawn':
        this.pid = message.pid;
        if (message.created) recordCreationWindow(this, message.created);
        this.#settle();
        this.emit('spawn');
        return;
      case 'error': {
        if (this.pid === undefined) this.#failed = true;
        if (message.exitCode !== undefined && this.exitCode === null) this.exitCode = message.exitCode;
        this.#settle();
        const error = revive(message.error);
        // The call itself threw on the launcher thread: execFile never got to answer.
        if (message.thrown) this.#answer(error, this.#empty(), this.#empty());
        this.emit('error', error);
        // There is no process and no further event.
        if (message.thrown) this.#finish(null, null, -1);
        return;
      }
      case 'data': {
        const stream = this[message.stream];
        if (!stream || stream.destroyed) return;
        const pushed =
          typeof message.chunk === 'string'
            ? stream.push(message.chunk, this.#encoding)
            : stream.push(Buffer.from(message.chunk.buffer, message.chunk.byteOffset, message.chunk.byteLength));
        if (!pushed && !this.#paused[message.stream]) {
          this.#paused[message.stream] = true;
          this.host.post({ op: 'flow', id: this.id, stream: message.stream, paused: true });
        }
        return;
      }
      case 'eof': {
        this.#ended[message.stream] = true;
        const stream = this[message.stream];
        if (stream && !stream.destroyed) stream.push(null);
        return;
      }
      case 'ack': {
        const callback = this.#acks.get(message.seq);
        this.#acks.delete(message.seq);
        // Its pipe closed before the end was written: it closes here too, without an error, as a direct one does.
        if (message.closed) this.stdin?.destroy();
        else callback?.(message.error ? revive(message.error) : null);
        return;
      }
      case 'stdin-error':
        if (this.stdin && !this.stdin.destroyed) this.stdin.destroy(revive(message.error));
        return;
      case 'message':
        this.emit('message', message.value, undefined);
        return;
      case 'disconnect':
        this.connected = false;
        this.emit('disconnect');
        return;
      case 'result':
        // execFile stops the process itself on a timeout, an output overflow or an abort, as kill() does here.
        if (message.killed) this.killed = true;
        this.#answer(message.error ? revive(message.error) : null, message.stdout, message.stderr);
        return;
      case 'exit':
        if (message.killed) this.killed = true;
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
    // Its pipes went with the thread; nothing here can stop it otherwise. A process with no pipe and no channel (a
    // detached app with ignored output) was never relayed and keeps running, as it would after a direct launch.
    if (running && this.#relayed) stopOrphan(this.pid!);
    const error = new Error('runtime-process-closed');
    this.#answer(error, this.#empty(), this.#empty());
    if (this.listenerCount('error')) this.emit('error', error);
    this.#finish(null, null, -1, running);
  }

  #finish(code: number | null, signal: NodeJS.Signals | null, fallbackCode?: number, emitExit = false) {
    if (this.#closing) return;
    this.#closing = true;
    this.#unsignal();
    this.host.forget(this.id);
    this.connected = false;
    if (this.exitCode === null && this.signalCode === null) {
      this.exitCode = code ?? (signal ? null : (fallbackCode ?? null));
      this.signalCode = signal;
    }
    const pending = [...this.#acks.values()];
    this.#acks.clear();
    for (const callback of pending) this.#pipeClosed(callback);
    for (const stream of ['stdout', 'stderr'] as const) {
      const readable = this[stream];
      if (readable && !this.#ended[stream] && !readable.destroyed) {
        this.#ended[stream] = true;
        readable.push(null);
      }
    }
    this.#exited(() => {
      if (emitExit) this.emit('exit', this.exitCode, this.signalCode);
    });
    const drained = this.#outputs().map((stream) => new Promise<void>((resolve) => finished(stream, () => resolve())));
    void Promise.all(drained).then(() => this.emit('close', code ?? this.exitCode, signal));
  }

  kill(requested: NodeJS.Signals | number = 'SIGTERM'): boolean {
    const signal = validSignal(requested);
    if (this.#failed || this.#closing || this.exitCode !== null || this.signalCode !== null) return false;
    this.host.post({ op: 'kill', id: this.id, signal });
    this.killed = true;
    return true;
  }

  /** ChildProcess.send with JSON serialization: the message is serialized here, as Node does when it is sent. */
  send(message: unknown, ...rest: unknown[]): boolean {
    const callback = typeof rest.at(-1) === 'function' ? (rest.pop() as (error: Error | null) => void) : undefined;
    if (rest[0] !== undefined && rest[0] !== null)
      throw Object.assign(new TypeError('The launcher thread relays messages, not handles.'), {
        code: 'ERR_INVALID_HANDLE_TYPE',
      });
    if (message === undefined)
      throw Object.assign(new TypeError('The "message" argument must be specified'), { code: 'ERR_MISSING_ARGS' });
    if (!this.connected) {
      const error = Object.assign(new Error('Channel closed'), { code: 'ERR_IPC_CHANNEL_CLOSED' });
      if (callback) process.nextTick(callback, error);
      else process.nextTick(() => this.emit('error', error));
      return false;
    }
    const json = JSON.stringify(message);
    this.#call({ op: 'send', id: this.id, seq: 0, json }, (error) => {
      if (callback) callback(error ?? null);
      else if (error) this.emit('error', error);
    });
    return true;
  }

  disconnect() {
    if (!this.connected) {
      this.emit(
        'error',
        Object.assign(new Error('IPC channel is already disconnected'), { code: 'ERR_IPC_DISCONNECTED' }),
      );
      return;
    }
    this.connected = false;
    this.host.post({ op: 'disconnect', id: this.id });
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

  /** Creates an already checked launch on a launcher thread. */
  launch(request: LaunchRequest, signal?: AbortSignal, callback?: ExecFileCallback): ChildProcess {
    const id = ++this.#next;
    const child = new ThreadChildProcess(this, id, request, callback);
    // A thread with nothing to do, or a new one: never one that is relaying another process.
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
    if (signal) child.watchSignal(signal);
    return child as unknown as ChildProcess;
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
    if (!current) useSpawnLock(undefined);
  }
}

// What a launcher thread takes as data. A call with anything else (a stream or descriptor in stdio, a shell, uid/gid,
// argv0, advanced serialization, a handle) is made on the calling thread exactly as before.

type Options = Record<string, unknown>;
const plain = (value: unknown): value is Options =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === 'string' && !value.includes('\0');
const optional = (value: unknown, check: (value: unknown) => boolean) => value === undefined || check(value);
const COMMON = ['cwd', 'env', 'windowsHide', 'windowsVerbatimArguments', 'signal', 'shell', 'timeout', 'killSignal'];

function launchOptions(options: Options, extra: string[]): LaunchRequest['options'] | undefined {
  const allowed = new Set([...COMMON, ...extra]);
  for (const [key, value] of Object.entries(options)) if (value !== undefined && !allowed.has(key)) return undefined;
  const valid =
    !options.shell &&
    optional(options.cwd, (value) => value === null || text(value)) &&
    optional(options.env, (value) => value === null || plain(value)) &&
    optional(options.signal, (value) => value instanceof AbortSignal) &&
    optional(options.windowsHide, (value) => typeof value === 'boolean') &&
    optional(options.windowsVerbatimArguments, (value) => typeof value === 'boolean') &&
    optional(options.detached, (value) => typeof value === 'boolean') &&
    optional(options.timeout, (value) => typeof value === 'number') &&
    optional(options.killSignal, (value) => typeof value === 'string' || typeof value === 'number') &&
    optional(options.encoding, (value) => value === null || typeof value === 'string') &&
    optional(options.maxBuffer, (value) => typeof value === 'number') &&
    optional(options.execPath, text) &&
    optional(options.execArgv, (value) => Array.isArray(value) && value.every(text)) &&
    optional(options.serialization, (value) => value === 'json');
  if (!valid) return undefined;
  const result: Options = {};
  for (const [key, value] of Object.entries(options))
    if (value !== undefined && !['signal', 'shell', 'stdio', 'silent'].includes(key))
      result[key] = key === 'env' && value ? { ...(value as Options) } : value;
  return result as LaunchRequest['options'];
}

/** spawn's stdio as three kinds, or undefined for anything a thread cannot take (streams, descriptors, 'ipc'). */
function stdioKinds(stdio: unknown, fork: boolean): LaunchRequest['stdio'] | undefined {
  const kinds = ['pipe', 'ignore', 'inherit'];
  if (stdio === undefined || stdio === null) return fork ? undefined : ['pipe', 'pipe', 'pipe'];
  if (typeof stdio === 'string')
    return kinds.includes(stdio) ? ([stdio, stdio, stdio] as LaunchRequest['stdio']) : undefined;
  if (!Array.isArray(stdio)) return undefined;
  const entries = [...stdio];
  if (fork) {
    // fork's channel must come last, after the three standard streams.
    if (entries.length !== 4 || entries[3] !== 'ipc') return undefined;
    entries.pop();
  } else if (entries.length > 3) return undefined;
  while (entries.length < 3) entries.push(undefined);
  if (!entries.every((entry) => entry === undefined || entry === null || kinds.includes(entry))) return undefined;
  return entries.map((entry) => entry ?? 'pipe') as LaunchRequest['stdio'];
}

/** Node refuses a .bat or .cmd file without a shell (EINVAL) by throwing at the call: keep that on the calling thread. */
function batchFile(command: string) {
  return process.platform === 'win32' && /\.(?:bat|cmd)$/i.test(command.trim());
}

function signalOf(options: Options): { signal?: AbortSignal; marker?: LaunchRequest['signal'] } {
  const signal = options.signal as AbortSignal | undefined;
  if (!signal) return {};
  return { signal, marker: { aborted: signal.aborted, reason: signal.aborted ? cloneable(signal.reason) : undefined } };
}

function router(host: LauncherHost): LaunchRouter {
  const usable = () => !host.broken && current === host;
  return {
    spawn([command, second, third, ...rest]) {
      if (!usable() || rest.length || !text(command) || batchFile(command)) return undefined;
      const [args, options] = Array.isArray(second) ? [second, third] : [[], second];
      if (!Array.isArray(second) && third !== undefined) return undefined;
      if (!args.every(text) || !optional(options, plain)) return undefined;
      const settings = (options ?? {}) as Options;
      const stdio = stdioKinds(settings.stdio, false);
      const launchSettings = launchOptions(settings, ['stdio', 'detached']);
      if (!stdio || !launchSettings) return undefined;
      const { signal, marker } = signalOf(settings);
      return host.launch({ command, args: [...args], stdio, options: launchSettings, signal: marker }, signal);
    },
    execFile(input) {
      if (!usable() || !text(input[0]) || batchFile(input[0])) return undefined;
      // execFile(file[, args][, options][, callback]), as Node reads it.
      let [, args, options, callback] = input;
      if (input.length > 4) return undefined;
      if (plain(args)) [args, options, callback] = [undefined, args, options];
      else if (typeof args === 'function') [args, options, callback] = [undefined, undefined, args];
      if (typeof options === 'function' && callback === undefined) [options, callback] = [undefined, options];
      if (!optional(args, (value) => value === null || (Array.isArray(value) && value.every(text)))) return undefined;
      if (!optional(options, (value) => value === null || plain(value))) return undefined;
      if (!optional(callback, (value) => value === null || typeof value === 'function')) return undefined;
      const settings = (options ?? {}) as Options;
      const launchSettings = launchOptions(settings, ['encoding', 'maxBuffer']);
      if (!launchSettings) return undefined;
      const { signal, marker } = signalOf(settings);
      return host.launch(
        {
          kind: 'execFile',
          command: input[0],
          args: [...((args as string[] | null) ?? [])],
          options: launchSettings,
          signal: marker,
        },
        signal,
        (callback ?? undefined) as ExecFileCallback | undefined,
      );
    },
    fork([modulePath, second, third, ...rest]) {
      if (!usable() || rest.length || !text(modulePath)) return undefined;
      const [args, options] = Array.isArray(second) || second == null ? [second ?? [], third] : [[], second];
      if (!Array.isArray(second) && second != null && third !== undefined) return undefined;
      if (!(args as unknown[]).every(text) || !optional(options, (value) => value === null || plain(value)))
        return undefined;
      const settings = (options ?? {}) as Options;
      const stdio =
        settings.stdio === undefined
          ? stdioKinds(settings.silent ? 'pipe' : 'inherit', false)
          : stdioKinds(settings.stdio, true);
      const launchSettings = launchOptions(settings, [
        'stdio',
        'silent',
        'detached',
        'execPath',
        'execArgv',
        'serialization',
      ]);
      // fork's defaults are this thread's: its own executable and Node flags. (Code run with -e drops its eval
      // argument from them, which a thread cannot see: such a fork stays here.)
      const execArgv = (settings.execArgv as string[] | undefined) ?? process.execArgv;
      if (!stdio || !launchSettings || (!settings.execArgv && (process as { _eval?: unknown })._eval != null))
        return undefined;
      const { signal, marker } = signalOf(settings);
      return host.launch(
        {
          kind: 'fork',
          command: modulePath,
          args: [...(args as string[])],
          stdio,
          options: {
            ...launchSettings,
            execPath: (settings.execPath as string) || process.execPath,
            execArgv: [...execArgv],
          },
          signal: marker,
        },
        signal,
      );
    },
  };
}

let current: LauncherHost | undefined;

/**
 * The backend turns this on once. It only matters on Windows, so elsewhere it does nothing (tests pass a Windows host
 * to check the same relay on every CI system).
 */
export function useLauncherThread(
  system: Pick<Host, 'platform'> = currentHost(),
  // serializeCreation: false only lets a test show the inherited-handle race the lock prevents (spawn-lock.ts).
  options: { workerEntry?: string; serializeCreation?: boolean } = {},
): void {
  if (system.platform !== 'win32' || current) return;
  current = new LauncherHost(options.workerEntry, options.serializeCreation ?? true);
  routeLaunches(router(current));
}

/** After the owned processes have stopped: ends the threads. A process one still relays is stopped with it. */
export async function closeLauncherThread(): Promise<void> {
  const host = current;
  current = undefined;
  routeLaunches(undefined);
  await host?.close();
}

/** What test-process.ts routes spawn, execFile and fork through, while the launcher thread is on and loads. */
export function launcherRouter(): LaunchRouter | undefined {
  const host = current;
  return host && !host.broken ? router(host) : undefined;
}

/** A launch function that creates on the launcher thread, while it is on. */
export function launcherThreadSpawn():
  ((command: string, args: string[], options: SpawnOptions) => ChildProcessWithoutNullStreams) | undefined {
  const route = launcherRouter();
  if (!route) return undefined;
  return (command, args, options) => {
    const child = route.spawn(guardLaunchArguments([command, args, options]));
    if (!child) throw new Error('The launcher thread cannot take this launch.');
    return child as ChildProcessWithoutNullStreams;
  };
}

/** Waits until a launch the thread may still be making has a process ID or has failed. */
export function launchSettled(child: ChildProcess): Promise<void> | undefined {
  return child instanceof ThreadChildProcess ? child.launched : undefined;
}
