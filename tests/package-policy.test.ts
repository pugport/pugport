import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import {
  copyLocalComponents,
  LICENSE_TEXT,
  linkMacChromiumLocales,
  localComponentsRequested,
  MAC_CHROMIUM_LOCALES,
  missingMacLinks,
  packageIgnore,
  packageTarget,
  packageLayout,
  packagedUiFiles,
  removeEmptyRuntimeFolders,
  runtimeOfPath,
  trimWindowsChromiumLocales,
  UI_BUNDLED_PACKAGES,
  WINDOWS_CHROMIUM_LOCALES,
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

test('packages omit source maps, type declarations and map-only TypeScript on Mac and Windows alike', () => {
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
    // ONNX Runtime's own install step, which PugPort never runs.
    '/node_modules/onnxruntime-node/script/install.js',
    '/node_modules/onnxruntime-node/script/install-utils.js',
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
  // Windows follows the same rules; only Mac binaries are another platform's there.
  for (const path of omitted.filter((path) => !path.includes('/darwin/')))
    assert.equal(packageIgnore(path, windows), true, path);
  for (const path of kept.filter((path) => !path.includes('/darwin/')))
    assert.equal(packageIgnore(path, windows), false, path);
});

test('packages leave out dependencies’ documentation, tests and sources; code, licences and Pi stay', () => {
  const omitted = [
    '/node_modules/undici/README.md',
    '/node_modules/qs/CHANGELOG.md',
    '/node_modules/undici/docs',
    '/node_modules/undici/docs/docs/api/Client.md',
    '/node_modules/bignumber.js/doc/API.html',
    '/node_modules/qs/test',
    '/node_modules/qs/test/parse.js',
    '/node_modules/@protobufjs/utf8/tests/index.js',
    '/node_modules/foo/__tests__/index.js',
    '/node_modules/proper-lockfile/node_modules/retry/test/integration/test-forever.js',
    '/node_modules/node-pty/src/unix/pty.cc',
    '/node_modules/node-pty/deps/winpty/src/agent/Agent.h',
    '/node_modules/node-pty/binding.gyp',
    '/node_modules/node-addon-api/napi.h',
    '/node_modules/node-addon-api/common.gypi',
    '/node_modules/sharp/src/pipeline.cc',
    '/node_modules/koffi/src/koffi/src/ffi.cc',
    '/node_modules/minisearch/src/MiniSearch.ts',
    '/node_modules/onnxruntime-common/lib/index.ts',
    '/node_modules/@isaacs/nonrecursive-glob-match/src/index.mts',
  ];
  const kept = [
    '/node_modules/qs/lib/parse.js',
    '/node_modules/qs/package.json',
    '/node_modules/undici/index.js',
    '/node_modules/undici/LICENSE',
    '/node_modules/@isaacs/nonrecursive-glob-match/LICENSE.md',
    '/node_modules/node-pty/lib/index.js',
    '/node_modules/node-pty/prebuilds/darwin-arm64/pty.node',
    '/node_modules/node-pty/prebuilds/darwin-arm64/spawn-helper',
    '/node_modules/minisearch/dist/cjs/index.cjs',
    '/node_modules/onnxruntime-common/dist/cjs/index.js',
    '/node_modules/@earendil-works/pi-coding-agent/README.md',
    '/node_modules/@earendil-works/pi-coding-agent/docs/images/tree-view.png',
    '/node_modules/@earendil-works/pi-coding-agent/node_modules/highlight.js/README.md',
    // Licence and attribution texts, whatever their extension.
    '/node_modules/foo/THIRD_PARTY_LICENSES.md',
    '/node_modules/foo/ThirdPartyNotices.md',
    '/node_modules/foo/third-party-notices.markdown',
    '/node_modules/foo/AUTHORS.md',
    '/node_modules/foo/PATENTS.md',
    '/node_modules/foo/NOTICE.md',
    // Only a package's own test and documentation folders go: deeper ones can be run-time code.
    '/node_modules/yaml/dist/doc/Document.js',
    '/node_modules/googleapis/build/src/apis/docs/v1.js',
    '/node_modules/gaxios/build/cjs/test/test.getch.js',
    '/node_modules/foo/Docs/index.js',
    // A package called test or docs is not a folder inside a package.
    '/node_modules/test/index.js',
    '/node_modules/docs',
    '/node_modules/@scope/docs/index.js',
    '/node_modules/qs/node_modules/test/index.js',
  ];
  for (const target of [mac, windows]) {
    for (const path of omitted) assert.equal(packageIgnore(path, target), true, `${target.platform} ${path}`);
    for (const path of kept.filter((path) => target === mac || !path.includes('/darwin-')))
      assert.equal(packageIgnore(path, target), false, `${target.platform} ${path}`);
  }
});

/**
 * A package a target's package leaves out whole, such as the other platforms’ native packages this install has
 * (@img/sharp-win32-x64 on a Windows host for the Mac target, @img/sharp-darwin-arm64 on a Mac for Windows): nothing
 * of it ships, so the two checks below have nothing to check. `path` is the package folder. Each check runs for both
 * targets over what this host has installed, so the Windows CI runner checks Windows' own native packages too.
 */
const droppedWhole = (path: string, target: typeof mac) => packageIgnore(path, target);
const targets = [mac, windows];
/** The package folder a shipped path belongs to: its last node_modules/<name> or node_modules/@scope/<name>. */
const packageFolder = (path: string) => /^\/?(.*node_modules\/(?:@[^/]+\/)?[^/]+)/.exec(path)?.[1];

test('no installed dependency’s entry point or licence is a file a Mac or Windows package leaves out', (t) => {
  const root = join(import.meta.dirname, '..');
  const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));
  const runtime = new Set(['node', 'import', 'require', 'default', 'module-sync', 'electron']);
  const entryTargets = (value: unknown, found: string[] = []): string[] => {
    if (typeof value === 'string') found.push(value);
    else if (Array.isArray(value)) for (const item of value) entryTargets(item, found);
    else if (value && typeof value === 'object')
      for (const [key, item] of Object.entries(value))
        if (key.startsWith('.') || runtime.has(key)) entryTargets(item, found);
    return found;
  };
  let checked = 0;
  for (const platform of targets)
    for (const [path, entry] of Object.entries(lock.packages) as [string, Record<string, unknown>][]) {
      if (!path || entry.dev || UI_BUNDLED_PACKAGES.some((name) => path === `node_modules/${name}`)) continue;
      const manifest = join(root, path, 'package.json');
      if (!existsSync(manifest) || droppedWhole(path, platform)) continue;
      const pkg = JSON.parse(readFileSync(manifest, 'utf8'));
      const entries = [pkg.main, ...entryTargets(pkg.bin), ...entryTargets(pkg.exports)].filter(
        (target): target is string => typeof target === 'string' && !target.includes('*'),
      );
      for (const target of entries) {
        const file = `/${path}/${target.replace(/^\.\//, '')}`;
        assert.equal(packageIgnore(file, platform), false, `${platform.platform}: ${path} enters through ${target}`);
        checked += 1;
      }
      for (const name of readdirSync(join(root, path)).filter((name) => LICENSE_TEXT.test(name)))
        assert.equal(packageIgnore(`/${path}/${name}`, platform), false, `${platform.platform}: ${path}/${name}`);
    }
  assert.ok(checked > 100, `checked ${checked} entry points`);
  t.diagnostic(`${checked} entry points`);
});

test('no file a Mac or Windows package keeps imports a file it leaves out', (t) => {
  const root = join(import.meta.dirname, '..');
  const lock = JSON.parse(readFileSync(join(root, 'package-lock.json'), 'utf8'));
  const shipped = (file: string) => `/${relative(root, file).split(sep).join('/')}`;
  const isFile = (file: string) => statSync(file, { throwIfNoEntry: false })?.isFile() === true;
  const resolveRelative = (base: string): string | undefined => {
    for (const candidate of [base, ...['.js', '.cjs', '.mjs', '.json', '.node'].map((extension) => base + extension)])
      if (isFile(candidate)) return candidate;
    const manifest = join(base, 'package.json');
    const main = isFile(manifest) ? JSON.parse(readFileSync(manifest, 'utf8')).main : undefined;
    for (const index of [
      ...(typeof main === 'string' ? [main] : []),
      'index.js',
      'index.cjs',
      'index.mjs',
      'index.json',
    ]) {
      const found = index === main ? resolveRelative(join(base, index)) : join(base, index);
      if (found && isFile(found)) return found;
    }
  };
  const specifier =
    /(?:\brequire(?:\.resolve)?\s*\(\s*|\bimport\s*\(\s*|\bfrom\s*|\bimport\s+)(['"])(\.\.?\/[^'"\n]*)\1/g;
  const scripts = (directory: string): string[] =>
    readdirSync(directory, { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory()
        ? entry.name === 'node_modules'
          ? []
          : scripts(join(directory, entry.name))
        : /\.(?:c?js|mjs)$/.test(entry.name)
          ? [join(directory, entry.name)]
          : [],
    );
  let imports = 0;
  let otherPlatforms = 0;
  const missing: string[] = [];
  for (const platform of targets)
    for (const [path, entry] of Object.entries(lock.packages) as [string, Record<string, unknown>][]) {
      if (!path || entry.dev || UI_BUNDLED_PACKAGES.some((name) => path === `node_modules/${name}`)) continue;
      if (!existsSync(join(root, path, 'package.json')) || droppedWhole(path, platform)) continue;
      for (const file of scripts(join(root, path))) {
        if (packageIgnore(shipped(file), platform)) continue;
        for (const [, , request] of readFileSync(file, 'utf8').matchAll(specifier)) {
          // JSDoc type imports name declaration files, which nothing loads at run time.
          if (/\.d\.[cm]?ts$/.test(request)) continue;
          const target = resolveRelative(join(dirname(file), request.split('?')[0]));
          if (!target) continue;
          // sherpa-onnx-node picks sherpa-onnx-<platform>-<arch> at run time; only the target's own one ships.
          const folder = packageFolder(shipped(target));
          if (folder && droppedWhole(folder, platform)) {
            otherPlatforms += 1;
            continue;
          }
          imports += 1;
          if (packageIgnore(shipped(target), platform))
            missing.push(`${platform.platform}: ${shipped(file)} imports ${request}`);
        }
      }
    }
  assert.deepEqual(missing, []);
  assert.ok(imports > 1000, `checked ${imports} relative imports`);
  t.diagnostic(`${imports} relative imports; ${otherPlatforms} into other platforms’ packages`);
});

test(
  'Mac Chromium strings outside the interface languages link to English; the app bundle’s locales stay',
  { skip: process.platform === 'win32' && 'the Mac bundle uses POSIX links' },
  (t) => {
    const bundle = join(mkdtempSync(join(tmpdir(), 'pugport-locales-')), 'PugPort.app');
    t.after(() => rmSync(dirname(bundle), removeTreeOptions));
    const framework = join(bundle, 'Contents', 'Frameworks', 'Electron Framework.framework');
    const resources = join(framework, 'Versions', 'A', 'Resources');
    const pak = (locale: string, text = `${locale} strings`) => {
      mkdirSync(join(resources, `${locale}.lproj`), { recursive: true });
      writeFileSync(join(resources, `${locale}.lproj`, 'locale.pak'), text);
    };
    for (const locale of ['en', 'zh_CN', 'zh_TW', 'fr', 'es', 'de', 'en_GB']) pak(locale);
    pak('fr_FEMININE', 'overlay');
    symlinkSync('A', join(framework, 'Versions', 'Current'));
    symlinkSync('Versions/Current/Resources', join(framework, 'Resources'));
    mkdirSync(join(bundle, 'Contents', 'Resources', 'es.lproj'), { recursive: true });

    assert.deepEqual(linkMacChromiumLocales(bundle), {
      linked: 3,
      bytes: 'es strings'.length * 2 + 'en_GB strings'.length,
    });
    for (const locale of ['es', 'de', 'en_GB']) {
      const file = join(resources, `${locale}.lproj`, 'locale.pak');
      assert.equal(readlinkSync(file), '../en.lproj/locale.pak');
      assert.equal(readFileSync(file, 'utf8'), 'en strings');
    }
    for (const locale of MAC_CHROMIUM_LOCALES) {
      const file = join(resources, `${locale}.lproj`, 'locale.pak');
      assert.ok(lstatSync(file).isFile(), locale);
      assert.equal(readFileSync(file, 'utf8'), `${locale} strings`);
    }
    assert.equal(readFileSync(join(resources, 'fr_FEMININE.lproj', 'locale.pak'), 'utf8'), 'overlay');
    assert.ok(existsSync(join(bundle, 'Contents', 'Resources', 'es.lproj')), 'the app bundle keeps every locale');
    assert.deepEqual(linkMacChromiumLocales(bundle), { linked: 0, bytes: 0 });

    rmSync(join(resources, 'zh_TW.lproj'), { recursive: true });
    assert.throws(() => linkMacChromiumLocales(bundle), /no zh_TW strings/);
  },
);

test('packages keep only the licence and manifest of packages Vite compiles into the interface', () => {
  for (const target of [mac, windows])
    for (const name of UI_BUNDLED_PACKAGES) {
      for (const file of ['package.json', 'LICENSE', 'LICENSE.md', 'NOTICE'])
        assert.equal(packageIgnore(`/node_modules/${name}/${file}`, target), false, `${name}/${file}`);
      assert.equal(packageIgnore(`/node_modules/${name}`, target), false, name);
      for (const file of ['dist', 'dist/index.js', 'files/font.woff2', 'README.md', 'index.css'])
        assert.equal(packageIgnore(`/node_modules/${name}/${file}`, target), true, `${name}/${file}`);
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

test('packages ship only the interface builds the packaged backend can serve', (t) => {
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
  assert.deepEqual(decisions(windows), decisions(mac));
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

test('a lightweight package leaves out each runtime PugPort publishes for its target; others keep them', () => {
  const paths = {
    onnxruntime: ['/node_modules/onnxruntime-node/dist/index.js', '/node_modules/onnxruntime-common/dist/cjs/index.js'],
    'sherpa-onnx': [
      '/node_modules/sherpa-onnx-node/sherpa-onnx.js',
      '/node_modules/sherpa-onnx-darwin-arm64/sherpa-onnx.node',
    ],
    opencv: ['/node_modules/@techstark/opencv-js/dist/opencv.js', '/node_modules/@techstark/opencv-js'],
  };
  for (const [runtime, list] of Object.entries(paths))
    for (const path of list) {
      assert.equal(runtimeOfPath(path.slice(1)), runtime, path);
      assert.equal(packageIgnore(path, mac, { runtimes: 'download' }), true, path);
      // Offline packages, and the runtime archives themselves, keep them.
      assert.equal(packageIgnore(path, mac), false, path);
      assert.equal(packageIgnore(path, mac, { runtimes: 'bundle' }), false, path);
    }
  assert.equal(packageIgnore('/node_modules/onnxruntime-node/dist/index.js', windows, { runtimes: 'download' }), true);
  assert.equal(
    packageIgnore('/node_modules/sherpa-onnx-win-x64/sherpa-onnx.node', windows, { runtimes: 'download' }),
    true,
  );
  // Intel Macs have no published runtimes, so their package keeps what the target can use.
  const intel = { platform: 'darwin', arch: 'x64' };
  assert.equal(
    packageIgnore('/node_modules/@techstark/opencv-js/dist/opencv.js', intel, { runtimes: 'download' }),
    false,
  );
  for (const path of [
    '/node_modules/sharp/lib/index.js',
    '/node_modules/sherpa-onnx',
    '/node_modules/opencv-js/index.js',
  ])
    assert.equal(runtimeOfPath(path.slice(1)), undefined, path);
});

test('packaging removes the empty folders Packager leaves for left-out runtimes and nothing else', (t) => {
  const app = mkdtempSync(join(tmpdir(), 'pugport-runtime-folders-'));
  t.after(() => rmSync(app, removeTreeOptions));
  for (const folder of ['onnxruntime-node/bin/napi-v6', 'sherpa-onnx-node', '@techstark/opencv-js', '@rolldown', 'qs'])
    mkdirSync(join(app, 'node_modules', folder), { recursive: true });
  writeFileSync(join(app, 'node_modules', 'qs', 'index.js'), '');
  mkdirSync(join(app, 'node_modules', 'onnxruntime-common'), { recursive: true });
  writeFileSync(join(app, 'node_modules', 'onnxruntime-common', 'index.js'), '');
  assert.deepEqual(removeEmptyRuntimeFolders(app).sort(), [
    '@techstark/opencv-js',
    'onnxruntime-node',
    'sherpa-onnx-node',
  ]);
  assert.deepEqual(readdirSync(join(app, 'node_modules')).sort(), ['@rolldown', 'onnxruntime-common', 'qs']);
});

test('Windows packages keep Chromium strings only in the interface languages', (t) => {
  const output = mkdtempSync(join(tmpdir(), 'pugport-win-locales-'));
  t.after(() => rmSync(output, removeTreeOptions));
  mkdirSync(join(output, 'locales'));
  for (const locale of ['en-US', 'en-GB', 'zh-CN', 'zh-TW', 'fr', 'es', 'de', 'pt-BR'])
    writeFileSync(join(output, 'locales', `${locale}.pak`), `${locale} strings`);
  writeFileSync(join(output, 'locales', 'README'), 'not a pak');
  assert.deepEqual(trimWindowsChromiumLocales(output), {
    removed: 4,
    bytes: ['en-GB', 'es', 'de', 'pt-BR'].reduce((sum, locale) => sum + `${locale} strings`.length, 0),
  });
  assert.deepEqual(
    readdirSync(join(output, 'locales')).sort(),
    ['README', ...WINDOWS_CHROMIUM_LOCALES.map((l) => `${l}.pak`)].sort(),
  );
  assert.deepEqual(trimWindowsChromiumLocales(output), { removed: 0, bytes: 0 });
  rmSync(join(output, 'locales', 'zh-CN.pak'));
  assert.throws(() => trimWindowsChromiumLocales(output), /no zh-CN strings/);
});
