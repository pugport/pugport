import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultLocale } from '../src/shared/i18n/index.ts';
import { systemLanguagesArgument } from '../src/server/platform/system-languages.ts';
import { runtimeTarget } from '../src/server/platform/runtime-target.ts';
import { systemLanguagesFrom } from '../src/shared/system-languages.ts';
import { fakeHost } from './helpers/fake-host.ts';
import { uiBundle, uiHarness } from './helpers/ui-harness.ts';

const windows = fakeHost('win32');
/** Electron's app on Windows: the display languages, and a regional format that must not count. */
const app = (languages: string[], regional = 'zh-CN') => ({
  getPreferredSystemLanguages: () => languages,
  getSystemLocale: () => regional,
});
const argument = (languages: string[], regional?: string) => systemLanguagesArgument(app(languages, regional), windows);

test('only Windows pages get the display languages, which keep each language’s interface where it was', () => {
  let asked = 0;
  const counting = {
    getPreferredSystemLanguages: () => {
      asked++;
      return ['fr-FR'];
    },
  };
  for (const platform of ['darwin', 'linux'] as const)
    assert.deepEqual(systemLanguagesArgument(counting, fakeHost(platform)), []);
  assert.equal(asked, 0, 'other systems never ask Electron');
  assert.deepEqual(argument([]), []);
  assert.deepEqual(systemLanguagesArgument({}, windows), [], 'an Electron without the method passes nothing');
  const list = argument(['fr-FR', 'fr-FR', 'en-US', 'bad value', '', 'zh-Hant-TW']);
  assert.deepEqual(list, ['--pugport-system-languages=fr-FR,en-US,zh-Hant-TW']);
  assert.deepEqual(systemLanguagesFrom(['--other', ...list]), ['fr-FR', 'en-US', 'zh-Hant-TW']);
  assert.equal(systemLanguagesFrom(['--pugport-system-languages=']), undefined);
  assert.equal(systemLanguagesFrom([]), undefined);
  // Chromium without a French string file would report en-US first; the display languages still say French first,
  // so the interface language is the one it was before the Windows package lost those files.
  const french = systemLanguagesFrom(argument(['fr-FR']))!;
  assert.equal(defaultLocale(french), defaultLocale(['fr', 'fr-FR']));
  assert.notEqual(defaultLocale(french), defaultLocale(['en-US', 'fr-FR']));
  // English display with a Chinese (PRC) regional format stays English; the regional format is never read.
  assert.equal(defaultLocale(systemLanguagesFrom(argument(['en-US'], 'zh-CN'))!), 'en');
  assert.equal(defaultLocale(systemLanguagesFrom(argument(['zh-CN'], 'en-US'))!), 'zh-CN');
  for (const [display, expected] of [
    [['zh-HK'], 'zh-TW'],
    [['zh-CN', 'en-US'], 'zh-CN'],
    [['en-GB'], 'en'],
  ] as const)
    assert.equal(defaultLocale(systemLanguagesFrom(argument([...display]))!), expected);
});

test('runtimes are chosen for the host platform and this process architecture', () => {
  assert.deepEqual(runtimeTarget(fakeHost('win32'), 'x64'), { platform: 'win32', arch: 'x64' });
  assert.deepEqual(runtimeTarget(fakeHost('darwin'), 'arm64'), { platform: 'darwin', arch: 'arm64' });
});

const code = await uiBundle('src/ui/i18n.ts');

test('the page reads its language from the system list on Windows and from navigator.languages elsewhere', () => {
  const bridge = (systemLanguages: string[]) => ({
    window: {
      comboRunnerDesktop: { pickDirectory() {}, systemLanguages },
      addEventListener() {},
      removeEventListener() {},
    },
  });
  const navigator = { navigator: { languages: ['en-US', 'fr-FR'], language: 'en-US' } };
  // Windows without a French Chromium string file: navigator says English first, the system says French.
  let h = uiHarness(code, { ...navigator, ...bridge(['fr-FR']) });
  assert.equal(h.exports.currentLocale(), 'fr');
  h.unmount();
  // An unsupported system display language still wins over navigator.languages and falls back to zh-CN.
  h = uiHarness(code, { ...navigator, ...bridge(['de-DE']) });
  assert.equal(h.exports.currentLocale(), 'zh-CN');
  h.unmount();
  // macOS (an empty list) and a browser (no bridge) keep navigator.languages.
  h = uiHarness(code, { ...navigator, ...bridge([]) });
  assert.equal(h.exports.currentLocale(), 'en');
  h.unmount();
  h = uiHarness(code, navigator);
  assert.equal(h.exports.currentLocale(), 'en');
  h.unmount();
});
