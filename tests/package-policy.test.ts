import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  copyLocalComponents,
  localComponentsRequested,
  missingMacLinks,
  packageIgnore,
  packageTarget,
  packageLayout,
  packagedUiFiles,
  UI_BUNDLED_PACKAGES,
} from '../scripts/package-policy.mjs';
import { removeTreeOptions } from './helpers/temp-dir.ts';

test('desktop target preserves Windows x64 and selects native Mac architecture', () => {
  assert.deepEqual(packageTarget([], { platform: 'win32', arch: 'arm64' }), { platform: 'win32', arch: 'x64' });
  assert.deepEqual(packageTarget([], { platform: 'darwin', arch: 'arm64' }), { platform: 'darwin', arch: 'arm64' });
  assert.deepEqual(packageTarget(['--platform=darwin', '--arch', 'x64']), { platform: 'darwin', arch: 'x64' });
  assert.throws(() => packageTarget(['--platform=linux']), /Unsupported/);
  assert.throws(() => packageTarget(['--arch']), /Missing/);
});

test('Mac packaging retains matching native modules and rejects other platforms and architectures', () => {
  const target = { platform: 'darwin', arch: 'arm64' };
  for (const path of [
    '/node_modules/onnxruntime-node/bin/napi-v6/darwin/arm64/onnxruntime_binding.node',
    '/node_modules/@img/sharp-darwin-arm64/lib/sharp.node',
    '/node_modules/@img/sharp-libvips-darwin-arm64/lib/libvips.dylib',
    '/node_modules/@vscode/ripgrep-darwin-arm64/bin/rg',
    '/node_modules/sherpa-onnx-darwin-arm64/addon.node',
    '/node_modules/node-pty/prebuilds/darwin-arm64/pty.node',
    '/node_modules/@microsoft/mxc-sdk/LICENSE',
  ])
    assert.equal(packageIgnore(path, target), false, path);
  for (const path of [
    '/node_modules/onnxruntime-node/bin/napi-v6/win32/x64/onnxruntime.dll',
    '/node_modules/onnxruntime-node/bin/napi-v6/darwin/x64/libonnxruntime.dylib',
    '/node_modules/@img/sharp-win32-x64/lib/sharp.node',
    '/node_modules/@vscode/ripgrep-darwin-x64/bin/rg',
    '/node_modules/sherpa-onnx-win-x64/addon.node',
    '/node_modules/node-pty/prebuilds/linux-arm64/pty.node',
    '/node_modules/@microsoft/mxc-sdk/bin/x64/mxc_ffi.dll',
  ])
    assert.equal(packageIgnore(path, target), true, path);
});

test('Mac local components and layout remain inside the standalone app bundle', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pugport-package-mac-'));
  t.after(() => rmSync(root, removeTreeOptions));
  const bundle = join(root, 'output', 'PugPort.app');
  mkdirSync(join(bundle, 'Contents'), { recursive: true });
  const source = join(root, '.runtime', 'memory-search');
  mkdirSync(source, { recursive: true });
  for (const file of ['model.onnx', 'tokenizer.json']) writeFileSync(join(source, file), 'fixture');
  const layout = packageLayout(join(root, 'output'));
  assert.deepEqual(layout, packageLayout(bundle));
  assert.equal(layout.executable, join(bundle, 'Contents', 'MacOS', 'PugPort'));
  assert.deepEqual(copyLocalComponents(root, bundle, { includeComponents: true }), ['memory-search']);
  assert.equal(readFileSync(join(layout.resources, 'memory-search', 'model.onnx'), 'utf8'), 'fixture');
});

test('MXC package filtering preserves Windows x64 runtime and licenses without requiring installation', () => {
  const root = '/node_modules/@microsoft/mxc-sdk/';
  for (const path of [
    'bin/arm64/mxc_ffi.dll',
    'bin/linux/x64/libmxc.so',
    'bin/darwin/arm64/libmxc.dylib',
    'bin/x64/libmxc.so',
    'bin/x64/libmxc.dylib',
    'bin/x64/mxc_test.exe',
    'tests/fixture.exe',
    'bin/x64/mxc.pdb',
  ])
    assert.equal(packageIgnore(root + path), true, path);
  for (const path of [
    'bin/x64/mxc_ffi.dll',
    'bin/x64/mxc.exe',
    'dist/v1/index.js',
    'LICENSE',
    'NOTICE',
    'package.json',
  ])
    assert.equal(packageIgnore(root + path), false, path);
});

test('desktop packaging rejects diagnostics and user data even if they sit at the project root', () => {
  for (const path of [
    '/reports/session.json',
    '/.tmp-claude-auth.json',
    '/.tmp-model-check.log',
    '/credentials.json',
    '/.data/studio.sqlite',
    '/.runtime/voice/model.onnx',
    '/scripts/diagnose-native-cli.ts',
    '/unknown-folder/file.json',
  ])
    assert.equal(packageIgnore(path), true, path);
  for (const path of [
    '/dist/server/main.js',
    '/dist/ui/index.html',
    '/scripts/setup-voice.mjs',
    '/scripts/model-download.mjs',
    '/scripts/runtime-paths.mjs',
    '/node_modules/onnxruntime-node/bin/napi-v6/win32/x64/onnxruntime.dll',
    '/licenses/npm/provider/LICENSE',
    '/package.json',
  ])
    assert.equal(packageIgnore(path), false, path);
  for (const path of [
    '/node_modules/onnxruntime-node/bin/napi-v6/win32/arm64/onnxruntime.dll',
    '/node_modules/onnxruntime-node/bin/napi-v6/linux/x64/lib.so',
  ])
    assert.equal(packageIgnore(path), true, path);
});

test('desktop packaging omits development caches at every dependency depth', () => {
  for (const path of [
    '/node_modules/.vite',
    '/node_modules/.vite/deps/react.js',
    '/node_modules/.vite-temp/vite.config.mjs',
    '/node_modules/.cache/esbuild/module.bin',
    '/node_modules/provider/node_modules/.cache/build.cache',
    '/node_modules/provider/.turbo/task.json',
    '/node_modules/provider/.parcel-cache/index',
  ])
    assert.equal(packageIgnore(path), true, path);
  assert.equal(packageIgnore('/node_modules/provider/dist/cache.js'), false);
  assert.equal(packageIgnore('/node_modules/provider/dist/.cache-independent-data.json'), false);
});

test('lightweight packaging never includes already-downloaded models without an explicit opt-in', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pugport-package-policy-'));
  t.after(() => rmSync(root, removeTreeOptions));
  const source = join(root, '.runtime', 'memory-search');
  mkdirSync(source, { recursive: true });
  writeFileSync(join(source, 'model.onnx'), 'model');
  writeFileSync(join(source, 'tokenizer.json'), '{}');
  const output = join(root, 'output');
  assert.deepEqual(copyLocalComponents(root, output), []);
  assert.equal(existsSync(output), false);
  assert.equal(localComponentsRequested([]), false);
  assert.equal(localComponentsRequested(['--with-local-components']), true);
  assert.deepEqual(copyLocalComponents(root, output, { includeComponents: true }), ['memory-search']);
  assert.equal(readFileSync(join(output, 'resources', 'memory-search', 'model.onnx'), 'utf8'), 'model');
});

test('offline packaging rejects interrupted components instead of publishing broken model installations', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pugport-package-incomplete-'));
  t.after(() => rmSync(root, removeTreeOptions));
  const model = join(root, '.runtime', 'voice', 'sense-voice', 'model.int8.onnx');
  mkdirSync(dirname(model), { recursive: true });
  writeFileSync(model, 'incomplete');
  assert.throws(() => copyLocalComponents(root, join(root, 'out'), { includeComponents: true }), /Incomplete/);
});

test('retired component installers and runtimes never enter new packages', (t) => {
  for (const name of [
    'setup-everything.mjs',
    'everything-settings.mjs',
    'setup-embeddinggemma.mjs',
    'embeddinggemma-pack.mjs',
    'embeddinggemma-host.py',
  ])
    assert.equal(packageIgnore('/scripts/' + name), true);
  const root = mkdtempSync(join(tmpdir(), 'pugport-package-retired-'));
  t.after(() => rmSync(root, removeTreeOptions));
  for (const name of ['everything', 'embeddinggemma']) {
    mkdirSync(join(root, '.runtime', name), { recursive: true });
    writeFileSync(join(root, '.runtime', name, 'keep.txt'), 'synthetic leftover');
  }
  assert.deepEqual(copyLocalComponents(root, join(root, 'out'), { includeComponents: true }), []);
  assert.equal(readFileSync(join(root, '.runtime', 'everything', 'keep.txt'), 'utf8'), 'synthetic leftover');
});

const mac = { platform: 'darwin', arch: 'arm64' };
const windows = { platform: 'win32', arch: 'x64' };

test('Mac packages omit source maps, type declarations and map-only TypeScript; Windows keeps its layout', () => {
  const omitted = [
    '/dist/server/main.js.map',
    '/dist/electron/main.cjs.map',
    '/node_modules/openai/index.js.map',
    '/node_modules/openai/index.d.ts',
    '/node_modules/openai/index.d.mts',
    '/node_modules/zod/index.d.cts',
    '/node_modules/@types/node/fs.d.ts',
    '/node_modules/openai/src/index.ts',
    '/node_modules/@anthropic-ai/sdk/src/client.ts',
    '/node_modules/zod/src/v4/index.ts',
    '/node_modules/onnxruntime-node/bin/napi-v6/darwin/arm64/libonnxruntime.1.30.0.dylib',
  ];
  const kept = [
    '/dist/server/main.js',
    '/dist/electron/main.cjs',
    '/node_modules/openai/index.js',
    '/node_modules/openai/index.mjs',
    '/node_modules/openai/LICENSE',
    '/node_modules/zod/index.cjs',
    '/node_modules/@types/node/package.json',
    '/node_modules/@earendil-works/pi-coding-agent/dist/index.d.ts',
    '/node_modules/@earendil-works/pi-coding-agent/docs/extensions.md',
    '/node_modules/@earendil-works/pi-coding-agent/examples/extensions/hello.ts',
    '/node_modules/onnxruntime-node/bin/napi-v6/darwin/arm64/libonnxruntime.1.dylib',
    '/node_modules/onnxruntime-node/bin/napi-v6/darwin/arm64/onnxruntime_binding.node',
  ];
  for (const path of omitted) assert.equal(packageIgnore(path, mac), true, path);
  for (const path of kept) assert.equal(packageIgnore(path, mac), false, path);
  for (const path of [
    ...omitted.filter((path) => !path.includes('/darwin/')),
    ...kept.filter((path) => !path.includes('/darwin/')),
  ])
    assert.equal(packageIgnore(path, windows), false, path);
});

test('Mac packages keep only the licence and manifest of packages Vite compiles into the interface', () => {
  for (const name of UI_BUNDLED_PACKAGES) {
    for (const file of ['package.json', 'LICENSE', 'LICENSE.md', 'NOTICE'])
      assert.equal(packageIgnore(`/node_modules/${name}/${file}`, mac), false, `${name}/${file}`);
    assert.equal(packageIgnore(`/node_modules/${name}`, mac), false, name);
    for (const file of ['dist', 'dist/index.js', 'files/font.woff2', 'README.md', 'index.css'])
      assert.equal(packageIgnore(`/node_modules/${name}/${file}`, mac), true, `${name}/${file}`);
    assert.equal(packageIgnore(`/node_modules/${name}/dist/index.js`, windows), false, name);
  }
  assert.equal(packageIgnore('/node_modules/react/index.js', mac), false);
  assert.equal(packageIgnore('/node_modules/react-dom-extra/index.js', mac), false);
});

test('interface-only packages are imported by the interface alone and no runtime dependency needs them', () => {
  const root = join(import.meta.dirname, '..');
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const names = UI_BUNDLED_PACKAGES.map((name) => name.replace(/[\\^$.*+?()[\]{}|/-]/g, '\\$&')).join('|');
  const specifier = new RegExp(`(['"\`])(?:${names})(?:/[^'"\`]*)?\\1`);
  const sources = (directory: string): string[] =>
    readdirSync(directory, { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory()
        ? sources(join(directory, entry.name))
        : /\.(?:[cm]?[jt]sx?|css|html)$/.test(entry.name)
          ? [join(directory, entry.name)]
          : [],
    );
  const outside = readdirSync(join(root, 'src')).filter((entry) => entry !== 'ui');
  for (const file of outside.flatMap((entry) => sources(join(root, 'src', entry))))
    assert.doesNotMatch(readFileSync(file, 'utf8'), specifier, file);
  const ui = sources(join(root, 'src', 'ui'))
    .map((file) => readFileSync(file, 'utf8'))
    .join('\n');
  for (const name of UI_BUNDLED_PACKAGES) {
    assert.ok(pkg.dependencies[name], `${name} is a dependency`);
    assert.ok(ui.includes(`'${name}`), `${name} is imported by src/ui`);
  }
  const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));
  for (const [path, entry] of Object.entries(lock.packages) as [string, Record<string, Record<string, string>>][]) {
    if (!path || entry.dev || UI_BUNDLED_PACKAGES.some((name) => path === `node_modules/${name}`)) continue;
    const needs = Object.keys({ ...entry.dependencies, ...entry.optionalDependencies, ...entry.peerDependencies });
    for (const name of UI_BUNDLED_PACKAGES) assert.ok(!needs.includes(name), `${path} depends on ${name}`);
  }
});

test('each platform drops the other platforms’ terminal and clipboard binaries', () => {
  const conpty = '/node_modules/node-pty/third_party/conpty/1.23.251008001';
  assert.equal(packageIgnore(`${conpty}/win10-x64/conpty.dll`, mac), true);
  assert.equal(packageIgnore('/node_modules/node-pty/third_party/conpty', mac), true);
  assert.equal(packageIgnore(`${conpty}/win10-x64/conpty.dll`, windows), false);
  assert.equal(packageIgnore(`${conpty}/win10-arm64/conpty.dll`, windows), true);
  assert.equal(packageIgnore('/node_modules/node-pty/prebuilds/win32-x64/conpty/conpty.dll', windows), false);
  const tui = '/node_modules/@earendil-works/pi-tui/native';
  const nested = '/node_modules/@earendil-works/pi-coding-agent/node_modules/@earendil-works/pi-tui/native';
  for (const root of [tui, nested]) {
    assert.equal(packageIgnore(`${root}/darwin/prebuilds/darwin-arm64/darwin-platform.node`, mac), false);
    assert.equal(packageIgnore(`${root}/darwin/prebuilds/darwin-x64/darwin-platform.node`, mac), true);
    assert.equal(packageIgnore(`${root}/linux/prebuilds/linux-x64/linux-platform-x11.node`, mac), true);
    assert.equal(packageIgnore(`${root}/win32/prebuilds/win32-x64/win32-platform.node`, mac), true);
    assert.equal(packageIgnore(`${root}/win32/prebuilds/win32-x64/win32-platform.node`, windows), false);
    assert.equal(packageIgnore(`${root}/win32/prebuilds/win32-arm64/win32-platform.node`, windows), true);
    assert.equal(packageIgnore(`${root}/darwin/prebuilds/darwin-arm64/darwin-platform.node`, windows), true);
  }
  assert.equal(packageIgnore(`${tui}/napi.h`, mac), false);
});

test('Mac packages ship only the interface builds the packaged backend can serve', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pugport-package-ui-'));
  t.after(() => rmSync(root, removeTreeOptions));
  const put = (path: string, value: unknown) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), typeof value === 'string' ? value : JSON.stringify(value));
  };
  const current = 'a'.repeat(64);
  const baseline = { schema: 1, buildId: 'ui-base', compatibility: current, assets: ['assets/app.js', 'index.html'] };
  put('dist/ui-contract.json', { buildId: 'ui-base', compatibility: current });
  put('dist/ui/ui-release.json', baseline);
  put('dist/ui-releases/ui-base/ui-release.json', baseline);
  put('dist/ui-releases/ui-later/ui-release.json', { ...baseline, buildId: 'ui-later', previousBuildId: 'ui-base' });
  put('dist/ui-releases/ui-old/ui-release.json', { ...baseline, buildId: 'ui-old', compatibility: 'b'.repeat(64) });
  put('dist/ui-releases/.staging-ui-next/index.html', '');
  put('dist/ui-releases/active.json', { buildId: 'ui-later' });
  const ui = packagedUiFiles(root);
  assert.deepEqual([...ui!.releases], ['ui-later']);
  const decisions = (target: typeof mac) =>
    Object.fromEntries(
      [
        '/dist/ui/index.html',
        '/dist/ui/assets',
        '/dist/ui/assets/app.js',
        '/dist/ui/assets/stale-old.js',
        '/dist/ui/ui-release.json',
        '/dist/ui-releases/active.json',
        '/dist/ui-releases/ui-later/assets/app.js',
        '/dist/ui-releases/ui-base/assets/app.js',
        '/dist/ui-releases/ui-old/assets/app.js',
        '/dist/ui-releases/.staging-ui-next/index.html',
      ].map((path) => [path, packageIgnore(path, target, { ui })]),
    );
  assert.deepEqual(decisions(mac), {
    '/dist/ui/index.html': false,
    '/dist/ui/assets': false,
    '/dist/ui/assets/app.js': false,
    '/dist/ui/assets/stale-old.js': true,
    '/dist/ui/ui-release.json': false,
    '/dist/ui-releases/active.json': false,
    '/dist/ui-releases/ui-later/assets/app.js': false,
    '/dist/ui-releases/ui-base/assets/app.js': true,
    '/dist/ui-releases/ui-old/assets/app.js': true,
    '/dist/ui-releases/.staging-ui-next/index.html': true,
  });
  assert.ok(Object.values(decisions(windows)).every((ignored) => !ignored));
  assert.equal(packageIgnore('/dist/ui-releases/ui-old/assets/app.js', mac), false);
  put('dist/ui-contract.json', { buildId: 'ui-other', compatibility: current });
  assert.equal(packagedUiFiles(root), undefined);
  assert.equal(packagedUiFiles(join(root, 'missing')), undefined);
});

test('Mac native link check reports a library an addon links but the package lacks', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pugport-package-links-'));
  t.after(() => rmSync(root, removeTreeOptions));
  const addon = join(root, 'onnxruntime-node', 'bin', 'darwin', 'arm64');
  const vips = join(root, '@img', 'sharp-libvips-darwin-arm64', 'lib');
  const sharp = join(root, '@img', 'sharp-darwin-arm64', 'lib');
  for (const directory of [addon, vips, sharp]) mkdirSync(directory, { recursive: true });
  for (const file of [
    join(addon, 'binding.node'),
    join(addon, 'libonnxruntime.1.dylib'),
    join(sharp, 'sharp.node'),
    join(vips, 'libvips-cpp.dylib'),
  ])
    writeFileSync(file, 'fixture');
  const links: Record<string, { links: string[]; rpaths: string[] }> = {
    [join(addon, 'binding.node')]: {
      links: ['@rpath/libonnxruntime.1.dylib', '/usr/lib/libc++.1.dylib'],
      rpaths: ['@loader_path'],
    },
    [join(addon, 'libonnxruntime.1.dylib')]: { links: ['/usr/lib/libSystem.B.dylib'], rpaths: [] },
    [join(sharp, 'sharp.node')]: {
      links: ['@rpath/libvips-cpp.dylib'],
      rpaths: ['@loader_path/../../sharp-libvips-darwin-arm64/lib'],
    },
    [join(vips, 'libvips-cpp.dylib')]: { links: [], rpaths: [] },
  };
  const inspect = (file: string) => links[file] ?? { links: [], rpaths: [] };
  assert.deepEqual(missingMacLinks(root, inspect), []);
  rmSync(join(addon, 'libonnxruntime.1.dylib'));
  assert.deepEqual(missingMacLinks(root, inspect), [
    'onnxruntime-node/bin/darwin/arm64/binding.node -> @rpath/libonnxruntime.1.dylib',
  ]);
});
