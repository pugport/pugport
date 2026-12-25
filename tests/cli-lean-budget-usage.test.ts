import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { parseArgs } from '../src/cli/args.ts';
import { accountingText, runAsk } from '../src/cli/ask.ts';
import { BackendError, type PugPortClient } from '../src/cli/client.ts';
import { quotaReport } from '../src/cli/quota.ts';
import { askRequest } from '../src/cli/routing.ts';
import { Theme } from '../src/cli/theme.ts';
import { apiBudgetPolicy } from '../src/server/api-budget.ts';
import { Controller } from '../src/server/controller.ts';
import { codexAdapter } from '../src/server/adapters/codex.ts';
import { piAdapter } from '../src/server/adapters/pi.ts';
import { BudgetRefused, ExternalTasks, externalTaskRoutes } from '../src/server/external-tasks.ts';
import { Workspace } from '../src/server/workspace.ts';
import type { QuotaLine } from '../src/shared/quota-summary.ts';
import { usageMetricKeys } from '../src/shared/usage.ts';
import type { ExecuteContext, ExecuteResult, RuntimeSnapshot, RuntimeTarget, Workflow } from '../src/shared/types.ts';
import { listenForFetch } from './helpers/fetch-port.ts';

const day = 86_400_000;

function captured() {
  let text = '';
  return {
    write: (chunk: string) => {
      text += chunk;
    },
    get text() {
      return text;
    },
  };
}

// ---- CLI ----

test('--lean parses for ask and ask -r, is refused elsewhere, and reaches both request bodies', async () => {
  assert.deepEqual(parseArgs(['ask', '--lean', 'summarize']), {
    kind: 'ask',
    task: 'summarize',
    write: false,
    lean: true,
  });
  const resumed = parseArgs(['ask', '-r', 'conv-1', '--lean', '--agent', 'OpenAI WorkKey', 'next']);
  assert.equal(resumed.kind, 'ask');
  assert.equal(resumed.kind === 'ask' && resumed.lean, true);
  assert.equal(resumed.kind === 'ask' && resumed.resumeId, 'conv-1');
  assert.equal(parseArgs(['ask', 'plain']).kind === 'ask' && 'lean' in parseArgs(['ask', 'plain']), false);
  for (const argv of [['status', '--lean'], ['--lean']]) assert.equal(parseArgs(argv).kind, 'error');
  assert.equal(askRequest({ task: 't', projectPath: '/p', write: false, lean: true }).lean, true);
  assert.equal('lean' in askRequest({ task: 't', projectPath: '/p', write: false }), false);

  const posted: Array<{ url: string; body: Record<string, unknown> }> = [];
  const client = {
    post: async (url: string, body: Record<string, unknown>) => {
      posted.push({ url, body });
      return { taskId: 'task', conversationId: 'c' };
    },
    get: async (url: string) =>
      url.includes('/result?') ? { status: 'completed', result: 'ok' } : { status: 'completed' },
  } as unknown as PugPortClient;
  const deps = { client, cwd: '/p', theme: new Theme(false), stdout: captured(), stderr: captured() };
  await runAsk({ task: 'one', write: false, lean: true }, deps);
  await runAsk({ task: 'two', write: false, lean: true, resumeId: 'c', agent: 'OpenAI WorkKey' }, deps);
  assert.deepEqual(posted, [
    { url: '/api/external/tasks', body: { task: 'one', projectPath: '/p', caller: 'Terminal', lean: true } },
    {
      url: '/api/external/conversations/c/messages',
      body: { message: 'two', write: false, executors: ['OpenAI WorkKey'], lean: true },
    },
  ]);
});

const workKey = {
  kind: 'api-budget' as const,
  label: 'OpenAI WorkKey',
  remainingUsd: 199.87,
  spentUsd: 0.13,
  reservedUsd: 0,
  limitUsd: 200,
  phase: 'normal' as const,
};

function settledClient(result: Record<string, unknown>) {
  return {
    post: async () => ({ taskId: 'task', conversationId: 'c' }),
    get: async (url: string) =>
      url.includes('/result?')
        ? result
        : { status: result.status, executor: 'OpenAI WorkKey', model: 'openai/gpt-6-luna' },
  } as unknown as PugPortClient;
}

test('ask prints usage and the USD balance on the stderr end line and in --json, never in the answer', async () => {
  const result = {
    status: 'completed',
    result: 'the answer',
    usage: { inputTokens: 1000, outputTokens: 240, totalTokens: 1240, costUsd: 0.004 },
    quota: workKey,
  };
  const stdout = captured();
  const stderr = captured();
  const deps = { client: settledClient(result), cwd: '.', theme: new Theme(false), stdout, stderr };
  assert.equal(await runAsk({ task: 'q', write: false }, deps), 0);
  assert.equal(stdout.text, 'the answer\n');
  assert.match(
    stderr.text,
    /✓ 完成 · OpenAI WorkKey · openai\/gpt-6-luna · 1,240 tok · \$0\.004 · 余额 \$199\.87 \/ \$200\.00\n/,
  );

  const json = captured();
  assert.equal(await runAsk({ task: 'q', write: false, json: true }, { ...deps, stdout: json, stderr: captured() }), 0);
  const printed = JSON.parse(json.text);
  assert.deepEqual(printed.usage, result.usage);
  assert.deepEqual(printed.quota, workKey);
  assert.equal('budgetExhausted' in printed, false);

  // A subscription shows its tightest window.
  assert.equal(
    accountingText({
      usage: { totalTokens: 52 },
      quota: {
        kind: 'subscription',
        label: 'Claude',
        windows: [
          { name: '5h', remaining: 90 },
          { name: 'week', remaining: 78 },
        ],
      },
    }),
    '52 tok · 剩余 78%',
  );
  assert.equal(accountingText({}), '');
});

test('ask reports a mid-run budget stop with budgetExhausted and the capped balance, exit 1', async () => {
  const result = {
    status: 'failed',
    error: 'PugPort 已停止这次运行：API 卡“OpenAI WorkKey”的余额已达上限（剩余 $0.00 / 上限 $200.00）。',
    usage: { totalTokens: 9000, costUsd: 1.5 },
    quota: { ...workKey, remainingUsd: 0, spentUsd: 200, phase: 'exhausted' },
    budgetExhausted: true,
  };
  const stderr = captured();
  const json = captured();
  const deps = { client: settledClient(result), cwd: '.', theme: new Theme(false), stdout: captured(), stderr };
  assert.equal(await runAsk({ task: 'q', write: false }, deps), 1);
  assert.match(stderr.text, /✗ 没有完成：PugPort 已停止这次运行/);
  assert.match(stderr.text, / · 9,000 tok · \$1\.50 · 余额已达上限 \$0\.00 \/ \$200\.00\n/);
  assert.equal(await runAsk({ task: 'q', write: false, json: true }, { ...deps, stdout: json }), 1);
  assert.equal(JSON.parse(json.text).budgetExhausted, true);
  // PugPort keeps such a task resumable (blocked); for the caller it still did not finish.
  const blocked = captured();
  assert.equal(
    await runAsk(
      { task: 'q', write: false },
      { ...deps, client: settledClient({ ...result, status: 'blocked' }), stderr: blocked },
    ),
    1,
  );
  assert.match(blocked.text, /✗ 没有完成：PugPort 已停止这次运行/);
});

test('ask fails fast when PugPort refuses a pinned card with no balance (402), without polling', async () => {
  const quota = { ...workKey, remainingUsd: 0, spentUsd: 200, phase: 'exhausted' };
  const message = 'API 卡“OpenAI WorkKey”的余额已达上限（剩余 $0.00 / 上限 $200.00），PugPort 不再派发新任务。';
  let polled = 0;
  const client = {
    post: async () => {
      throw new BackendError(message, 402, { status: 'failed', error: message, budgetExhausted: true, quota });
    },
    get: async () => {
      polled++;
      return {};
    },
  } as unknown as PugPortClient;
  const stdout = captured();
  const stderr = captured();
  assert.equal(
    await runAsk(
      { task: 'q', write: false, agent: 'OpenAI WorkKey', json: true },
      { client, cwd: '.', theme: new Theme(false), stdout, stderr },
    ),
    1,
  );
  assert.equal(polled, 0);
  assert.deepEqual(JSON.parse(stdout.text), { status: 'failed', error: message, budgetExhausted: true, quota });
  assert.match(stderr.text, /✗ 没有完成：API 卡“OpenAI WorkKey”的余额已达上限/);
  // Any other backend error is still thrown to the caller.
  const other = {
    post: async () => {
      throw new BackendError('nope', 400, { error: 'nope' });
    },
  } as unknown as PugPortClient;
  await assert.rejects(
    runAsk({ task: 'q', write: false }, { client: other, cwd: '.', theme: new Theme(false), stdout, stderr }),
    /nope/,
  );
});

test('pugport status shows an API card as dollars left of its limit, and "已达上限" once used up', () => {
  const line = (label: string, apiBudget: QuotaLine['apiBudget']): QuotaLine => ({
    id: label,
    label,
    provider: 'pi',
    windows: [{ name: '额度', remaining: 100 }],
    observedAt: null,
    apiBudget,
  });
  const report = quotaReport(
    {
      lines: [
        line('OpenAI WorkKey', {
          remainingUsd: 199.88,
          spentUsd: 0.12,
          reservedUsd: 0,
          limitUsd: 200,
          phase: 'normal',
        }),
        line('Spent card', { remainingUsd: 0, spentUsd: 200, reservedUsd: 0, limitUsd: 200, phase: 'exhausted' }),
      ],
      totals: [],
    },
    new Theme(false),
  );
  assert.match(report, /OpenAI WorkKey\s+\$199\.88 \/ \$200\.00 \(100%\)/);
  assert.match(report, /Spent card\s+已达上限 \$0\.00 \/ \$200\.00/);
});

// ---- Backend: dispatch, prompt, bridge, budget and usage ----

function fixture(t: TestContext) {
  const directory = realpathSync.native(mkdtempSync(join(tmpdir(), 'lean-budget-test-')));
  const controller = new Controller(directory, join(directory, 'data'));
  t.mock.method(controller, 'machineReading', () => ({
    totalBytes: 32 * 1024 ** 3,
    cpus: 16,
    availableMemoryBytes: 16 * 1024 ** 3,
    cpuPercent: 20,
  }));
  clearInterval(controller.timer);
  controller.settings.decisionMode = 'auto';
  controller.agentBridgeUrl = 'http://127.0.0.1:0/mcp';
  const startedAt = new Date(Date.now() - 10 * day).toISOString();
  const api: RuntimeTarget = {
    id: 'api-work',
    provider: 'pi',
    gateway: 'api',
    apiProvider: 'openai',
    label: 'OpenAI WorkKey',
    command: 'unused',
    environment: 'native',
    enabled: true,
    apiBudget: apiBudgetPolicy(
      { limitUsd: 200, monthlyUsd: 200, expiresAt: new Date(Date.now() + 20 * day).toISOString(), perRunUsd: 1 },
      undefined,
      startedAt,
    ),
  };
  controller.targets = [
    { id: 'codex', provider: 'codex', label: 'Codex B', command: 'unused', environment: 'native', enabled: true },
    api,
  ];
  const ready = {
    installed: true,
    status: 'ready' as const,
    capabilities: { execute: true, resume: true, cancel: true, approvals: true },
    refreshedAt: new Date().toISOString(),
  };
  controller.snapshots = [
    {
      ...controller.targets[0]!,
      ...ready,
      models: [{ id: 'test-model', label: 'Test model', efforts: ['low', 'medium', 'high'] }],
      quota: {
        status: 'known',
        source: 'fixture',
        observedAt: new Date().toISOString(),
        windows: [{ id: 'week', label: 'week', usedPercent: 22, resetsAt: new Date(Date.now() + day).toISOString() }],
      },
    },
    {
      ...api,
      ...ready,
      models: [{ id: 'openai/gpt-6-luna', label: 'Luna', efforts: ['low', 'medium'], price: { input: 1, output: 2 } }],
      accounting: { mode: 'usage', source: 'fixture' },
      quota: { status: 'unknown', source: 'fixture', observedAt: null, windows: [] },
    } satisfies RuntimeSnapshot,
  ];
  t.mock.method(controller, 'refresh', async () => {});
  const calls: ExecuteContext[] = [];
  const answer = async (ctx: ExecuteContext): Promise<ExecuteResult> => {
    calls.push(ctx);
    return { output: `${ctx.target.label} answer` };
  };
  t.mock.method(codexAdapter, 'execute', answer);
  const workspace = new Workspace(controller, { autoTick: false });
  const tasks = new ExternalTasks(workspace);
  /** Records spending on the card in its current period, as the usage ledger does after a run. */
  const spend = (usd: number) => {
    const blank = Object.fromEntries(usageMetricKeys.map((key) => [key, null]));
    const runId = `spent-${Math.random()}`;
    const startedAt = new Date().toISOString();
    controller.store.db.prepare('INSERT INTO usage_runs(id,started_at,value) VALUES(?,?,?)').run(
      runId,
      startedAt,
      JSON.stringify({
        ...blank,
        estimatedCostUsd: usd,
        normalizationVersion: 1,
        runId,
        projectPath: directory,
        runtimeId: api.id,
        runtimeLabel: api.label,
        provider: 'pi',
        model: 'openai/gpt-6-luna',
        executionKind: 'api',
        accountingMode: 'usage',
        status: 'completed',
        startedAt,
        eventCount: 1,
        historyImported: false,
        uncertain: false,
        sources: [],
        notes: [],
        baselines: blank,
        baselineCandidates: blank,
        sessionTotals: blank,
        unresolved: [],
      }),
    );
  };
  t.after(async () => {
    await workspace.close();
    await controller.close();
    const absolute = resolve(directory);
    assert.ok(
      absolute.startsWith(realpathSync.native(tmpdir()) + sep) && basename(absolute).startsWith('lean-budget-'),
    );
    rmSync(absolute, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return { workspace, controller, tasks, calls, directory, api, spend };
}

async function finish(workspace: Workspace, id: string) {
  for (let i = 0; i < 1000; i++) {
    await workspace.tickQueue();
    const workflow = workspace.store.get<Workflow>('workflow', id)!;
    if (['completed', 'blocked', 'cancelled', 'failed'].includes(workflow.status)) return workflow;
    await new Promise((resolveWait) => setTimeout(resolveWait, 10));
  }
  throw new Error('fixture workflow did not finish');
}

test('lean dispatch sends the exact task with no host bridge; a normal dispatch keeps its full prompt', async (t) => {
  const f = fixture(t);
  // A short follow-up may go to the light API model; what it sends is the same either way.
  t.mock.method(piAdapter, 'execute', async (ctx: ExecuteContext): Promise<ExecuteResult> => {
    f.calls.push(ctx);
    return { output: 'api answer' };
  });
  const task = 'List the three largest files.';
  const normal = await f.tasks.dispatch({ task, projectPath: f.directory, agent: 'Codex B' });
  await finish(f.workspace, normal.taskId);
  const lean = await f.tasks.dispatch({ task, projectPath: f.directory, agent: 'Codex B', lean: true });
  assert.equal(f.workspace.store.get<Workflow>('workflow', lean.taskId)!.input.lean, true);
  await finish(f.workspace, lean.taskId);
  const [full, bare] = f.calls;
  assert.ok(full && bare);
  assert.notEqual(full.input.prompt, task);
  assert.ok(full.agentBridge, 'a normal step gets the host bridge');
  assert.equal(full.input.lean, undefined);
  assert.equal(bare.input.prompt, task);
  assert.equal(bare.agentBridge, undefined);
  assert.equal(bare.input.lean, true);
  assert.equal(bare.input.reportTaskOutcome, false);
  // Permissions are unchanged by --lean.
  assert.equal(bare.input.permissionMode, full.input.permissionMode);

  // A lean follow-up keeps the recent turns and the new task, still without the bridge or the wrappers.
  const followed = await f.tasks.follow(lean.conversationId, { message: 'And the smallest?', lean: true });
  assert.ok(followed?.taskId);
  await finish(f.workspace, followed.taskId);
  const next = f.calls.at(-1)!;
  assert.equal(next.input.lean, true);
  assert.equal(next.agentBridge, undefined);
  assert.match(next.input.prompt, /Codex B answer/);
  assert.ok(next.input.prompt.endsWith('And the smallest?'));
  assert.doesNotMatch(next.input.prompt, /<用户当前问题>/);
});

test('a pinned API card with no balance or an expired credit fails at once with budgetExhausted', async (t) => {
  const f = fixture(t);
  f.spend(200);
  const before = f.workspace.store.visibleWorkflows().length;
  const conversations = f.workspace.store.conversations().length;
  const refused = await f.tasks.dispatch({ task: 'hi', agent: 'OpenAI WorkKey' }).then(
    () => assert.fail('must refuse'),
    (error: unknown) => error,
  );
  assert.ok(refused instanceof BudgetRefused);
  assert.equal(refused.body.budgetExhausted, true);
  assert.match(refused.body.error, /OpenAI WorkKey.*余额已达上限（剩余 \$0\.00 \/ 上限 \$200\.00）/);
  assert.deepEqual(
    { ...refused.body.quota, resetsAt: undefined },
    {
      kind: 'api-budget',
      label: 'OpenAI WorkKey',
      remainingUsd: 0,
      spentUsd: 200,
      reservedUsd: 0,
      limitUsd: 200,
      phase: 'exhausted',
      resetsAt: undefined,
    },
  );
  // Nothing was created and nothing waits for quota.
  assert.equal(f.workspace.store.visibleWorkflows().length, before);
  assert.equal(f.workspace.store.conversations().length, conversations);
  // The same for a checklist naming only that card, and for an unpinned task nothing changes.
  await assert.rejects(f.tasks.dispatch({ task: 'hi', executors: ['OpenAI WorkKey'] }), BudgetRefused);
  const free = await f.tasks.dispatch({ task: 'hi' });
  assert.ok(free.taskId);

  // An expired one-time credit is refused the same way.
  f.api.apiBudget = { ...f.api.apiBudget!, monthlyUsd: undefined, expiresAt: new Date(Date.now() - day).toISOString() };
  const expired = await f.tasks.dispatch({ task: 'hi', agent: 'OpenAI WorkKey' }).catch((error: unknown) => error);
  assert.ok(expired instanceof BudgetRefused);
  assert.match(expired.body.error, /额度已过期/);
  assert.equal(expired.body.quota.kind === 'api-budget' && expired.body.quota.phase, 'expired');

  // Over HTTP the refusal is a 402 carrying the same body.
  const app = express();
  app.use(express.json());
  externalTaskRoutes(app, f.tasks, { root: f.directory, port: 4317 });
  const server = await listenForFetch(app);
  t.after(() => server.close());
  const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/api/external/tasks`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ task: 'hi', agent: 'OpenAI WorkKey', lean: true }),
  });
  assert.equal(response.status, 402);
  const body = (await response.json()) as { budgetExhausted?: boolean; status?: string };
  assert.equal(body.budgetExhausted, true);
  assert.equal(body.status, 'failed');
});

test('result carries usage and the USD balance, and a mid-run budget cutoff sets budgetExhausted', async (t) => {
  const f = fixture(t);
  f.spend(0.13);
  let stop = false;
  t.mock.method(piAdapter, 'execute', async (ctx: ExecuteContext): Promise<ExecuteResult> => {
    ctx.emit({
      at: new Date().toISOString(),
      type: 'usage',
      data: {
        source: 'Pi RPC',
        cumulative: false,
        scope: 'assistant-message',
        eventId: `pi-${Math.random()}`,
        input: 1000,
        output: 240,
        totalTokens: 1240,
        costUsd: 0.004,
      },
    });
    if (stop) throw new Error('api-budget-exhausted');
    return { output: 'luna answer' };
  });
  const pinned = { agent: 'OpenAI WorkKey', model: 'openai/gpt-6-luna', lean: true as const };
  const done = await f.tasks.dispatch({ task: 'hi', ...pinned });
  assert.equal((await finish(f.workspace, done.taskId)).status, 'completed');
  const result = (await f.tasks.result(done.taskId)) as Record<string, any>;
  assert.equal(result.status, 'completed');
  assert.equal(result.usage.totalTokens, 1240);
  assert.equal(result.usage.inputTokens, 1000);
  assert.equal(result.usage.outputTokens, 240);
  assert.ok(Math.abs(result.usage.costUsd - 0.004) < 1e-9);
  assert.equal(result.quota.kind, 'api-budget');
  assert.equal(result.quota.limitUsd, 200);
  assert.ok(Math.abs(result.quota.remainingUsd - (200 - 0.134)) < 1e-6);
  assert.equal(result.budgetExhausted, undefined);

  stop = true;
  const cut = await f.tasks.dispatch({ task: 'hi again', ...pinned });
  // PugPort keeps the stopped task resumable (blocked) for when the credit renews.
  assert.ok(['failed', 'blocked'].includes((await finish(f.workspace, cut.taskId)).status));
  const failed = (await f.tasks.result(cut.taskId)) as Record<string, any>;
  assert.ok(['failed', 'blocked'].includes(failed.status));
  assert.equal(failed.budgetExhausted, true);
  assert.match(
    failed.error,
    /^PugPort 已停止这次运行：API 卡“OpenAI WorkKey”的余额已达上限（剩余 \$[\d.]+ \/ 上限 \$200\.00）。/,
  );
  assert.equal(failed.quota.kind, 'api-budget');
  // The cutoff did not move the pinned task to another executor.
  assert.equal(f.calls.length, 0);
});

test('a budgeted API card pinned without --model stops at its cap instead of relaying to another executor', async (t) => {
  const f = fixture(t);
  t.mock.method(piAdapter, 'execute', async (): Promise<ExecuteResult> => {
    throw new Error('api-budget-exhausted');
  });
  const input = (id: string) => f.workspace.store.get<Workflow>('workflow', id)!.input;
  const agent = await f.tasks.dispatch({ task: 'hi', agent: 'OpenAI WorkKey' });
  assert.equal(input(agent.taskId).allowExecutorFallback, false);
  await finish(f.workspace, agent.taskId);
  const result = (await f.tasks.result(agent.taskId)) as Record<string, any>;
  assert.equal(result.budgetExhausted, true);
  assert.equal(result.quota.kind, 'api-budget');
  // Codex B (allowed, with quota) never got the task.
  assert.equal(f.calls.length, 0);

  // A checklist naming only that card pins it the same way, in a new task and in a follow-up.
  const listed = await f.tasks.dispatch({ task: 'hi', executors: ['OpenAI WorkKey'] });
  assert.equal(input(listed.taskId).allowExecutorFallback, false);
  await finish(f.workspace, listed.taskId);
  const followed = await f.tasks.follow(agent.conversationId, { message: 'again', executors: ['OpenAI WorkKey'] });
  assert.ok(followed?.taskId);
  assert.equal(input(followed.taskId).allowExecutorFallback, false);
  await finish(f.workspace, followed.taskId);
  assert.equal(f.calls.length, 0);

  // A subscription card keeps its usual fallback, and so does a checklist of several cards.
  const subscription = await f.tasks.dispatch({ task: 'hi', agent: 'Codex B' });
  assert.equal(input(subscription.taskId).allowExecutorFallback, true);
  await finish(f.workspace, subscription.taskId);
  const several = await f.tasks.dispatch({ task: 'hi', executors: ['OpenAI WorkKey', 'Codex B'] });
  assert.equal(input(several.taskId).allowExecutorFallback, true);
  await finish(f.workspace, several.taskId);
});

test('only the last non-visual run decides budgetExhausted, not an earlier or visual budget stop', async (t) => {
  const f = fixture(t);
  t.mock.method(piAdapter, 'execute', async (): Promise<ExecuteResult> => {
    throw new Error('api-budget-exhausted');
  });
  const created = await f.tasks.dispatch({ task: 'hi', agent: 'OpenAI WorkKey', model: 'openai/gpt-6-luna' });
  await finish(f.workspace, created.taskId);
  const workflow = f.workspace.store.get<Workflow>('workflow', created.taskId)!;
  const stoppedId = workflow.runIds.at(-1)!;
  const stopped = f.controller.store.storedRun(stoppedId)!;
  assert.equal(stopped.errorCode, 'api-budget-exhausted');
  // A later attempt on Codex B ended for another reason.
  const later = {
    ...stopped,
    id: `${stoppedId}-later`,
    startedAt: new Date(Date.now() + 1000).toISOString(),
    route: { ...stopped.route, runtimeId: 'codex', model: 'test-model' },
    errorCode: 'runtime-network-error',
    error: 'runtime-network-error',
    status: 'failed' as const,
  };
  f.controller.store.saveRun(later);
  const save = (changes: Partial<Workflow>) =>
    f.workspace.store.save('workflow', workflow.id, workflow.conversationId, { ...workflow, ...changes });

  save({ runIds: [...workflow.runIds, later.id] });
  const after = (await f.tasks.result(created.taskId)) as Record<string, any>;
  assert.equal(after.budgetExhausted, undefined);
  assert.doesNotMatch(after.error ?? '', /PugPort 已停止这次运行/);
  assert.equal(after.quota.kind, 'subscription');
  assert.equal(after.quota.label, 'Codex B');

  // A budget stop on a visual run is not the task's ending either.
  save({ runIds: [later.id, stoppedId], visualRunIds: [stoppedId] });
  const visual = (await f.tasks.result(created.taskId)) as Record<string, any>;
  assert.equal(visual.budgetExhausted, undefined);
  assert.equal(visual.quota.kind, 'subscription');

  // The budget stop as the last non-visual run still reports it.
  save({ runIds: [later.id, stoppedId], visualRunIds: [] });
  const last = (await f.tasks.result(created.taskId)) as Record<string, any>;
  assert.equal(last.budgetExhausted, true);
  assert.equal(last.quota.kind, 'api-budget');
});

test('a subscription executor reports its windows as the post-run quota', async (t) => {
  const f = fixture(t);
  const created = await f.tasks.dispatch({ task: 'hi', agent: 'Codex B' });
  await finish(f.workspace, created.taskId);
  const result = (await f.tasks.result(created.taskId)) as Record<string, any>;
  assert.equal(result.quota.kind, 'subscription');
  assert.equal(result.quota.label, 'Codex B');
  assert.equal(result.quota.windows[0].remaining, 78);
});

test('the tray (pugport status --json) carries the exact balance of an API card, used up or not', (t) => {
  const f = fixture(t);
  const line = () => f.controller.trayState().lines.find((item) => item.id === f.api.id);
  assert.deepEqual(
    { ...line()!.apiBudget, resetsAt: undefined },
    { remainingUsd: 200, spentUsd: 0, reservedUsd: 0, limitUsd: 200, phase: 'normal', resetsAt: undefined },
  );
  assert.equal(line()!.apiBudget!.resetsAt, f.api.apiBudget!.expiresAt);
  f.spend(200);
  assert.equal(line()!.apiBudget!.phase, 'exhausted');
  assert.equal(line()!.apiBudget!.remainingUsd, 0);
  assert.equal(line()!.windows[0]!.remaining, 0);
});
