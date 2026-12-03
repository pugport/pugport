import type { ChildProcess } from 'node:child_process';
import { once } from 'node:events';

/**
 * Options for removing a test's temporary folder.
 *
 * On Windows a folder stays locked for a moment after a child process used it: the process may still be tearing down,
 * and antivirus scanning holds files a process just ran or wrote. A single removal attempt then fails with EPERM or
 * EBUSY, as `tests/windows-launcher.test.ts` did on a hosted runner. Node retries these errors with a linearly growing
 * delay (200 ms, 400 ms, ...), so ten retries wait up to 11 s before the removal fails.
 *
 * Wait for the child's exit first (see `endChild`), then pass these options to `rm` or `rmSync`.
 * `tests/temp-dir-removal.test.ts` keeps every recursive forced removal in tests on retries.
 */
export const removeTreeOptions = { recursive: true, force: true, maxRetries: 10, retryDelay: 200 } as const;

/**
 * Stops `child` if it still runs and waits for its `exit` event, so the folders it used are released before cleanup.
 * After `timeoutMs` the wait gives up and the retrying removal reports whatever still holds the folder.
 */
export async function endChild(child: ChildProcess, timeoutMs = 10_000) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill();
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([exited, new Promise((resolve) => (timer = setTimeout(resolve, timeoutMs)))]);
  clearTimeout(timer);
}
