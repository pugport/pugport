import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import * as fsp from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const foldGrant = (value) => (process.platform === 'win32' ? value.toLowerCase() : value);
const foldDeny = (value) =>
  process.platform === 'win32' || process.platform === 'darwin' ? value.toLowerCase() : value;
const MAX_SYMLINK_DEPTH = 32;

const realpathNative = (target) =>
  typeof fsp.realpath.native === 'function' ? fsp.realpath.native(target) : fsp.realpath(target);
const realpathNativeSync = (target) =>
  typeof realpathSync.native === 'function' ? realpathSync.native(target) : realpathSync(target);

/**
 * True when canonical `target` equals `root` or lies strictly inside it.
 * Grant checks keep exact case on macOS/Linux (protecting case-sensitive APFS volumes);
 * pass `caseFold = true` strictly for conservative deny checks (like `isProtectedPath`).
 */
export function containsCanonicalPath(root, target, caseFold = false) {
  const norm = caseFold ? foldDeny : foldGrant;
  const rel = relative(norm(root), norm(target));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function splitPathParts(targetPath) {
  const parsed = parse(targetPath);
  const rest = targetPath.slice(parsed.root.length);
  const parts = rest.split(/[\\/]+/).filter((part) => part.length > 0 && part !== '.');
  return { root: parsed.root, parts };
}

/**
 * Resolve symlinks/junctions (including dangling symlinks and not-yet-created files) step-by-step using
 * `realpath.native`, `lstat`, and `readlink`, so `..` segments in a relative symlink target never collapse
 * before intermediate directory symlinks are resolved. Symlink loops fail closed by throwing.
 */
export async function canonicalDestination(targetPath, depth = 0) {
  if (depth > MAX_SYMLINK_DEPTH) throw new Error('Too many symbolic links');
  const cwdBase = resolve('.');
  const absolute = isAbsolute(targetPath)
    ? targetPath
    : cwdBase.endsWith(sep)
      ? `${cwdBase}${targetPath}`
      : `${cwdBase}${sep}${targetPath}`;
  const { root, parts } = splitPathParts(absolute);
  let current = await realpathNative(root).catch(() => root);
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (part === '..') {
      current = dirname(current);
      continue;
    }
    const next = join(current, part);
    const info = await fsp.lstat(next).catch(() => undefined);
    if (!info) {
      // Non-existent suffix: resolve remaining parts lexically (no symlink can exist inside a missing directory).
      let cursor = next;
      for (let j = i + 1; j < parts.length; j++) {
        const tail = parts[j];
        cursor = tail === '..' ? dirname(cursor) : join(cursor, tail);
      }
      return cursor;
    }
    if (info.isSymbolicLink()) {
      const linkTarget = fsp.readlink ? await fsp.readlink(next) : readlinkSync(next);
      const remaining = parts.slice(i + 1);
      const resolvedLink =
        process.platform === 'win32' && linkTarget.startsWith('\\') && !linkTarget.startsWith('\\\\')
          ? `${parse(current).root.slice(0, 2)}${linkTarget}`
          : linkTarget;
      // Preserve raw `..` segments in `linkTarget` by passing the uncollapsed string into recursive resolution.
      const uncollapsed = isAbsolute(resolvedLink)
        ? [resolvedLink, ...remaining].join(sep)
        : [current, resolvedLink, ...remaining].join(sep);
      return canonicalDestination(uncollapsed, depth + 1);
    }
    current = await realpathNative(next).catch(() => next);
  }
  return current;
}

/** Synchronous step-by-step canonicalization with dangling-symlink resolution for stream/event handlers. */
export function canonicalDestinationSync(targetPath, depth = 0) {
  if (depth > MAX_SYMLINK_DEPTH) throw new Error('Too many symbolic links');
  const cwdBase = resolve('.');
  const absolute = isAbsolute(targetPath)
    ? targetPath
    : cwdBase.endsWith(sep)
      ? `${cwdBase}${targetPath}`
      : `${cwdBase}${sep}${targetPath}`;
  const { root, parts } = splitPathParts(absolute);
  let current;
  try {
    current = realpathNativeSync(root);
  } catch {
    current = root;
  }
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (part === '..') {
      current = dirname(current);
      continue;
    }
    const next = join(current, part);
    let info;
    try {
      info = lstatSync(next);
    } catch {
      info = undefined;
    }
    if (!info) {
      let cursor = next;
      for (let j = i + 1; j < parts.length; j++) {
        const tail = parts[j];
        cursor = tail === '..' ? dirname(cursor) : join(cursor, tail);
      }
      return cursor;
    }
    if (info.isSymbolicLink()) {
      const linkTarget = readlinkSync(next);
      const remaining = parts.slice(i + 1);
      const resolvedLink =
        process.platform === 'win32' && linkTarget.startsWith('\\') && !linkTarget.startsWith('\\\\')
          ? `${parse(current).root.slice(0, 2)}${linkTarget}`
          : linkTarget;
      const uncollapsed = isAbsolute(resolvedLink)
        ? [resolvedLink, ...remaining].join(sep)
        : [current, resolvedLink, ...remaining].join(sep);
      return canonicalDestinationSync(uncollapsed, depth + 1);
    }
    try {
      current = realpathNativeSync(next);
    } catch {
      current = next;
    }
  }
  return current;
}

/**
 * Normalize tool path conventions (`@`, `~`, `file://`, Git Bash drive paths on Windows) relative to `cwd`.
 * Does NOT strip leading/trailing ASCII spaces and preserves `..` segments for step-by-step symlink resolution
 * in `canonicalDestination` so authorization matches the exact path opened by the OS.
 */
export function expandToolPath(input, cwd) {
  if (typeof input !== 'string') throw new Error('Invalid file-tool path');
  let value = input;
  if (value.startsWith('@')) value = value.slice(1);
  if (!value.trim() || value.length > 4096 || value.includes('\0')) throw new Error('Invalid file-tool path');
  if (process.platform === 'win32' && value.startsWith('/') && !value.startsWith('//') && !value.includes('\\')) {
    const drive = /^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i.exec(value);
    if (drive) value = `${drive[1].toUpperCase()}:\\${(drive[2] || '').replaceAll('/', '\\')}`;
  }
  const home = homedir();
  if (value === '~') value = home;
  else if (value.startsWith('~/') || (process.platform === 'win32' && value.startsWith('~\\'))) {
    const cleanHome = home.replace(/[\\/]+$/, '') || parse(home).root;
    value = cleanHome.endsWith(sep) ? `${cleanHome}${value.slice(2)}` : `${cleanHome}${sep}${value.slice(2)}`;
  }
  if (value.startsWith('file://')) value = fileURLToPath(value);
  if (process.platform === 'win32' && value.startsWith('\\') && !value.startsWith('\\\\')) {
    const drive = parse(resolve(cwd)).root.slice(0, 2);
    if (/^[A-Za-z]:$/.test(drive)) return `${drive}${value}`;
  }
  if (isAbsolute(value)) return value;
  const resolvedCwd = resolve(cwd);
  const cleanCwd = resolvedCwd.replace(/[\\/]+$/, '') || parse(resolvedCwd).root;
  return cleanCwd.endsWith(sep) ? `${cleanCwd}${value}` : `${cleanCwd}${sep}${value}`;
}

/** Environment-derived protected credential entries with explicit file/dir classification. */
export function envProtectedReadEntries(extraRoots = [], env = process.env) {
  const entries = extraRoots
    .filter((item) => typeof item === 'string' && isAbsolute(item))
    .map((path) => ({ path, kind: 'dir' }));
  if (env.APPDATA && isAbsolute(env.APPDATA)) entries.push({ path: join(env.APPDATA, 'GitHub CLI'), kind: 'dir' });
  if (env.CLAUDE_CONFIG_DIR && isAbsolute(env.CLAUDE_CONFIG_DIR))
    entries.push({ path: join(env.CLAUDE_CONFIG_DIR, '.credentials.json'), kind: 'file' });
  if (env.CODEX_HOME && isAbsolute(env.CODEX_HOME))
    entries.push({ path: join(env.CODEX_HOME, 'auth.json'), kind: 'file' });
  return entries;
}

/** Environment-derived protected credential paths (Windows APPDATA, custom CLI config dirs, and explicit secret roots). */
export function envProtectedReadPaths(extraRoots = [], env = process.env) {
  return envProtectedReadEntries(extraRoots, env).map((entry) => entry.path);
}

/** Sensitive credential and agent-config paths that must never be auto-read or auto-edited. */
export function protectedPaths(mode = 'read', extraRoots = [], env = process.env) {
  const home = homedir();
  const readSecrets = [
    join(home, '.ssh'),
    join(home, '.gnupg'),
    join(home, '.aws'),
    join(home, '.azure'),
    join(home, '.kube'),
    join(home, '.pugport'),
    join(home, '.git-credentials'),
    join(home, '.netrc'),
    join(home, '.npmrc'),
    join(home, '.docker', 'config.json'),
    join(home, '.config', 'gcloud'),
    join(home, '.config', 'gh'),
    join(home, '.claude', '.credentials.json'),
    join(home, '.codex', 'auth.json'),
    join(home, '.grok'),
    join(home, '.cursor'),
    ...envProtectedReadPaths(extraRoots, env),
  ];
  if (mode === 'read') return readSecrets;
  const writeProtected = [
    ...readSecrets,
    join(home, '.codex'),
    join(home, '.agents'),
    join(home, '.claude', 'skills'),
    join(home, '.claude', 'plugins'),
    join(home, '.claude.json'),
    join(home, '.claude', 'settings.json'),
    join(home, '.claude', 'settings.local.json'),
  ];
  if (env.CLAUDE_CONFIG_DIR && isAbsolute(env.CLAUDE_CONFIG_DIR)) {
    writeProtected.push(join(env.CLAUDE_CONFIG_DIR, 'skills'), join(env.CLAUDE_CONFIG_DIR, 'plugins'));
  }
  if (env.CODEX_HOME && isAbsolute(env.CODEX_HOME)) writeProtected.push(env.CODEX_HOME);
  return writeProtected;
}

/**
 * Reject filesystem glob/path patterns that try to escape via brace expansion (`{...}`),
 * absolute roots, home expansion (`~`), drive letters, or `..` segments.
 * Only pass filesystem glob/path fields here — never content regex patterns (like `Grep.pattern`).
 */
export function isSafeSearchPattern(value) {
  if (value === undefined || value === null || value === '') return true;
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return true;
  if (trimmed.includes('\0') || trimmed.includes('{') || trimmed.includes('}')) return false;
  if (
    trimmed.startsWith('/') ||
    trimmed.startsWith('\\') ||
    trimmed.startsWith('~') ||
    /^[A-Za-z]:/.test(trimmed) ||
    /(?:^|[\\/,\s])~/.test(trimmed) ||
    /(?:^|[\\/,\s])[A-Za-z]:/.test(trimmed)
  )
    return false;
  return !/(?:^|[\\/])\.\.(?:$|[\\/])/.test(trimmed);
}

/**
 * True when canonical `destination` touches a protected credential/config path (conservatively case-folded
 * on macOS & Windows so uppercase variants cannot bypass deny checks).
 * When `includeDescendants` is true (e.g. recursive search/delete/move), also returns true if `destination`
 * is an ancestor directory of a protected path (such as `~` containing `~/.ssh`).
 */
export async function isProtectedPath(
  destination,
  mode = 'read',
  extraRoots = [],
  env = process.env,
  includeDescendants = false,
) {
  let canonicalTarget;
  try {
    canonicalTarget = await canonicalDestination(destination);
  } catch {
    // Fail closed if symlink resolution throws (e.g. symlink loop >32 depth).
    return true;
  }
  for (const root of protectedPaths(mode, extraRoots, env)) {
    const canonicalRoot = await canonicalDestination(root).catch(() => resolve(root));
    if (containsCanonicalPath(canonicalRoot, canonicalTarget, true)) return true;
    if (includeDescendants && containsCanonicalPath(canonicalTarget, canonicalRoot, true)) return true;
  }
  return false;
}

/** Synchronous version of `isProtectedPath` for stream/event parsers that must preserve ordering. */
export function isProtectedPathSync(
  destination,
  mode = 'read',
  extraRoots = [],
  env = process.env,
  includeDescendants = false,
) {
  let canonicalTarget;
  try {
    canonicalTarget = canonicalDestinationSync(destination);
  } catch {
    // Fail closed if symlink resolution throws (e.g. symlink loop >32 depth).
    return true;
  }
  for (const root of protectedPaths(mode, extraRoots, env)) {
    let canonicalRoot;
    try {
      canonicalRoot = canonicalDestinationSync(root);
    } catch {
      canonicalRoot = resolve(root);
    }
    if (containsCanonicalPath(canonicalRoot, canonicalTarget, true)) return true;
    if (includeDescendants && containsCanonicalPath(canonicalTarget, canonicalRoot, true)) return true;
  }
  return false;
}

/** True when `destination` equals one of the exact canonical `allowedFiles` (exact case on POSIX/APFS). */
export async function isExactAllowedFile(destination, allowedFiles = []) {
  const canonicalTarget = await canonicalDestination(destination).catch(() => undefined);
  if (!canonicalTarget) return false;
  for (const file of allowedFiles) {
    if (typeof file !== 'string' || !isAbsolute(file)) continue;
    const canonicalFile = await realpathNative(file).catch(() => undefined);
    if (canonicalFile && foldGrant(canonicalFile) === foldGrant(canonicalTarget)) return true;
  }
  return false;
}

/**
 * True when `rawPath` resolves (following symlinks/junctions) inside `cwd`, one of `extraRoots` (directories),
 * or matches an exact file in `allowedFiles`, and does not touch any protected credential path.
 * Always fails closed on errors, dangling escapes, or missing paths.
 */
export async function isPathWithinAllowedRoots(rawPath, cwd, extraRoots = [], protectedExtraRoots = [], options = {}) {
  try {
    if (typeof rawPath !== 'string' || !rawPath.trim() || typeof cwd !== 'string' || !isAbsolute(cwd)) return false;
    const { allowedFiles = [], includeDescendants = false, env = process.env } = options;
    const destination = await canonicalDestination(expandToolPath(rawPath, cwd));
    if (await isProtectedPath(destination, 'read', protectedExtraRoots, env, includeDescendants)) return false;
    for (const candidate of [cwd, ...extraRoots]) {
      if (typeof candidate !== 'string' || !isAbsolute(candidate)) continue;
      const root = await realpathNative(candidate).catch(() => undefined);
      if (root && containsCanonicalPath(root, destination, false)) return true;
    }
    if (!includeDescendants && allowedFiles.length && (await isExactAllowedFile(destination, allowedFiles)))
      return true;
    return false;
  } catch {
    return false;
  }
}
