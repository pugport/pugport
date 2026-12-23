import assert from 'node:assert/strict';
import test from 'node:test';
import type { Provider, RunRecord, RuntimeTarget, Workflow } from '../src/shared/types.ts';
import { swarmMembers } from '../src/ui/SwarmWorkspace.tsx';
import {
  PACK_MIN_SPAN_MS,
  buildPackTimeline,
  packTicks,
  placePackBars,
  type PackBar,
  type PackTimelineInput,
} from '../src/ui/pug-pack/pack-timeline.ts';

const t0 = Date.parse('2026-12-22T06:00:00.000Z');
const minute = 60_000;
const at = (minutes: number) => new Date(t0 + minutes * minute).toISOString();
const target = (id: string, provider: Provider, extra: Partial<RuntimeTarget> = {}) =>
  ({ id, provider, label: id, ...extra }) as RuntimeTarget;
const targets = [
  target('claude', 'claude'),
  target('codex', 'codex'),
  target('codex-2', 'codex'),
  target('deepseek', 'pi', { gateway: 'api' }),
  target('desk-model', 'pi', { gateway: 'api' }),
  target('gemini', 'gemini'),
];

function task(id: string, extra: Partial<Workflow> = {}, parentId?: string, dependsOn?: string[]): Workflow {
  return {
    id,
    conversationId: 'c',
    projectId: 'p',
    userMessageId: `${id}-u`,
    input: { content: `Task ${id}`, mode: 'build', permissionMode: 'read-only', executionPolicy: 'cli-first' },
    status: 'running',
    phase: 'execute',
    plan: [],
    runIds: [],
    memoryRevision: 0,
    memoryExcerpt: '',
    createdAt: at(0),
    updatedAt: at(0),
    ...(parentId
      ? {
          delegation: {
            parentId,
            requestId: id,
            role: 'worker',
            agent: { label: id },
            ...(dependsOn ? { dependsOn } : {}),
          },
        }
      : {}),
    ...extra,
  } as Workflow;
}
function run(id: string, workflowId: string, runtimeId: string, from: number, to?: number, extra = {}): RunRecord {
  return {
    id,
    workflowId,
    prompt: '',
    projectPath: '/synthetic',
    kind: 'general',
    status: to === undefined ? 'running' : 'completed',
    route: { runtimeId, model: 'm', effort: 'medium', kind: 'general', reasons: [], warnings: [] },
    startedAt: at(from),
    ...(to === undefined ? {} : { endedAt: at(to) }),
    output: '',
    events: [],
    ...extra,
  } as RunRecord;
}
const build = (workflows: Workflow[], runs: RunRecord[], now: number, extra: Partial<PackTimelineInput> = {}) =>
  buildPackTimeline({
    members: swarmMembers(workflows, runs, targets),
    runs,
    workflows,
    targets,
    now: t0 + now * minute,
    ...extra,
  });
const lane = (data: ReturnType<typeof build>, id: string) => data.lanes.find((item) => item.id === id)!;

test('a recorded relay to another service gives two bars and one handoff', () => {
  const data = build(
    [task('root'), task('design', {}, 'root')],
    [
      run('r', 'root', 'claude', 0),
      run('d1', 'design', 'claude', 2, 10, { status: 'failed' }),
      run('d2', 'design', 'codex', 10.2, undefined, {
        relay: { fromRunId: 'd1', fromRuntimeId: 'claude', reason: 'quota' },
      }),
    ],
    20,
  );
  const bars = lane(data, 'design').bars;
  assert.deepEqual(
    bars.map((bar) => [bar.service, bar.state, bar.start - t0, bar.end! - t0]),
    [
      ['claude', 'failed', 2 * minute, 10 * minute],
      ['codex', 'running', 10.2 * minute, 20 * minute],
    ],
  );
  assert.deepEqual(bars[1]!.handoff, { from: { service: 'claude' }, reason: 'quota' });
  assert.equal(lane(data, 'design').service, 'codex');
  assert.equal(data.axis?.now, t0 + 20 * minute);
  assert.ok(data.axis!.end > data.axis!.now!);
  assert.deepEqual(data.sources, [{ service: 'claude' }, { service: 'codex' }]);
});

test('a switch without a recorded relay, or between two accounts of one service, is not called a handoff', () => {
  const data = build(
    [task('root'), task('a', {}, 'root'), task('b', {}, 'root')],
    [
      run('a1', 'a', 'claude', 0, 5),
      run('a2', 'a', 'codex', 5, 9),
      run('b1', 'b', 'codex', 0, 5),
      run('b2', 'b', 'codex-2', 5.01, 9, { relay: { fromRunId: 'b1', fromRuntimeId: 'codex', reason: 'quota' } }),
    ],
    10,
  );
  assert.deepEqual(
    lane(data, 'a').bars.map((bar) => [bar.service, bar.handoff]),
    [
      ['claude', undefined],
      ['codex', undefined],
    ],
  );
  assert.equal(lane(data, 'b').bars.length, 1);
  assert.deepEqual(lane(data, 'b').bars[0]!.runIds, ['b1', 'b2']);
});

test('members that have not started get no bar, and wait only on unfinished known members', () => {
  const data = build(
    [
      task('root'),
      task('done', { status: 'completed' }, 'root'),
      task('busy', {}, 'root'),
      task('next', { status: 'queued' }, 'root', ['done', 'busy', 'someone-elsewhere']),
      task('free', { status: 'queued' }, 'root', ['done']),
    ],
    [run('r', 'root', 'claude', 0), run('d', 'done', 'codex', 1, 2), run('b', 'busy', 'codex', 1)],
    5,
  );
  assert.deepEqual(lane(data, 'next').bars, []);
  assert.deepEqual(lane(data, 'next').dependsOn, ['done', 'busy']);
  assert.deepEqual(lane(data, 'next').waitsOn, ['busy']);
  assert.equal(lane(data, 'next').status, 'waiting-on');
  assert.equal(lane(data, 'free').status, 'queued');
});

test('statuses keep failed, stopped, interrupted and waiting for you apart', () => {
  const status = (extra: Partial<Workflow>) => lane(build([task('root', extra)], [], 1), 'root').status;
  assert.equal(status({ status: 'running' }), 'working');
  assert.equal(status({ status: 'waiting-approval' }), 'needs-you');
  assert.equal(status({ status: 'completed' }), 'done');
  assert.equal(status({ status: 'failed' }), 'failed');
  assert.equal(status({ status: 'cancelled' }), 'stopped');
  assert.equal(status({ status: 'interrupted' }), 'interrupted');
  assert.equal(status({ status: 'interrupted', stopped: true }), 'stopped');
  assert.equal(status({ status: 'blocked' }), 'blocked');
});

test('missing times are never filled in', () => {
  assert.equal(build([task('root', { status: 'queued' })], [], 5).axis, undefined);
  // Cut off without an end: the task's recorded end closes it, otherwise the end stays unknown.
  const cut = run('r', 'root', 'claude', 1, undefined, { status: 'interrupted' });
  const ended = build([task('root', { status: 'interrupted', endedAt: at(4) })], [cut], 60);
  assert.equal(ended.lanes[0]!.bars[0]!.end, t0 + 4 * minute);
  const open = build([task('root', { status: 'interrupted' })], [cut], 60);
  assert.equal(open.lanes[0]!.bars[0]!.end, undefined);
  assert.equal(open.axis?.now, undefined, 'a finished pack has no "now"');
  // The task started but its runs are not loaded: at work, by an unknown service.
  const bare = build([task('root', { startedAt: at(1) })], [], 5).lanes[0]!;
  assert.deepEqual(
    [bare.bars.length, bare.bars[0]!.service, bare.bars[0]!.provider, bare.service],
    [1, undefined, undefined, undefined],
  );
});

test('services: API cards, models on this computer, and others under their own name', () => {
  const services = (runtimeId: string) =>
    build([task('root')], [run('r', 'root', runtimeId, 0)], 5, { localTargetIds: new Set(['desk-model']) }).sources;
  assert.deepEqual(services('deepseek'), [{ service: 'api' }]);
  assert.deepEqual(services('desk-model'), [{ service: 'local' }]);
  assert.deepEqual(services('gemini'), [{ provider: 'gemini' }]);
  assert.deepEqual(services('removed-account'), []);
});

test('a continued member keeps one lane with its earlier attempt; helper runs are left out', () => {
  const data = build(
    [
      task('root'),
      task('one', { status: 'completed' }, 'root'),
      task('two', { parentWorkflowId: 'one' }, 'root'),
      task('other', {}, 'root'),
    ],
    [
      run('r1', 'one', 'codex', 0, 5),
      run('r2', 'two', 'codex', 30),
      run('v', 'other', 'claude', 0, 1, { visualAssistant: true }),
      run('q', 'other', 'claude', 0, 1, { status: 'queued' }),
    ],
    40,
  );
  assert.deepEqual(
    lane(data, 'one').bars.map((bar) => bar.runIds),
    [['r1'], ['r2']],
  );
  assert.deepEqual(lane(data, 'other').bars, []);
});

test('bars stay visible and never cover each other, from seconds within hours to a full row', () => {
  const bar = (id: string, start: number, end: number) => ({ id, runIds: [], start, end, state: 'done' }) as PackBar;
  const check = (bars: PackBar[], axis: { start: number; end: number }) => {
    const placed = placePackBars(bars, axis);
    let edge = 0;
    for (const item of placed) {
      assert.ok(item.width >= Math.min(1.4, 100 / bars.length) - 1e-9);
      assert.ok(item.left >= edge - 1e-9);
      edge = item.left + item.width;
    }
    assert.ok(edge <= 100 + 1e-9);
    return placed;
  };
  const day = { start: 0, end: 10 * 3_600_000 };
  assert.ok(Math.abs(check([bar('a', 1_800_000, 1_803_000)], day)[0]!.left - 5) < 1e-9);
  check(
    Array.from({ length: 6 }, (_, i) => bar(`b${i}`, i * 4_000, i * 4_000 + 2_000)),
    day,
  );
  check(
    Array.from({ length: 6 }, (_, i) => bar(`e${i}`, day.end - 24_000 + i * 4_000, day.end - 22_000 + i * 4_000)),
    day,
  );
  check(
    Array.from({ length: 120 }, (_, i) => bar(`m${i}`, i * 1_000, i * 1_000 + 500)),
    day,
  );
});

test('the axis has a shortest length and few round times at any scale', () => {
  const young = build([task('root')], [run('r', 'root', 'claude', 0)], 0.05);
  assert.ok(young.axis!.end - young.axis!.start >= PACK_MIN_SPAN_MS);
  for (const span of [minute, 27 * minute, 312 * minute, 3 * 1440 * minute, 90 * 1440 * minute]) {
    const axis = { start: t0 + 24_000, end: t0 + 24_000 + span };
    const { step, ticks } = packTicks(axis, 6, 0);
    assert.ok(ticks.length >= 2 && ticks.length <= 7, `${ticks.length} ticks for ${span}`);
    assert.equal(ticks[0], axis.start);
    for (const tick of ticks.slice(1)) assert.ok(tick % step === 0 && tick < axis.end);
  }
});
