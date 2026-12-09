// The large native runtimes a few features need (image search, OCR, memory search, speech, screenshot matching).
// Release packages leave them out; the app downloads each one from PugPort's own download host the first time a
// feature needs it and checks it against the SHA-256 pinned below (optional-runtime-pins.json) before loading it.
// Shared by the backend (src/server/optional-runtimes.ts), packaging and the release step
// (scripts/runtime-archives.mjs).
import { createHash } from 'node:crypto';
import pins from './optional-runtime-pins.json' with { type: 'json' };

export const RUNTIME_DOWNLOAD_ROOT = 'https://download.pugport.com';
/** The targets PugPort publishes runtimes for; any other package target keeps them inside the app. */
export const RUNTIME_TARGETS = ['darwin-arm64', 'win32-x64'];

/** sherpa-onnx names its Windows packages win-*, not win32-*. */
const sherpaPlatform = (target) =>
  `sherpa-onnx-${target.platform === 'win32' ? 'win' : target.platform}-${target.arch}`;

export const OPTIONAL_RUNTIMES = [
  {
    id: 'onnxruntime',
    name: 'ONNX Runtime',
    entry: 'onnxruntime-node',
    packages: () => ['onnxruntime-node', 'onnxruntime-common'],
  },
  {
    id: 'sherpa-onnx',
    name: 'sherpa-onnx',
    entry: 'sherpa-onnx-node',
    packages: (target) => ['sherpa-onnx-node', sherpaPlatform(target)],
  },
  { id: 'opencv', name: 'OpenCV', entry: '@techstark/opencv-js', packages: () => ['@techstark/opencv-js'] },
];

export const runtimeTargetName = (target) => `${target.platform}-${target.arch}`;

export function runtimeDefinition(id) {
  const runtime = OPTIONAL_RUNTIMES.find((item) => item.id === id);
  if (!runtime) throw new Error(`Unknown runtime: ${id}`);
  return runtime;
}

/** Every package any runtime can hold, on any platform (sherpa-onnx's platform packages included). */
export const RUNTIME_PACKAGE =
  /^node_modules\/(?:onnxruntime-node|onnxruntime-common|sherpa-onnx-[^/]+|@techstark\/opencv-js)(?:\/|$)/;

/** The pin for one runtime on one target, or undefined when PugPort publishes none (the app then bundles it). */
export function runtimePin(id, target, table = pins) {
  const entry = table[id];
  const pin = entry?.targets?.[runtimeTargetName(target)];
  if (!pin) return undefined;
  const runtime = runtimeDefinition(id);
  return {
    id,
    target: runtimeTargetName(target),
    version: entry.packages[runtime.entry],
    packages: entry.packages,
    ...pin,
  };
}

export const runtimePinTable = () => pins;

/** Content-addressed: an archive never changes once published, so every app version keeps finding its own. */
export const runtimeObjectKey = (pin) => `runtimes/${pin.id}/${pin.version}/${pin.sha256}.tar.gz`;
export const runtimeUrl = (pin, root = RUNTIME_DOWNLOAD_ROOT) => `${root.replace(/\/+$/, '')}/${runtimeObjectKey(pin)}`;
/** The folder a verified runtime is unpacked into, under <runtime root>/engines/<id>/. */
export const runtimeFolderName = (pin) => `${pin.version}-${pin.target}-${pin.sha256.slice(0, 16)}`;

/** Native code keeps its executable bit; the archive records nothing else about the machine that made it. */
export const runtimeFileMode = (path) => (/\.(?:node|dylib|so(?:\.\d+)*|dll|exe)$/i.test(path) ? 0o755 : 0o644);

/** Relative, forward-slash, no `.`/`..` parts and no control characters. */
export function checkRuntimePath(path) {
  if (
    typeof path !== 'string' ||
    !path ||
    path.length > 255 ||
    path.startsWith('/') ||
    path.includes('\\') ||
    /^[a-z]:/i.test(path) ||
    /[\x00-\x1f\x7f]/.test(path) ||
    path.split('/').some((part) => !part || part === '.' || part === '..')
  )
    throw new Error(`Unsafe path in runtime archive: ${JSON.stringify(path)}`);
  return path;
}

const octal = (block, offset, length, value) =>
  block.write(`${value.toString(8).padStart(length - 1, '0')}\0`, offset, length, 'ascii');

/** A ustar header: no owner, no time, a fixed mode, so the same files always make the same bytes. */
function tarHeader(path, size) {
  const block = Buffer.alloc(512);
  let name = path;
  let prefix = '';
  if (Buffer.byteLength(path) > 100) {
    const split = [...path.matchAll(/\//g)]
      .map((match) => match.index)
      .find((index) => Buffer.byteLength(path.slice(index + 1)) <= 100);
    if (split === undefined || Buffer.byteLength(path.slice(0, split)) > 155)
      throw new Error(`Path too long for a runtime archive: ${path}`);
    prefix = path.slice(0, split);
    name = path.slice(split + 1);
  }
  block.write(name, 0, 100, 'utf8');
  octal(block, 100, 8, runtimeFileMode(path));
  octal(block, 108, 8, 0);
  octal(block, 116, 8, 0);
  octal(block, 124, 12, size);
  octal(block, 136, 12, 0);
  block.fill(' ', 148, 156);
  block.write('0', 156, 1, 'ascii');
  block.write('ustar\0', 257, 6, 'ascii');
  block.write('00', 263, 2, 'ascii');
  block.write(prefix, 345, 155, 'utf8');
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return block;
}

/** Regular files only, sorted by path: `files` is [{ path, bytes }]. */
export function tarArchive(files) {
  const sorted = [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const parts = [];
  for (let index = 0; index < sorted.length; index++) {
    const { path, bytes } = sorted[index];
    checkRuntimePath(path);
    if (index && sorted[index - 1].path === path) throw new Error(`Duplicate path in runtime archive: ${path}`);
    parts.push(tarHeader(path, bytes.length), bytes);
    if (bytes.length % 512) parts.push(Buffer.alloc(512 - (bytes.length % 512)));
  }
  parts.push(Buffer.alloc(1024));
  return Buffer.concat(parts);
}

const field = (block, offset, length) => {
  const raw = block.subarray(offset, offset + length);
  const end = raw.indexOf(0);
  return raw.subarray(0, end < 0 ? length : end).toString('utf8');
};

/** Reads only what tarArchive writes: regular files with checked headers and safe paths. */
export function tarEntries(archive) {
  const entries = [];
  const seen = new Set();
  let offset = 0;
  while (offset + 512 <= archive.length) {
    const block = archive.subarray(offset, offset + 512);
    if (block.every((byte) => byte === 0)) return entries;
    let sum = 0;
    for (let index = 0; index < 512; index++) sum += index >= 148 && index < 156 ? 32 : block[index];
    if (Number.parseInt(field(block, 148, 8).trim(), 8) !== sum) throw new Error('Runtime archive header is damaged.');
    if (field(block, 257, 6) !== 'ustar') throw new Error('Runtime archive is not a ustar archive.');
    const type = String.fromCharCode(block[156]);
    if (type !== '0' && type !== '\0') throw new Error('Runtime archives hold regular files only.');
    const prefix = field(block, 345, 155);
    const path = checkRuntimePath(prefix ? `${prefix}/${field(block, 0, 100)}` : field(block, 0, 100));
    if (seen.has(path)) throw new Error(`Duplicate path in runtime archive: ${path}`);
    seen.add(path);
    const size = Number.parseInt(field(block, 124, 12).trim() || '0', 8);
    if (!Number.isSafeInteger(size) || size < 0 || offset + 512 + size > archive.length)
      throw new Error('Runtime archive is truncated.');
    entries.push({ path, mode: runtimeFileMode(path), bytes: archive.subarray(offset + 512, offset + 512 + size) });
    offset += 512 + Math.ceil(size / 512) * 512;
  }
  throw new Error('Runtime archive is truncated.');
}

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
