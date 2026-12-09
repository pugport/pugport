import assert from 'node:assert/strict';
import { test } from 'node:test';
import { defaultLocale } from '../src/shared/i18n/index.ts';
import { systemLanguagesArgument, systemLanguagesFrom } from '../src/shared/system-languages.ts';
import { uiBundle, uiHarness } from './helpers/ui-harness.ts';

test('only Windows pages get the system languages, which keep each language’s interface where it was', () => {
  assert.deepEqual(systemLanguagesArgument('darwin', ['fr-FR']), []);
  assert.deepEqual(systemLanguagesArgument('linux', ['fr-FR']), []);
  assert.deepEqual(systemLanguagesArgument('win32', []), []);
  const argument = systemLanguagesArgument('win32', ['fr-FR', 'fr-FR', 'en-US', 'bad value', 'zh-Hant-TW']);
  assert.deepEqual(argument, ['--pugport-system-languages=fr-FR,en-US,zh-Hant-TW']);
  assert.deepEqual(systemLanguagesFrom(['--other', ...argument]), ['fr-FR', 'en-US', 'zh-Hant-TW']);
  assert.equal(systemLanguagesFrom(['--pugport-system-languages=']), undefined);
  assert.equal(systemLanguagesFrom([]), undefined);
  // Chromium without a French string file would report en-US first; the system's own list still says French first,
  // so the interface language is the one it was before the Windows package lost those files.
  const french = systemLanguagesFrom(systemLanguagesArgument('win32', ['fr-FR', 'fr-FR']))!;
  assert.equal(defaultLocale(french), defaultLocale(['fr', 'fr-FR']));
  assert.notEqual(defaultLocale(french), defaultLocale(['en-US', 'fr-FR']));
  for (const [system, expected] of [
    [['zh-HK'], 'zh-TW'],
    [['zh-CN', 'en-US'], 'zh-CN'],
    [['en-GB'], 'en'],
  ] as const)
    assert.equal(defaultLocale(systemLanguagesFrom(systemLanguagesArgument('win32', system))!), expected);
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
