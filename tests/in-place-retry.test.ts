import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { Controller } from '../src/server/controller.ts';
import { codexAdapter } from '../src/server/adapters/codex.ts';
import { runtimeError } from '../src/server/adapters/process.ts';
import { hostGit } from '../src/server/managed-worktrees.ts';
import { inPlaceRetryPolicy, retryDelayMs, transientFailure } from '../src/server/in-place-retry.ts';
import type {
  ExecuteContext,
  ExecuteResult,
  RunEvent,
  RunInput,
  RunRecord,
  RuntimeSnapshot,
  RuntimeTarget,
} from '../src/shared/types.ts';

const blip = () => runtimeError(new Error('fetch failed: ECONNRESET'), { provider: 'Pi' });
const rateLimited = (seconds: number, text = '429 Too Many Requests') =>
  Object.assign(runtimeError(new Error(text), { provider: 'Pi' }), { retryAfterSeconds: seconds });

test('only evidenced network, 5xx and short Retry-After rate limits count as transient', () => {
  const errno = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
  assert.equal(transientFailure(errno)?.reason, 'network');
  assert.equal(transientFailure(blip())?.reason, 'network');
  assert.equal(
    transientFailure(runtimeError(new Error('getaddrinfo EAI_AGAIN api.example.test'), { provider: 'Pi' }))?.reason,
    'network',
  );
  assert.equal(transientFailure(runtimeError(new Error('Request timed out.'), { provider: 'Pi' }))?.reason, 'network');
  for (const text of [
    'unexpected status 503 Service Unavailable',
    'API Error: 500 Internal server error',
    '529 overloaded_error',
  ])
    assert.equal(transientFailure(runtimeError(new Error(text), { provider: 'Codex' }))?.reason, 'server-error', text);
  assert.deepEqual(transientFailure(rateLimited(3)), {
    reason: 'rate-limit',
    errorCode: 'quota-or-rate-limit',
    retryAfterMs: 3000,
  });
  assert.equal(
    transientFailure(runtimeError(new Error('429 rate limit exceeded, retry-after: 2'), { provider: 'Pi' }))
      ?.retryAfterMs,
    2000,
  );
  for (const error of [
    // A bare code is PugPort's own keyword guess, not evidence of a blip.
    new Error('runtime-network-error'),
    new Error('runtime-timeout'),
    runtimeError(new Error('synthetic'), { code: 'runtime-network-error' }),
    runtimeError(new Error('400 max_tokens: 500 is too large'), { provider: 'Pi' }),
    runtimeError(new Error('401 Unauthorized'), { provider: 'Pi' }),
    Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' }),
    rateLimited(Number.NaN),
    runtimeError(new Error('429 Too Many Requests'), { provider: 'Pi' }),
    rateLimited(60),
    rateLimited(1, "You've hit your usage limit · resets 5pm"),
    rateLimited(1, '429 You exceeded your current quota (insufficient_quota)'),
  ])
    assert.equal(transientFailure(error), undefined, error.message);
});

test('backoff doubles with jitter, honours Retry-After and never exceeds the cap', () => {
  assert.deepEqual(
    [1, 2].map((attempt) => retryDelayMs(attempt, undefined, inPlaceRetryPolicy, () => 0)),
    [500, 1000],
  );
  assert.deepEqual(
    [1, 2].map((attempt) => retryDelayMs(attempt, undefined, inPlaceRetryPolicy, () => 1)),
    [1000, 2000],
  );
  assert.equal(
    retryDelayMs(12, undefined, inPlaceRetryPolicy, () => 1),
    inPlaceRetryPolicy.maxDelayMs,
  );
  assert.equal(
    retryDelayMs(1, 3000, inPlaceRetryPolicy, () => 1),
    3000,
  );
  assert.equal(
    retryDelayMs(2, 60_000, inPlaceRetryPolicy, () => 1),
    inPlaceRetryPolicy.maxDelayMs,
  );
});

const identity = { name: 'Fixture', email: 'fixture@example.test' };
const gitOk = async (cwd: string, args: string[]) =>
  assert.equal((await hostGit(cwd, args, { identity })).code, 0, `git ${args.join(' ')}`);

async function fixture(t: TestContext, { git = false } = {}) {
  const directory = realpathSync.native(mkdtempSync(join(tmpdir(), 'pugport-in-place-retry-')));
  const home = join(directory, 'home');
  mkdirSync(home);
  const environment: Record<string, string | undefined> = {
    HOME: home,
    USERPROFILE: home,
    APPDATA: home,
    LOCALAPPDATA: home,
    XDG_CONFIG_HOME: home,
    CODEX_HOME: join(home, 'codex'),
    GROK_HOME: join(home, 'grok'),
    CLAUDE_CONFIG_DIR: join(home, 'claude'),
    COMBORUNNER_SECRETS_DIR: join(directory, 'secrets'),
    // Git-backed projects need git on PATH; nothing else here may find a CLI.
    PATH: git ? process.env.PATH : '',
  };
  const previous = Object.fromEntries(Object.keys(environment).map((key) => [key, process.env[key]]));
  for (const [key, value] of Object.entries(environment))
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  const targets: RuntimeTarget[] = ['a', 'b'].map((suffix) => ({
    id: `codex-${suffix}`,
    provider: 'codex',
    label: `Codex ${suffix.toUpperCase()}`,
    command: 'never-spawn',
    environment: 'native',
    enabled: true,
    accountFingerprint: `identity-${suffix}`,
  }));
  const snapshots: RuntimeSnapshot[] = targets.map((target) => ({
    ...target,
    installed: true,
    status: 'ready',
    authMode: 'chatgpt',
    models: [{ id: 'fixture-model', label: 'Fixture', efforts: ['low'] }],
    quota: { status: 'known', source: 'fixture', observedAt: new Date().toISOString(), windows: [] },
    capabilities: { execute: true, resume: true, cancel: true, approvals: true },
    refreshedAt: new Date().toISOString(),
  }));
  const controller = new Controller(directory, join(directory, 'data'), {
    readAccountIdentity: (target) => target.accountFingerprint,
    nativeLogin: { pending: () => false },
  });
  clearInterval(controller.timer);
  controller.targets = targets;
  controller.snapshots = snapshots;
  controller.inPlaceRetry = { retries: 2, baseDelayMs: 1, maxDelayMs: 200 };
  t.mock.method(codexAdapter, 'discover', async (target: RuntimeTarget) =>
    snapshots.find((snapshot) => snapshot.id === target.id),
  );
  let behaviour: (ctx: ExecuteContext, call: number) => Promise<ExecuteResult> = async () => ({ output: '' });
  let startedAt: number[] = [];
  t.mock.method(codexAdapter, 'execute', async (ctx: ExecuteContext) => {
    startedAt.push(performance.now());
    return behaviour(ctx, startedAt.length);
  });
  t.after(async () => {
    await controller.close();
    for (const [key, value] of Object.entries(previous))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    assert.equal(dirname(directory).toLowerCase(), realpathSync.native(tmpdir()).toLowerCase());
    assert.ok(basename(directory).startsWith('pugport-in-place-retry-'));
    rmSync(directory, { recursive: true, force: true });
  });
  const project = git ? join(directory, 'project') : directory;
  if (git) {
    await gitOk(directory, ['init', '-q', project]);
    await writeFile(join(project, 'tracked.txt'), 'original\n');
    await gitOk(project, ['add', 'tracked.txt']);
    await gitOk(project, ['commit', '-q', '-m', 'Synthetic base']);
  }
  const permissionMode = git ? 'workspace-write' : 'read-only';
  const input: RunInput = {
    prompt: 'Synthetic question',
    projectPath: project,
    kind: 'general',
    permissionMode,
    workflowId: 'synthetic-workflow',
    stepId: 'synthetic-step',
    ...(git ? { checkFileChanges: true } : {}),
  };
  const target = targets[0]!;
  return {
    controller,
    input,
    project,
    target,
    snapshot: snapshots[0]!,
    async execute(adapter: typeof behaviour, abort = new AbortController()) {
      behaviour = adapter;
      startedAt = [];
      const run: RunRecord = {
        id: `run-${Math.random().toString(36).slice(2)}`,
        status: 'running',
        prompt: input.prompt,
        projectPath: project,
        kind: 'general',
        route: {
          runtimeId: target.id,
          accountFingerprint: target.accountFingerprint,
          model: 'fixture-model',
          effort: 'low',
          kind: 'general',
          reasons: [],
          warnings: [],
        },
        account: {
          id: target.id,
          provider: target.provider,
          label: target.label,
          fingerprint: target.accountFingerprint!,
        },
        startedAt: new Date().toISOString(),
        output: '',
        events: [],
        workflowId: input.workflowId,
        stepId: input.stepId,
        permissionMode,
        toolApprovalMode: 'auto',
      };
      controller.active.set(run.id, { run, abort, project, permissionMode });
      controller.store.saveRun(run);
      await controller.execute(run, input, target, abort);
      const retries = run.events.filter((event) => event.data?.kind === 'in-place-retry');
      return { run, calls: startedAt.length, startedAt: [...startedAt], retries };
    },
  };
}

const at = () => new Date().toISOString();
const relayInput = (f: Awaited<ReturnType<typeof fixture>>): RunInput => ({ ...f.input, allowExecutorFallback: true });

test('a transient failure before any side effect is retried on the same executor and then succeeds', async (t) => {
  const f = await fixture(t);
  const { run, calls, retries } = await f.execute(async (_ctx, call) => {
    if (call === 1) throw blip();
    return { output: 'Recovered answer' };
  });
  assert.equal(calls, 2);
  assert.equal(run.status, 'completed');
  assert.equal(run.output, 'Recovered answer');
  assert.equal(run.errorCode, undefined);
  assert.equal(retries.length, 1);
  assert.equal(retries[0]!.type, 'status');
  assert.match(retries[0]!.text!, /同一执行器重试（第 1\/2 次）/);
  assert.deepEqual(
    { ...retries[0]!.data, delayMs: typeof retries[0]!.data?.delayMs },
    {
      source: 'pugport',
      kind: 'in-place-retry',
      reason: 'network',
      errorCode: 'runtime-network-error',
      attempt: 1,
      retries: 2,
      delayMs: 'number',
      detail: 'Pi: fetch failed: ECONNRESET',
    },
  );
  assert.equal(f.controller.cooldown.apply(f.snapshot).executorCooldown, undefined);
});

for (const [label, sideEffect] of [
  [
    'a tool call',
    (ctx: ExecuteContext) => ctx.emit({ at: at(), type: 'tool', text: 'read_file', data: { id: 'tool-1' } }),
  ],
  ['delivered output', (ctx: ExecuteContext) => ctx.emit({ at: at(), type: 'text', text: 'Partial answer' })],
  [
    'billed usage',
    (ctx: ExecuteContext) => ctx.emit({ at: at(), type: 'usage', data: { input: 10, output: 0, costUsd: 0.01 } }),
  ],
] as const)
  test(`a failure after ${label} is not retried in place and keeps the existing failure for relay`, async (t) => {
    const f = await fixture(t);
    const { run, calls, retries } = await f.execute(async (ctx) => {
      sideEffect(ctx);
      throw blip();
    });
    assert.equal(calls, 1);
    assert.equal(retries.length, 0);
    assert.equal(run.status, 'failed');
    assert.equal(run.errorCode, 'runtime-network-error');
    assert.equal(f.controller.cooldown.apply(f.snapshot).executorCooldown?.streak, 1);
  });

test('Retry-After is honoured within the cap; a longer one goes to relay without waiting', async (t) => {
  const f = await fixture(t);
  const honoured = await f.execute(async (_ctx, call) => {
    if (call === 1) throw rateLimited(0.08);
    return { output: 'After the rate limit' };
  });
  assert.equal(honoured.run.status, 'completed');
  assert.equal(honoured.retries[0]!.data?.reason, 'rate-limit');
  assert.equal(honoured.retries[0]!.data?.retryAfterMs, 80);
  assert.equal(honoured.retries[0]!.data?.delayMs, 80);
  assert.ok(honoured.startedAt[1]! - honoured.startedAt[0]! >= 75);

  const capped = await f.execute(async () => {
    throw rateLimited(5);
  });
  assert.equal(capped.calls, 1);
  assert.equal(capped.retries.length, 0);
  assert.equal(capped.run.errorCode, 'quota-or-rate-limit');
});

test('a usage-limit exhaustion is never retried in place', async (t) => {
  const f = await fixture(t);
  const { run, calls, retries } = await f.execute(async () => {
    throw rateLimited(0.01, "You've hit your usage limit · resets 5pm");
  });
  assert.equal(calls, 1);
  assert.equal(retries.length, 0);
  assert.equal(run.status, 'failed');
  assert.equal(run.errorCode, 'quota-or-rate-limit');
});

test('cancelling during the backoff ends the run exactly like an ordinary cancel', async (t) => {
  const f = await fixture(t);
  f.controller.inPlaceRetry = { retries: 2, baseDelayMs: 60_000, maxDelayMs: 60_000 };
  f.controller.on('run', ({ runId, event }: { runId: string; event: RunEvent }) => {
    if (event.data?.kind === 'in-place-retry') f.controller.cancel(runId);
  });
  const started = performance.now();
  const backoff = await f.execute(async () => {
    throw blip();
  });
  assert.ok(performance.now() - started < 10_000);
  assert.equal(backoff.calls, 1);
  assert.equal(backoff.retries.length, 1);
  const ordinary = await f.execute(
    (ctx) =>
      new Promise((_resolve, reject) => {
        ctx.signal.addEventListener('abort', () =>
          reject(Object.assign(new Error('operation-cancelled'), { name: 'AbortError' })),
        );
        setImmediate(() => f.controller.cancel([...f.controller.active.keys()][0]!));
      }),
  );
  const outcome = ({ run }: typeof backoff) => ({
    status: run.status,
    errorCode: run.errorCode,
    error: run.error,
    errorDetail: run.errorDetail,
    errors: run.events.filter((event) => event.type === 'error').map((event) => event.text),
    relay: f.controller.technicalRelay(relayInput(f), run),
  });
  assert.deepEqual(outcome(backoff), outcome(ordinary));
  assert.deepEqual(outcome(backoff), {
    status: 'cancelled',
    errorCode: 'operation-cancelled',
    error: 'operation-cancelled',
    errorDetail: undefined,
    errors: ['operation-cancelled'],
    relay: undefined,
  });
  assert.equal(f.controller.cooldown.apply(f.snapshot).executorCooldown, undefined);
});

test('once in-place retries are exhausted the run fails as before and the technical relay takes over', async (t) => {
  const f = await fixture(t);
  const { run, calls, retries } = await f.execute(async () => {
    throw blip();
  });
  assert.equal(calls, 3);
  assert.deepEqual(
    retries.map((event) => event.data?.attempt),
    [1, 2],
  );
  assert.equal(run.status, 'failed');
  assert.equal(run.errorCode, 'runtime-network-error');
  assert.equal(run.handoffCheckpoint?.safe, true);
  // One run, one cooldown step: the retries inside it are not separate failures.
  assert.equal(f.controller.cooldown.apply(f.snapshot).executorCooldown?.streak, 1);
  const relay = f.controller.technicalRelay(relayInput(f), run);
  assert.equal(relay?.relayReason, 'technical');
  assert.equal(relay?.relayFromRunId, run.id);
  assert.ok(relay?.excludeRuntimeIds?.includes(f.target.id));
  assert.ok(!relay?.excludeRuntimeIds?.includes('codex-b'));
});

for (const [label, change] of [
  ['edits a tracked file', (project: string) => writeFile(join(project, 'tracked.txt'), 'edited\n')],
  ['creates an untracked file', (project: string) => writeFile(join(project, 'new.txt'), 'new\n')],
  [
    'commits, moving HEAD',
    async (project: string) => {
      await writeFile(join(project, 'tracked.txt'), 'committed\n');
      await gitOk(project, ['commit', '-q', '-am', 'Synthetic executor commit']);
    },
  ],
] as const)
  test(`an attempt that silently ${label} is not retried in place and relays as before`, async (t) => {
    const f = await fixture(t, { git: true });
    const { run, calls, retries } = await f.execute(async (_ctx, call) => {
      if (call > 1) return { output: 'Replayed after a change' };
      await change(f.project);
      throw blip();
    });
    assert.equal(calls, 1);
    assert.equal(retries.length, 0);
    assert.equal(run.status, 'failed');
    assert.equal(run.errorCode, 'runtime-network-error');
    assert.ok(!run.hadToolActivity && !run.output);
    assert.equal(f.controller.technicalRelay(relayInput(f), run)?.relayFromRunId, run.id);
  });

test('control: the same git project left unchanged is retried in place', async (t) => {
  const f = await fixture(t, { git: true });
  const { run, calls, retries } = await f.execute(async (_ctx, call) => {
    if (call === 1) throw blip();
    return { output: 'Recovered answer' };
  });
  assert.equal(calls, 2);
  assert.equal(retries.length, 1);
  assert.equal(run.errorCode, undefined);
});
