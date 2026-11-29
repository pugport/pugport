import { randomUUID } from 'node:crypto';
import { currentHost, type Host } from './host.ts';

const marker = '__PUGPORT_PATH__';
const cache = new WeakMap<Host, string[]>();

/** Quotes a word for POSIX shells and fish alike: both read `\'` and `\\` outside quotes as the character itself. */
export const shellQuote = (value: string) => `'${value.replace(/[\\']/g, (c) => `'\\${c}'`)}'`;

/** Pulls PATH out of a login shell's output, ignoring whatever its startup files print around it. */
export function parseLoginShellPath(output: string, host: Host = currentHost()): string[] {
  const match = new RegExp(`${marker}([^\\n]*?)${marker}`).exec(output);
  if (!match) return [];
  return [...new Set(match[1]!.split(':').filter((dir) => dir && host.path.isAbsolute(dir)))];
}

/**
 * Apps started from Finder, the Dock or launchd get a minimal PATH (/usr/bin:/bin:/usr/sbin:/sbin), so CLIs
 * installed by Homebrew, npm or nvm are invisible and `#!/usr/bin/env node` scripts cannot start. On macOS the
 * user's login shell is asked once (3 s at most) and the answer kept for the life of the process; other systems
 * return nothing (a systemd unit sets PATH itself).
 */
export function loginShellPath(host: Host = currentHost()): string[] {
  if (host.platform !== 'darwin') return [];
  const known = cache.get(host);
  if (known) return known;
  const configured = host.env.SHELL;
  const shell =
    configured && host.path.isAbsolute(configured) && !/[\0\r\n]/.test(configured) ? configured : '/bin/zsh';
  // The shell writes PATH to a file and its output is discarded. A job its startup files leave in the background
  // inherits that output, and waiting for a pipe the job holds open would last until the timeout. The path goes in
  // the command rather than the environment: copying the environment reads every variable, retired keys included.
  const file = host.path.join(host.tmpdir, `pugport-path-${randomUUID()}.txt`);
  try {
    host.runSync(shell, ['-ilc', `printf '${marker}%s${marker}\\n' "$PATH" > ${shellQuote(file)}`], {
      timeout: 3000,
      discardOutput: true,
    });
  } catch {
    // A shell that wrote PATH and then hung still leaves the file; one that never wrote it only means the fixed
    // fallback folders are searched.
  }
  let written = '';
  try {
    written = host.fs.readFileSync(file, 'utf8');
  } catch {
    // Not written.
  }
  try {
    host.fs.rmSync(file, { force: true });
  } catch {
    // The temporary folder is cleaned eventually.
  }
  const value = parseLoginShellPath(written, host);
  cache.set(host, value);
  return value;
}
