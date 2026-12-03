import type { DeliveryFileStatus, DeliveryQuality, DeliveryQualityFlag } from '../shared/managed-worktrees.ts';

export type DeliveryFile = {
  path: string;
  status: DeliveryFileStatus;
  previousPath?: string;
  /** Test file text on each side; null when that side exceeds the byte limit and was not read. */
  before?: string | null;
  after?: string | null;
};

export const deliverySignalLimits = { files: 200, testFiles: 50, bytes: 256 * 1024 };

/** By file name only: fixtures, helpers and snapshots under a tests/ folder are not tests. */
export const isTestPath = (path: string) =>
  /(?:^|\/)(?:[^/]*\.(?:test|spec)\.[^/.]+|test_[^/]*\.py|[^/]*_test\.(?:py|go))$/.test(path);

const touchesTests = (file: DeliveryFile) =>
  isTestPath(file.path) || (file.previousPath !== undefined && isTestPath(file.previousPath));
/** Deleted tests, and tests renamed to a name that no longer runs, are judged by status alone. */
const leavesTests = (file: DeliveryFile) =>
  file.status === 'deleted' || (file.status === 'renamed' && !isTestPath(file.path));

/** The test files this check covers, in delivery order. */
export const checkedTests = (files: DeliveryFile[], limits = deliverySignalLimits) =>
  files.filter(touchesTests).slice(0, limits.testFiles);
export const needsText = (file: DeliveryFile) => !leavesTests(file);

// Name group 2 in each: JS/TS test calls (with chains such as .skip.each or .skipIf(...)), Python, Go.
const declarations = [
  /\b(?:test|it|describe|suite|context|xit|xtest|xdescribe|fit|fdescribe)(?:\.\w+(?:\([^()]*\))?)*\s*\(\s*(['"`])((?:\\.|(?!\1)[^\\\n]){0,500})\1/g,
  /(?:^[ \t]*@[^\n]*\n)*^[ \t]*(?:async[ \t]+)?def[ \t]+()(test\w*)/gm,
  /\bfunc\s+()(Test\w*)\s*\(/g,
];
const headSkip =
  /\.skip\b|\bskipIf\s*\(|\bx(?:it|test|describe)\b|\.todo\b|\b(?:skip|todo)\s*:(?!\s*false\b)|@pytest\.mark\.skip|@unittest\.skip/;
const bodySkip = /\bt\.(?:skip|todo|Skip(?:f|Now)?)\s*\(|\bpytest\.skip\s*\(|\.skipTest\s*\(/;
const onlyMarker = /\.only\b|(?<![\w$.])f(?:it|describe)\s*\(|\bonly\s*:\s*true\b/g;
const assertion = /\bassert(?:\w*\s*\(|\.\w|\s+[^\s=:,)])|\bexpect\s*\(/;

const stripComments = (text: string, python: boolean) =>
  python ? text.replace(/#.*$/gm, '') : text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(?<![:\\])\/\/.*$/gm, '');

type TestCase = { running: number; skipped: number; asserts: string[] };

/** Test cases by name; the unnamed entry holds code before the first test. */
function parse(text: string, python: boolean) {
  const code = stripComments(text, python);
  const starts = declarations
    .flatMap((pattern) =>
      [...code.matchAll(pattern)].map((match) => {
        const nameAt = match[0].lastIndexOf(match[2]!);
        return {
          at: match.index,
          prefix: match[0].slice(0, nameAt),
          nameEnd: match.index + nameAt + match[2]!.length,
          name: match[2]!,
        };
      }),
    )
    .sort((a, b) => a.at - b.at);
  const segments = [{ at: 0, prefix: '', nameEnd: 0, name: '' }, ...starts];
  const cases = new Map<string, TestCase>();
  let total = 0;
  segments.forEach((segment, i) => {
    const end = segments[i + 1]?.at ?? code.length;
    const rest = code.slice(segment.nameEnd, end);
    const stop = rest.search(/=>|\bfunction\b/);
    const line = rest.indexOf('\n');
    // The test name is left out so a name that mentions "skip" does not read as one.
    const head = segment.prefix + rest.slice(0, stop >= 0 ? stop : line >= 0 ? line : rest.length);
    const skipped = segment.name !== '' && (headSkip.test(head) || bodySkip.test(rest));
    const asserts = code
      .slice(segment.at, end)
      .split('\n')
      .filter((text) => assertion.test(text) && !/^\s*(?:import|from)\b/.test(text))
      .map((text) => text.trim().replace(/\s+/g, ' '));
    const entry = cases.get(segment.name) ?? { running: 0, skipped: 0, asserts: [] };
    if (segment.name) entry[skipped ? 'skipped' : 'running']++;
    entry.asserts.push(...asserts);
    total += asserts.length;
    cases.set(segment.name, entry);
  });
  return { cases, asserts: total, only: code.match(onlyMarker)?.length ?? 0 };
}

const missingFrom = (lines: string[], other: string[]) => {
  const left = new Map<string, number>();
  for (const line of other) left.set(line, (left.get(line) ?? 0) + 1);
  return lines.filter((line) => {
    const count = left.get(line) ?? 0;
    if (count) left.set(line, count - 1);
    return !count;
  }).length;
};

export function deliverySignals(files: DeliveryFile[], limits = deliverySignalLimits): DeliveryQuality {
  const flags: DeliveryQuality['flags'] = [];
  const tests: DeliveryQuality['tests'] = [];
  const tooLarge: string[] = [];
  for (const file of checkedTests(files, limits)) {
    const at = { path: file.path, ...(file.previousPath !== undefined ? { previousPath: file.previousPath } : {}) };
    const flag = (name: DeliveryQualityFlag, names?: string[]) =>
      flags.push({ flag: name, ...at, ...(names?.length ? { tests: names.slice(0, 10) } : {}) });
    if (leavesTests(file)) {
      flag(file.status === 'deleted' ? 'test-deleted' : 'test-renamed');
      tests.push({ ...at, status: file.status });
      continue;
    }
    const beforeText = file.status === 'added' ? '' : file.before;
    if (beforeText == null || file.after == null) {
      if (beforeText === null || file.after === null) tooLarge.push(file.path);
      continue;
    }
    const python = file.path.endsWith('.py');
    const was = parse(beforeText, python);
    const now = parse(file.after, python);
    tests.push({ ...at, status: file.status, assertions: { before: was.asserts, after: now.asserts } });
    if (now.only > was.only) flag('only-added');
    const skipped = [...now.cases].filter(([name, current]) => {
      const previous = was.cases.get(name);
      return !!name && !!previous && current.skipped > previous.skipped && current.running < previous.running;
    });
    if (skipped.length)
      flag(
        'skip-added',
        skipped.map(([name]) => name),
      );
    // A test is weakened when it lost assertion lines without gaining a new one, or disappeared.
    const weakened = [...was.cases].filter(([name, previous]) => {
      const current = now.cases.get(name)?.asserts ?? [];
      return missingFrom(previous.asserts, current) > 0 && missingFrom(current, previous.asserts) === 0;
    });
    if (now.asserts < was.asserts && weakened.length)
      flag('assertions-reduced', weakened.map(([name]) => name).filter(Boolean));
  }
  return {
    files: files
      .slice(0, limits.files)
      .map(({ path, status, previousPath }) => ({ path, status, ...(previousPath ? { previousPath } : {}) })),
    ...(files.length > limits.files ? { totalFiles: files.length } : {}),
    tests,
    coverage: {
      checked: tests.length,
      total: files.filter(touchesTests).length,
      ...(tooLarge.length ? { tooLarge } : {}),
    },
    flags,
  };
}

const describeFlag = (quality: DeliveryQuality, { flag, path, previousPath }: DeliveryQuality['flags'][number]) => {
  if (flag === 'test-deleted') return `删除了测试文件 ${path}`;
  if (flag === 'test-renamed') return `测试文件改名后不再运行 ${previousPath} → ${path}`;
  if (flag === 'skip-added') return `跳过了原有测试 ${path}`;
  if (flag === 'only-added') return `新增 .only ${path}`;
  const counts = quality.tests.find((test) => test.path === path)?.assertions;
  return `断言减少 ${path}（${counts?.before ?? '?'} → ${counts?.after ?? '?'}）`;
};

/**
 * One line for the lead and reviewers: findings, and whether only part of the tests were checked.
 * Empty when there is nothing to warn about, unless `always` asks for the all-clear line too.
 */
export function deliveryQualityNote(quality?: DeliveryQuality, always = false): string {
  if (!quality?.flags || !quality.coverage) return '';
  const { checked, total } = quality.coverage;
  const items = quality.flags.slice(0, 6).map((flag) => describeFlag(quality, flag));
  if (quality.flags.length > 6) items.push(`另有 ${quality.flags.length - 6} 处`);
  if (items.length)
    return checked < total
      ? `⚠ 测试可能被削弱：${items.join('、')}。只检查了 ${checked}/${total} 个测试文件，请核对后再采纳。`
      : `⚠ 测试可能被削弱：${items.join('、')}。请核对后再采纳。`;
  if (checked < total) return `测试检查不完整：只检查了 ${checked}/${total} 个测试文件，其余没有检查。`;
  if (!always) return '';
  return total ? `已检查本次交付改动的 ${total} 个测试文件，未发现测试被削弱。` : '本次交付没有改动测试文件。';
}
