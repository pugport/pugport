// The Windows job broker process (job-broker.ts; started by process-jobs.ts), the only place its Win32 calls
// (job-broker-win32.ts) are loaded.
import { createJobBroker, type AssignRequest } from './job-broker.ts';
import { win32Jobs } from './job-broker-win32.ts';

type Request =
  | ({ op: 'assign'; seq: number } & AssignRequest)
  | { op: 'stop'; seq: number; id: number; timeoutMs: number }
  | { op: 'release'; id: number };

function main() {
  const send = (message: unknown) => process.send?.(message);
  let broker: ReturnType<typeof createJobBroker>;
  try {
    broker = createJobBroker(win32Jobs());
  } catch (error) {
    send({ ready: false, reason: error instanceof Error ? error.message : String(error) });
    process.disconnect?.();
    return;
  }
  process.on('message', async (request: Request) => {
    try {
      if (request.op === 'assign') send({ seq: request.seq, ...broker.assign(request) });
      else if (request.op === 'stop') send({ seq: request.seq, ok: await broker.stop(request.id, request.timeoutMs) });
      else if (request.op === 'release') broker.release(request.id);
    } catch (error) {
      // One failed call leaves that process to the backend's old way of stopping it; the others keep their jobs.
      if (request.op !== 'release')
        send({ seq: request.seq, ok: false, reason: error instanceof Error ? error.message : String(error) });
    }
  });
  // The backend is gone: close the handles (nothing is killed by that) and leave.
  process.once('disconnect', () => {
    broker.releaseAll();
    process.exit(0);
  });
  send({ ready: true });
}

main();
