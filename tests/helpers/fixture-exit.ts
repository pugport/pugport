import assert from 'node:assert/strict';
import { createServer, connect, type AddressInfo, type Socket } from 'node:net';

/**
 * A process id alone cannot show that a fixture process stopped. Windows hands a freed id to the next new process
 * at once, so on a busy PC `process.kill(pid, 0)` can find an unrelated program under a fixture's old id.
 *
 * The same reuse fools the opposite check: a stopped fixture whose id went to another program still "answers".
 *
 * Each fixture process instead keeps a loopback connection to this watcher, and only the end of the process closes
 * it. Fixture source calls `watchExit(port, start)` (from `fixtureExitClient`) before it does anything else. The
 * client loads its modules with `process.getBuiltinModule`, so CommonJS and ES module fixtures can both include it.
 */
export const fixtureExitClient = String.raw`
function watchExit(port, start) {
  const token = process.getBuiltinModule('node:crypto').randomUUID();
  const socket = process.getBuiltinModule('node:net').connect(Number(port), '127.0.0.1');
  socket.on('error', () => {});
  // The watcher has the token before the fixture records anything, and the connection never keeps it running.
  socket.write(token + '\n', (error) => {
    if (error) return;
    socket.unref();
    start(token);
  });
}
`;

export type WatchedProcess = { pid: number; token: string; stage?: string };

const named = ({ pid, stage }: WatchedProcess) => `fixture ${stage ?? 'process'} (PID ${pid})`;

export async function startFixtureExitWatcher() {
  const ended = new Map<string, boolean>();
  const probes: (() => void)[] = [];
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    let input = '';
    let token: string | undefined;
    const end = () => {
      sockets.delete(socket);
      if (token) ended.set(token, true);
    };
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => {
      if (token) return;
      input += chunk;
      const at = input.indexOf('\n');
      if (at < 0) return;
      token = input.slice(0, at);
      if (token === 'probe') {
        token = undefined;
        socket.destroy();
        probes.shift()?.();
      } else ended.set(token, false);
    });
    socket.on('end', end);
    socket.on('error', end);
    socket.on('close', end);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;

  /** Handles every connection event the system reported before this call; two rounds also cover a poll batch. */
  async function settle() {
    for (let round = 0; round < 2; round++)
      await new Promise<void>((resolve) => {
        probes.push(resolve);
        const probe = connect(port, '127.0.0.1');
        probe.on('error', () => {});
        probe.end('probe\n');
      });
  }

  function answers(pid: number) {
    try {
      process.kill(pid, 0);
      return true;
    } catch (error) {
      return (error as NodeJS.ErrnoException).code !== 'ESRCH';
    }
  }

  /** Its connection closed, or no process has its id any more. A live id alone proves nothing either way. */
  const hasEnded = ({ pid, token }: WatchedProcess) => ended.get(token) === true || !answers(pid);

  return {
    port,
    /** Whether every listed fixture process has ended, for waits that poll until they have. */
    async allEnded(entries: readonly WatchedProcess[]) {
      await settle();
      return entries.every(hasEnded);
    },
    /** Every listed fixture process has ended: its connection closed, or no process has its id any more. */
    async assertEnded(entries: readonly WatchedProcess[]) {
      await settle();
      for (const entry of entries) assert.ok(hasEnded(entry), `${named(entry)} is still running`);
    },
    /** Every listed fixture process still runs: its connection is open. Its id answering would not show that. */
    async assertRunning(entries: readonly WatchedProcess[]) {
      await settle();
      for (const entry of entries) assert.equal(ended.get(entry.token), false, `${named(entry)} is not running`);
    },
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
