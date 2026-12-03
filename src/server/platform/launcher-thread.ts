import { EventEmitter } from 'node:events';
import { finished, Readable, Writable } from 'node:stream';
import { SHARE_ENV, Worker } from 'node:worker_threads';
import type { ChildProcessWithoutNullStreams, SpawnOptions } from 'node:child_process';
import { guardLaunchArguments } from './test-process.ts';
import { currentHost, type Host } from './host.ts';

/**
 * Windows: creating a process holds the calling thread until CreateProcess returns. With real-time virus scanning that
 * is about 0.7 s for one CLI on a scanned PC and several seconds on a loaded runner, and on the backend's thread it
 * stalled every HTTP and SSE request for that long at each task start. Once the backend turns this on, adapters' CLI
 * launches are created on one launcher thread instead. The process is still this process's child (same process tree,
 * same taskkill /t), and its pipes are relayed to an object with the ChildProcess surface the adapters use.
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
    const running = this.exitCode === null && this.signalCode === null;
    if (this.pid !== undefined && running)
      try {
        // Its pipes went with the thread; nothing here can stop it otherwise.
        process.kill(this.pid, 'SIGKILL');
      } catch {
        /* Already gone. */
      }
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
    for (const callback of this.#acks.values()) callback(closedPipe());
    this.#acks.clear();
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

  kill(signal: NodeJS.Signals | number = 'SIGTERM'): boolean {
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

class LauncherHost {
  /** The thread ended before it ever answered (it could not load): launch on the calling thread as before. */
  broken = false;
  #worker?: Worker;
  #children = new Map<number, ThreadChildProcess>();
  #next = 0;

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
    this.#children.set(id, child);
    this.updateRef();
    this.post({ op: 'spawn', id, ...request });
    return child.asChildProcess();
  }

  /** False when the process this message is for has already been reported closed or lost. */
  post(message: HostMessage, transfer?: ArrayBuffer[]): boolean {
    if (message.op !== 'spawn' && (!this.#worker || !this.#children.has(message.id))) return false;
    (this.#worker ??= this.#start()).postMessage(message, transfer);
    return true;
  }

  forget(id: number) {
    this.#children.delete(id);
    this.updateRef();
  }

  /** A live child keeps the backend running, as its own handle would; the idle thread does not. */
  updateRef() {
    const worker = this.#worker;
    if (!worker) return;
    if ([...this.#children.values()].some((child) => child.refed)) worker.ref();
    else worker.unref();
  }

  #start(): Worker {
    const source = import.meta.filename.endsWith('.ts');
    const entry = new URL(source ? './launcher-thread-worker.ts' : './launcher-thread-worker.js', import.meta.url).href;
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
        workerData: { tsx: source ? import.meta.resolve('tsx/esm/api') : undefined, entry, parent: import.meta.url },
      },
    );
    let answered = false;
    worker.on('message', (message: WorkerMessage) => {
      answered = true;
      this.#children.get(message.id)?.receive(message);
    });
    const lost = () => {
      if (this.#worker !== worker) return;
      this.#worker = undefined;
      if (!answered) this.broken = true;
      for (const child of [...this.#children.values()]) child.lost();
      this.#children.clear();
    };
    worker.on('error', lost);
    worker.on('exit', lost);
    this.#worker = worker;
    this.updateRef();
    return worker;
  }

  async close() {
    const worker = this.#worker;
    this.#worker = undefined;
    for (const child of [...this.#children.values()]) child.lost();
    this.#children.clear();
    await worker?.terminate();
  }
}

let host: LauncherHost | undefined;

/**
 * The backend turns this on once. It only matters on Windows, so elsewhere it does nothing (tests pass a Windows host
 * to check the same relay on every CI system).
 */
export function useLauncherThread(system: Pick<Host, 'platform'> = currentHost()): void {
  if (system.platform !== 'win32') return;
  host ??= new LauncherHost();
}

/** After the owned processes have stopped: ends the thread. A process it still relays is stopped with it. */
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
