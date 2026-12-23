import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  conversationFlow,
  flowApprovals,
  flowChooser,
  flowFamily,
  flowStretches,
  flowUsage,
  membersByStretch,
  mergeLiveRuns,
  type FlowTask,
} from '../src/shared/conversation-flow.ts';
import { traceRecords } from '../src/shared/conversation-trace.ts';
import type { ConversationMessage, RunEvent, RunRecord, Workflow } from '../src/shared/types.ts';
import { flowRecordLoader, type FlowRecordState } from '../src/ui/trajectory/flow-records.ts';
import { nextTurn } from './helpers/ui-harness.ts';

const at = (minute: number) => new Date(Date.UTC(2026, 11, 20, 14) + minute * 60_000).toISOString();
function workflow(id: string, minute: number, patch: Partial<Workflow> = {}): Workflow {
  return {
    id,
    conversationId: 'chat',
    projectId: 'project',
    userMessageId: `${id}-ask`,
    input: { content: `Do ${id}`, mode: 'auto', permissionMode: 'read-only', executionPolicy: 'cli-first' },
    status: 'completed',
    phase: 'summarize',
    plan: [],
    runIds: [`${id}-run`],
    memoryExcerpt: '',
    createdAt: at(minute),
    updatedAt: at(minute + 1),
    ...patch,
  };
}
const child = (id: string, parentId: string, minute: number, patch: Partial<Workflow['delegation'] & object> = {}) =>
  workflow(id, minute, { delegation: { parentId, role: 'worker', requestId: id, ...patch } });
function run(id: string, minute: number, patch: Partial<RunRecord> = {}): RunRecord {
  return {
    id,
    prompt: 'Synthetic',
    projectPath: '/Synthetic',
    kind: 'routine',
    status: 'completed',
    route: { runtimeId: 'codex', model: 'fixture', kind: 'routine', reasons: [], warnings: [] },
    startedAt: at(minute),
    endedAt: at(minute + 1),
    output: '',
    events: [],
    ...patch,
  };
}
const message = (
  id: string,
  role: 'user' | 'assistant',
  minute: number,
  patch: Partial<ConversationMessage> = {},
): ConversationMessage => ({ id, conversationId: 'chat', role, content: id, createdAt: at(minute), ...patch });
const tool = (name: string, id: string, minute: number, status = 'completed', input: object = {}): RunEvent[] => [
  { type: 'tool', at: at(minute), data: { tool: name, toolCallId: id, status: 'started', arguments: input } },
  { type: 'tool', at: at(minute + 0.1), data: { tool: name, toolCallId: id, status, result: status } },
];
const numbered = (events: RunEvent[]) => events.map((event, index) => ({ ...event, seq: index + 1 }));
const flow = (workflows: Workflow[], messages: ConversationMessage[] = []) =>
  conversationFlow(traceRecords('chat', workflows, messages), messages);
const shape = (task: FlowTask): unknown => (task.members.length ? { [task.id]: task.members.map(shape) } : task.id);

test('every turn is listed once, oldest first; members nest under the task that called them', () => {
  const turns = flow(
    [
      workflow('later', 30),
      child('grandchild', 'member', 12),
      child('member', 'pack', 11),
      workflow('pack', 10),
      workflow('continued', 20, { parentWorkflowId: 'pack' }),
      workflow('removed', 5, { deletedAt: at(40) }),
      workflow('stopped', 25, { status: 'cancelled', runIds: [] }),
    ],
    [message('imported', 'user', 1), message('imported-reply', 'assistant', 2)],
  );
  assert.deepEqual(
    turns.map((turn) => (turn.kind === 'task' ? shape(turn) : turn.id)),
    ['imported', 'removed', { pack: [{ member: ['grandchild'] }] }, 'continued', 'stopped', 'later'],
    'a continuation is a turn of its own; removed and never-started turns stay',
  );
  assert.equal(turns[0]!.kind === 'message' && turns[0]!.replies[0]!.id, 'imported-reply');
});

test('members whose parent is missing, or whose chain is a circle, stay visible on their own', () => {
  const turns = flow([child('orphan', 'gone', 1), child('a', 'b', 2), child('b', 'a', 3), child('below', 'a', 4)]);
  assert.deepEqual(
    turns.map((turn) => turn.id),
    ['orphan', 'a', 'b', 'below'],
  );
});

test('answers, notices and what the user added land on their turn, and never count as loose messages', () => {
  const [turn, ...rest] = flow(
    [workflow('one', 1, { finalMessageId: 'final' })],
    [
      message('one-ask', 'user', 1),
      message('early', 'assistant', 2, { workflowId: 'one' }),
      message('final', 'assistant', 3),
      message('notice', 'assistant', 4, { workflowId: 'one', systemNotice: { text: 'Synthetic' } }),
      message('added', 'user', 2, { steering: { runId: 'one-run', status: 'accepted' } }),
    ],
  );
  assert.equal(rest.length, 0);
  assert.ok(turn?.kind === 'task');
  assert.equal(turn.reply?.id, 'final');
  assert.equal(turn.notice?.id, 'notice');
  assert.deepEqual(
    turn.supplements.map((item) => item.id),
    ['added'],
  );
});

test('a reply without a task does not join a message from before another turn', () => {
  const turns = flow([workflow('between', 2)], [message('old', 'user', 1), message('late', 'assistant', 3)]);
  assert.deepEqual(
    turns.map((turn) => turn.id),
    ['old', 'between', 'late'],
  );
});

test('a change of AI keeps its recorded reason; one without a record says so; the same AI again is a retry', () => {
  const task = workflow('one', 0, { runIds: ['a', 'b', 'c', 'd'] });
  const on = (runtimeId: string) => ({ route: { ...run('x', 0).route, runtimeId } });
  const stretches = flowStretches(task, [
    run('a', 0, { status: 'failed' }),
    run('b', 1, { ...on('claude'), relay: { fromRunId: 'a', fromRuntimeId: 'codex', reason: 'quota' } }),
    run('c', 2, on('claude')),
    run('d', 3, on('grok')),
  ]);
  assert.deepEqual(
    stretches.map((stretch) => stretch.change && [stretch.change.kind, stretch.chooser]),
    [undefined, ['handoff', 'handoff'], ['again', 'auto'], ['unrecorded', 'auto']],
  );
  const change = stretches[1]!.change;
  assert.ok(change?.kind === 'handoff' && change.reason === 'quota' && change.fromRun?.id === 'a');
});

test('two steps of one plan given to different AIs are not a handoff', () => {
  const step = (id: string) =>
    ({
      id,
      title: `Part ${id}`,
      runIds: [id],
      status: 'completed',
      dependsOn: [],
    }) as unknown as Workflow['plan'][number];
  const task = workflow('one', 0, { plan: [step('p1'), step('p2')] });
  const stretches = flowStretches(task, [
    run('planner', 0),
    run('p1', 1, { stepId: 'p1' }),
    run('p2', 2, { stepId: 'p2', route: { ...run('x', 0).route, runtimeId: 'claude' } }),
  ]);
  assert.deepEqual(
    stretches.map((stretch) => [stretch.duty, stretch.planStep, stretch.change?.kind]),
    [
      ['planning', undefined, undefined],
      [undefined, 'Part p1', undefined],
      [undefined, 'Part p2', undefined],
    ],
  );
});

test('who chose the AI comes from the record, and a lead’s pick is never shown as the user’s', () => {
  const pick = (patch: Partial<Workflow>, record: Partial<RunRecord> = {}) =>
    flowChooser(workflow('one', 0, patch), run('r', 0, record), 'pinned');
  const by = (patch: object) => ({ delegation: { parentId: 'p', role: 'worker' as const, requestId: 'r', ...patch } });
  assert.equal(pick({}), 'you');
  assert.equal(pick({ replyRouting: 'manual' }), 'you');
  assert.equal(pick({ replyRouting: 'auto' }), 'auto', 'a continued automatic task stays automatic');
  assert.equal(pick(by({ agent: { label: 'Codex', runtimeId: 'codex' } })), 'lead');
  assert.equal(pick(by({ agent: { label: 'Research' } })), 'auto');
  assert.equal(pick(by({ review: { round: 1 } })), 'review');
  assert.equal(pick(by({ groupTurn: { member: 'executor:codex' } })), 'you');
  assert.equal(pick({}, { relay: { fromRunId: 'x', fromRuntimeId: 'claude', reason: 'selection' } }), 'you');
});

test('steps are counted by kind, a permission question is one entry in its place, and the answer is no step', () => {
  const ask = (status: string, minute: number): RunEvent => ({
    type: 'approval',
    at: at(minute),
    data: { approvalId: 'ask', tool: 'Bash', status },
  });
  const [stretch] = flowStretches(workflow('one', 0), [
    run('one-run', 0, {
      output: 'Answer',
      events: numbered([
        ...tool('read_file', '1', 1, 'completed', { path: '/Synthetic/a.ts' }),
        ...tool('read_file', '2', 2, 'completed', { path: '/Synthetic/b.ts' }),
        ask('requested', 3),
        ask('approved', 3.5),
        ...tool('bash', '3', 4, 'failed', { command: 'npm test' }),
      ]),
    }),
  ]);
  assert.deepEqual(stretch!.counts, [
    ['read', 2],
    ['run', 1],
  ]);
  assert.equal(stretch!.stepCount, 3);
  assert.deepEqual(
    stretch!.entries.map((entry) => (entry.kind === 'approval' ? `${entry.tool}:${entry.status}` : entry.step.kind)),
    ['read', 'read', 'Bash:approved', 'run'],
  );
  assert.equal(stretch!.failed.length, 1);
  assert.equal(stretch!.answer, 'Answer');
});

test('an unanswered permission question waits only while its run is alive', () => {
  const events: RunEvent[] = [
    { type: 'approval', at: at(1), data: { approvalId: 'ask', tool: 'Edit', status: 'requested' } },
  ];
  assert.equal(flowApprovals({ events, status: 'waiting-approval' })[0]!.status, 'waiting');
  assert.equal(flowApprovals({ events, status: 'interrupted' })[0]!.status, 'unanswered');
});

test('a broadcast copy shows its saved counts; a full record with dropped events is marked incomplete', () => {
  const storySummary = {
    stepCount: 5,
    toolCallCount: 4,
    sourceCount: 0,
    fileChangeCount: 0,
    failedStepCount: 0,
    outcome: 'completed' as const,
  };
  const task = workflow('one', 0);
  const [short] = flowStretches(task, [run('one-run', 0, { summary: true, storySummary })]);
  assert.deepEqual([short!.stepCount, short!.summaryOnly, short!.incomplete], [4, true, false]);
  const [old] = flowStretches(task, [run('one-run', 0, { eventsDropped: 3 })]);
  assert.deepEqual([old!.summaryOnly, old!.incomplete], [false, true]);
});

test('members stand under the AI that was at work when they were called', () => {
  const [pack] = flow([workflow('pack', 0), child('first', 'pack', 1), child('second', 'pack', 6)]);
  assert.ok(pack?.kind === 'task');
  const stretches = flowStretches(pack.record.workflow, [run('a', 0), run('b', 5)]);
  assert.deepEqual(
    membersByStretch(stretches, pack.members).map((group) => group.map((item) => item.id)),
    [['first'], ['second']],
  );
  assert.deepEqual(
    flowFamily(pack).map((item) => item.id),
    ['pack', 'first', 'second'],
  );
});

test('live runs update the saved ones without losing their steps, and usage adds only what was reported', () => {
  const saved = run('a', 0, { events: numbered(tool('bash', '1', 1)), output: 'Saved' });
  const live = new Map([
    ['a', run('a', 0, { summary: true, status: 'completed' })],
    ['b', run('b', 1, { status: 'running' })],
  ]);
  const merged = mergeLiveRuns(['a', 'b', 'missing'], [saved], live);
  assert.deepEqual(
    merged.map((item) => [item.id, item.events.length, item.output]),
    [
      ['a', 2, 'Saved'],
      ['b', 0, ''],
    ],
  );
  assert.deepEqual(flowUsage(merged), {});
  const usage: RunEvent[] = [{ type: 'usage', at: at(1), seq: 1, data: { inputTokens: 100, outputTokens: 20 } }];
  assert.deepEqual(flowUsage([run('a', 0, { events: usage }), run('b', 1)]), { tokens: 120 });
});

test('records load three at a time; a passed turn is dropped, a failed one is retried alone, a changed one reread', async () => {
  const states = new Map<string, FlowRecordState>();
  const open = new Map<string, { done: () => void; fail: () => void }>();
  const started: string[] = [];
  const loader = flowRecordLoader((id, state) => states.set(id, state));
  const request = (id: string, version = '1') => ({
    id,
    version,
    load: () => {
      started.push(id);
      return new Promise<NonNullable<FlowRecordState['record']>>((resolve, reject) =>
        open.set(id, {
          done: () => resolve({ workflow: workflow(id, 0), runs: [], relatedRuns: [] }),
          fail: () => reject(new Error('Synthetic failure')),
        }),
      );
    },
  });
  for (const id of ['a', 'b', 'c', 'd', 'e']) loader.want(request(id));
  assert.deepEqual(started, ['a', 'b', 'c']);
  loader.skip('d');
  open.get('a')!.fail();
  await nextTurn();
  assert.deepEqual(started, ['a', 'b', 'c', 'e'], 'the turn that was scrolled past is not read');
  assert.equal(states.get('a')?.status, 'failed');
  loader.want(request('a'));
  open.get('b')!.done();
  await nextTurn();
  assert.equal(started.length, 4, 'the same failed version is not asked for again by itself');
  loader.retry(request('a'));
  assert.equal(started.at(-1), 'a');
  loader.want(request('b', '2'));
  open.get('c')!.done();
  await nextTurn();
  assert.equal(started.at(-1), 'b');
  assert.ok(states.get('b')?.record, 'what was loaded stays while a newer copy is read');
  loader.close();
  open.get('e')!.done();
  await nextTurn();
  assert.equal(states.get('e')?.status, 'loading', 'nothing arrives in a closed view');
});
