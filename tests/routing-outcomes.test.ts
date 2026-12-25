import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import {
  readRoutingOutcomeInputs,
  routingOutcomeMarkdown,
  routingOutcomeReport,
  routingOutcomeTasks,
  type OutcomeInputs,
  type OutcomeRun,
  type OutcomeWorkflow,
} from '../src/server/routing-outcomes.ts';
import { Store } from '../src/server/store.ts';
import { UsageLedger } from '../src/server/usage.ts';
import { WorkspaceStore } from '../src/server/workspace-store.ts';
import type { RunRecord, Workflow } from '../src/shared/types.ts';
import { parseArguments } from '../scripts/routing-outcome-report.mts';

const at = (time: string) => `2026-11-20T${time}.000Z`;
const flow = (id: string, extra: Partial<OutcomeWorkflow> = {}): OutcomeWorkflow => ({
  id,
  status: 'completed',
  createdAt: at('09:00:00'),
  ...extra,
});
const laya = (difficulty: 'simple' | 'standard' | 'complex', tier: string, effort: string) =>
  ({
    inference: { status: 'ok', choices: { difficulty, task_type: 'coding' } },
    policy: { suggestedTier: tier, suggestedEffort: effort },
  }) as OutcomeWorkflow['laya'];
const step = (
  id: string,
  workflowId: string,
  runtimeId: string,
  extra: Partial<OutcomeRun> & { tier?: 'light' | 'standard' | 'strong'; effort?: string } = {},
): OutcomeRun => {
  const { tier = 'standard', effort = 'medium', ...rest } = extra;
  return {
    id,
    workflowId,
    stepId: 'step1',
    startedAt: at('10:00:00'),
    route: { runtimeId, model: `${runtimeId}-model`, effort, targetTier: tier },
    ...rest,
  };
};

function synthetic(): OutcomeInputs {
  const workflows = [
    flow('a', {
      createdAt: at('10:00:00'),
      startedAt: at('10:00:00'),
      endedAt: at('10:01:00'),
      laya: laya('standard', 'standard', 'medium'),
    }),
    flow('a-sub', { createdAt: at('10:00:10'), delegation: { parentId: 'a', role: 'worker' } }),
    flow('b', {
      createdAt: at('11:00:00'),
      startedAt: at('11:00:00'),
      endedAt: at('11:02:00'),
      status: 'failed',
      failedChecks: ['check'],
      laya: laya('complex', 'strong', 'high'),
    }),
    flow('c', { createdAt: at('12:00:00'), startedAt: at('12:00:00'), review: { status: 'fixing', verdict: 'redo' } }),
    flow('c-fix', {
      createdAt: at('12:02:00'),
      endedAt: at('12:05:00'),
      parentWorkflowId: 'c',
      review: { status: 'passed', verdict: 'pass' },
    }),
    flow('d', { createdAt: at('13:00:00'), status: 'cancelled', laya: laya('simple', 'light', 'low') }),
    flow('e', { createdAt: at('14:00:00'), status: 'running' }),
    flow('f', { createdAt: at('15:00:00') }),
    flow('g', { createdAt: at('16:00:00'), deletedAt: at('16:30:00') }),
    flow('h', { createdAt: at('17:00:00'), delegation: { parentId: 'deleted-caller', role: 'worker' } }),
  ];
  const runs: OutcomeRun[] = [
    { ...step('a-plan', 'a', 'claude'), stepId: undefined, startedAt: at('09:59:00') },
    step('a-1', 'a', 'codex', { verification: { status: 'passed' } }),
    step('a-v', 'a', 'claude', { visualAssistant: true, startedAt: at('09:59:30') }),
    step('a-sub-1', 'a-sub', 'claude'),
    step('b-1', 'b', 'codex'),
    step('b-2', 'b', 'claude', { startedAt: at('11:01:00'), relay: { reason: 'quota', fromRuntimeId: 'codex' } }),
    step('c-1', 'c', 'codex'),
    step('c-fix-1', 'c-fix', 'codex'),
    step('d-1', 'd', 'claude-b', {
      account: { provider: 'claude' },
      route: { runtimeId: 'claude-b', model: 'older-record', effort: 'low' },
    }),
    step('g-1', 'g', 'codex'),
    step('h-1', 'h', 'codex'),
  ];
  const cost = (runId: string, provider: string, estimatedCostUsd: number | null) =>
    ({ runId, provider, estimatedCostUsd }) as OutcomeInputs['usage'][number];
  return {
    workflows,
    runs,
    usage: [
      cost('a-plan', 'claude', 0.01),
      cost('a-1', 'codex', 0.1),
      cost('a-v', 'claude', 0.02),
      cost('a-sub-1', 'claude', 0.05),
      cost('b-1', 'codex', 0.2),
      cost('b-2', 'claude', null),
      cost('c-1', 'codex', 0.3),
      cost('c-fix-1', 'codex', 0.1),
    ],
  };
}
const close = (actual: number | null, expected: number) =>
  assert.ok(actual !== null && Math.abs(actual - expected) < 1e-9, `${actual} != ${expected}`);

test('one row per finished request: routed choice from its first step, outcome from the whole chain', () => {
  const { tasks, open, unrouted } = routingOutcomeTasks(synthetic());
  assert.equal(open, 1);
  assert.equal(unrouted, 1);
  const byHour = Object.fromEntries(tasks.map((task) => [task.startedAt.slice(11, 13), task]));
  assert.deepEqual(Object.keys(byHour).sort(), ['10', '11', '12', '13']);
  const [a, b, c, d] = ['10', '11', '12', '13'].map((hour) => byHour[hour]!);
  assert.deepEqual(
    { ...a, costUsd: undefined },
    {
      provider: 'codex',
      runtime: 'codex',
      model: 'codex-model',
      tier: 'standard',
      effort: 'medium',
      difficulty: 'standard',
      taskType: 'coding',
      advice: 'followed',
      startedAt: at('10:00:00'),
      success: true,
      verification: 'passed',
      relayed: false,
      retried: false,
      costUsd: undefined,
      wallMs: 60_000,
    },
  );
  close(a.costUsd, 0.18);
  assert.equal(b.advice, 'overridden');
  assert.equal(b.success, false);
  assert.equal(b.verification, 'failed');
  assert.equal(b.relayed, true);
  assert.equal(b.retried, true);
  assert.equal(b.costUsd, null);
  assert.equal(b.wallMs, 120_000);
  assert.equal(c.advice, 'none');
  assert.equal(c.difficulty, 'unjudged');
  assert.equal(c.success, true);
  assert.equal(c.verification, 'passed');
  close(c.costUsd, 0.4);
  assert.equal(c.wallMs, 300_000);
  assert.equal(d.provider, 'claude');
  assert.equal(d.tier, 'unknown');
  assert.equal(d.advice, 'unrecorded');
  assert.equal(d.success, false);
  assert.equal(d.costUsd, null);
});

test('a task that ended blocked is finished without success; one still running is not counted yet', () => {
  const { tasks, open } = routingOutcomeTasks({
    workflows: [flow('stuck', { status: 'blocked' }), flow('busy', { status: 'running' })],
    runs: [step('run-stuck', 'stuck', 'codex-a'), step('run-busy', 'busy', 'codex-a')],
    usage: [],
  });
  assert.deepEqual(
    tasks.map((task) => task.success),
    [false],
  );
  assert.equal(open, 1);
});

test('groups by route and by advice, with percentiles and a small-sample flag', () => {
  const report = routingOutcomeReport(synthetic(), { minN: 3, now: new Date(at('18:00:00')) });
  assert.deepEqual(report.coverage, {
    workflows: 10,
    tasks: 4,
    open: 1,
    unrouted: 1,
    tier: 3,
    advice: 3,
    cost: 2,
    wallTime: 3,
    verification: 3,
  });
  const [codex, claude] = report.byRoute.groups;
  assert.deepEqual(codex!.key, { provider: 'codex', tier: 'standard', effort: 'medium' });
  assert.equal(codex!.n, 3);
  assert.equal(codex!.success, 2);
  assert.equal(codex!.verified, 2);
  assert.equal(codex!.checkFailed, 1);
  close(codex!.relayRate, 1 / 3);
  close(codex!.retryRate, 1 / 3);
  close(codex!.costUsd.p50, 0.29);
  close(codex!.costUsd.p90, 0.378);
  assert.equal(codex!.costUsd.n, 2);
  assert.equal(codex!.wallMs.p50, 120_000);
  close(codex!.wallMs.p90, 264_000);
  assert.equal(codex!.wallMs.n, 3);
  assert.equal(codex!.smallSample, false);
  assert.deepEqual(claude!.key, { provider: 'claude', tier: 'unknown', effort: 'low' });
  assert.equal(claude!.smallSample, true);
  assert.deepEqual(
    report.byAdvice.groups.map((group) => [group.key.advice, group.key.difficulty, group.n, group.success]),
    [
      ['followed', 'standard', 1, 1],
      ['none', 'unjudged', 1, 1],
      ['overridden', 'complex', 1, 0],
      ['unrecorded', 'simple', 1, 0],
    ],
  );
  const markdown = routingOutcomeMarkdown(report);
  assert.match(markdown, /\| executor \| target tier \| effort \| n \| success \|/);
  assert.match(markdown, /\| codex \| standard \| medium \| 3 \| 2 \(67%\) \| 2 \(67%\) \| 1 \(33%\) \| 33% \| 33% \|/);
  assert.match(markdown, /\| claude \| unknown \| low \| 1\* \|/);
  assert.match(markdown, /Association, not causation/);
});

const secret = 'SYNTHETIC_PRIVATE_SENTINEL_DO_NOT_PRINT';
async function syntheticDataDir() {
  const root = await mkdtemp(join(tmpdir(), 'routing-outcomes-'));
  const data = join(root, 'data');
  const store = new Store(data);
  const workspace = new WorkspaceStore(store.db);
  new UsageLedger(store.db);
  const save = (id: string, extra: Partial<Workflow>) =>
    workspace.save('workflow', id, 'conversation', {
      id,
      conversationId: 'conversation',
      projectId: 'project',
      userMessageId: `message-${id}`,
      input: { content: `${secret} request`, intentText: secret },
      memoryExcerpt: secret,
      memoryRevision: 1,
      status: 'completed',
      phase: 'summarize',
      plan: [{ id: 'step1', title: secret, instruction: secret }],
      runIds: [`${id}-1`],
      error: secret,
      userQuestion: { text: secret, options: [secret], askedAt: at('10:00:00') },
      continuation: { originalRequest: secret, supplements: [secret] },
      createdAt: at('10:00:00'),
      startedAt: at('10:00:00'),
      endedAt: at('10:00:30'),
      updatedAt: at('10:00:30'),
      ...extra,
    } as unknown as Workflow);
  save('w1', {
    laya: {
      inference: {
        status: 'ok',
        reason: secret,
        modelVersion: 'pugport-laya-v4',
        latencyMs: 5,
        choices: { difficulty: 'standard', task_type: 'writing' },
      },
      policy: {
        applied: true,
        reasons: [secret],
        conflicts: [secret],
        excludeRuntimeIds: [],
        suggestedTier: 'standard',
      },
    } as unknown as Workflow['laya'],
    review: {
      round: 1,
      status: 'passed',
      verdict: 'pass',
      reason: secret,
      findings: [{ severity: 'nit', text: secret }],
    },
  });
  save('w2', { status: 'failed', failedChecks: [`${secret} check`], endedAt: at('10:02:00') });
  const run = (id: string, workflowId: string, cost: number) => {
    store.saveRun({
      id,
      workflowId,
      stepId: 'step1',
      prompt: secret,
      userInput: secret,
      projectPath: `/tmp/${secret}`,
      kind: 'general',
      status: 'completed',
      route: {
        runtimeId: 'codex',
        model: 'gpt-synthetic',
        effort: 'medium',
        targetTier: 'standard',
        kind: 'general',
        reasons: [secret],
        warnings: [secret],
      },
      account: { id: 'account', label: secret, provider: 'codex' },
      startedAt: at('10:00:00'),
      endedAt: at('10:00:30'),
      output: secret,
      error: secret,
      steeringInputs: [secret],
      events: [{ at: at('10:00:01'), type: 'text', text: secret }],
      verification: { command: secret, status: 'passed', exitCode: 0, output: secret },
    } as RunRecord);
    store.db.prepare('INSERT INTO usage_runs(id,started_at,value) VALUES(?,?,?)').run(
      id,
      at('10:00:00'),
      JSON.stringify({
        runId: id,
        workflowId,
        projectPath: `/tmp/${secret}`,
        runtimeId: 'codex',
        runtimeLabel: secret,
        provider: 'codex',
        model: 'gpt-synthetic',
        estimatedCostUsd: cost,
        notes: [secret],
        normalizationVersion: 1,
      }),
    );
  };
  run('w1-1', 'w1', 0.25);
  run('w2-1', 'w2', 0.75);
  store.close();
  return { root, data };
}
const digest = (file: string) => createHash('sha256').update(readFileSync(file)).digest('hex');

test('the store reader selects only routing fields, never message text', async () => {
  const { data } = await syntheticDataDir();
  const db = new DatabaseSync(join(data, 'studio.sqlite'), { readOnly: true });
  const inputs = readRoutingOutcomeInputs(db);
  db.close();
  assert.doesNotMatch(JSON.stringify(inputs), new RegExp(secret));
  assert.equal(inputs.workflows.length, 2);
  assert.deepEqual(inputs.workflows.find((workflow) => workflow.id === 'w2')?.failedChecks, ['']);
  assert.deepEqual(
    inputs.runs.find((run) => run.id === 'w1-1'),
    {
      id: 'w1-1',
      workflowId: 'w1',
      stepId: 'step1',
      startedAt: at('10:00:00'),
      route: { runtimeId: 'codex', model: 'gpt-synthetic', effort: 'medium', targetTier: 'standard' },
      account: { provider: 'codex' },
      verification: { status: 'passed' },
    },
  );
  assert.deepEqual(
    inputs.usage.map((row) => row.estimatedCostUsd),
    [0.25, 0.75],
  );
});

const cli = (...args: string[]) =>
  spawnSync(process.execPath, ['--import', 'tsx', resolve('scripts/routing-outcome-report.mts'), ...args], {
    encoding: 'utf8',
  });

test('CLI reads a data folder read-only and writes Markdown and JSON without message text', async () => {
  const { root, data } = await syntheticDataDir();
  const database = join(data, 'studio.sqlite');
  const before = digest(database);
  const out = join(root, 'report');
  const run = cli('--data', data, '--out', out, '--min-n', '2');
  assert.equal(run.status, 0, run.stderr);
  const markdown = readFileSync(join(out, 'routing-outcomes.md'), 'utf8');
  const json = readFileSync(join(out, 'routing-outcomes.json'), 'utf8');
  for (const text of [markdown, json, run.stdout, run.stderr]) assert.doesNotMatch(text, new RegExp(secret));
  assert.match(markdown, /\| codex \| standard \| medium \| 2 \| 1 \(50%\) \| 1 \(50%\) \| 1 \(50%\) \| 0% \| 0% \|/);
  assert.match(markdown, /\| followed \| standard \| 1\* \|/);
  const report = JSON.parse(json);
  assert.equal(report.overall.n, 2);
  assert.equal(report.overall.costUsd.p50, 0.5);
  assert.equal(digest(database), before);

  const inside = cli('--data', data, '--out', join(data, 'report'));
  assert.equal(inside.status, 1);
  assert.match(inside.stderr, /output_inside_data/);
  assert.equal(existsSync(join(data, 'report')), false);
  assert.equal(cli('--data', data, '--out', out).status, 1, 'an existing report is never overwritten');
  assert.match(cli('--data', join(root, 'missing'), '--out', join(root, 'other')).stderr, /store_unreadable/);
});

test('CLI arguments are validated', () => {
  assert.deepEqual(parseArguments(['--by', 'provider,model', '--min-n', '3']).keys, ['provider', 'model']);
  assert.throws(() => parseArguments(['--by', 'provider,prompt']), /invalid_arguments/);
  assert.throws(() => parseArguments(['--min-n', '0']), /invalid_arguments/);
  assert.throws(() => parseArguments(['--data']), /invalid_arguments/);
  assert.throws(() => parseArguments(['--data', 'a', '--data', 'b']), /invalid_arguments/);
});
