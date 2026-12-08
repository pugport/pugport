import { execFile, fork, spawn, type ChildProcess } from 'node:child_process';
import { finished, type Readable } from 'node:stream';
import type { Captured, HostMessage, LaunchError, WorkerMessage } from './launcher-thread.ts';
import { creationWindow, withSpawnLock } from './spawn-lock.ts';

// The side of the Windows launcher (see launcher-thread.ts) that owns the real processes. It runs on the launcher
// thread, and on the calling thread for launches the thread never loaded to take. The calling thread has already
// applied the test-runner checks to each request, so this creates exactly the process it is given (with spawn,
// execFile or fork) and relays its pipes, IPC channel, execFile result and events in order.

const ERROR_FIELDS = ['code', 'errno', 'syscall', 'path', 'killed', 'signal', 'cmd'] as const;

export function serializeError(error: unknown): LaunchError {
  const value = error as Partial<Record<string, unknown>>;
  const result: LaunchError = {
    name: typeof value?.name === 'string' ? value.name : undefined,
    message: typeof value?.message === 'string' ? value.message : String(error),
  };
  for (const key of ERROR_FIELDS) {
    const field = value?.[key];
    if (field === null || ['string', 'number', 'boolean'].includes(typeof field))
      Object.assign(result, { [key]: field });
  }
  if (Array.isArray(value?.spawnargs)) result.spawnargs = value.spawnargs.map(String);
  if (value && typeof value === 'object' && 'cause' in value)
    try {
      result.cause = structuredClone(value.cause);
    } catch {
      /* A cause that cannot be copied stays behind. */
    }
  return result;
}

type Child = ChildProcess;
type Send = (message: WorkerMessage, transfer?: ArrayBuffer[]) => void;

function captured(value: string | Buffer, transfer: ArrayBuffer[]): Captured {
  if (typeof value === 'string') return value;
  const copy = new Uint8Array(value);
  transfer.push(copy.buffer);
  return copy;
}

/** Returns the handler for the calling thread's messages. `send` delivers each event back, in order. */
export function createLaunchRelay(send: Send) {
  const children = new Map<number, Child>();
  const aborts = new Map<number, AbortController>();
  const relayed = new Map<number, (stream: 'stdout' | 'stderr') => void>();

  function launch(request: Extract<HostMessage, { op: 'spawn' }>) {
    const { id } = request;
    const kind = request.kind ?? 'spawn';
    const stdio = request.stdio ?? ['pipe', 'pipe', 'pipe'];
    let controller: AbortController | undefined;
    if (request.signal) {
      controller = new AbortController();
      if (request.signal.aborted) controller.abort(request.signal.reason);
      aborts.set(id, controller);
    }
    const options = { ...request.options, ...(controller ? { signal: controller.signal } : {}) };
    let child: Child;
    try {
      // One creation at a time across the backend's threads (spawn-lock.ts).
      child = withSpawnLock(() => {
        if (kind === 'execFile')
          return execFile(request.command, request.args, options, (error, stdout, stderr) => {
            const transfer: ArrayBuffer[] = [];
            send(
              {
                ev: 'result',
                id,
                ...(error ? { error: serializeError(error) } : {}),
                stdout: captured(stdout, transfer),
                stderr: captured(stderr, transfer),
                killed: child.killed,
              },
              transfer,
            );
          });
        if (kind === 'fork') return fork(request.command, request.args, { ...options, stdio: [...stdio, 'ipc'] });
        return spawn(request.command, request.args, { ...options, stdio, shell: false });
      });
    } catch (error) {
      aborts.delete(id);
      send({ ev: 'error', id, error: serializeError(error), thrown: true });
      return;
    }
    children.set(id, child);
    const created = creationWindow(child);
    child.once('spawn', () => send({ ev: 'spawn', id, pid: child.pid!, ...(created ? { created } : {}) }));
    child.on('error', (error) => send({ ev: 'error', id, error: serializeError(error), exitCode: child.exitCode }));
    child.stdin?.on('error', (error) => send({ ev: 'stdin-error', id, error: serializeError(error) }));
    const watching = new Set<string>();
    const relay = (stream: 'stdout' | 'stderr') => {
      const output = child[stream] as Readable | null;
      if (!output || watching.has(stream)) return;
      watching.add(stream);
      output.on('data', (chunk: Buffer | string) => {
        if (typeof chunk === 'string') return send({ ev: 'data', id, stream, chunk });
        const copy = new Uint8Array(chunk);
        send({ ev: 'data', id, stream, chunk: copy }, [copy.buffer]);
      });
    };
    relayed.set(id, relay);
    for (const stream of ['stdout', 'stderr'] as const) {
      const output = child[stream] as Readable | null;
      if (!output) continue;
      // execFile reads its output itself; it is relayed too only once the calling thread listens to it.
      if (kind !== 'execFile') relay(stream);
      // An output that ends or is destroyed has nothing more to relay.
      finished(output, () => send({ ev: 'eof', id, stream }));
    }
    if (kind === 'fork') {
      child.on('message', (value) => send({ ev: 'message', id, value }));
      child.on('disconnect', () => send({ ev: 'disconnect', id }));
    }
    child.on('exit', (code, signal) => send({ ev: 'exit', id, code, signal, killed: child.killed }));
    child.on('close', (code, signal) => {
      children.delete(id);
      aborts.delete(id);
      relayed.delete(id);
      send({ ev: 'close', id, code, signal });
    });
  }

  function apply(message: Exclude<HostMessage, { op: 'spawn' }>, child: Child) {
    const ack = (seq: number) => (error?: Error | null) =>
      send({ ev: 'ack', id: message.id, seq, ...(error ? { error: serializeError(error) } : {}) });
    switch (message.op) {
      case 'write':
        child.stdin!.write(
          Buffer.from(message.chunk.buffer, message.chunk.byteOffset, message.chunk.byteLength),
          ack(message.seq),
        );
        return;
      case 'end': {
        const done = ack(message.seq);
        finished(child.stdin!, { readable: false }, (error) => {
          // Closed before it finished (the process ended first): a direct caller sees it close, not an error.
          if (error && (error as NodeJS.ErrnoException).code === 'ERR_STREAM_PREMATURE_CLOSE')
            send({ ev: 'ack', id: message.id, seq: message.seq, closed: true });
          else done(error);
        });
        child.stdin!.end();
        return;
      }
      case 'destroy-stdin':
        child.stdin?.destroy();
        return;
      case 'kill':
        child.kill(message.signal);
        return;
      case 'flow':
        if (message.paused) child[message.stream]?.pause();
        else child[message.stream]?.resume();
        return;
      case 'discard':
        child[message.stream]?.destroy();
        return;
      case 'watch':
        relayed.get(message.id)?.(message.stream);
        return;
      case 'abort':
        aborts.get(message.id)?.abort(message.reason);
        return;
      case 'send':
        child.send(JSON.parse(message.json), ack(message.seq));
        return;
      case 'disconnect':
        if (child.connected) child.disconnect();
    }
  }

  return (message: HostMessage) => {
    if (message.op === 'spawn') return launch(message);
    const child = children.get(message.id);
    if (!child) {
      if (message.op === 'write' || message.op === 'end' || message.op === 'send')
        send({
          ev: 'ack',
          id: message.id,
          seq: message.seq,
          error:
            message.op === 'send'
              ? { message: 'Channel closed', code: 'ERR_IPC_CHANNEL_CLOSED' }
              : { message: 'runtime-process-closed', code: 'EPIPE' },
        });
      return;
    }
    try {
      apply(message, child);
    } catch (error) {
      // One process's failed call goes back to that process alone, as it would from a direct call; a throw here would
      // end the thread and every process it relays.
      const failure = serializeError(error);
      if (message.op === 'write' || message.op === 'end' || message.op === 'send')
        send({ ev: 'ack', id: message.id, seq: message.seq, error: failure });
      else send({ ev: 'error', id: message.id, error: failure, exitCode: child.exitCode });
    }
  };
}
