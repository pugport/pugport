// Builds the optional runtime archives (scripts/optional-runtimes.mjs) and their pins, and publishes them for the
// release scripts. An archive is a plain tar of the runtime's npm packages as the lock file pins them, less the files
// nothing loads, plus the licence texts and a NOTICE.txt; gzip only carries it. The pin is the SHA-256 of the tar,
// so it depends on the packages alone and any machine (or CI) can recompute it; the app checks it after unpacking
// the gzip and before reading a single entry.
//
//   node scripts/runtime-archives.mjs pin            recompute every pin (this platform from node_modules, the other
//                                                    from the npm registry tarballs the lock file pins) and write them
//   node scripts/runtime-archives.mjs check          fail if this platform's pins do not match node_modules
//   node scripts/runtime-archives.mjs build [dir]    write this platform's archives (default release/runtimes)
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gunzipSync, gzipSync } from 'node:zlib';
import {
  OPTIONAL_RUNTIMES,
  RUNTIME_DOWNLOAD_ROOT,
  RUNTIME_TARGETS,
  runtimeDefinition,
  runtimeObjectKey,
  runtimePin,
  runtimePinTable,
  runtimeTargetName,
  runtimeUrl,
  sha256,
  tarArchive,
  tarEntries,
} from './optional-runtimes.mjs';
import { LICENSE_TEXT, missingMacLinks, packageIgnore } from './package-policy.mjs';

const defaultRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const PINS_FILE = 'scripts/optional-runtime-pins.json';
export const parseTarget = (name) => {
  const [platform, arch] = name.split('-');
  return { platform, arch };
};

function walk(directory, prefix = '') {
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...walk(join(directory, entry.name), path));
    else if (entry.isFile()) files.push(path);
    else throw new Error(`Runtime packages hold regular files only: ${path}`);
  }
  return files;
}

/**
 * Native libraries a runtime package carries under their own terms rather than the package's. Each must be in the
 * archive it is listed for, and its texts (kept byte for byte in licenses/) travel with it.
 */
export const BUNDLED_LIBRARIES = {
  onnxruntime: (target) =>
    target.platform === 'win32'
      ? [
          {
            path: `node_modules/onnxruntime-node/bin/napi-v6/win32/${target.arch}/DirectML.dll`,
            component: 'Microsoft DirectML 1.15.4 (NuGet Microsoft.AI.DirectML), the DirectML provider',
            license: 'Microsoft Software License Terms for DirectML',
            texts: ['licenses/directml-1.15.4/LICENSE.txt', 'licenses/directml-1.15.4/ThirdPartyNotices.txt'],
          },
          {
            path: `node_modules/onnxruntime-node/bin/napi-v6/win32/${target.arch}/dxcompiler.dll`,
            component: 'DirectX Shader Compiler 1.8.2502 (commit b4711839e)',
            license: 'University of Illinois/NCSA Open Source License (LLVM), with the notices of its own components',
            texts: ['licenses/dxc-1.8.2502/LICENSE.TXT', 'licenses/dxc-1.8.2502/ThirdPartyNotices.txt'],
          },
        ]
      : [],
};

/** The packages' files for one target, the licence texts PugPort keeps for them, and a NOTICE.txt. */
export function runtimeFiles(root, id, target, packageDirectory) {
  const runtime = runtimeDefinition(id);
  const inventory = JSON.parse(readFileSync(join(root, 'docs', 'DEPENDENCY-LICENSES.json'), 'utf8'));
  const files = new Map();
  const notes = [];
  for (const name of runtime.packages(target)) {
    const directory = packageDirectory(name);
    const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
    if (manifest.name !== name) throw new Error(`Expected ${name}, found ${manifest.name} in ${directory}`);
    const record = inventory.packages.find((item) => item.path === `node_modules/${name}`);
    if (!record) throw new Error(`${name} is missing from docs/DEPENDENCY-LICENSES.json`);
    if (record.version !== manifest.version)
      throw new Error(`${name} ${manifest.version} differs from the licence inventory's ${record.version}`);
    const licences = [];
    for (const relative of walk(directory)) {
      const path = `node_modules/${name}/${relative}`;
      // The same rules as a package that bundles it, so a runtime holds exactly what the app would have shipped.
      if (packageIgnore(path, target)) continue;
      files.set(path, readFileSync(join(directory, relative)));
      if (!relative.includes('/') && LICENSE_TEXT.test(relative)) licences.push(path);
    }
    // Packages without their own licence file carry the text PugPort keeps for them (docs/DEPENDENCY-LICENSES.json).
    for (const supplement of record.supplementalLicenseFiles ?? []) {
      files.set(supplement, readFileSync(join(root, supplement)));
      licences.push(supplement);
    }
    if (!licences.length) throw new Error(`No licence text for ${name}@${manifest.version}`);
    notes.push({ name, version: manifest.version, license: record.declaredLicense, licences });
  }
  const libraries = (BUNDLED_LIBRARIES[id]?.(target) ?? []).map((library) => {
    if (!files.has(library.path)) throw new Error(`${library.path} is listed with its licence but not in the archive`);
    for (const text of library.texts) files.set(text, readFileSync(join(root, text)));
    return library;
  });
  files.set('NOTICE.txt', Buffer.from(noticeText(runtime, target, notes, libraries)));
  return [...files].map(([path, bytes]) => ({ path, bytes }));
}

function noticeText(runtime, target, notes, libraries) {
  return [
    `${runtime.name} runtime for PugPort (${runtimeTargetName(target)})`,
    '',
    `PugPort downloads this archive from ${RUNTIME_DOWNLOAD_ROOT} the first time a feature needs it and checks it`,
    'against a SHA-256 pinned in the app. It holds these npm packages as published, less files nothing loads at run',
    "time (source maps, type declarations, documentation, sources, other platforms' binaries):",
    '',
    ...notes.map(
      (note) => `- ${note.name} ${note.version}, ${note.license}; licence text: ${note.licences.join(', ')}`,
    ),
    '',
    ...(libraries.length
      ? [
          'Native libraries inside them that come under their own terms:',
          '',
          ...libraries.map(
            (library) =>
              `- ${library.path.split('/').pop()}: ${library.component}; ${library.license}; texts: ${library.texts.join(', ')}`,
          ),
          '',
        ]
      : []),
    'Each package keeps its own terms; see the licence texts listed above.',
    '',
  ].join('\n');
}

/** The tar and its pin fields; `gzip` makes the bytes that are published. */
export function buildRuntimeArchive(root, id, target, packageDirectory) {
  const tar = tarArchive(runtimeFiles(root, id, target, packageDirectory));
  return { tar, sha256: sha256(tar), bytes: tar.length, gzip: () => gzipSync(tar, { level: 9 }) };
}

/** Throws unless the compressed bytes hold exactly the pinned archive. */
export function verifyRuntimeArchive(compressed, pin) {
  let tar;
  try {
    tar = gunzipSync(compressed, { maxOutputLength: pin.bytes + 1 });
  } catch {
    throw new Error(`${pin.id} archive does not unpack to the pinned ${pin.bytes} bytes`);
  }
  if (tar.length !== pin.bytes || sha256(tar) !== pin.sha256)
    throw new Error(`${pin.id} archive does not match its pin ${pin.sha256}`);
  tarEntries(tar);
  return tar;
}

const lockOf = (root) => JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));

/** This checkout's installed copy of a package, if it is the version the lock file pins. */
function installed(root, lock, name) {
  const directory = join(root, 'node_modules', ...name.split('/'));
  const locked = lock.packages[`node_modules/${name}`];
  if (!locked) throw new Error(`${name} is not in package-lock.json`);
  try {
    const manifest = JSON.parse(readFileSync(join(directory, 'package.json'), 'utf8'));
    return manifest.version === locked.version ? directory : undefined;
  } catch {
    return undefined;
  }
}

/** Downloads the registry tarball the lock file pins, checks its integrity and unpacks it into `scratch`. */
async function registryPackage(lock, name, scratch, fetchImpl = fetch) {
  const locked = lock.packages[`node_modules/${name}`];
  if (!locked?.resolved?.startsWith('https://registry.npmjs.org/') || !locked.integrity?.startsWith('sha512-'))
    throw new Error(`${name} has no registry tarball with a sha512 integrity in package-lock.json`);
  const response = await fetchImpl(locked.resolved);
  if (!response.ok) throw new Error(`${name}: HTTP ${response.status} from the npm registry`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (`sha512-${createHash('sha512').update(bytes).digest('base64')}` !== locked.integrity)
    throw new Error(`${name} tarball does not match its package-lock integrity`);
  const folder = join(scratch, name.replaceAll('/', '__'));
  mkdirSync(folder, { recursive: true });
  const archive = join(folder, 'package.tgz');
  writeFileSync(archive, bytes);
  const tar =
    process.platform === 'win32' ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
  execFileSync(tar, ['-xzf', archive, '-C', folder], { stdio: 'ignore', windowsHide: true });
  return join(folder, 'package');
}

/** Pins for every runtime on every published target, written to scripts/optional-runtime-pins.json. */
export async function pinRuntimes(root = defaultRoot, { fetchImpl = fetch, log = console.log } = {}) {
  const lock = lockOf(root);
  const scratch = mkdtempSync(join(tmpdir(), 'pugport-runtime-pin-'));
  const fetched = new Map();
  try {
    const table = {};
    for (const runtime of OPTIONAL_RUNTIMES) {
      const packages = {};
      const targets = {};
      for (const name of RUNTIME_TARGETS) {
        const target = parseTarget(name);
        const directories = new Map();
        for (const packageName of runtime.packages(target)) {
          packages[packageName] = lock.packages[`node_modules/${packageName}`]?.version;
          let directory = installed(root, lock, packageName) ?? fetched.get(packageName);
          if (!directory) {
            directory = await registryPackage(lock, packageName, scratch, fetchImpl);
            fetched.set(packageName, directory);
          }
          directories.set(packageName, directory);
        }
        const built = buildRuntimeArchive(root, runtime.id, target, (packageName) => directories.get(packageName));
        targets[name] = { sha256: built.sha256, bytes: built.bytes, downloadBytes: built.gzip().length };
        log(`${runtime.id} ${name}: ${built.bytes} bytes, ${targets[name].downloadBytes} compressed, ${built.sha256}`);
      }
      table[runtime.id] = { packages, targets };
    }
    writeFileSync(join(root, PINS_FILE), `${JSON.stringify(table, null, 2)}\n`);
    return table;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** Pinned runtimes for this target whose installed packages no longer make the pinned archive. */
export function stalePins(root, target, table = runtimePinTable()) {
  const lock = lockOf(root);
  const stale = [];
  for (const runtime of OPTIONAL_RUNTIMES) {
    const pin = runtimePin(runtime.id, target, table);
    if (!pin) continue;
    const names = runtime.packages(target);
    if (names.some((name) => pin.packages[name] !== lock.packages[`node_modules/${name}`]?.version)) {
      stale.push(`${runtime.id}: pinned versions differ from package-lock.json`);
      continue;
    }
    const directories = names.map((name) => installed(root, lock, name));
    if (directories.some((directory) => !directory)) {
      stale.push(`${runtime.id}: not installed here at the locked version`);
      continue;
    }
    const built = buildRuntimeArchive(root, runtime.id, target, (name) => directories[names.indexOf(name)]);
    if (built.sha256 !== pin.sha256 || built.bytes !== pin.bytes)
      stale.push(`${runtime.id}: node_modules makes ${built.sha256}, the pin says ${pin.sha256}`);
  }
  return stale;
}

export function checkRuntimePins(root, target) {
  const stale = stalePins(root, target);
  if (stale.length)
    throw new Error(
      `Optional runtime pins are stale for ${runtimeTargetName(target)}:\n  ${stale.join('\n  ')}\n` +
        'Run npm run runtimes:pin and commit scripts/optional-runtime-pins.json.',
    );
}

/**
 * Writes this target's archives into `directory` (release/runtimes by default), each checked against its pin, and
 * on a Mac checks that every native library finds what it links. Returns what the upload step needs.
 */
export function buildRuntimeArchives(root, target, directory = join(root, 'release', 'runtimes')) {
  checkRuntimePins(root, target);
  const lock = lockOf(root);
  mkdirSync(directory, { recursive: true });
  const archives = [];
  for (const runtime of OPTIONAL_RUNTIMES) {
    const pin = runtimePin(runtime.id, target);
    if (!pin) continue;
    const built = buildRuntimeArchive(root, runtime.id, target, (name) => installed(root, lock, name));
    if (target.platform === 'darwin' && process.platform === 'darwin') {
      const scratch = mkdtempSync(join(tmpdir(), 'pugport-runtime-links-'));
      try {
        for (const entry of tarEntries(built.tar)) {
          const file = join(scratch, ...entry.path.split('/'));
          mkdirSync(dirname(file), { recursive: true });
          writeFileSync(file, entry.bytes, { mode: entry.mode });
        }
        const missing = missingMacLinks(scratch);
        if (missing.length) throw new Error(`${runtime.id} archive misses linked libraries:\n${missing.join('\n')}`);
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    }
    const compressed = built.gzip();
    verifyRuntimeArchive(compressed, pin);
    const file = join(directory, `${runtime.id}-${pin.version}-${pin.target}-${pin.sha256.slice(0, 16)}.tar.gz`);
    writeFileSync(file, compressed);
    archives.push({ pin, file, key: runtimeObjectKey(pin), url: runtimeUrl(pin), size: compressed.length });
  }
  return archives;
}

/** A publishing problem whose message names only public URLs and keys, so a release script may show it as is. */
export class RuntimePublishError extends Error {}

const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/**
 * Publishes the archives the bucket does not hold yet, then checks every one through the public domain against its
 * pin. Whether an archive exists comes from the bucket (`exists`), never from the public URL: download.pugport.com
 * caches a 404 at the edge for minutes, so a probe there before the upload would poison the check after it. The check
 * first reads a URL with a query nobody else uses, which never meets a cached answer, then the plain URL clients use;
 * each is retried until `readBackMs` for an object that is still on its way. Archives are content-addressed, so one
 * that exists is never replaced; one that exists and does not match its pin stops the release.
 * `exists(archive)` resolves to a boolean; `put(archive)` uploads one file; `download(url)` resolves to the bytes, or
 * undefined for a 404.
 */
export async function uploadRuntimeArchives({
  archives,
  exists,
  put,
  download,
  log = console.log,
  readBackMs = 10 * 60_000,
  retryMs = 15_000,
  wait = sleep,
  now = Date.now,
}) {
  for (const archive of archives) {
    if (await exists(archive)) log(`Runtime ${archive.key} is already in the bucket; checking the public copy.`);
    else {
      log(`Uploading runtime ${archive.key}`);
      await put(archive);
    }
    const deadline = now() + readBackMs;
    for (const url of [`${archive.url}?published=${randomUUID()}`, archive.url]) {
      for (;;) {
        const bytes = await download(url);
        if (bytes) {
          try {
            verifyRuntimeArchive(bytes, archive.pin);
          } catch (error) {
            throw new RuntimePublishError(
              `${url} does not match its pin (${error.message}). See "When a published runtime fails its check" in docs/OPTIONAL-RUNTIMES.md.`,
            );
          }
          break;
        }
        if (now() >= deadline)
          throw new RuntimePublishError(`${url} still answers 404 ${Math.round(readBackMs / 1000)} s after the upload`);
        log(`Waiting for ${url} to be served…`);
        await wait(retryMs);
      }
    }
  }
}

/**
 * Whether the bucket holds a key, asked through Wrangler (`r2 object get` into a scratch file). `run` resolves to
 * { status, output } and is injected for tests.
 */
export async function wranglerObjectExists(bucket, key, run, wrangler) {
  const scratch = mkdtempSync(join(tmpdir(), 'pugport-runtime-exists-'));
  try {
    const { status, output } = await run(wrangler[0], [
      ...wrangler.slice(1),
      'r2',
      'object',
      'get',
      `${bucket}/${key}`,
      '--remote',
      '--file',
      join(scratch, 'object'),
    ]);
    if (status === 0) return true;
    if (/does not exist|NoSuchKey|\b404\b|not found/i.test(output)) return false;
    throw new Error(`Wrangler could not tell whether ${bucket}/${key} exists (exit ${status})`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/** Where an archive goes and how it is cached: immutable, since its name carries its hash. */
export const runtimeUploadMetadata = {
  contentType: 'application/gzip',
  cacheControl: 'public, max-age=31536000, immutable',
};

/** For the release scripts: the public bytes, or undefined when the host does not have the object. */
export async function downloadPublic(url, fetchImpl = fetch) {
  const response = await fetchImpl(url, { cache: 'no-store' });
  if (response.status === 404 || response.status === 403) return undefined;
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

async function main() {
  const [command, argument] = process.argv.slice(2);
  const target = { platform: process.platform, arch: process.arch };
  if (command === 'pin') await pinRuntimes(defaultRoot);
  else if (command === 'check') {
    checkRuntimePins(defaultRoot, target);
    console.log(`Optional runtime pins match node_modules for ${runtimeTargetName(target)}.`);
  } else if (command === 'build') {
    for (const archive of buildRuntimeArchives(defaultRoot, target, argument ? resolve(argument) : undefined))
      console.log(`${archive.file}: ${archive.size} bytes -> ${archive.key}`);
  } else throw new Error('Usage: node scripts/runtime-archives.mjs pin|check|build [directory]');
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href)
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
