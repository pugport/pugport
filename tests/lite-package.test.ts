import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, realpathSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, isAbsolute, sep } from 'node:path';
import { removeTreeOptions } from './helpers/temp-dir.ts';

const { verifyLitePackage } = await import(new URL('../scripts/verify-lite-package.mjs', import.meta.url).href);

function fixture(t: TestContext, platform = 'win32') {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'pugport-lite-package-')));
  t.after(() => {
    const rel = relative(realpathSync.native(tmpdir()), root);
    assert.ok(rel && !isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${sep}`));
    rmSync(root, removeTreeOptions);
  });
  const put = (path: string, text = 'fixture') => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  const resources = platform === 'darwin' ? 'PugPort.app/Contents/Resources' : 'resources';
  for (const path of [
    ...(platform === 'darwin'
      ? ['PugPort.app/Contents/MacOS/PugPort', 'PugPort.app/Contents/Info.plist']
      : ['PugPort.exe', 'locales/en-US.pak', 'locales/zh-CN.pak', 'locales/zh-TW.pak', 'locales/fr.pak']),
    `${resources}/app/dist/electron/main.cjs`,
    `${resources}/app/package-lock.json`,
    `${resources}/app/LICENSE`,
  ])
    put(path);
  put(`${resources}/app/package.json`, JSON.stringify({ productName: 'PugPort', version: '0.0.30' }));
  return { root, put };
}

test('lightweight package inventory contains the shipped version and files', (t) => {
  const f = fixture(t);
  f.put('resources/app/node_modules/example/fixtures/.env');
  const inventory = verifyLitePackage(f.root);
  assert.equal(inventory.version, '0.0.30');
  assert.equal(inventory.optionalModelsIncluded, false);
  assert.equal(inventory.fileCount, 10);
  assert.ok(inventory.totalBytes > 0);
});

test('a Windows package keeps Chromium strings only in the interface languages', (t) => {
  const f = fixture(t);
  f.put('locales/es.pak');
  assert.throws(
    () => verifyLitePackage(f.root),
    /Chromium strings outside the interface's languages: locales\/es\.pak/,
  );
  const g = fixture(t);
  rmSync(join(g.root, 'locales', 'zh-TW.pak'));
  assert.throws(() => verifyLitePackage(g.root), /Package file missing: locales\/zh-TW\.pak/);
});

for (const [platform, target] of [
  ['win32', { platform: 'win32', arch: 'x64' }],
  ['darwin', { platform: 'darwin', arch: 'arm64' }],
] as const)
  test(`a ${platform} package must not carry a runtime the app downloads on first use`, (t) => {
    const f = fixture(t, platform);
    const app = platform === 'darwin' ? 'PugPort.app/Contents/Resources/app' : 'resources/app';
    for (const path of [
      'node_modules/onnxruntime-node/package.json',
      'node_modules/sherpa-onnx-node/sherpa-onnx.js',
      'node_modules/@techstark/opencv-js/dist/opencv.js',
    ]) {
      const g = fixture(t, platform);
      g.put(`${app}/${path}`);
      // Without a target (an offline package's own check) the runtime may stay.
      assert.equal(verifyLitePackage(g.root).platform, platform);
      assert.throws(() => verifyLitePackage(g.root, { target }), /Runtime the app downloads on first use/);
    }
    assert.equal(verifyLitePackage(f.root, { target }).platform, platform);
  });

test('Mac lightweight verification accepts the standalone app and rejects optional models inside Resources', (t) => {
  const f = fixture(t, 'darwin');
  assert.equal(verifyLitePackage(join(f.root, 'PugPort.app')).platform, 'darwin');
  assert.equal(verifyLitePackage(f.root).platform, 'darwin');
  f.put('PugPort.app/Contents/Resources/memory-search/model.onnx');
  assert.throws(() => verifyLitePackage(f.root), /Optional component/);
});

test(
  'Mac frameworks can use internal relative links but cannot escape the standalone app',
  { skip: process.platform === 'win32' },
  (t) => {
    const f = fixture(t, 'darwin');
    const bundle = join(f.root, 'PugPort.app');
    const framework = 'PugPort.app/Contents/Frameworks/Fixture.framework';
    f.put(`${framework}/Versions/A/Fixture`);
    symlinkSync('A', join(f.root, framework, 'Versions', 'Current'));
    symlinkSync('Versions/Current/Fixture', join(f.root, framework, 'Fixture'));
    assert.equal(verifyLitePackage(bundle).files.filter((file: { link?: string }) => file.link).length, 2);
    f.put('external-file');
    symlinkSync('../external-file', join(bundle, 'escaped'));
    assert.throws(() => verifyLitePackage(bundle), /escapes distribution/);
    assert.throws(() => verifyLitePackage(f.root), /escapes distribution/);
  },
);

for (const path of [
  'resources/voice/sense-voice/model.int8.onnx',
  'resources/app/.tmp-account.log',
  'resources/app/docs/private.log',
  'resources/app/node_modules/onnxruntime-node/bin/napi-v6/linux/x64/lib.so',
  'resources/app/node_modules/.vite/deps/dev.js',
  'resources/app/node_modules/example/node_modules/.cache/file.json',
]) {
  test(`lightweight package rejects ${path}`, (t) => {
    const f = fixture(t);
    f.put(path);
    assert.throws(
      () => verifyLitePackage(f.root),
      /Optional component|Unexpected application file|Local data|Other-platform|Development cache/,
    );
  });
}
