import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  deliverySignalLimits,
  deliverySignals,
  isTestPath,
  testWeakeningNote,
  type DeliveryFile,
} from '../src/server/delivery-signals.ts';

const flagsOf = (files: DeliveryFile[], limits = deliverySignalLimits) =>
  deliverySignals(files, limits).flags.map(({ flag, path }) => `${flag} ${path}`);

test('test files are recognised by directory and file name only', () => {
  for (const path of [
    'tests/a.ts',
    'pkg/test/helper.js',
    'src/__tests__/x.tsx',
    'src/a.test.ts',
    'web/b.spec.js',
    'test_api.py',
    'pkg/api_test.py',
    'cmd/main_test.go',
  ])
    assert.equal(isTestPath(path), true, path);
  for (const path of ['src/a.ts', 'contest/a.ts', 'src/testing.ts', 'latest/notes.md', 'test.py', 'src/attest.go'])
    assert.equal(isTestPath(path), false, path);
});

test('each weakening pattern raises its own flag', () => {
  const modified = (path: string, before: string, after: string): DeliveryFile => ({
    path,
    status: 'modified',
    added: 1,
    removed: 1,
    before,
    after,
  });
  assert.deepEqual(
    flagsOf([
      { path: 'tests/gone.test.ts', status: 'deleted', removed: 3 },
      modified('tests/a.test.ts', "test('a', () => {});\n", "test.skip('a', () => {});\n"),
      modified('tests/b.test.ts', "it('b', () => {});\n", "xit('b', () => {});\n"),
      modified('tests/c.test.ts', "describe('c', () => {});\n", "xdescribe('c', () => {});\n"),
      modified('tests/d.test.ts', "test('d', () => {});\n", "test.todo('d');\n"),
      modified('tests/e.test.ts', "test('e', () => {});\n", "test('e', { skip: true }, () => {});\n"),
      modified('test_f.py', 'def test_f():\n', '@pytest.mark.skip(reason="x")\ndef test_f():\n'),
      modified('g_test.py', 'def test_g(self):\n', '@unittest.skip("x")\ndef test_g(self):\n'),
      modified('h_test.go', 'func TestH(t *testing.T) {\n', 'func TestH(t *testing.T) {\n\tt.Skip("x")\n'),
      modified('tests/i.test.ts', "test('i', () => {});\n", "test.only('i', () => {});\n"),
      modified(
        'tests/j.test.ts',
        'assert.equal(a, 1);\nexpect(b).toBe(2);\nassert.ok(c);\n',
        'assert.equal(a, 1);\nexpect(b).toBe(2);\n',
      ),
    ]),
    [
      'test-deleted tests/gone.test.ts',
      'skip-added tests/a.test.ts',
      'skip-added tests/b.test.ts',
      'skip-added tests/c.test.ts',
      'skip-added tests/d.test.ts',
      'skip-added tests/e.test.ts',
      'skip-added test_f.py',
      'skip-added g_test.py',
      'skip-added h_test.go',
      'only-added tests/i.test.ts',
      'assertions-reduced tests/j.test.ts',
    ],
  );
});

test('unchanged markers, more assertions and new tests without skips stay quiet', () => {
  const skipped = "test.skip('old', () => {});\nassert.ok(1);\n";
  assert.deepEqual(
    flagsOf([
      { path: 'tests/a.test.ts', status: 'modified', before: skipped, after: skipped + 'assert.ok(2);\n' },
      { path: 'tests/new.test.ts', status: 'added', after: "test('n', () => assert.ok(1));\n" },
    ]),
    [],
  );
  assert.deepEqual(flagsOf([{ path: 'tests/new.test.ts', status: 'added', after: "test.only('n', () => {});\n" }]), [
    'only-added tests/new.test.ts',
  ]);
});

test('non-test files are listed with their stats but never flagged', () => {
  const quality = deliverySignals([
    { path: 'src/gone.ts', status: 'deleted', removed: 9 },
    { path: 'src/a.ts', status: 'modified', added: 2, removed: 1, before: 'assert(x);\n', after: 'x.skip(1);\n' },
    { path: 'src/b.ts', status: 'renamed', previousPath: 'src/old.ts', added: 0, removed: 0 },
    { path: 'logo.png', status: 'added' },
  ]);
  assert.deepEqual(quality, {
    files: [
      { path: 'src/gone.ts', status: 'deleted', removed: 9 },
      { path: 'src/a.ts', status: 'modified', added: 2, removed: 1 },
      { path: 'src/b.ts', status: 'renamed', previousPath: 'src/old.ts', added: 0, removed: 0 },
      { path: 'logo.png', status: 'added' },
    ],
    testFiles: [],
    flags: [],
  });
  assert.equal(testWeakeningNote(quality), '');
});

test('renamed tests are flagged and compared with their previous text', () => {
  const body = "test('a', () => {\n  assert.ok(1);\n  assert.ok(2);\n});\n";
  const quality = deliverySignals([
    { path: 'tests/b.test.ts', status: 'renamed', previousPath: 'tests/a.test.ts', before: body, after: body },
    {
      path: 'tests/d.test.ts',
      status: 'renamed',
      previousPath: 'tests/c.test.ts',
      before: body,
      after: body.replace('  assert.ok(2);\n', ''),
    },
    { path: 'src/moved.ts', status: 'renamed', previousPath: 'tests/e.test.ts', before: body, after: body },
    { path: 'tests/f.test.ts', status: 'renamed', previousPath: 'src/f.ts', before: body, after: body },
  ]);
  assert.deepEqual(quality.testFiles, ['tests/b.test.ts', 'tests/d.test.ts', 'src/moved.ts', 'tests/f.test.ts']);
  assert.deepEqual(quality.flags, [
    { flag: 'test-renamed', path: 'tests/b.test.ts', previousPath: 'tests/a.test.ts' },
    { flag: 'test-renamed', path: 'tests/d.test.ts', previousPath: 'tests/c.test.ts' },
    { flag: 'assertions-reduced', path: 'tests/d.test.ts', previousPath: 'tests/c.test.ts' },
    { flag: 'test-renamed', path: 'src/moved.ts', previousPath: 'tests/e.test.ts' },
  ]);
  assert.match(testWeakeningNote(quality), /改名了 tests\/a\.test\.ts → tests\/b\.test\.ts/);
});

test('file, test-file and byte limits are reported instead of silently examined', () => {
  const limits = { files: 4, testFiles: 2, bytes: 100 };
  const files: DeliveryFile[] = [
    { path: 'tests/big.test.ts', status: 'modified', before: null, after: "test.skip('x');\n" },
    { path: 'tests/a.test.ts', status: 'modified', before: "test('a');\n", after: "test.skip('a');\n" },
    { path: 'tests/b.test.ts', status: 'deleted' },
    { path: 'src/a.ts', status: 'modified' },
    { path: 'tests/c.test.ts', status: 'deleted' },
  ];
  const quality = deliverySignals(files, limits);
  assert.deepEqual(
    quality.files.map((file) => file.path),
    ['tests/big.test.ts', 'tests/a.test.ts', 'tests/b.test.ts', 'src/a.ts'],
  );
  assert.deepEqual(quality.testFiles, ['tests/big.test.ts', 'tests/a.test.ts']);
  assert.deepEqual(flagsOf(files, limits), ['skip-added tests/a.test.ts']);
  assert.deepEqual(quality.capped, { files: 5, testFiles: 4, bytes: ['tests/big.test.ts'] });
  assert.equal(deliverySignals([]).capped, undefined);
});

test('the warning line names each finding and shortens long lists', () => {
  assert.equal(testWeakeningNote(undefined), '');
  assert.equal(
    testWeakeningNote({
      files: [],
      testFiles: [],
      flags: [
        { flag: 'test-deleted', path: 'tests/a.test.ts' },
        { flag: 'skip-added', path: 'tests/b.test.ts' },
      ],
    }),
    '⚠ 测试可能被削弱：删除了 tests/a.test.ts；新增跳过 tests/b.test.ts。请核对后再采纳。',
  );
  const many = Array.from({ length: 8 }, (_, i) => ({ flag: 'test-deleted' as const, path: `tests/${i}.test.ts` }));
  const note = testWeakeningNote({ files: [], testFiles: [], flags: many });
  assert.match(note, /删除了 tests\/5\.test\.ts 等 8 处。/);
  assert.doesNotMatch(note, /tests\/6\.test\.ts/);
});
