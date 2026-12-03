import type { DeliveryQuality, DeliveryQualityFlag } from '../shared/managed-worktrees.ts';

export type DeliveryFile = DeliveryQuality['files'][number] & {
  /** Test file text on each side; null when that side exceeds the byte limit and was not read. */
  before?: string | null;
  after?: string | null;
};

export const deliverySignalLimits = { files: 200, testFiles: 50, bytes: 256 * 1024 };

export const isTestPath = (path: string) =>
  /(^|\/)(tests?|__tests__)\//.test(path) ||
  /\.(test|spec)\.[^/]+$/.test(path) ||
  /(^|\/)test_[^/]*\.py$/.test(path) ||
  /_test\.(py|go)$/.test(path);

const touchesTests = (file: DeliveryFile) =>
  isTestPath(file.path) || (file.previousPath !== undefined && isTestPath(file.previousPath));

/** The test files whose text is examined; callers read text only for these. */
export function examinedTests(files: DeliveryFile[], limits = deliverySignalLimits) {
  return files.slice(0, limits.files).filter(touchesTests).slice(0, limits.testFiles);
}

// node:test's `{ skip: true }` and `{ only: true }` options are included because this repository uses node:test.
const skipMarker =
  /\.skip\s*\(|\bx(?:it|describe)\s*\(|\b(?:test|it)\.todo\s*\(|@pytest\.mark\.skip|@unittest\.skip|\bt\.Skip(?:f|Now)?\s*\(|\bskip\s*:\s*(?:true\b|['"`])/g;
const onlyMarker = /\.only\s*\(|\bonly\s*:\s*true\b/g;
const assertion = /\bassert|\bexpect\s*\(/;
const count = (text: string, marker: RegExp) => text.match(marker)?.length ?? 0;
const assertionLines = (text: string) => text.split('\n').filter((line) => assertion.test(line)).length;

export function deliverySignals(files: DeliveryFile[], limits = deliverySignalLimits): DeliveryQuality {
  const tests = examinedTests(files, limits);
  const flags: DeliveryQuality['flags'] = [];
  const oversized: string[] = [];
  for (const file of tests) {
    const at = { path: file.path, ...(file.previousPath !== undefined ? { previousPath: file.previousPath } : {}) };
    const flag = (name: DeliveryQualityFlag) => flags.push({ flag: name, ...at });
    if (file.status === 'deleted') {
      flag('test-deleted');
      continue;
    }
    if (file.status === 'renamed' && file.previousPath !== undefined && isTestPath(file.previousPath))
      flag('test-renamed');
    if (file.before === null || file.after === null) {
      oversized.push(file.path);
      continue;
    }
    const before = file.status === 'added' ? '' : file.before;
    if (before === undefined || file.after === undefined) continue;
    if (count(file.after, skipMarker) > count(before, skipMarker)) flag('skip-added');
    if (count(file.after, onlyMarker) > count(before, onlyMarker)) flag('only-added');
    if (assertionLines(file.after) < assertionLines(before)) flag('assertions-reduced');
  }
  const testTotal = files.filter(touchesTests).length;
  const capped = {
    ...(files.length > limits.files ? { files: files.length } : {}),
    ...(testTotal > tests.length ? { testFiles: testTotal } : {}),
    ...(oversized.length ? { bytes: oversized } : {}),
  };
  return {
    files: files.slice(0, limits.files).map(({ before: _before, after: _after, ...file }) => file),
    testFiles: tests.map((file) => file.path),
    flags,
    ...(Object.keys(capped).length ? { capped } : {}),
  };
}

const labels: Record<DeliveryQualityFlag, string> = {
  'test-deleted': '删除了',
  'test-renamed': '改名了',
  'skip-added': '新增跳过',
  'only-added': '新增 .only',
  'assertions-reduced': '减少断言',
};

/** One line for the lead and reviewers; empty when nothing suggests weakened tests. */
export function testWeakeningNote(quality?: DeliveryQuality) {
  const flags = quality?.flags ?? [];
  if (!flags.length) return '';
  const shown = flags
    .slice(0, 6)
    .map(
      ({ flag, path, previousPath }) =>
        `${labels[flag]} ${flag === 'test-renamed' ? `${previousPath} → ${path}` : path}`,
    );
  return `⚠ 测试可能被削弱：${shown.join('；')}${flags.length > shown.length ? ` 等 ${flags.length} 处` : ''}。请核对后再采纳。`;
}
