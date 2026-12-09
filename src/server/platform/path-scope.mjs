import { realpathSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const fold = (value) => (process.platform === 'win32' ? value.toLowerCase() : value);

/** True when canonical `target` equals `root` or lies strictly inside it. */
export function containsCanonicalPath(root, target) {
  const rel = relative(fold(root), fold(target));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/** Resolve symlinks/junctions even for not-yet-created files by resolving the nearest existing ancestor. */
export async function canonicalDestination(targetPath) {
  let current = resolve(targetPath);
  const suffix = [];
  for (;;) {
    try {
      return resolve(await realpath(current), ...suffix);
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes(error?.code) || dirname(current) === current) throw error;
      suffix.unshift(basename(current));
      current = dirname(current);
    }
  }
}

/** Normalize tool path conventions (`@`, `~`, `file://`, Git Bash drive paths on Windows) relative to `cwd`. */
export function expandToolPath(input, cwd) {
  if (typeof input !== 'string') throw new Error('Invalid file-tool path');
  let value = input.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, ' ').trim();
  if (value.startsWith('@')) value = value.slice(1);
  if (!value || value.length > 4096 || value.includes('\0')) throw new Error('Invalid file-tool path');
  if (process.platform === 'win32' && value.startsWith('/') && !value.startsWith('//') && !value.includes('\\')) {
    const drive = /^\/(?:mnt\/|cygdrive\/)?([a-z])(?:\/(.*))?$/i.exec(value);
    if (drive) value = `${drive[1].toUpperCase()}:\\${(drive[2] || '').replaceAll('/', '\\')}`;
  }
  const home = homedir();
  if (value === '~') value = home;
  else if (value.startsWith('~/') || (process.platform === 'win32' && value.startsWith('~\\')))
    value = join(home, value.slice(2));
  if (value.startsWith('file://')) value = fileURLToPath(value);
  return resolve(cwd, value);
}

/** Environment-derived protected credential paths (Windows APPDATA, custom CLI config dirs, and explicit secret roots). */
export function envProtectedReadPaths(extraRoots = [], env = process.env) {
  const paths = extraRoots.filter((item) => typeof item === 'string' && isAbsolute(item));
  if (env.APPDATA && isAbsolute(env.APPDATA)) paths.push(join(env.APPDATA, 'GitHub CLI'));
  if (env.CLAUDE_CONFIG_DIR && isAbsolute(env.CLAUDE_CONFIG_DIR))
    paths.push(join(env.CLAUDE_CONFIG_DIR, '.credentials.json'));
  if (env.CODEX_HOME && isAbsolute(env.CODEX_HOME)) paths.push(join(env.CODEX_HOME, 'auth.json'));
  return paths;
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

/** Reject search/glob patterns that try to escape via absolute roots, home expansion, or `..` segments. */
export function isSafeSearchPattern(value) {
  if (value === undefined || value === null || value === '') return true;
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return true;
  if (trimmed.includes('\0')) return false;
  if (trimmed.startsWith('/') || trimmed.startsWith('\\') || trimmed.startsWith('~') || /^[A-Za-z]:/.test(trimmed))
    return false;
  return !/(?:^|[\\/])\.\.(?:$|[\\/])/.test(trimmed);
}

/** Synchronous nearest-ancestor canonicalization for synchronous event handlers. */
export function canonicalDestinationSync(targetPath) {
  let current = resolve(targetPath);
  const suffix = [];
  for (;;) {
    try {
      return resolve(realpathSync(current), ...suffix);
    } catch (error) {
      if (!['ENOENT', 'ENOTDIR'].includes(error?.code) || dirname(current) === current) throw error;
      suffix.unshift(basename(current));
      current = dirname(current);
    }
  }
}

/** True when canonical `destination` touches a protected credential/config path (resolving links on both sides). */
export async function isProtectedPath(destination, mode = 'read', extraRoots = [], env = process.env) {
  const canonicalTarget = await canonicalDestination(destination).catch(() => resolve(destination));
  for (const root of protectedPaths(mode, extraRoots, env)) {
    const canonicalRoot = await canonicalDestination(root).catch(() => resolve(root));
    if (containsCanonicalPath(canonicalRoot, canonicalTarget)) return true;
  }
  return false;
}

/** Synchronous version of `isProtectedPath` for stream/event parsers that must preserve ordering. */
export function isProtectedPathSync(destination, mode = 'read', extraRoots = [], env = process.env) {
  let canonicalTarget;
  try {
    canonicalTarget = canonicalDestinationSync(destination);
  } catch {
    canonicalTarget = resolve(destination);
  }
  for (const root of protectedPaths(mode, extraRoots, env)) {
    let canonicalRoot;
    try {
      canonicalRoot = canonicalDestinationSync(root);
    } catch {
      canonicalRoot = resolve(root);
    }
    if (containsCanonicalPath(canonicalRoot, canonicalTarget)) return true;
  }
  return false;
}

/**
 * True when `rawPath` resolves (following symlinks/junctions) inside `cwd` or one of `extraRoots`
 * and does not touch any protected credential path. Always fails closed on errors or missing paths.
 */
export async function isPathWithinAllowedRoots(rawPath, cwd, extraRoots = [], protectedExtraRoots = []) {
  try {
    if (typeof rawPath !== 'string' || !rawPath.trim() || typeof cwd !== 'string' || !isAbsolute(cwd)) return false;
    const destination = await canonicalDestination(expandToolPath(rawPath, cwd));
    if (await isProtectedPath(destination, 'read', protectedExtraRoots)) return false;
    for (const candidate of [cwd, ...extraRoots]) {
      if (typeof candidate !== 'string' || !isAbsolute(candidate)) continue;
      const root = await realpath(candidate).catch(() => undefined);
      if (root && containsCanonicalPath(root, destination)) return true;
    }
    return false;
  } catch {
    return false;
  }
}
