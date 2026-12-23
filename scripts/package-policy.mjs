import { execFileSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
} from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { RUNTIME_PACKAGE, runtimePin } from './optional-runtimes.mjs';

/** Native Mac builds use the host architecture; the established Windows target stays x64. */
export function packageTarget(argv = process.argv.slice(2), host = process) {
  const option = (name) => {
    const index = argv.indexOf(`--${name}`);
    if (index !== -1) {
      if (!argv[index + 1] || argv[index + 1].startsWith('--')) throw new Error(`Missing --${name} value`);
      return argv[index + 1];
    }
    return argv.find((arg) => arg.startsWith(`--${name}=`))?.slice(name.length + 3);
  };
  const platform = option('platform') ?? (host.platform === 'darwin' ? 'darwin' : 'win32');
  const arch = option('arch') ?? (platform === 'darwin' ? host.arch : 'x64');
  if (!['win32/x64', 'darwin/arm64', 'darwin/x64'].includes(`${platform}/${arch}`))
    throw new Error(`Unsupported desktop package target: ${platform}/${arch}`);
  return { platform, arch };
}

/** Accept either Packager's output directory or the .app that a Mac user copies to Applications. */
export function packageLayout(directory) {
  const root = resolve(directory);
  const bundle = basename(root).endsWith('.app')
    ? root
    : existsSync(join(root, 'PugPort.app', 'Contents'))
      ? join(root, 'PugPort.app')
      : undefined;
  const resources = bundle ? join(bundle, 'Contents', 'Resources') : join(root, 'resources');
  return {
    platform: bundle ? 'darwin' : 'win32',
    bundle,
    resources,
    app: join(resources, 'app'),
    executable: bundle ? join(bundle, 'Contents', 'MacOS', 'PugPort') : join(root, 'PugPort.exe'),
    electronLicense: bundle ? join(resources, 'LICENSE.electron.txt') : join(root, 'LICENSE'),
    chromiumLicense: bundle ? join(resources, 'LICENSES.chromium.html') : join(root, 'LICENSES.chromium.html'),
  };
}

const roots = new Set(['dist', 'node_modules', 'assets', 'licenses', 'docs', 'scripts']);
const files = new Set(['package.json', 'package-lock.json', 'LICENSE', 'NOTICE', 'THIRD_PARTY_NOTICES.md']);
const installerScripts = new Set([
  'setup-voice.mjs',
  'setup-image-search.mjs',
  'setup-memory-search.mjs',
  'setup-markitdown.mjs',
  'runtime-paths.mjs',
  'model-download.mjs',
]);

/** Which optional runtime (scripts/optional-runtimes.mjs) a package path belongs to. */
export function runtimeOfPath(path) {
  if (!RUNTIME_PACKAGE.test(path)) return undefined;
  if (path.startsWith('node_modules/onnxruntime-')) return 'onnxruntime';
  if (path.startsWith('node_modules/sherpa-onnx-')) return 'sherpa-onnx';
  return 'opencv';
}

/** Vite compiles these into dist/ui; nothing outside src/ui loads them (tests/package-policy.test.ts). */
export const UI_BUNDLED_PACKAGES = [
  'lucide-react',
  'react-dom',
  '@xterm/xterm',
  '@xterm/addon-fit',
  '@fontsource-variable/doto',
  '@fontsource-variable/geist',
  '@fontsource-variable/jetbrains-mono',
  '@fontsource-variable/noto-sans-sc',
];
/** TypeScript that only the omitted source maps point at; package exports select it only under a custom condition. */
const TYPESCRIPT_SOURCE_DIRECTORIES = ['openai/src', '@anthropic-ai/sdk/src', 'zod/src'];
/** Install and build steps of a package; PugPort never runs them (package.json allowScripts) and nothing loads them. */
const INSTALL_ONLY_DIRECTORIES = ['onnxruntime-node/script'];
const licenseOrManifest = /^(?:package\.json|(?:licen[cs]e|copying|copyright|notice)(?:[._-][^/]*)?)$/i;
/** Licence and attribution texts by name (LICENSE.md, ThirdPartyNotices.md, AUTHORS, PATENTS …); they always ship. */
export const LICENSE_TEXT = /licen[cs]e|copying|copyright|notice|third.?party|authors|patents/i;
/** Pi ships whole, typings, README, docs and examples included: agents read it when they write a Pi extension. */
const piPackage = /^node_modules\/(?:.+\/)?@earendil-works\//;

/**
 * What a dependency carries for its developers: Markdown, the test and documentation folders at a package's root,
 * C/C++ sources and build files, and TypeScript sources. Deeper folders with those names can be run-time code (yaml's
 * dist/doc, googleapis' apis/docs) and stay. No entry point or relative import reaches what is left out
 * (tests/package-policy.test.ts); licence texts stay whatever their extension.
 */
function developmentFile(path) {
  const name = path.slice(path.lastIndexOf('/') + 1);
  if (name === 'package.json' || LICENSE_TEXT.test(name)) return false;
  return (
    /\.(?:md|markdown)$/i.test(name) ||
    /(?:^|\/)node_modules\/(?:@[^/]+\/)?[^/@][^/]*\/(?:tests?|__tests__|docs?)(?:\/|$)/.test(path) ||
    /\.(?:c|cc|cpp|h|hpp|gyp|gypi)$/i.test(name) ||
    (/\.(?:[cm]?ts|tsx)$/i.test(name) && !/\.d\.[cm]?ts$/i.test(name))
  );
}

/**
 * What neither platform's package needs at run time; Mac and Windows packages follow the same rules.
 * `ui` is packagedUiFiles(); without it every UI build is kept.
 */
function slimOmits(path, ui) {
  if (/^(?:dist|node_modules)\/.*\.map$/i.test(path)) return true;
  if (path.startsWith('node_modules/')) {
    if (!piPackage.test(path) && (/\.d\.[cm]?ts$/i.test(path) || developmentFile(path))) return true;
    if (
      [...TYPESCRIPT_SOURCE_DIRECTORIES, ...INSTALL_ONLY_DIRECTORIES].some((directory) =>
        path.startsWith(`node_modules/${directory}/`),
      )
    )
      return true;
    const bundled = UI_BUNDLED_PACKAGES.find((name) => path.startsWith(`node_modules/${name}/`));
    // The licence stays because the compiled interface still contains the package.
    if (bundled) return !licenseOrManifest.test(path.slice(`node_modules/${bundled}/`.length));
    // The binding links only libonnxruntime.<major>.dylib; the full-version file is a byte copy (missingMacLinks guards it).
    if (
      /^node_modules\/onnxruntime-node\/bin\/napi-v\d+\/darwin\/[^/]+\/libonnxruntime\.\d+\.\d+\.\d+\.dylib$/.test(path)
    )
      return true;
  }
  if (!ui) return false;
  const release = /^dist\/ui-releases\/([^/]+)/.exec(path)?.[1];
  if (release && release !== 'active.json' && !ui.releases.has(release)) return true;
  const legacy = /^dist\/ui\/(.+)$/.exec(path)?.[1];
  return Boolean(legacy && !ui.legacy.has(legacy) && ![...ui.legacy].some((asset) => asset.startsWith(`${legacy}/`)));
}

/**
 * The UI builds a packaged backend can still serve: dist/ui holds the baseline (served when its versioned copy is
 * absent, src/server/ui-release.ts), plus later builds for the same backend contract. Undefined keeps everything.
 */
export function packagedUiFiles(root) {
  try {
    const contract = JSON.parse(readFileSync(join(root, 'dist', 'ui-contract.json'), 'utf8'));
    const baseline = JSON.parse(readFileSync(join(root, 'dist', 'ui', 'ui-release.json'), 'utf8'));
    if (baseline.buildId !== contract.buildId || baseline.compatibility !== contract.compatibility) return;
    if (!Array.isArray(baseline.assets) || !baseline.assets.includes('index.html')) return;
    const releases = new Set();
    for (const entry of readdirSync(join(root, 'dist', 'ui-releases'), { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === contract.buildId) continue;
      try {
        const manifest = JSON.parse(
          readFileSync(join(root, 'dist', 'ui-releases', entry.name, 'ui-release.json'), 'utf8'),
        );
        if (manifest.buildId === entry.name && manifest.compatibility === contract.compatibility)
          releases.add(entry.name);
      } catch {
        // An interrupted or foreign directory is not a servable release.
      }
    }
    return { releases, legacy: new Set(['ui-release.json', ...baseline.assets]) };
  } catch {
    return;
  }
}

function machOLinks(file) {
  const links = [];
  const rpaths = [];
  for (const command of execFileSync('/usr/bin/otool', ['-l', file], { encoding: 'utf8' }).split(/\nLoad command /)) {
    const kind = /^\s*cmd (\S+)$/m.exec(command)?.[1];
    const field = (key) => new RegExp(`^\\s*${key} (.+?) \\(offset \\d+\\)$`, 'm').exec(command)?.[1];
    if (/^LC_(?:LOAD|LOAD_WEAK|REEXPORT)_DYLIB$/.test(kind ?? '') && field('name')) links.push(field('name'));
    if (kind === 'LC_RPATH' && field('path')) rpaths.push(field('path'));
  }
  return { links, rpaths };
}

/** Mac native addons and libraries whose @rpath/@loader_path dependencies are not in the package. */
export function missingMacLinks(app, inspect = machOLinks) {
  const missing = [];
  const visit = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const file = join(directory, entry.name);
      if (entry.isDirectory()) visit(file);
      if (!entry.isFile() || !/\.(?:node|dylib)$/.test(entry.name)) continue;
      const { links, rpaths } = inspect(file);
      const searched = rpaths.map((path) => path.replace(/^@loader_path(?=\/|$)/, dirname(file)));
      for (const link of links) {
        const name = /^@(?:rpath|loader_path)\/(.+)$/.exec(link)?.[1];
        if (!name) continue;
        const candidates = link.startsWith('@rpath/')
          ? searched.map((path) => join(path, name))
          : [join(dirname(file), name)];
        if (!candidates.some((candidate) => existsSync(candidate)))
          missing.push(`${relative(app, file).split('\\').join('/')} -> ${link}`);
      }
    }
  };
  visit(app);
  return missing;
}

/** Chromium's own strings ship whole in the interface's languages (src/shared/i18n): English, both Chineses and French. */
export const MAC_CHROMIUM_LOCALES = ['en', 'zh_CN', 'zh_TW', 'fr'];

/**
 * Mac only. The app bundle's empty .lproj folders decide Chromium's locale, and with it navigator.languages and so
 * PugPort's interface language; they stay. Chromium's own strings (form validation and the like) come from Electron
 * Framework's <locale>.lproj/locale.pak, and a missing pak leaves them blank rather than English, so every other
 * locale's pak becomes a link to the English one. The gendered variants are empty overlays and stay as they are.
 */
export function linkMacChromiumLocales(bundle, keep = MAC_CHROMIUM_LOCALES) {
  const resources = join(bundle, 'Contents', 'Frameworks', 'Electron Framework.framework', 'Resources');
  for (const locale of keep)
    if (!lstatSync(join(resources, `${locale}.lproj`, 'locale.pak'), { throwIfNoEntry: false })?.isFile())
      throw new Error(`Electron Framework has no ${locale} strings to keep`);
  let linked = 0;
  let bytes = 0;
  for (const entry of readdirSync(resources, { withFileTypes: true })) {
    const locale = /^(.+)\.lproj$/.exec(entry.name)?.[1];
    if (!entry.isDirectory() || !locale || keep.includes(locale) || /_(?:FEMININE|MASCULINE|NEUTER)$/.test(locale))
      continue;
    const pak = join(resources, entry.name, 'locale.pak');
    const stat = lstatSync(pak, { throwIfNoEntry: false });
    if (!stat?.isFile()) continue;
    rmSync(pak);
    symlinkSync('../en.lproj/locale.pak', pak);
    linked += 1;
    bytes += stat.size;
  }
  return { linked, bytes };
}

/**
 * Electron Packager still creates the folder of a package whose every file it skipped. A left-out runtime's empty
 * folders go too, so nothing looks for a package.json there; a folder that holds any file is never touched.
 */
export function removeEmptyRuntimeFolders(app) {
  const modules = join(app, 'node_modules');
  const empty = (directory) =>
    readdirSync(directory, { withFileTypes: true }).every(
      (entry) => entry.isDirectory() && empty(join(directory, entry.name)),
    );
  const removed = [];
  const visit = (relative) => {
    const directory = join(modules, relative);
    if (!lstatSync(directory, { throwIfNoEntry: false })?.isDirectory()) return;
    if (relative.startsWith('@') && !relative.includes('/')) {
      const before = removed.length;
      for (const entry of readdirSync(directory)) visit(`${relative}/${entry}`);
      // Only a scope this step emptied; Packager leaves other empty scopes, and they stay as they were.
      if (removed.length > before && !readdirSync(directory).length) rmSync(directory, { recursive: true });
      return;
    }
    if (runtimeOfPath(`node_modules/${relative}`) && empty(directory)) {
      rmSync(directory, { recursive: true });
      removed.push(relative);
    }
  };
  for (const entry of readdirSync(modules)) visit(entry);
  return removed;
}

/** Windows names Chromium's string files by BCP 47 tag; the same four languages as on a Mac. */
export const WINDOWS_CHROMIUM_LOCALES = ['en-US', 'zh-CN', 'zh-TW', 'fr'];

/**
 * Windows only: Chromium's own strings ship in the interface's languages and every other locales/<tag>.pak is left
 * out. Chromium on Windows then runs those languages in English, as a Mac package does through its links; the page
 * itself still picks its language from the system's list (src/electron/locale.ts), so nobody's interface language
 * changes.
 */
export function trimWindowsChromiumLocales(output, keep = WINDOWS_CHROMIUM_LOCALES) {
  const locales = join(output, 'locales');
  for (const locale of keep)
    if (!lstatSync(join(locales, `${locale}.pak`), { throwIfNoEntry: false })?.isFile())
      throw new Error(`Electron has no ${locale} strings to keep`);
  let removed = 0;
  let bytes = 0;
  for (const entry of readdirSync(locales, { withFileTypes: true })) {
    const locale = /^(.+)\.pak$/.exec(entry.name)?.[1];
    if (!entry.isFile() || !locale || keep.includes(locale)) continue;
    bytes += lstatSync(join(locales, entry.name)).size;
    rmSync(join(locales, entry.name));
    removed += 1;
  }
  return { removed, bytes };
}

/**
 * Shipping is opt-in: scratch diagnostics, profiles and source never enter the desktop archive.
 * `runtimes: 'download'` leaves out each optional runtime PugPort publishes for the target; the app downloads it on
 * first use. The default keeps them, as offline packages and the runtime archives themselves do.
 */
export function packageIgnore(path, target = { platform: 'win32', arch: 'x64' }, { ui, runtimes = 'bundle' } = {}) {
  const normalized = path.replaceAll('\\', '/').replace(/^\//, '');
  if (!normalized) return false;
  const parts = normalized.split('/');
  if (!roots.has(parts[0]) && !files.has(normalized)) return true;
  if (
    parts.some(
      (part) =>
        /^\.tmp(?:[.-]|$)/i.test(part) ||
        /^(?:\.env(?:\..*)?|\.data|\.runtime|\.git|\.claude|\.comborunner)$/i.test(part),
    )
  )
    return true;
  if (/\.pyc$/i.test(normalized)) return true;
  if (/\.(?:log|db|sqlite|sqlite3|db-wal|db-shm)$/i.test(normalized)) return true;
  // Vite and other development tools write caches inside node_modules. They are
  // neither locked dependencies nor application assets and must not ship.
  if (
    parts[0] === 'node_modules' &&
    parts.some((part) => /^(?:\.vite(?:-temp)?|\.cache|\.turbo|\.parcel-cache|\.rollup\.cache|_cacache)$/i.test(part))
  )
    return true;
  if (
    /^node_modules\/\.bin(?:\/|$)/.test(normalized) ||
    /(?:^|\/)node_gyp_bins(?:\/|$)/.test(normalized) ||
    /\.o(?:bj)?$/i.test(normalized)
  )
    return true;
  if (parts[0] === 'scripts' && parts.length > 1 && !installerScripts.has(parts.slice(1).join('/'))) return true;
  const onnx = /^node_modules\/onnxruntime-node\/bin\/[^/]+\/([^/]+)(?:\/([^/]+))?/.exec(normalized);
  if (onnx && (onnx[1] !== target.platform || (onnx[2] && onnx[2] !== target.arch))) return true;
  const nativePackage =
    /^node_modules\/(?:@img\/sharp(?:-libvips)?|@vscode\/ripgrep|sherpa-onnx)-((?:darwin|linux|linuxmusl|win32|win|freebsd|android|wasm32)(?:-[^/]+)?)(?:\/|$)/.exec(
      normalized,
    );
  if (nativePackage) {
    const expected = `${normalized.startsWith('node_modules/sherpa-onnx-') && target.platform === 'win32' ? 'win' : target.platform}-${target.arch}`;
    if (nativePackage[1] !== expected) return true;
  }
  const pty = /^node_modules\/node-pty\/prebuilds\/([^/]+)(?:\/|$)/.exec(normalized);
  if (pty && pty[1] !== `${target.platform}-${target.arch}`) return true;
  // node-pty loads conpty.dll from its prebuilds folder; third_party is the Windows install-time source.
  if (target.platform !== 'win32' && /^node_modules\/node-pty\/third_party\/conpty(?:\/|$)/.test(normalized))
    return true;
  const conpty = /^node_modules\/node-pty\/third_party\/conpty\/[^/]+\/win10-([^/]+)(?:\/|$)/.exec(normalized);
  if (conpty && conpty[1] !== target.arch) return true;
  const tui =
    /^node_modules\/(?:.+\/)?@earendil-works\/pi-tui\/native\/(darwin|linux|win32)(?:\/prebuilds\/([^/]+))?/.exec(
      normalized,
    );
  if (tui && (tui[1] !== target.platform || (tui[2] && tui[2] !== `${target.platform}-${target.arch}`))) return true;
  if (slimOmits(normalized, ui)) return true;
  if (runtimes === 'download') {
    const runtime = runtimeOfPath(normalized);
    if (runtime && runtimePin(runtime, target)) return true;
  }
  if (/^node_modules\/@img\/sharp-wasm32(?:\/|$)/.test(normalized)) return true;
  // Ignore only matching package entries during copying. Never prune the source node_modules junction.
  const mxc = /^node_modules\/@microsoft\/mxc-sdk\/(.+)$/.exec(normalized)?.[1];
  if (
    mxc &&
    ((target.platform !== 'win32' && /^bin(?:\/|$)/.test(mxc)) ||
      /^bin\/(?!x64(?:\/|$))/.test(mxc) ||
      /(?:^|\/)(?:tests?|__tests__)(?:\/|$)/i.test(mxc) ||
      /^bin\/x64\/.*(?:test|benchmark|\.pdb$)/i.test(mxc) ||
      /^bin\/x64\/.*\.(?:so(?:\.\d+)*|dylib)$/i.test(mxc))
  )
    return true;
  return false;
}

export function localComponentsRequested(argv = process.argv) {
  return argv.includes('--with-local-components') || argv.includes('--with-local-models');
}

/** Explicit offline packages can reuse complete local assets; this function never downloads anything. */
export function copyLocalComponents(root, output, { includeComponents = false } = {}) {
  const copied = [];
  if (!includeComponents) return copied;
  const components = [
    {
      name: 'voice/sense-voice',
      required: ['model.int8.onnx', 'tokens.txt'],
      optional: ['README.txt', 'LICENSE', 'LICENSE.txt'],
    },
    {
      name: 'image-search',
      required: ['model.onnx', 'vocab.txt', 'ocr/det.onnx', 'ocr/rec.onnx', 'ocr/keys.txt'],
      optional: ['README.txt'],
    },
    { name: 'memory-search', required: ['model.onnx', 'tokenizer.json'], optional: ['README.txt'] },
  ];
  for (const component of components) {
    const source = join(root, '.runtime', component.name);
    if (!existsSync(source)) continue;
    if (!component.required.every((file) => existsSync(join(source, file))))
      throw new Error(`Incomplete local component: ${component.name}`);
    const target = join(packageLayout(output).resources, component.name);
    for (const file of [...component.required, ...component.optional]) {
      if (!existsSync(join(source, file))) continue;
      mkdirSync(dirname(join(target, file)), { recursive: true });
      copyFileSync(join(source, file), join(target, file));
    }
    copied.push(component.name);
  }
  return copied;
}
