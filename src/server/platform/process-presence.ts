import { randomUUID } from 'node:crypto';
import { isMainThread } from 'node:worker_threads';
import { currentHost, type Host } from './host.ts';
import { processStartTime } from './server-lock.ts';
import { testDirectory, underTest } from './under-test.ts';

/*
 * Whether the process that wrote a pid into a lock or marker still runs. Windows gives a freed process id to the next
 * new process at once, so `process.kill(pid, 0)` alone can keep a crashed owner's lock "live" for hours. There, each
 * PugPort process holds one presence file open with no sharing until it exits, and records keep its path next to the
 * pid: another process can open the file only after its holder is gone. That is one open call, without the PowerShell
 * start-time query (about a second), so it also fits synchronous checks and the per-capture Task Router lock.
 * macOS and Linux hand out process ids in order and keep the pid check alone.
 */

// libuv's UV_FS_O_EXLOCK (uv/win.h): CreateFile with share mode 0. Node does not export it in fs.constants.
const EXCLUSIVE = 0x10000000;
const NAME = /^pugport-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.presence$/;
const own = new WeakMap<Host, string | null>();

// Under test, always this run's own folder: a test that points the profile folder at a temporary folder would otherwise
// find this process's held file there and fail to delete it.
/**
 * JSON with every non-ASCII character written as \uXXXX, for records that carry a presence path (it names the user's
 * profile folder) and that something other than Node reads. Windows PowerShell 5.1 reads a file without a BOM in the
 * ANSI code page, where some CJK names break the JSON; commands already pasted into Grok routines cannot be updated.
 */
export const asciiJson = (value: unknown): string =>
  JSON.stringify(value).replace(/[\u007f-\uffff]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);

const directoryOf = (host: Host) => host.path.join(underTest() ? testDirectory() : host.home, '.pugport', 'presence');
const code = (error: unknown) => (error as NodeJS.ErrnoException)?.code;

/**
 * This process's presence file on Windows, to store next to its pid. Created on first use and held open, never
 * closed, until the process exits. Undefined elsewhere, or when it cannot be made or cannot show liveness (a file
 * system that ignores share modes): such records keep the pid check alone. So is a worker thread's: its exit would
 * release the file while the process still runs.
 */
export function processPresence(host: Host = currentHost()): string | undefined {
  if (host.platform !== 'win32' || !isMainThread) return undefined;
  let file = own.get(host);
  if (file === undefined) {
    file = createPresence(host) ?? null;
    own.set(host, file);
  }
  return file ?? undefined;
}

function createPresence(host: Host): string | undefined {
  const { fs, path } = host;
  try {
    const directory = directoryOf(host);
    fs.mkdirSync(directory, { recursive: true });
    sweepReleased(directory, NAME, host);
    const file = path.join(directory, `pugport-${randomUUID()}.presence`);
    // Records that keep it have small size limits (the Task Router lock file holds 1 KiB), in either JSON form.
    if (!validPresence(file, host) || Buffer.byteLength(JSON.stringify(file)) > 400 || asciiJson(file).length > 400)
      return undefined;
    const { O_CREAT, O_EXCL, O_RDWR } = fs.constants;
    const descriptor = fs.openSync(file, O_CREAT | O_EXCL | O_RDWR | EXCLUSIVE);
    let refused: unknown;
    try {
      fs.closeSync(fs.openSync(file, 'r'));
    } catch (error) {
      refused = code(error);
    }
    // Only a sharing violation shows that other processes are refused too; an open that works, or fails for another
    // reason, proves nothing, and a released-looking file would make this live process look exited.
    if (refused === 'EBUSY') {
      // Released before other exit handlers, so a cleanup that runs on exit (a test's temporary folder) can delete
      // it; the process does no more lock work by then.
      process.prependListener('exit', () => {
        try {
          fs.closeSync(descriptor);
          fs.unlinkSync(file);
        } catch {}
      });
      return file;
    }
    fs.closeSync(descriptor);
    fs.unlinkSync(file);
  } catch {}
  return undefined;
}

/** Windows: deletes the files in `directory` whose names match that no process holds any more. */
export function sweepReleased(directory: string, match: RegExp, host: Host = currentHost()): void {
  // Elsewhere a held file could be deleted too.
  if (host.platform !== 'win32') return;
  try {
    for (const name of host.fs.readdirSync(directory))
      if (match.test(name))
        try {
          host.fs.unlinkSync(host.path.join(directory, name)); // A held one refuses deletion.
        } catch {}
  } catch {}
}

/** A path this module could have made: `.pugport\presence\pugport-<uuid>.presence`, never a share or device path. */
function validPresence(file: string, host: Host): boolean {
  const { path } = host;
  return (
    path.isAbsolute(file) &&
    !/^[\\/]{2}/.test(file) &&
    path.normalize(file) === file &&
    NAME.test(path.basename(file)) &&
    path.basename(path.dirname(file)) === 'presence' &&
    path.basename(path.dirname(path.dirname(file))) === '.pugport'
  );
}

/**
 * Windows: whether a process still holds `file` open with no sharing. False once it was released (its holder exited);
 * undefined when the file does not exist, or elsewhere. A file that cannot be opened for another reason counts as held.
 */
export function presenceHeld(file: string, host: Host = currentHost()): boolean | undefined {
  if (host.platform !== 'win32') return undefined;
  let descriptor;
  try {
    descriptor = host.fs.openSync(file, 'r');
  } catch (error) {
    return code(error) === 'ENOENT' ? undefined : true;
  }
  host.fs.closeSync(descriptor);
  return false;
}

/**
 * Whether a record's presence (from `processPresence`) shows that the process which wrote it has exited, so a pid
 * that still answers was given to another process. Missing, invalid or unreadable presence shows nothing: false.
 */
export function presenceReleased(presence: unknown, host: Host = currentHost()): boolean {
  if (host.platform !== 'win32' || typeof presence !== 'string' || !validPresence(presence, host)) return false;
  const held = presenceHeld(presence, host);
  if (held !== undefined) return !held;
  // ENOENT also covers a folder this process cannot see (another drive mapping): gone only when the folder is here.
  try {
    return host.fs.statSync(host.path.dirname(presence)).isDirectory();
  } catch {
    return false;
  }
}

/** When this process started, in epoch milliseconds, read once at load so a later clock change cannot move it. */
export const processStartedAt = Date.now() - Math.round(process.uptime() * 1000);

/**
 * For a process PugPort did not start and so holds no presence file (a CLI's parent), on Windows: whether `pid` now
 * names another process than before. The first answer compares with `before` (epoch ms; a process that took a freed
 * id started after the old one exited), later ones with the start time read then. Runs the PowerShell start-time
 * query, about a second: never for a hot path. Undefined elsewhere or when unknown.
 */
export function processReplacement(pid: number, before: number, host: Host = currentHost()) {
  let started: number | undefined;
  return async (): Promise<boolean | undefined> => {
    if (host.platform !== 'win32') return undefined;
    const now = Number(await processStartTime(pid, host));
    if (!Number.isFinite(now) || now <= 0) return undefined;
    if (started === undefined) {
      if (now > before) return true;
      started = now;
    }
    return now !== started;
  };
}
