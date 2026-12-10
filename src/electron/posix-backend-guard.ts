import { execFile, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type Socket } from 'node:net';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import type { BackendGuard } from './windows-backend-guard.ts';

const execFileAsync = promisify(execFile);

export type PosixBackendGuardOptions = {
  /** Called with non-secret process diagnostics (PIDs, PGIDs, executable basenames) when cleanup times out. */
  log?: (message: string) => void;
  stopTimeoutMs?: number;
  groupTimeoutMs?: number;
};

/** Only task launchers can kill their own held groups. Desktop cleanup never signals stored task PIDs. */
export function createPosixBackendGuard(child: ChildProcess, options: PosixBackendGuardOptions = {}): BackendGuard {
  const token = randomBytes(16).toString('hex');
  const stopTimeoutMs = options.stopTimeoutMs ?? 5000;
  const groupTimeoutMs = options.groupTimeoutMs ?? 3000;
  const tasks = new Map<Socket, number>();
  const groups = new Set<number>();
  const sockets = new Set<Socket>();
  let directory = '';
  let stopping = false;
  let cleaned = false;
  let cancelBootstrap = () => {};
  let resolveClosed!: () => void;
  let rejectClosed!: (error: Error) => void;
  const closed = new Promise<void>((done, reject) => {
    resolveClosed = done;
    rejectClosed = reject;
  });
  void closed.catch(() => {});
  const server = createServer((socket) => {
    sockets.add(socket);
    let input = '';
    let registered = false;
    socket.on('error', () => {});
    socket.on('data', (bytes) => {
      input += bytes.toString();
      if (input.length > 4096) return socket.destroy();
      let at: number;
      while ((at = input.indexOf('\n')) >= 0) {
        const line = input.slice(0, at);
        input = input.slice(at + 1);
        let value: { pid?: number; token?: string };
        try {
          value = JSON.parse(line);
        } catch {
          return socket.destroy();
        }
        if (!value || typeof value !== 'object' || Array.isArray(value)) return socket.destroy();
        if (!registered) {
          if (stopping || value.token !== token || !Number.isSafeInteger(value.pid) || value.pid! <= 0)
            return socket.destroy();
          registered = true;
          tasks.set(socket, value.pid!);
          groups.add(value.pid!);
          socket.write('go\n');
        } else socket.destroy();
      }
    });
    socket.once('close', () => {
      sockets.delete(socket);
      const pid = tasks.get(socket);
      if (!pid) return;
      tasks.delete(socket);
      // During shutdown stop() polls groups directly; outside shutdown poll fast for groupTimeoutMs then
      // slowly (unref'd) until the group exits so finished PGIDs are removed before POSIX can recycle them.
      if (!stopping) {
        void waitGroupGone(pid, groupTimeoutMs, () => stopping)
          .then((gone) => {
            if (gone) groups.delete(pid);
          })
          .catch(() => {});
      }
    });
  });
  let cleanup: Promise<void> | undefined;
  const stop = (): Promise<void> => {
    if (cleaned) return Promise.resolve();
    if (cleanup) return cleanup;
    const attempt = (async () => {
      stopping = true;
      cancelBootstrap();
      await ready.catch(() => {});
      for (const socket of tasks.keys()) socket.end('stop\n');
      for (const socket of sockets) if (!tasks.has(socket)) socket.destroy();
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
        }
      }
      const until = Date.now() + stopTimeoutMs;
      while (true) {
        const activePids = new Set(tasks.values());
        for (const pid of [...groups]) {
          if (!activePids.has(pid) && !groupAlive(pid)) groups.delete(pid);
        }
        const childAlive = child.exitCode === null && child.signalCode === null;
        if (!tasks.size && !groups.size && !childAlive) break;
        if (Date.now() >= until) {
          await logSurvivingProcesses(options.log, groups, childAlive ? child.pid : undefined, tasks.size);
          throw Object.assign(
            new Error(!tasks.size && !childAlive && groups.size ? '后台子进程组仍未停止。' : '后台子进程清理未确认。'),
            { code: 'posix-guard-timeout' },
          );
        }
        await new Promise((done) => setTimeout(done, 25));
      }
    })()
      .finally(async () => {
        for (const socket of sockets) socket.destroy();
        tasks.clear();
        if (server.listening) await new Promise<void>((done) => server.close(() => done()));
        if (directory) {
          const dir = directory;
          directory = '';
          await rm(dir, { recursive: true, force: true });
        }
      })
      .then(
        () => {
          cleaned = true;
          cleanup = undefined;
          // If an earlier attempt already rejected closed, it stays rejected (blocking crash recovery)
          // while this retry resolves so an explicit quit can proceed once all groups are gone.
          resolveClosed();
        },
        (error) => {
          cleanup = undefined;
          rejectClosed(error);
          throw error;
        },
      );
    cleanup = attempt;
    return attempt;
  };
  const bootstrap = new Promise<void>((done, reject) => {
    const finish = (error?: Error) => {
      clearTimeout(timer);
      child.off('message', message);
      child.off('exit', exited);
      if (error) reject(error);
      else done();
    };
    const message = (value: unknown) => {
      if ((value as { type?: string })?.type === 'posix-containment-bootstrap') finish();
    };
    const exited = () => finish(new Error('后台进程保护启动已取消。'));
    cancelBootstrap = exited;
    const timer = setTimeout(() => finish(new Error('后台进程保护启动超时。')), 10000);
    child.on('message', message);
    child.once('exit', exited);
  });
  void bootstrap.catch(() => {});
  const ready = (async () => {
    directory = await mkdtemp('/tmp/pugport-guard-');
    const path = join(directory, 'tasks.sock');
    await new Promise<void>((done, reject) => {
      server.once('error', reject);
      server.listen(path, done);
    });
    await bootstrap;
    if (stopping || !child.connected) throw new Error('后台进程保护启动已取消。');
    child.send({ type: 'posix-containment-go', path, token });
  })();
  void ready.catch(() => {
    void stop().catch(() => {});
  });
  child.once('exit', () => {
    void stop().catch(() => {});
  });
  return { ready, closed, terminate: stop };
}

function groupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return false;
    if (code === 'EPERM') return true;
    throw error;
  }
}

async function waitGroupGone(pid: number, fastMs: number, shouldStop: () => boolean): Promise<boolean> {
  const fastUntil = Date.now() + fastMs;
  while (groupAlive(pid)) {
    if (shouldStop()) return false;
    const delay = Date.now() < fastUntil ? 25 : 1000;
    await new Promise<void>((done) => {
      const timer = setTimeout(done, delay);
      if (delay >= 1000) timer.unref();
    });
  }
  return true;
}

export function parsePosixProcessList(output: string, pgids: ReadonlySet<number>, childPid?: number): string[] {
  const entries: string[] = [];
  for (const line of output.split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const pgid = Number(match[2]);
    if (!pgids.has(pgid) && pid !== childPid) continue;
    const name = basename(match[3].trim())
      .replace(/[\x00-\x1f\x7f]/g, '')
      .slice(0, 64);
    entries.push(`${pid}:${name || '?'}(pgid=${pgid})`);
  }
  return entries;
}

async function logSurvivingProcesses(
  log: ((message: string) => void) | undefined,
  groups: ReadonlySet<number>,
  childPid: number | undefined,
  openSockets: number,
) {
  if (!log) return;
  const pgids = new Set<number>(groups);
  if (childPid) pgids.add(childPid);
  let live = 'none';
  if (pgids.size) {
    try {
      // ucomm prints the short kernel executable name on both macOS and Linux, avoiding mutable process.title/argv[0].
      const { stdout } = await execFileAsync('ps', ['-axo', 'pid=,pgid=,ucomm='], {
        timeout: 1000,
        maxBuffer: 512 * 1024,
      });
      const entries = parsePosixProcessList(stdout, pgids, childPid);
      if (entries.length) {
        const shown = entries.slice(0, 20);
        live = shown.join(', ') + (entries.length > shown.length ? `, ...+${entries.length - shown.length}` : '');
      }
    } catch {
      live = 'unavailable';
    }
  }
  log(
    `posix guard timeout: pgids=[${[...pgids].join(',')}] openSockets=${openSockets} childAlive=${childPid !== undefined} live=[${live}]`,
  );
}
