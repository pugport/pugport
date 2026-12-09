import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { gzipSync } from 'node:zlib';
import {
  OPTIONAL_RUNTIMES,
  RUNTIME_TARGETS,
  runtimePin,
  runtimePinTable,
  runtimeTargetName,
  tarEntries,
} from '../scripts/optional-runtimes.mjs';
import {
  buildRuntimeArchive,
  RuntimePublishError,
  runtimeFiles,
  runtimeUploadMetadata,
  stalePins,
  uploadRuntimeArchives,
  verifyRuntimeArchive,
  wranglerObjectExists,
  type RuntimeArchive,
} from '../scripts/runtime-archives.mjs';
import { runtimeUploadEntry, wranglerPutArgs } from '../scripts/release-mac.mjs';
// @ts-expect-error Release tooling is JavaScript outside the application TypeScript project.
import { uploadRelease } from '../scripts/release-win.mjs';
import { removeTreeOptions } from './helpers/temp-dir.ts';

const root = join(import.meta.dirname, '..');
const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));

test('every runtime is pinned for every published target, at the versions package-lock.json installs', () => {
  const table = runtimePinTable();
  for (const runtime of OPTIONAL_RUNTIMES) {
    for (const name of RUNTIME_TARGETS) {
      const target = { platform: name.split('-')[0]!, arch: name.split('-')[1]! };
      const pin = runtimePin(runtime.id, target);
      assert.ok(pin, `${runtime.id} ${name}`);
      assert.match(pin.sha256, /^[0-9a-f]{64}$/);
      assert.ok(pin.bytes > pin.downloadBytes && pin.downloadBytes > 0, `${runtime.id} ${name}`);
      for (const packageName of runtime.packages(target))
        assert.equal(
          table[runtime.id]!.packages[packageName],
          lock.packages[`node_modules/${packageName}`]?.version,
          `${runtime.id} ${packageName}: run npm run runtimes:pin after a dependency update`,
        );
    }
  }
});

// The pins are a pure function of the packages, so each CI platform recomputes its own: Apple Silicon on the macOS
// runner, Windows x64 on the Windows runner.
const host = runtimeTargetName({ platform: process.platform, arch: process.arch });
test(
  'this platform’s pins match the installed packages',
  { skip: !RUNTIME_TARGETS.includes(host) && `no runtimes are published for ${host}` },
  () => {
    assert.deepEqual(stalePins(root, { platform: process.platform, arch: process.arch }), []);
  },
);

test('stale pins are reported by runtime with what to do', () => {
  const target = {
    platform: process.platform === 'win32' ? 'win32' : 'darwin',
    arch: process.platform === 'win32' ? 'x64' : 'arm64',
  };
  const table = structuredClone(runtimePinTable());
  table.opencv!.packages['@techstark/opencv-js'] = '0.0.1';
  const name = runtimeTargetName(target);
  table['sherpa-onnx']!.targets[name] = { ...table['sherpa-onnx']!.targets[name]!, sha256: '0'.repeat(64) };
  const stale = stalePins(root, target, table);
  assert.ok(stale.includes('opencv: pinned versions differ from package-lock.json'), stale.join('\n'));
  assert.ok(
    stale.some((line) => line.startsWith('sherpa-onnx: ')),
    stale.join('\n'),
  );
});

function fixture(t: TestContext) {
  const base = mkdtempSync(join(tmpdir(), 'pugport-runtime-archive-'));
  t.after(() => rmSync(base, removeTreeOptions));
  const put = (path: string, text = path) => {
    mkdirSync(dirname(join(base, path)), { recursive: true });
    writeFileSync(join(base, path), text);
  };
  const record = (name: string, extra: Record<string, unknown> = {}) => ({
    name,
    version: '1.0.0',
    path: `node_modules/${name}`,
    declaredLicense: 'MIT',
    licenseFiles: [],
    supplementalLicenseFiles: [],
    ...extra,
  });
  put(
    'docs/DEPENDENCY-LICENSES.json',
    JSON.stringify({
      packages: [
        record('onnxruntime-node', { supplementalLicenseFiles: ['licenses/onnxruntime-MIT.txt'] }),
        record('onnxruntime-common', { supplementalLicenseFiles: ['licenses/onnxruntime-MIT.txt'] }),
      ],
    }),
  );
  put('licenses/onnxruntime-MIT.txt', 'MIT License, Copyright (c) Microsoft Corporation');
  for (const text of [
    'licenses/directml-1.15.4/LICENSE.txt',
    'licenses/directml-1.15.4/ThirdPartyNotices.txt',
    'licenses/dxc-1.8.2502/LICENSE.TXT',
    'licenses/dxc-1.8.2502/ThirdPartyNotices.txt',
  ])
    put(text);
  for (const name of ['onnxruntime-node', 'onnxruntime-common'])
    put(`packages/${name}/package.json`, JSON.stringify({ name, version: '1.0.0', license: 'MIT' }));
  for (const path of [
    'dist/index.js',
    'dist/index.js.map',
    'dist/index.d.ts',
    'README.md',
    'lib/index.ts',
    'bin/napi-v6/darwin/arm64/onnxruntime_binding.node',
    'bin/napi-v6/darwin/arm64/libonnxruntime.1.dylib',
    'bin/napi-v6/darwin/arm64/libonnxruntime.1.31.1.dylib',
    'bin/napi-v6/win32/x64/onnxruntime_binding.node',
    'bin/napi-v6/win32/x64/DirectML.dll',
    'bin/napi-v6/win32/x64/dxcompiler.dll',
    'script/install.js',
    'script/install-utils.js',
    'bin/napi-v6/linux/x64/libonnxruntime.so.1',
  ])
    put(`packages/onnxruntime-node/${path}`);
  put('packages/onnxruntime-common/dist/cjs/index.js');
  return { base, put, directory: (name: string) => join(base, 'packages', name) };
}

test('a runtime archive holds what a bundling package would ship, the licence texts and a notice', (t) => {
  const f = fixture(t);
  const paths = (platform: string, arch: string) =>
    runtimeFiles(f.base, 'onnxruntime', { platform, arch }, f.directory)
      .map((file) => file.path)
      .sort();
  assert.deepEqual(paths('darwin', 'arm64'), [
    'NOTICE.txt',
    'licenses/onnxruntime-MIT.txt',
    'node_modules/onnxruntime-common/dist/cjs/index.js',
    'node_modules/onnxruntime-common/package.json',
    'node_modules/onnxruntime-node/bin/napi-v6/darwin/arm64/libonnxruntime.1.dylib',
    'node_modules/onnxruntime-node/bin/napi-v6/darwin/arm64/onnxruntime_binding.node',
    'node_modules/onnxruntime-node/dist/index.js',
    'node_modules/onnxruntime-node/package.json',
  ]);
  assert.deepEqual(
    paths('win32', 'x64').filter((path) => path.includes('/bin/') || path.startsWith('licenses/')),
    [
      'licenses/directml-1.15.4/LICENSE.txt',
      'licenses/directml-1.15.4/ThirdPartyNotices.txt',
      'licenses/dxc-1.8.2502/LICENSE.TXT',
      'licenses/dxc-1.8.2502/ThirdPartyNotices.txt',
      'licenses/onnxruntime-MIT.txt',
      'node_modules/onnxruntime-node/bin/napi-v6/win32/x64/DirectML.dll',
      'node_modules/onnxruntime-node/bin/napi-v6/win32/x64/dxcompiler.dll',
      'node_modules/onnxruntime-node/bin/napi-v6/win32/x64/onnxruntime_binding.node',
    ],
  );
  assert.ok(!paths('win32', 'x64').some((path) => path.includes('/script/')), 'install scripts stay out');
  const notice = runtimeFiles(f.base, 'onnxruntime', { platform: 'win32', arch: 'x64' }, f.directory)
    .find((file) => file.path === 'NOTICE.txt')!
    .bytes.toString();
  assert.match(notice, /ONNX Runtime runtime for PugPort \(win32-x64\)/);
  assert.match(notice, /- onnxruntime-node 1\.0\.0, MIT; licence text: licenses\/onnxruntime-MIT\.txt/);
  assert.match(notice, /https:\/\/download\.pugport\.com/);
  assert.match(
    notice,
    /- DirectML\.dll: Microsoft DirectML 1\.15\.4 .*texts: licenses\/directml-1\.15\.4\/LICENSE\.txt/,
  );
  assert.match(
    notice,
    /- dxcompiler\.dll: DirectX Shader Compiler 1\.8\.2502 .*NCSA.*licenses\/dxc-1\.8\.2502\/LICENSE\.TXT/,
  );
  const mac = runtimeFiles(f.base, 'onnxruntime', { platform: 'darwin', arch: 'arm64' }, f.directory);
  assert.doesNotMatch(mac.find((file) => file.path === 'NOTICE.txt')!.bytes.toString(), /DirectML/);

  const built = buildRuntimeArchive(f.base, 'onnxruntime', { platform: 'darwin', arch: 'arm64' }, f.directory);
  assert.deepEqual(
    buildRuntimeArchive(f.base, 'onnxruntime', { platform: 'darwin', arch: 'arm64' }, f.directory).sha256,
    built.sha256,
    'the same packages always make the same archive',
  );
  const binding = tarEntries(built.tar).find((entry) => entry.path.endsWith('.node'));
  assert.equal(binding?.mode, 0o755);
  const pin = { id: 'onnxruntime', sha256: built.sha256, bytes: built.bytes } as never;
  assert.equal(verifyRuntimeArchive(built.gzip(), pin).length, built.bytes);
  f.put('packages/onnxruntime-node/dist/index.js', 'changed');
  const changed = buildRuntimeArchive(f.base, 'onnxruntime', { platform: 'darwin', arch: 'arm64' }, f.directory);
  assert.notEqual(changed.sha256, built.sha256);
  assert.throws(() => verifyRuntimeArchive(changed.gzip(), pin), /does not match its pin/);
  assert.throws(() => verifyRuntimeArchive(Buffer.from('not gzip'), pin), /does not unpack/);

  // A library listed with its own terms must be in the archive: a package update that renames it stops the build.
  rmSync(join(f.directory('onnxruntime-node'), 'bin/napi-v6/win32/x64/dxcompiler.dll'));
  assert.throws(
    () => runtimeFiles(f.base, 'onnxruntime', { platform: 'win32', arch: 'x64' }, f.directory),
    /dxcompiler\.dll is listed with its licence but not in the archive/,
  );

  // A package with neither its own licence file nor one PugPort keeps cannot be published.
  f.put(
    'docs/DEPENDENCY-LICENSES.json',
    JSON.stringify({
      packages: [
        {
          name: 'onnxruntime-node',
          version: '1.0.0',
          path: 'node_modules/onnxruntime-node',
          supplementalLicenseFiles: [],
        },
        {
          name: 'onnxruntime-common',
          version: '1.0.0',
          path: 'node_modules/onnxruntime-common',
          supplementalLicenseFiles: [],
        },
      ],
    }),
  );
  assert.throws(
    () => runtimeFiles(f.base, 'onnxruntime', { platform: 'darwin', arch: 'arm64' }, f.directory),
    /No licence text for onnxruntime-node@1\.0\.0/,
  );
});

function archives(t: TestContext) {
  const f = fixture(t);
  const built = buildRuntimeArchive(f.base, 'onnxruntime', { platform: 'darwin', arch: 'arm64' }, f.directory);
  const file = join(f.base, 'onnxruntime.tar.gz');
  writeFileSync(file, built.gzip());
  const archive: RuntimeArchive = {
    pin: {
      id: 'onnxruntime',
      target: 'darwin-arm64',
      version: '1.0.0',
      packages: {},
      sha256: built.sha256,
      bytes: built.bytes,
      downloadBytes: 1,
    },
    file,
    key: `runtimes/onnxruntime/1.0.0/${built.sha256}.tar.gz`,
    url: `https://download.pugport.com/runtimes/onnxruntime/1.0.0/${built.sha256}.tar.gz`,
    size: 1,
  };
  return { archive, bytes: readFileSync(file) };
}

/**
 * A bucket behind an edge that caches a 404 for `ttl` reads of the same URL, as download.pugport.com does for about
 * five minutes. A query string is part of the URL, so it has its own cache entry.
 */
function edge(ttl = 3) {
  const bucket = new Map<string, Buffer>();
  const negative = new Map<string, number>();
  const reads: string[] = [];
  return {
    bucket,
    reads,
    download: async (url: string) => {
      reads.push(url);
      const left = negative.get(url);
      if (left) {
        negative.set(url, left - 1);
        return undefined;
      }
      const bytes = bucket.get(new URL(url).pathname.slice(1));
      if (!bytes) negative.set(url, ttl);
      return bytes;
    },
    exists: async (archive: RuntimeArchive) => bucket.has(archive.key),
    put: async (archive: RuntimeArchive) => {
      bucket.set(archive.key, readFileSync(archive.file));
    },
  };
}
const clock = () => {
  let time = 0;
  return { now: () => time, wait: async (ms: number) => void (time += ms) };
};

test('the first publish of a runtime survives a 404 the edge cached before the upload', async (t) => {
  const { archive } = archives(t);
  const host = edge();
  // Someone (or an earlier tool) asked for the URL before it existed: the edge now answers 404 for a while.
  assert.equal(await host.download(archive.url), undefined);
  const before = host.reads.length;
  const time = clock();
  await uploadRuntimeArchives({ archives: [archive], ...host, ...time, log: () => {} });
  assert.ok(host.bucket.has(archive.key));
  const after = host.reads.slice(before);
  assert.match(after[0]!, /\?published=[0-9a-f-]{36}$/, 'the first read-back uses a URL nobody asked for');
  assert.ok(after.slice(1).every((url) => url === archive.url));
  assert.ok(after.length > 2, 'the plain URL is retried until its cached 404 runs out');
  assert.ok(time.now() > 0);
});

test('publishing asks the bucket whether a runtime exists and never replaces one', async (t) => {
  const { archive } = archives(t);
  const host = edge();
  const puts: string[] = [];
  const put = async (item: RuntimeArchive) => {
    puts.push(item.key);
    await host.put(item);
  };
  await uploadRuntimeArchives({ archives: [archive], ...host, put, ...clock(), log: () => {} });
  await uploadRuntimeArchives({ archives: [archive], ...host, put, ...clock(), log: () => {} });
  assert.deepEqual(puts, [archive.key], 'an archive already in the bucket is only checked');
  host.bucket.set(archive.key, gzipSync(Buffer.from('something else')));
  await assert.rejects(
    uploadRuntimeArchives({ archives: [archive], ...host, put, ...clock(), log: () => {} }),
    (error: unknown) =>
      error instanceof RuntimePublishError &&
      /does not match its pin/.test(error.message) &&
      /When a published runtime fails its check/.test(error.message),
  );
  assert.deepEqual(puts, [archive.key]);
  await assert.rejects(
    uploadRuntimeArchives({
      archives: [archive],
      exists: async () => false,
      put: async () => {},
      download: async () => undefined,
      ...clock(),
      readBackMs: 60_000,
      log: () => {},
    }),
    (error: unknown) =>
      error instanceof RuntimePublishError && /still answers 404 60 s after the upload/.test(error.message),
  );
});

test('Wrangler tells whether the bucket holds a key, and an unclear answer stops the release', async () => {
  const calls: string[][] = [];
  const run = (status: number, output: string) => async (command: string, args: string[]) => {
    calls.push([command, ...args]);
    return { status, output };
  };
  const wrangler = ['npx', '-y', 'wrangler@4.162.0'];
  assert.equal(await wranglerObjectExists('pugport-downloads', 'runtimes/x.tar.gz', run(0, ''), wrangler), true);
  assert.deepEqual(calls[0]!.slice(0, 9), [
    'npx',
    '-y',
    'wrangler@4.162.0',
    'r2',
    'object',
    'get',
    'pugport-downloads/runtimes/x.tar.gz',
    '--remote',
    '--file',
  ]);
  assert.equal(
    await wranglerObjectExists('b', 'k', run(1, '✘ [ERROR] The specified key does not exist.'), wrangler),
    false,
  );
  await assert.rejects(
    wranglerObjectExists('b', 'k', run(1, 'Authentication error [code: 10000]'), wrangler),
    /could not tell/,
  );
});

test('a Mac release uploads runtimes with Wrangler as immutable gzip objects', (t) => {
  const { archive } = archives(t);
  const args = wranglerPutArgs(runtimeUploadEntry(archive));
  assert.ok(args.includes(`pugport-downloads/${archive.key}`));
  assert.equal(args[args.indexOf('--content-type') + 1], 'application/gzip');
  assert.equal(args[args.indexOf('--cache-control') + 1], 'public, max-age=31536000, immutable');
  assert.equal(args[args.indexOf('--file') + 1], archive.file);
});

test('a Windows release uploads runtimes after the version check and before the installer', async (t) => {
  const { archive } = archives(t);
  const calls: unknown[][] = [];
  const hosted = new Map<string, Buffer>();
  const client = {
    read: async (...args: unknown[]) => {
      calls.push(['read', ...args]);
      return 'version: 1.2.2';
    },
    upload: async (...args: unknown[]) => {
      calls.push(['upload', ...args]);
      if (String(args[1]).startsWith('runtimes/'))
        hosted.set(`https://download.pugport.com/${args[1]}`, readFileSync(String(args[2])));
    },
    copy: async (...args: unknown[]) => calls.push(['copy', ...args]),
    head: async (...args: unknown[]) => {
      calls.push(['head', ...args]);
      return hosted.has(`https://download.pugport.com/${args[1]}`);
    },
  };
  const files = [
    { name: 'PugPort-Setup-1.2.3.exe', path: 'fake/installer' },
    { name: 'PugPort-Setup-1.2.3.exe.blockmap', path: 'fake/blockmap' },
    { name: 'latest.yml', path: 'fake/manifest' },
  ];
  await uploadRelease({
    client,
    bucket: 'fake',
    version: '1.2.3',
    files,
    runtimes: [archive],
    download: async (url: string) => hosted.get(url.split('?')[0]!),
  });
  assert.deepEqual(calls.slice(0, 4), [
    ['read', 'fake', 'windows/latest.yml'],
    ['head', 'fake', archive.key],
    [
      'upload',
      'fake',
      archive.key,
      archive.file,
      runtimeUploadMetadata.contentType,
      runtimeUploadMetadata.cacheControl,
    ],
    ['upload', 'fake', 'windows/PugPort-Setup-1.2.3.exe', 'fake/installer', 'application/octet-stream'],
  ]);
  assert.deepEqual(calls.at(-1)?.slice(0, 3), ['upload', 'fake', 'windows/latest.yml']);
});
