import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AppState, RunRecord, Workflow, ConversationMessage } from '../src/shared/types.ts';
import { executorTasks, executorStatus } from '../src/ui/executor-activity.ts';
import { DatabaseSync } from 'node:sqlite';
import { WorkspaceStore } from '../src/server/workspace-store.ts';

const stamp = '2026-10-28T12:00:00Z';
const run = (id: string, runtimeId: string, status: RunRecord['status'] = 'running') =>
  ({ id, route: { runtimeId }, status, startedAt: stamp, workflowId: id }) as RunRecord;
const flow = (id: string, status: Workflow['status'], runtimeId?: string) =>
  ({ id, conversationId: id, status, phase: 'plan', input: { runtimeId }, runIds: [id], createdAt: stamp }) as Workflow;
const state = (extra: Partial<AppState> = {}) =>
  ({ runs: [], workflows: [], conversationMessages: [], conversations: [], ...extra }) as AppState;

test('CLI, managed account and same-provider API cards use exact routed identities, never labels or provider names', () => {
  const runs = [
    run('local', 'codex'),
    run('work', 'codex-work'),
    run('api', 'api-anthropic'),
    run('api2', 'api-anthropic-2'),
  ];
  runs[1]!.account = { id: 'different-account-id', label: 'Codex', provider: 'codex' };
  runs[2]!.apiProvider = 'anthropic';
  const tasks = executorTasks(state({ runs, workflows: [flow('local', 'planning')] }));
  for (const [id, expected] of [
    ['codex', 'local'],
    ['codex-work', 'work'],
    ['api-anthropic', 'api'],
    ['api-anthropic-2', 'api2'],
  ]) {
    assert.deepEqual(
      tasks.get(id!)?.map((task) => task.id),
      [expected],
    );
    assert.deepEqual(executorStatus(tasks.get(id!)), { status: 'running', count: 1 });
  }
  assert.equal(tasks.get('codex')![0]!.phase, '正在拆解');
  assert.equal(tasks.has('anthropic'), false);
  assert.equal(tasks.has('different-account-id'), false);
});

test('running wins over waiting, errors win over both, settled runs never count', () => {
  const tasks = executorTasks(
    state({
      runs: [
        run('r', 'a'),
        run('w', 'a', 'waiting-approval'),
        run('q', 'a', 'queued'),
        ...(['completed', 'failed', 'cancelled', 'interrupted'] as const).map((s) => run(s, 'a', s)),
      ],
    }),
  ).get('a')!;
  assert.deepEqual(executorStatus(tasks), { status: 'running', count: 1 });
  assert.deepEqual(executorStatus(tasks.filter((t) => t.status === 'waiting')), { status: 'waiting', count: 2 });
  assert.deepEqual(executorStatus(tasks, '需要登录'), { status: 'error', count: 0 });
  assert.deepEqual(executorStatus([]), { status: 'ready', count: 0 });
});

test('only assigned queued/quota/approval workflows count, without duplicating their live runs', () => {
  const workflows = [
    flow('queue', 'queued', 'codex'),
    flow('quota', 'waiting-resource', 'codex'),
    flow('approve', 'waiting-approval', 'codex'),
    flow('auto', 'queued'),
    flow('done', 'completed', 'codex'),
    { ...flow('deleted', 'queued', 'codex'), deletedAt: stamp },
  ];
  const tasks = executorTasks(state({ workflows, runs: [run('approve', 'codex', 'waiting-approval')] }));
  assert.deepEqual(executorStatus(tasks.get('codex')), { status: 'waiting', count: 3 });
  assert.equal([...tasks.values()].flat().length, 3);
});

test('an unfinished message of a removed agent is not live work', () => {
  const message = {
    id: 'old',
    conversationId: 'chat',
    createdAt: stamp,
    externalAgent: { agentId: 'muse', name: 'Muse', status: 'working' },
  } as ConversationMessage;
  assert.equal(executorTasks(state({ conversationMessages: [message] })).size, 0);
});
