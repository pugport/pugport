import { randomUUID } from 'node:crypto';
import { closeSync, constants, mkdirSync, openSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** libuv's UV_FS_O_EXLOCK: share mode 0 on Windows. */
export const EXCLUSIVE = 0x10000000;

/**
 * A presence file as process-presence.ts makes one, under `root`, that no process holds: what a crashed owner leaves.
 * With `held`, this process holds it open with no sharing (Windows only) until the returned release runs. Release it in
 * a `finally` before the test ends: removing a folder around a held file retries at every folder level (Node's rm
 * retries each child too) and can take hours.
 */
export function fixturePresence(root: string, held = false): { file: string; release: () => void } {
  const directory = join(root, '.pugport', 'presence');
  mkdirSync(directory, { recursive: true });
  const file = join(directory, `pugport-${randomUUID()}.presence`);
  writeFileSync(file, '');
  if (!held) return { file, release: () => {} };
  const descriptor = openSync(file, constants.O_RDWR | EXCLUSIVE);
  let open = true;
  return {
    file,
    release: () => {
      if (open) closeSync(descriptor);
      open = false;
    },
  };
}
