import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runFault } from '../src/server/run-fault.ts';
import { Workspace } from '../src/server/workspace.ts';
import type { RunRecord, Workflow } from '../src/shared/types.ts';

type Outcome = NonNullable<RunRecord['taskOutcome']>;
const failed = (patch: Partial<RunRecord> = {}) => ({ status: 'failed' as const, ...patch });
const reported = (status: Outcome['status'], source: Outcome['source'] = 'executor-report', summary?: string) =>
  failed({ taskOutcome: { status, source, summary } });
const check = (refusedWrite?: string) =>
  ({
    command: 'npm test',
    status: 'failed',
    exitCode: 1,
    output: '',
    ...(refusedWrite ? { receipt: { refusedWrite } } : {}),
  }) as RunRecord['verification'];

// Prose cannot classify a failure; only host outcome and adapter error codes can.
test('a failed run names whose fault it is from its record alone', () => {
  for (const [fault, runs] of Object.entries({
    none: [{ status: 'completed' }, { status: 'running' }, { status: 'queued' }, { status: 'waiting-approval' }],
    user: [
      { status: 'cancelled' },
      { status: 'cancelled', errorCode: 'runtime-timeout' },
      failed({ errorCode: 'operation-cancelled' }),
      // The executor asked a question and waits for the answer.
      reported('blocked', 'executor-tool'),
    ],
    account: [
      'quota-or-rate-limit',
      'authentication-required',
      'api-key-auth-or-configuration',
      'api-key-workspace-required',
      'runtime-model-unavailable',
      'api-budget-exhausted',
      'api-budget-expired',
      'api-budget-usage-unknown',
    ].map((errorCode) => failed({ errorCode })),
    policy: [failed({ errorCode: 'provider-refused' })],
    host: [
      { status: 'interrupted' },
      ...[
        'runtime-network-error',
        'runtime-timeout',
        'runtime-process-closed',
        'runtime-protocol-incompatible',
        'runtime-not-found',
        'runtime-permission-or-sandbox-error',
        'native-session-not-found',
        'a-code-nobody-knows',
      ].map((errorCode) => failed({ errorCode })),
      reported('unverified', 'file-receipts'),
      reported('blocked', 'native-permission'),
      failed({ verification: check('C:/Fixture/cache') }),
    ],
    work: [
      failed(),
      reported('partial'),
      reported('failed'),
      reported('dropped'),
      failed({ verification: check() }),
      failed({
        verification: check(),
        taskOutcome: { status: 'unverified', source: 'file-receipts' },
      }),
      reported('partial', 'executor-report', '仅完成技能工具说明；技能测试被临时文件重命名 EPERM 阻碍。'),
      reported('partial', 'executor-report', '创建依赖 junction 遭系统拒绝，需解决写入权限。'),
      reported('partial', 'executor-report', '此前 git init 遭权限拒绝，按要求未重试。'),
      reported('partial', 'executor-report', '完成 Codex 错误详情及一项回归测试；其余指定实现、测试尚未完成。'),
      failed({ error: 'Error: EACCES: permission denied, open .git/index.lock' }),
    ],
  } satisfies Record<ReturnType<typeof runFault>, Parameters<typeof runFault>[0][]>))
    for (const run of runs) assert.equal(runFault(run), fault, JSON.stringify(run));
});

test('only bad work of its own makes an executor count as struggling', () => {
  const struggling = (patch: Partial<RunRecord>, workflow: Partial<Workflow> = {}) => {
    const runs = [1, 2, 3].map((n) => ({
      id: `run-${n}`,
      workflowId: 'flow',
      startedAt: new Date(Date.now() - n * 60_000).toISOString(),
      route: { runtimeId: 'codex-a', kind: 'general' },
      ...patch,
    }));
    const workspace = Object.assign(Object.create(Workspace.prototype), {
      store: { list: () => [{ id: 'flow', runIds: [], ...workflow }] },
      controller: { store: { runSummaries: () => runs } },
    });
    return workspace.strugglingImpl();
  };
  assert.deepEqual(struggling(reported('partial')), { general: ['codex-a'] });
  assert.deepEqual(struggling(failed({ verification: check() })), { general: ['codex-a'] });
  for (const fault of [
    failed({ errorCode: 'quota-or-rate-limit' }),
    failed({ errorCode: 'runtime-network-error' }),
    failed({ errorCode: 'provider-refused' }),
    { status: 'cancelled' as const },
    { status: 'completed' as const },
  ])
    assert.deepEqual(struggling(fault), {}, JSON.stringify(fault));
  // Reviewing another executor's result, or reading an image for it, is not a task of that kind.
  const review = { delegation: { role: 'reviewer' } } as Partial<Workflow>;
  assert.deepEqual(struggling(reported('failed'), review), {});
  assert.deepEqual(struggling({ ...reported('failed'), visualAssistant: true }), {});
  // Work that finished but was sent back by a review still counts.
  const sentBack = { runIds: ['same'], review: { verdict: 'redo' } } as Partial<Workflow>;
  assert.deepEqual(struggling({ id: 'same', status: 'completed' }, sentBack), { general: ['codex-a'] });
});
