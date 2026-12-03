import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  deliveryQualityNote,
  deliverySignalLimits,
  deliverySignals,
  isTestPath,
  type DeliveryFile,
} from '../src/server/delivery-signals.ts';
import { createTranslator } from '../src/shared/i18n/index.ts';
import english from '../src/shared/i18n/en.json' with { type: 'json' };
import traditional from '../src/shared/i18n/zh-Hant.json' with { type: 'json' };

const flagsOf = (files: DeliveryFile[], limits = deliverySignalLimits) =>
  deliverySignals(files, limits).flags.map(({ flag, path, tests }) => [flag, path, ...(tests ?? [])].join(' '));
const modified = (path: string, before: string, after: string): DeliveryFile => ({
  path,
  status: 'modified',
  before,
  after,
});
const js = (...cases: string[]) => `import assert from 'node:assert/strict';\n${cases.join('')}`;
const jsTest = (name: string, body = '  assert.ok(1);\n', head = `test('${name}', `) => `${head}() => {\n${body}});\n`;

test('only test file names count as tests; fixtures, helpers and snapshots do not', () => {
  for (const path of ['src/a.test.ts', 'web/b.spec.js', 'test_api.py', 'pkg/api_test.py', 'cmd/main_test.go'])
    assert.equal(isTestPath(path), true, path);
  for (const path of [
    'tests/fixtures/data.json',
    'tests/helpers/fake-host.ts',
    'src/__tests__/__snapshots__/a.test.ts.snap',
    'tests/conftest.py',
    'src/testing.ts',
    'test.py',
  ])
    assert.equal(isTestPath(path), false, path);
  assert.deepEqual(
    flagsOf([
      { path: 'tests/fixtures/data.json', status: 'deleted' },
      { path: 'tests/helpers/fake-host.ts', status: 'deleted' },
    ]),
    [],
  );
  assert.deepEqual(flagsOf([{ path: 'tests/a.test.ts', status: 'deleted' }]), ['test-deleted tests/a.test.ts']);
});

test('a test renamed within test names is compared, not flagged; one renamed out of them is flagged', () => {
  const body = js(jsTest('a', '  assert.ok(1);\n  assert.ok(2);\n'));
  assert.deepEqual(
    flagsOf([
      { path: 'tests/unit/a.test.ts', previousPath: 'tests/a.test.ts', status: 'renamed', before: body, after: body },
      { path: 'tests/old/b.ts', previousPath: 'tests/b.test.ts', status: 'renamed' },
      {
        path: 'tests/c2.test.ts',
        previousPath: 'tests/c.test.ts',
        status: 'renamed',
        before: body,
        after: body.replace('  assert.ok(2);\n', ''),
      },
    ]),
    ['test-renamed tests/old/b.ts', 'assertions-reduced tests/c2.test.ts a'],
  );
});

test('a skip in a newly added test or file is not flagged; .only always is', () => {
  const before = js(jsTest('existing'));
  const platform = jsTest(
    'windows only',
    '  assert.ok(1);\n',
    "test('windows only', { skip: process.platform !== 'win32' }, ",
  );
  const runtime = "test('mac only', (t) => {\n  if (!mac) return t.skip('mac only');\n  assert.ok(1);\n});\n";
  assert.deepEqual(
    flagsOf([
      modified('tests/a.test.ts', before, before + platform + runtime),
      { path: 'tests/new.test.ts', status: 'added', after: js(jsTest('new', '', "test.skip('new', ")) },
      modified('tests/b.test.ts', before, before + jsTest('focused', '  assert.ok(2);\n', "test.only('focused', ")),
      { path: 'tests/c.test.ts', status: 'added', after: "describe('c', () => {\n  fit('x', () => {});\n});\n" },
      modified('test_model.py', 'def test_fit():\n    model.fit(x)\n', 'def test_fit():\n    model.fit(y)\n'),
    ]),
    ['only-added tests/b.test.ts', 'only-added tests/c.test.ts'],
  );
});

test('a skip that lands on a test that ran before is flagged with its name', () => {
  const before = js(jsTest('kept'), jsTest('skipped'), jsTest('already skipped', '', "test.skip('already skipped', "));
  const swap = (to: string) => before.replace("test('skipped', ", to);
  const cases: [string, string][] = [
    ['tests/a.test.ts', swap("test.skip('skipped', ")],
    ['tests/b.test.ts', swap("xit('skipped', ")],
    ['tests/c.test.ts', before.replace("test('skipped', () => {\n  assert.ok(1);\n});", "test.todo('skipped');")],
    ['tests/d.test.ts', swap("test.skipIf(isCi)('skipped', ")],
    ['tests/e.test.ts', swap("test.skip.each([[1]])('skipped', ")],
    ['tests/f.test.ts', swap("test('skipped', { todo: true }, ")],
    ['tests/g.test.ts', swap("test(\n  'skipped',\n  { skip: !linux },\n  ")],
    ['tests/h.test.ts', before.replace("test('skipped', () => {\n", "test('skipped', (t) => {\n  t.skip('later');\n")],
  ];
  assert.deepEqual(
    flagsOf([
      ...cases.map(([path, after]) => modified(path, before, after)),
      modified(
        'test_i.py',
        'def test_skipped():\n    assert 1\n',
        '@pytest.mark.skip(reason="x")\ndef test_skipped():\n    assert 1\n',
      ),
      modified(
        'j_test.go',
        'func TestSkipped(t *testing.T) {\n}\n',
        'func TestSkipped(t *testing.T) {\n\tt.Skip("x")\n}\n',
      ),
    ]).filter((flag) => flag.startsWith('skip')),
    [
      ...cases.map(([path]) => `skip-added ${path} skipped`),
      'skip-added test_i.py test_skipped',
      'skip-added j_test.go TestSkipped',
    ],
  );
  assert.deepEqual(flagsOf([modified('tests/z.test.ts', before, swap("test('skipped', { skip: false }, "))]), []);
});

test('assertions are counted without comments and compared per test', () => {
  const three = '  assert.equal(a, 1);\n  assert.equal(b, 2);\n  assert.equal(c, 3);\n';
  const before = js(jsTest('values', three), jsTest('other'));
  const quality = deliverySignals([
    modified('tests/commented.test.ts', before, before.replace('  assert.equal(b, 2);', '  // assert.equal(b, 2);')),
    modified('tests/blocked.test.ts', before, before.replace('  assert.equal(c, 3);', '  /* assert.equal(c, 3); */')),
    modified('tests/merged.test.ts', before, before.replace(three, '  assert.deepEqual([a, b, c], [1, 2, 3]);\n')),
    modified('tests/removed.test.ts', before, js(jsTest('values', three))),
    modified('tests/renamed-case.test.ts', before, before.replace("test('other'", "test('other renamed'")),
    modified(
      'test_py.py',
      'def test_x():\n    assert a\n    assert b\n',
      'def test_x():\n    assert a\n    # assert b\n',
    ),
  ]);
  assert.deepEqual(
    quality.tests.map(({ path, assertions }) => `${path} ${assertions?.before} → ${assertions?.after}`),
    [
      'tests/commented.test.ts 4 → 3',
      'tests/blocked.test.ts 4 → 3',
      'tests/merged.test.ts 4 → 2',
      'tests/removed.test.ts 4 → 3',
      'tests/renamed-case.test.ts 4 → 4',
      'test_py.py 2 → 1',
    ],
  );
  assert.deepEqual(
    quality.flags.map(({ flag, path, tests }) => [flag, path, ...(tests ?? [])].join(' ')),
    [
      'assertions-reduced tests/commented.test.ts values',
      'assertions-reduced tests/blocked.test.ts values',
      'assertions-reduced tests/removed.test.ts other',
      'assertions-reduced test_py.py test_x',
    ],
  );
  assert.match(deliveryQualityNote(quality), /断言减少 tests\/commented\.test\.ts（4 → 3）/);
});

test('the note says how much was checked when a limit cut the check short', () => {
  const limits = { files: 3, testFiles: 2, bytes: 100 };
  const files: DeliveryFile[] = [
    { path: 'tests/big.test.ts', status: 'modified', before: null, after: "test('x', () => {});\n" },
    { path: 'tests/a.test.ts', status: 'modified', before: "test('a', () => {});\n", after: "test('a', () => {});\n" },
    { path: 'src/a.ts', status: 'modified' },
    { path: 'tests/c.test.ts', status: 'deleted' },
  ];
  const quality = deliverySignals(files, limits);
  assert.deepEqual(quality.coverage, { checked: 1, total: 3, tooLarge: ['tests/big.test.ts'] });
  assert.equal(quality.totalFiles, 4);
  assert.deepEqual(
    quality.files.map((file) => file.path),
    ['tests/big.test.ts', 'tests/a.test.ts', 'src/a.ts'],
  );
  assert.deepEqual(quality.flags, []);
  assert.equal(deliveryQualityNote(quality), '测试检查不完整：只检查了 1/3 个测试文件，其余没有检查。');
  const flagged = deliverySignals([{ path: 'tests/b.test.ts', status: 'deleted' }, ...files], limits);
  assert.equal(
    deliveryQualityNote(flagged),
    '⚠ 测试可能被削弱：删除了测试文件 tests/b.test.ts。只检查了 1/4 个测试文件，请核对后再采纳。',
  );
  const untouched = deliverySignals([{ path: 'a.ts', status: 'added' }]);
  assert.equal(deliveryQualityNote(untouched), '');
  assert.equal(deliveryQualityNote(untouched, true), '本次交付没有改动测试文件。');
});

test('the note translates fully into English and Traditional Chinese', () => {
  const quality = deliverySignals([
    { path: 'tests/a.test.ts', status: 'deleted' },
    { path: 'tests/old.ts', previousPath: 'tests/b.test.ts', status: 'renamed' },
    modified('tests/c.test.ts', js(jsTest('c')), js(jsTest('c', '  assert.ok(1);\n', "test.skip('c', "))),
    { path: 'tests/d.test.ts', status: 'added', after: js(jsTest('d', '', "test.only('d', ")) },
    modified('tests/e.test.ts', js(jsTest('e', '  assert.ok(1);\n  assert.ok(2);\n')), js(jsTest('e'))),
  ]);
  const many = deliverySignals(
    Array.from({ length: 8 }, (_, i): DeliveryFile => ({ path: `tests/${i}.test.ts`, status: 'deleted' })),
    { ...deliverySignalLimits, testFiles: 7 },
  );
  const toEnglish = createTranslator(english);
  const toTraditional = createTranslator(traditional);
  for (const note of [
    deliveryQualityNote(quality),
    deliveryQualityNote(many),
    deliveryQualityNote(deliverySignals([]), true),
    deliveryQualityNote(deliverySignals([modified('tests/x.test.ts', '', '')]), true),
    deliveryQualityNote({ ...quality, flags: [], coverage: { checked: 1, total: 2 } }),
  ]) {
    const translated = toEnglish(note);
    assert.ok(translated, note);
    assert.doesNotMatch(translated, /[㐀-鿿]/, `${note}\n${translated}`);
    assert.ok(toTraditional(note), note);
  }
  assert.equal(
    toEnglish(deliveryQualityNote(quality)),
    '⚠ Tests may have been weakened: deleted test file tests/a.test.ts, renamed so it no longer runs as a test: tests/b.test.ts → tests/old.ts, skipped existing tests in tests/c.test.ts, added .only in tests/d.test.ts, fewer assertions in tests/e.test.ts (2 → 1). Review before accepting.',
  );
  assert.match(
    toEnglish(deliveryQualityNote(many))!,
    /tests\/5\.test\.ts, 1 more\. Only 7 of 8 test files were checked\./,
  );
  assert.match(toTraditional(deliveryQualityNote(quality))!, /刪除了測試檔案|刪除了測試文件/);
});
