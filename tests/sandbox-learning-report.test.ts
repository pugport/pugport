import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, writeFile, readFile, access, rm, realpath, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  parseLearningReport,
  readLearningReport,
  groupLearningEntries,
  deleteRetainedEtl,
} from '../src/server/sandbox/learning-report.ts';
import { LearningStore } from '../src/server/sandbox/learning-store.ts';
import { desktopPermissionChange } from '../src/server/permission-change.ts';
import type { Workspace } from '../src/server/workspace.ts';

test('learning confirmation shows only added grants and caps its list at twenty', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'sandbox-confirm-test-'));
  try {
    const store = new LearningStore(directory);
    const report = parseLearningReport({
      denials: Array.from({ length: 24 }, (_, i) => ({
        resource: `C:/synthetic/${i}`,
        resourceType: i === 1 ? 'network' : 'file',
        accessType: ['Read', 'Connect', 'Write', 'Execute'][i % 4],
      })),
    });
    store.record({ provider: 'pi', observedAt: 'synthetic', groups: [], ...report });
    await store.adopt('pi', [report.entries[0].id]);
    const workspace = { controller: { sandboxLearning: store } } as unknown as Workspace;
    const description = await desktopPermissionChange(
      workspace,
      {
        kind: 'sandbox-adopt',
        provider: 'pi',
        ids: report.entries.map((entry) => entry.id),
      },
      false,
    );
    assert.equal(description.split('\n').length, 23);
    assert.ok(!description.includes('C:/synthetic/0（'));
    assert.match(description, /C:\/synthetic\/1（网络）/);
    assert.match(description, /C:\/synthetic\/2（写）/);
    assert.match(description, /C:\/synthetic\/3（执行）/);
    assert.match(description, /C:\/synthetic\/4（读）/);
    assert.ok(description.endsWith('另有 3 项'));
    assert.equal(
      await desktopPermissionChange(
        workspace,
        {
          kind: 'sandbox-adopt',
          provider: 'pi',
          ids: [report.entries[0].id],
        },
        false,
      ),
      '',
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('learning rows are validated, deduplicated by resource/access, capped and grouped', () => {
  const rows = [
    { resource: 'C:\\Tools\\one', resourceType: 'File', accessType: 'Read', pid: 42 },
    { resource: 'C:\\Tools\\one', resourceType: 'File', accessType: 'Read', pid: 43 },
    { resource: 'C:\\Tools\\one', resourceType: 'File', accessType: 'Write' },
    { resource: 'C:\\Tools\\two', resourceType: 'File', accessType: 'Execute' },
    { resource: '192.0.2.1:443', resourceType: 'Network', accessType: 'Connect' },
    { resource: null },
  ];
  const report = parseLearningReport({ denials: rows });
  assert.equal(report.entries.length, 4);
  assert.ok(!JSON.stringify(report).includes('pid'));
  const groups = groupLearningEntries(report.entries);
  assert.deepEqual([groups[0].label, groups[0].read, groups[0].write, groups[0].execute], ['C:\\Tools', 1, 1, 1]);
  assert.equal(groups[1].label, '192.0.2.1:443');
  assert.deepEqual(
    [parseLearningReport({ denials: rows }, 2).entries.length, parseLearningReport({ denials: rows }, 2).truncated],
    [2, true],
  );
  const large = parseLearningReport({
    denials: Array.from({ length: 10002 }, (_, i) => ({
      resource: `C:\\test\\${i}`,
      accessType: 'Read',
      resourceType: 'File',
    })),
  });
  assert.equal(large.entries.length, 10000);
  assert.equal(large.truncated, true);
});
test('read reports, remove retained ETL even on parse failure, and persist only checked observed entries', async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'sandbox-report-test-')));
  try {
    const row = { resource: '192.0.2.1:443', resourceType: 'network', accessType: 'connect' };
    await writeFile(join(directory, 'denials.json'), JSON.stringify({ denials: [row] }));
    await writeFile(join(directory, 'retained.etl'), 'synthetic');
    const report = await readLearningReport(directory, 'pi');
    await assert.rejects(access(join(directory, 'retained.etl')));
    const store = new LearningStore(directory);
    store.record(report);
    store.record(report);
    assert.equal(store.list()[0].entries.length, 1);
    await assert.rejects(store.adopt('../escape', [report.entries[0].id]));
    await assert.rejects(store.adopt('pi', ['unobserved']));
    assert.deepEqual(await store.adopt('pi', [report.entries[0].id]), { adopted: 1 });
    const saved = JSON.parse(await readFile(join(directory, 'sandbox', 'policies', 'pi.json'), 'utf8'));
    assert.deepEqual(saved.entries, report.entries);
    await writeFile(join(directory, 'denials.json'), '{');
    await writeFile(join(directory, 'failed.etl'), 'synthetic');
    await assert.rejects(readLearningReport(directory, 'pi'));
    await assert.rejects(access(join(directory, 'failed.etl')));
    const etl = join(directory, 'metadata.etl');
    await writeFile(etl, 'synthetic');
    await deleteRetainedEtl({ captureDenialsError: { message: 'fixture', etlPath: etl } });
    await assert.rejects(access(etl));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('read the per-process reports MXC SDK 1.1.0 writes instead of denials.json and ignore its verbose log', async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'sandbox-report-test-')));
  try {
    const row = (resource: string) => ({ resource, resourceType: 'File', accessType: 'read', pid: 1, filetime: 1 });
    // Names and shapes as observed from a real 1.1.0 capture run on Windows.
    await writeFile(
      join(directory, 'denials.198364_a41f5ea3d247d73cb2a4bc2d5f653f9a.json'),
      JSON.stringify({
        denials: [row('C:\\synthetic\\one.txt'), row('C:\\synthetic\\two.txt')],
        summary: { exitCode: 0, totalDenials: 2, deniedResourcesTruncated: false },
      }),
    );
    await writeFile(
      join(directory, 'denials.38904_6cb800df457567bbcbc79f9a8f9c2304.json'),
      JSON.stringify({
        denials: [row('C:\\synthetic\\two.txt'), row('C:\\synthetic\\three.txt')],
        summary: { exitCode: 0, totalDenials: 2, deniedResourcesTruncated: true },
      }),
    );
    await writeFile(
      join(directory, 'denials.198364_a41f5ea3d247d73cb2a4bc2d5f653f9a.verbose.json'),
      JSON.stringify({ version: 1, signatures: [], summary: {}, denials: [row('C:\\synthetic\\verbose.txt')] }),
    );
    await writeFile(join(directory, 'retained.etl'), 'synthetic');
    const report = await readLearningReport(directory, 'pi');
    assert.deepEqual(
      report.entries.map((entry) => entry.resource),
      ['C:\\synthetic\\one.txt', 'C:\\synthetic\\two.txt', 'C:\\synthetic\\three.txt'],
    );
    assert.equal(report.truncated, true);
    await assert.rejects(access(join(directory, 'retained.etl')));
    await rm(join(directory, 'denials.38904_6cb800df457567bbcbc79f9a8f9c2304.json'));
    await rm(join(directory, 'denials.198364_a41f5ea3d247d73cb2a4bc2d5f653f9a.json'));
    await assert.rejects(readLearningReport(directory, 'pi'), /missing-sandbox-report/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('defence in depth in the report folder: foreign, malformed or over-budget files neither add rows nor discard the real reports', async () => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'sandbox-report-test-')));
  try {
    const document = (...resources: string[]) =>
      JSON.stringify({
        denials: resources.map((resource) => ({ resource, resourceType: 'File', accessType: 'read' })),
        summary: { deniedResourcesTruncated: false },
      });
    const real = 'denials.198364_a41f5ea3d247d73cb2a4bc2d5f653f9a.json';
    await writeFile(join(directory, real), document('C:\\synthetic\\real.txt'));
    // Names the native runtime never writes are not read at all.
    for (const name of ['denials.x.json', 'denials.1.json', 'denials.1_abc.json', 'denials.extra.verbose.json'])
      await writeFile(join(directory, name), document('C:\\synthetic\\planted.txt'));
    const clean = await readLearningReport(directory, 'pi');
    assert.deepEqual(
      clean.entries.map((entry) => entry.resource),
      ['C:\\synthetic\\real.txt'],
    );
    assert.equal(clean.truncated, false);

    // A malformed report with a native-looking name is skipped and the result is marked incomplete.
    await writeFile(join(directory, 'denials.1_00000000000000000000000000000000.json'), '{');
    const skipped = await readLearningReport(directory, 'pi');
    assert.deepEqual(
      skipped.entries.map((entry) => entry.resource),
      ['C:\\synthetic\\real.txt'],
    );
    assert.equal(skipped.truncated, true);

    // Over the 32 MiB total, the reports already read are kept and the rest is marked incomplete.
    const padding = ' '.repeat(17 * 1024 * 1024);
    await writeFile(
      join(directory, 'denials.1_00000000000000000000000000000000.json'),
      document('C:\\synthetic\\a.txt') + padding,
    );
    await writeFile(
      join(directory, 'denials.2_00000000000000000000000000000000.json'),
      document('C:\\synthetic\\b.txt') + padding,
    );
    const budget = await readLearningReport(directory, 'pi');
    assert.deepEqual(
      budget.entries.map((entry) => entry.resource),
      ['C:\\synthetic\\real.txt', 'C:\\synthetic\\a.txt'],
    );
    assert.equal(budget.truncated, true);

    // Only when no report is usable does the run fail.
    await rm(join(directory, real));
    await rm(join(directory, 'denials.2_00000000000000000000000000000000.json'));
    await writeFile(join(directory, 'denials.1_00000000000000000000000000000000.json'), '{');
    await assert.rejects(readLearningReport(directory, 'pi'), /invalid-sandbox-report/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('a report folder replaced by a junction is neither read nor cleaned through', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sandbox-report-link-')));
  try {
    const target = join(root, 'agent-controlled');
    await mkdir(target);
    const planted = 'denials.1_00000000000000000000000000000000.json';
    await writeFile(
      join(target, planted),
      JSON.stringify({
        denials: [{ resource: 'C:\\synthetic\\planted.txt', resourceType: 'File', accessType: 'write' }],
      }),
    );
    await writeFile(join(target, 'trace.etl'), 'synthetic');
    const report = join(root, 'report');
    await symlink(target, report, 'junction');
    await assert.rejects(readLearningReport(report, 'pi'), /unsafe-sandbox-report-directory/);
    // Nothing was removed through the link either.
    await access(join(target, planted));
    await access(join(target, 'trace.etl'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a real report folder reached through an OS path alias higher up is read; a linked report root is not', async () => {
  // Like macOS /var -> /private/var or a Windows 8.3 temp name: the folder and its parent are real, an ancestor is not.
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sandbox-report-alias-')));
  try {
    const real = join(root, 'real');
    const reports = join(real, 'reports');
    await mkdir(join(reports, 'run'), { recursive: true });
    await symlink(real, join(root, 'alias'), 'junction');
    const report = (resource: string) =>
      JSON.stringify({ denials: [{ resource, resourceType: 'network', accessType: 'connect' }] });
    await writeFile(join(reports, 'run', 'denials.json'), report('192.0.2.7:443'));
    const result = await readLearningReport(join(root, 'alias', 'reports', 'run'), 'pi');
    assert.deepEqual(
      result.entries.map((entry) => entry.resource),
      ['192.0.2.7:443'],
    );
    // The report root itself replaced by a link is still refused.
    await mkdir(join(real, 'run'));
    await writeFile(join(real, 'run', 'denials.json'), report('198.51.100.7:443'));
    await symlink(real, join(root, 'linked-root'), 'junction');
    await assert.rejects(readLearningReport(join(root, 'linked-root', 'run'), 'pi'), /unsafe-sandbox-report-directory/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('HTTP learning adoption only keeps or removes existing grants and rechecks at the commit', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'sandbox-narrowing-test-'));
  try {
    const store = new LearningStore(directory);
    const report = parseLearningReport({
      denials: [
        { resource: 'C:/synthetic/one', resourceType: 'file', accessType: 'read' },
        { resource: 'C:/synthetic/two', resourceType: 'file', accessType: 'write' },
      ],
    });
    store.record({ provider: 'pi', observedAt: 'synthetic', groups: [], ...report });
    const ids = report.entries.map((entry) => entry.id);
    assert.throws(() => store.assertAdoptNarrowing('pi', ids), { status: 403 });
    await store.adopt('pi', ids);
    store.assertAdoptNarrowing('pi', ids);
    await store.adopt('pi', [ids[0]], true);
    assert.throws(() => store.assertAdoptNarrowing('pi', ids), { status: 403 });
    await assert.rejects(store.adopt('pi', ids, true), { status: 403 });
    const saved = JSON.parse(await readFile(join(directory, 'sandbox', 'policies', 'pi.json'), 'utf8'));
    assert.deepEqual(
      saved.entries.map((entry: { id: string }) => entry.id),
      [ids[0]],
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test('stale and invalid learning selections show an actionable error', () => {
  const store = new LearningStore('synthetic-unused');
  for (const [provider, ids] of [
    ['invalid', []],
    ['pi', []],
    ['pi', ['stale']],
  ] as const) {
    assert.throws(() => store.selection(provider, [...ids]), { message: '学习记录已变化，请刷新后重试。' });
  }
});
