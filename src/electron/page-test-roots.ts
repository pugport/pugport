import { realpathSync } from 'node:fs';
import { isAbsolute, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/** The folders a page test may read files from, as sent by the backend (a local model card's test only). */
export function pageTestRoots(value: unknown): string[] | undefined {
  return Array.isArray(value)
    ? value.filter((root): root is string => typeof root === 'string' && isAbsolute(root))
    : undefined;
}

const real = (path: string) => {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
};

/**
 * True for a `file:` address outside `roots`, links followed: the page itself, a frame, a redirect or anything it loads.
 * Without roots (any other card's page test) nothing is refused here; other addresses are not files.
 */
export function fileOutsideRoots(value: string, roots: readonly string[] | undefined): boolean {
  if (!roots) return false;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== 'file:') return false;
  let path: string;
  try {
    path = real(fileURLToPath(url));
  } catch {
    return true;
  }
  return !roots.some((given) => {
    const root = real(given);
    return path === root || path.startsWith(root + sep);
  });
}
