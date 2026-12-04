import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { finished } from 'node:stream';
import type { HostMessage, LaunchError, WorkerMessage } from './launcher-thread.ts';
import { withSpawnLock } from './spawn-lock.ts';

// The side of the Windows launcher (see launcher-thread.ts) that owns the real processes. It runs on the launcher
// thread, and on the calling thread for launches the thread never loaded to take. The calling thread has already
// applied the test-runner checks to each request, so this creates exactly the process it is given and relays its pipes
// and events in order.

export function serializeError(error: unknown): LaunchError {
  const value = error as Partial<NodeJS.ErrnoException> & { spawnargs?: string[] };
  return {
    name: typeof value?.name === 'string' ? value.name : undefined,
    message: typeof value?.message === 'string' ? value.message : String(error),
    code: typeof value?.code === 'string' ? value.code : undefined,
    errno: typeof value?.errno === 'number' ? value.errno : undefined,
    syscall: typeof value?.syscall === 'string' ? value.syscall : undefined,
    path: typeof value?.path === 'string' ? value.path : undefined,
    spawnargs: Array.isArray(value?.spawnargs) ? value.spawnargs.map(String) : undefined,
  };
}

/** Returns the handler for the calling thread's messages. `send` delivers each event back, in order. */
export function createLaunchRelay(send: (message: WorkerMessage, transfer?: ArrayBuffer[]) => void) {
  const children = new Map<number, ChildProcessWithoutNullStreams>();

  function launch(request: Extract<HostMessage, { op: 'spawn' }>) {
    const { id } = request;
    let child: ChildProcessWithoutNullStreams;
    try {
      // One creation at a time across the backend's threads (spawn-lock.ts).
      child = withSpawnLock(() =>
        spawn(request.command, request.args, {
          ...request.options,
          stdio: ['pipe', 'pipe', 'pipe'],
          shell: false,
        }),
      );
    } catch (error) {
      send({ ev: 'error', id, error: serializeError(error), thrown: true });
      return;
    }
    children.set(id, child);
    child.once('spawn', () => send({ ev: 'spawn', id, pid: child.pid! }));
    child.on('error', (error) => send({ ev: 'error', id, error: serializeError(error), exitCode: child.exitCode }));
    child.stdin.on('error', (error) => send({ ev: 'stdin-error', id, error: serializeError(error) }));
    for (const stream of ['stdout', 'stderr'] as const) {
      const output = child[stream];
      output.on('data', (chunk: Buffer) => {
        const copy = new Uint8Array(chunk);
        send({ ev: 'data', id, stream, chunk: copy }, [copy.buffer]);
      });
      // An output that ends or is destroyed has nothing more to relay.
      finished(output, () => send({ ev: 'eof', id, stream }));
    }
    child.on('exit', (code, signal) => send({ ev: 'exit', id, code, signal }));
    child.on('close', (code, signal) => {
      children.delete(id);
      send({ ev: 'close', id, code, signal });
    });
  }

  function apply(message: Exclude<HostMessage, { op: 'spawn' }>, child: ChildProcessWithoutNullStreams) {
    const ack = (seq: number) => (error?: Error | null) =>
      send({ ev: 'ack', id: message.id, seq, ...(error ? { error: serializeError(error) } : {}) });
    switch (message.op) {
      case 'write':
        child.stdin.write(
          Buffer.from(message.chunk.buffer, message.chunk.byteOffset, message.chunk.byteLength),
          ack(message.seq),
        );
        return;
      case 'end': {
        const done = ack(message.seq);
        finished(child.stdin, { readable: false }, (error) => done(error));
        child.stdin.end();
        return;
      }
      case 'destroy-stdin':
        child.stdin.destroy();
        return;
      case 'kill':
        child.kill(message.signal);
        return;
      case 'flow':
        if (message.paused) child[message.stream].pause();
        else child[message.stream].resume();
        return;
      case 'discard':
        child[message.stream].destroy();
    }
  }

  return (message: HostMessage) => {
    if (message.op === 'spawn') return launch(message);
    const child = children.get(message.id);
    if (!child) {
      if (message.op === 'write' || message.op === 'end')
        send({
          ev: 'ack',
          id: message.id,
          seq: message.seq,
          error: { message: 'runtime-process-closed', code: 'EPIPE' },
        });
      return;
    }
    try {
      apply(message, child);
    } catch (error) {
      // One process's failed call goes back to that process alone, as it would from a direct call; a throw here would
      // end the thread and every process it relays.
      const failure = serializeError(error);
      if (message.op === 'write' || message.op === 'end')
        send({ ev: 'ack', id: message.id, seq: message.seq, error: failure });
      else send({ ev: 'error', id: message.id, error: failure, exitCode: child.exitCode });
    }
  };
}
