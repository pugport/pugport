import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdirSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { join } from 'node:path';
import { test } from 'node:test';
import { claudeAdapter } from '../src/server/adapters/claude.ts';
import { codexAdapter } from '../src/server/adapters/codex.ts';
import { HandoffTracker } from '../src/server/handoff-tracker.ts';
import { TaskJudge } from '../src/server/task-judgment.ts';
import { Workspace } from '../src/server/workspace.ts';
import type { LayaInference } from '../src/shared/laya.ts';
import type { Conversation, ExecuteContext, RunEvent, Workflow } from '../src/shared/types.ts';
import { closeCalls, finished, fixture, result } from './helpers/session-workspace.ts';

const okPrediction: LayaInference = {
  status: 'ok',
  reason: 'cloud',
  modelVersion: 'pugport-laya-v4',
  device: 'cloud:mps',
  latencyMs: 40,
  choices: {
    task_type: 'conversation',
    difficulty: 'simple',
    web_search: 'no',
    input_modality: 'text',
    document_read: 'no',
    media_output: 'none',
    project_access: 'none',
    run_commands: 'no',
    browser_use: 'no',
    executor_intent: 'none',
  },
};

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out after ${ms}ms waiting for: ${label}`)), ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function until(check: () => boolean, label: string) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`Synthetic fixture did not settle: ${label}`);
}

function steadyMachine(f: ReturnType<typeof fixture>, t: Parameters<typeof fixture>[0]) {
  t.mock.method(f.controller, 'machineReading', () => ({
    sampledAt: Date.now(),
    totalBytes: 32 * 1024 ** 3,
    cpus: 16,
    availableMemoryBytes: 16 * 1024 ** 3,
    cpuPercent: 20,
  }));
}

function fakeGitExecFile(
  t: Parameters<typeof fixture>[0],
  onGit: (args: readonly string[], finish: (stdout: string) => void, signal?: AbortSignal) => void,
) {
  const original = childProcess.execFile;
  t.mock.method(childProcess, 'execFile', ((...raw: unknown[]) => {
    const file = String(raw[0] ?? '');
    const args = Array.isArray(raw[1]) ? (raw[1] as string[]) : [];
    const options = raw[2] && typeof raw[2] === 'object' ? (raw[2] as { signal?: AbortSignal }) : undefined;
    const callback = raw.find((item) => typeof item === 'function') as
      ((error: Error | null, stdout: string, stderr: string) => void) | undefined;
    if (!/(?:^|[\\/])git(?:\.exe)?$/i.test(file) || !callback) return Reflect.apply(original, childProcess, raw);
    const child = Object.assign(new EventEmitter(), {
      pid: 42424,
      stdin: { end: () => {} },
    });
    let done = false;
    onGit(
      args,
      (stdout: string) => {
        if (done) return;
        done = true;
        callback(null, stdout, '');
        child.emit('close', 0);
      },
      options?.signal,
    );
    return child;
  }) as unknown as typeof childProcess.execFile);
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
}

test('fixed card bypasses Laya in default auto, chat and build modes even when Laya hangs', async (t) => {
  const f = fixture(t);
  steadyMachine(f, t);
  f.controller.settings.laya = { mode: 'cloud', shareTraining: false, recordTraining: false };
  closeCalls(t, f.controller);
  const predict = t.mock.method(f.controller.laya, 'predict', () => new Promise<LayaInference>(() => {}));
  const calls: ExecuteContext[] = [];
  const execute = async (ctx: ExecuteContext) => {
    calls.push(ctx);
    return result('completed', 'Synthetic fixed-card reply');
  };
  t.mock.method(codexAdapter, 'execute', execute);
  t.mock.method(claudeAdapter, 'execute', execute);

  const conversation = await f.workspace.createGeneralConversation();
  for (const mode of ['auto', 'chat', 'build'] as const) {
    const startedAt = performance.now();
    const sent = await f.workspace.send(conversation.id, {
      content: `Explain how a cache handles ${mode} workloads.`,
      mode,
      permissionMode: 'workspace-write',
      explicitWrite: true,
      executionPolicy: 'cli-first',
      runtimeId: 'mock',
      model: 'mock-model',
      effort: 'high',
    });
    const flow = await finished(f.workspace, sent.workflow.id);
    const elapsedMs = performance.now() - startedAt;
    assert.equal(flow.status, 'completed', `${mode}: ${flow.error ?? ''}`);
    assert.ok(elapsedMs < 4500, `${mode} should not wait on Laya timeout (took ${Math.round(elapsedMs)}ms)`);
    assert.equal(flow.laya?.inference.status, 'skipped', mode);
    assert.equal(flow.laya?.inference.reason, 'manual-selection', mode);
    assert.equal(flow.handlingSource, 'rules', mode);
    assert.equal(calls.at(-1)!.route.runtimeId, 'mock', mode);
    assert.equal(calls.at(-1)!.route.model, 'mock-model', mode);
    assert.equal(calls.at(-1)!.route.effort, 'high', mode);
  }
  assert.equal(predict.mock.callCount(), 0);
  assert.equal(calls.length, 3, 'fixed card executes directly without a separate planner run');
});

test('fixed provider and fixed model bypass both Laya and Jev while automatic routes still classify', async (t) => {
  const f = fixture(t);
  steadyMachine(f, t);
  f.controller.settings.laya = { mode: 'jev', shareTraining: false, recordTraining: false };
  closeCalls(t, f.controller);
  let jevCalls = 0;
  const jev = new TaskJudge({
    enabled: () => true,
    credential: () => 'synthetic-key',
    fetch: async () => {
      jevCalls++;
      return Response.json({
        answers: {
          model_tier: {
            type: 'choice',
            choice: 'sonnet',
            confidence: 0.98,
            probabilities: { haiku: 0.01, sonnet: 0.97, opus: 0.01, fable: 0.01 },
          },
        },
      });
    },
  });
  t.mock.method(f.controller.taskJudge, 'judge', jev.judge.bind(jev));
  const predict = t.mock.method(f.controller.laya, 'predict', async () => structuredClone(okPrediction));
  const execute = async () => result('completed', 'Synthetic reply');
  t.mock.method(codexAdapter, 'execute', execute);
  t.mock.method(claudeAdapter, 'execute', execute);

  const conversation = await f.workspace.createGeneralConversation();
  const byProvider = await f.workspace.send(conversation.id, {
    content: 'Compare memory usage of two synthetic caches.',
    mode: 'auto',
    permissionMode: 'read-only',
    executionPolicy: 'cli-first',
    provider: 'codex',
  });
  assert.equal((await finished(f.workspace, byProvider.workflow.id)).laya?.inference.reason, 'manual-selection');
  assert.equal(predict.mock.callCount(), 0);
  assert.equal(jevCalls, 0);

  const byModel = await f.workspace.send(conversation.id, {
    content: 'Compare throughput of two synthetic queues.',
    mode: 'auto',
    permissionMode: 'read-only',
    executionPolicy: 'cli-first',
    model: 'mock-model',
  });
  assert.equal((await finished(f.workspace, byModel.workflow.id)).laya?.inference.reason, 'manual-selection');
  assert.equal(predict.mock.callCount(), 0);
  assert.equal(jevCalls, 0);

  const auto = await f.workspace.send(conversation.id, {
    content: 'Compare throughput of two synthetic schedulers.',
    mode: 'auto',
    permissionMode: 'read-only',
    executionPolicy: 'cli-first',
  });
  const asked = await finished(f.workspace, auto.workflow.id);
  assert.equal(asked.status, 'completed');
  // Jev is the one chosen for this, so Task Router is not tried as well.
  assert.equal(asked.laya?.inference.reason, 'jev');
  assert.equal(predict.mock.callCount(), 0);
  assert.equal(jevCalls, 1);
});

test('continue, pinned resend, steering and confirmation mode bypass Laya; resending as Auto calls Laya', async (t) => {
  const f = fixture(t);
  steadyMachine(f, t);
  f.controller.settings.laya = { mode: 'cloud', shareTraining: false, recordTraining: false };
  closeCalls(t, f.controller);
  f.controller.settings.steerOnSend = true;
  for (const snapshot of f.controller.snapshots) snapshot.capabilities.steer = true;
  const predict = t.mock.method(f.controller.laya, 'predict', async () => structuredClone(okPrediction));

  const steerHold = deferred<void>();
  const steerReady = deferred<void>();
  const steers: string[] = [];
  let holdNext = false;
  const execute = async (ctx: ExecuteContext) => {
    if (holdNext) {
      holdNext = false;
      ctx.registerSteer?.(async (prompt) => {
        steers.push(prompt);
      });
      steerReady.resolve();
      await steerHold.promise;
      ctx.registerSteer?.(undefined);
    }
    return result('completed', 'Synthetic reply');
  };
  t.mock.method(codexAdapter, 'execute', execute);
  t.mock.method(claudeAdapter, 'execute', execute);

  const conversation = await f.workspace.createGeneralConversation();
  const initial = await f.workspace.send(conversation.id, {
    content: 'Summarize the synthetic caching rules.',
    mode: 'auto',
    permissionMode: 'read-only',
    executionPolicy: 'cli-first',
    runtimeId: 'mock',
    model: 'mock-model',
  });
  const firstFlow = await finished(f.workspace, initial.workflow.id);
  assert.equal(firstFlow.status, 'completed');

  const continued = await f.workspace.continue(firstFlow.id, 'Add one concrete example.');
  assert.equal((await finished(f.workspace, continued.workflow.id)).status, 'completed');

  const second = await f.workspace.send(conversation.id, {
    content: 'Explain synthetic write-back caching.',
    mode: 'auto',
    permissionMode: 'read-only',
    executionPolicy: 'cli-first',
    runtimeId: 'mock',
    model: 'mock-model',
  });
  const secondFlow = await finished(f.workspace, second.workflow.id);
  assert.equal(secondFlow.status, 'completed');

  const resentPinned = await f.workspace.resendMessage(conversation.id, secondFlow.userMessageId);
  assert.equal((await finished(f.workspace, resentPinned.workflow.id)).status, 'completed');
  assert.equal(predict.mock.callCount(), 0, 'initial, continue, and pinned resend must not call Laya');

  // Steering into a running pinned workflow skips Laya too.
  holdNext = true;
  const active = await f.workspace.send(conversation.id, {
    content: 'Review the synthetic cache policy.',
    mode: 'chat',
    permissionMode: 'read-only',
    executionPolicy: 'cli-only',
    runtimeId: 'mock',
    model: 'mock-model',
  });
  await steerReady.promise;
  try {
    await f.workspace.send(conversation.id, {
      content: 'Focus on invalidation behavior.',
      mode: 'chat',
      permissionMode: 'read-only',
      executionPolicy: 'cli-only',
      runtimeId: 'mock',
      model: 'mock-model',
      queue: false,
    });
  } finally {
    steerHold.resolve();
  }
  assert.equal((await finished(f.workspace, active.workflow.id)).status, 'completed');
  assert.equal(steers.length, 1);
  assert.equal(predict.mock.callCount(), 0, 'steering a pinned workflow must not call Laya');

  // Confirmation mode also bypasses Laya predict.
  f.controller.settings.decisionMode = 'confirm';
  const confirmed = await f.workspace.send(conversation.id, {
    content: 'Compare synthetic LRU and LFU.',
    mode: 'auto',
    permissionMode: 'read-only',
    executionPolicy: 'cli-first',
  });
  await until(
    () => f.workspace.store.get<Workflow>('workflow', confirmed.workflow.id)?.status === 'waiting-confirmation',
    'confirmation proposal',
  );
  const proposal = f.workspace.store.get<Workflow>('workflow', confirmed.workflow.id)!.routingReview!.id;
  f.workspace.confirm(confirmed.workflow.id, proposal);
  const confirmedFlow = await finished(f.workspace, confirmed.workflow.id);
  assert.equal(confirmedFlow.status, 'completed');
  assert.equal(confirmedFlow.laya?.inference.reason, 'confirmation-mode');
  assert.equal(predict.mock.callCount(), 0);
  f.controller.settings.decisionMode = 'auto';

  // Resending switched back to Auto invokes Laya.
  const resentAuto = await f.workspace.resendMessage(conversation.id, confirmedFlow.userMessageId, { runtimeId: '' });
  const autoFlow = await finished(f.workspace, resentAuto.workflow.id);
  assert.equal(autoFlow.status, 'completed');
  assert.equal(predict.mock.callCount(), 1);
});

test('automatic effort-only turns and Navigator saved routes still invoke Laya', async (t) => {
  const f = fixture(t);
  steadyMachine(f, t);
  f.controller.settings.laya = { mode: 'cloud', shareTraining: false, recordTraining: false };
  closeCalls(t, f.controller);
  const predict = t.mock.method(f.controller.laya, 'predict', async () => structuredClone(okPrediction));
  const execute = async () => result('completed', 'Synthetic reply');
  t.mock.method(codexAdapter, 'execute', execute);
  t.mock.method(claudeAdapter, 'execute', execute);

  const autoChat = await f.workspace.createGeneralConversation();
  const effortOnly = await f.workspace.send(autoChat.id, {
    content: 'Refactor the payment module and check concurrency.',
    mode: 'auto',
    permissionMode: 'read-only',
    executionPolicy: 'cli-first',
    effort: 'high',
  });
  assert.equal((await finished(f.workspace, effortOnly.workflow.id)).status, 'completed');
  assert.equal(predict.mock.callCount(), 1, 'effort-only still routes automatically via Laya');

  const navChat = await f.workspace.createGeneralConversation();
  const stored = f.workspace.store.get<Conversation>('conversation', navChat.id)!;
  f.workspace.store.save('conversation', navChat.id, stored.projectId, {
    ...stored,
    workMode: 'navigator',
    navigatorRoute: { runtimeId: 'mock', model: 'mock-model' },
  });
  const nav = await f.workspace.send(navChat.id, {
    content: 'Refactor the synthetic order module and check concurrency.',
    mode: 'auto',
    permissionMode: 'read-only',
    executionPolicy: 'cli-first',
  });
  const navFlow = await finished(f.workspace, nav.workflow.id);
  assert.equal(navFlow.status, 'completed');
  assert.equal(navFlow.input.runtimeIdFromMode, true);
  assert.equal(predict.mock.callCount(), 2, 'Navigator saved route keeps Laya classification');
});

test('local permission narrowing and pinned-card exclusion remain enforced when Laya is bypassed', async (t) => {
  const f = fixture(t);
  steadyMachine(f, t);
  f.controller.settings.laya = { mode: 'cloud', shareTraining: false, recordTraining: false };
  closeCalls(t, f.controller);
  const predict = t.mock.method(f.controller.laya, 'predict', async () => structuredClone(okPrediction));
  const calls: ExecuteContext[] = [];
  t.mock.method(codexAdapter, 'execute', async (ctx: ExecuteContext) => {
    calls.push(ctx);
    return result('completed', 'Synthetic narrowed reply');
  });

  const conversation = await f.workspace.createGeneralConversation();
  const restricted = await f.workspace.send(conversation.id, {
    content: '请检查这个项目。保持只读，不要运行任何命令。',
    mode: 'auto',
    permissionMode: 'workspace-write',
    explicitWrite: false,
    executionPolicy: 'cli-only',
    runtimeId: 'mock',
    model: 'mock-model',
  });
  const flow = await finished(f.workspace, restricted.workflow.id);
  assert.equal(flow.status, 'completed', flow.error ?? '');
  assert.equal(predict.mock.callCount(), 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.input.permissionMode, 'read-only');
  assert.equal(calls[0]!.input.prohibitCommands, true);

  const contradicted = await f.workspace.send(conversation.id, {
    content: '不要用 Synthetic，解释缓存。',
    mode: 'auto',
    permissionMode: 'read-only',
    executionPolicy: 'cli-only',
    runtimeId: 'mock',
    model: 'mock-model',
  });
  const blocked = await finished(f.workspace, contradicted.workflow.id);
  assert.equal(blocked.status, 'blocked');
  assert.match(blocked.error ?? '', /排除/);
  assert.equal(predict.mock.callCount(), 0);
});

test('Workspace.execute overlaps git baseline with judgeTask and still awaits baseline before adapter launch', async (t) => {
  const f = fixture(t);
  steadyMachine(f, t);
  f.controller.settings.laya = { mode: 'cloud', shareTraining: false, recordTraining: false };
  closeCalls(t, f.controller);
  mkdirSync(join(f.directory, '.git'), { recursive: true });

  const releaseGit = deferred<void>();
  let gitStarted = 0;
  fakeGitExecFile(t, (args, finish) => {
    gitStarted++;
    const isStatus = args.includes('status');
    void releaseGit.promise.then(() => finish(isStatus ? '' : '0123456789abcdef0123456789abcdef01234567\n'));
  });

  let gitWasRunningDuringJudge = false;
  const judgeEntered = deferred<void>();
  t.mock.method(f.controller.laya, 'predict', async () => {
    judgeEntered.resolve();
    gitWasRunningDuringJudge = gitStarted > 0;
    return structuredClone(okPrediction);
  });

  let adapterCalls = 0;
  const execute = async () => {
    adapterCalls++;
    return result('completed', 'Synthetic reply');
  };
  t.mock.method(codexAdapter, 'execute', execute);
  t.mock.method(claudeAdapter, 'execute', execute);

  const project = await f.workspace.createProject(f.directory);
  const conversation = f.workspace.createConversation(project.id);
  const sent = await f.workspace.send(conversation.id, {
    content: 'Refactor the synthetic parser and check concurrency.',
    mode: 'auto',
    permissionMode: 'workspace-write',
    explicitWrite: true,
    executionPolicy: 'cli-first',
  });
  await judgeEntered.promise;
  assert.equal(gitWasRunningDuringJudge, true, 'git baseline must start before and overlap judgeTask');
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(adapterCalls, 0, 'adapter must not start while git baseline is still pending');
  releaseGit.resolve();
  const flow = await finished(f.workspace, sent.workflow.id);
  assert.equal(flow.status, 'completed', flow.error ?? '');
  assert.equal(adapterCalls, 1);
});

test('Workspace.execute overlaps readVideos (and multiple video links) with semanticCandidates in link order', async (t) => {
  const f = fixture(t);
  steadyMachine(f, t);
  f.controller.settings.laya = { mode: 'cloud', shareTraining: false, recordTraining: false };
  closeCalls(t, f.controller);
  await f.workspace.close();

  const semanticEntered = deferred<void>();
  const video1Entered = deferred<void>();
  const video2Entered = deferred<void>();
  const releaseSemantic = deferred<void>();
  const releaseVideo1 = deferred<void>();
  const releaseVideo2 = deferred<void>();

  const workspace = new Workspace(f.controller, {
    memoryDebounceMs: 100_000,
    semanticCandidates: async () => {
      semanticEntered.resolve();
      await releaseSemantic.promise;
      return [];
    },
    retrieveMemory: async () => ({ context: '', excerpts: [], paths: [], elapsedMs: 0 }),
  });
  t.after(() => workspace.close());

  t.mock.method(workspace.videoReader, 'read', async (link: { url: string; key: string }) => {
    if (link.key.startsWith('youtube:')) {
      video1Entered.resolve();
      await releaseVideo1.promise;
      return {
        url: link.url,
        title: 'Synthetic Video One',
        description: '',
        source: 'subtitles' as const,
        cues: [{ start: 0, text: 'FIRST_VIDEO_MARKER' }],
        reasons: [],
      };
    }
    video2Entered.resolve();
    await releaseVideo2.promise;
    return {
      url: link.url,
      title: 'Synthetic Video Two',
      description: '',
      source: 'subtitles' as const,
      cues: [{ start: 0, text: 'SECOND_VIDEO_MARKER' }],
      reasons: [],
    };
  });

  const calls: ExecuteContext[] = [];
  t.mock.method(codexAdapter, 'execute', async (ctx: ExecuteContext) => {
    calls.push(ctx);
    return result('completed', 'Synthetic video summary');
  });

  const conversation = await workspace.createGeneralConversation();
  const sent = await workspace.send(conversation.id, {
    content: 'Compare https://youtu.be/abcdefghijk and https://vimeo.com/42 briefly.',
    mode: 'chat',
    permissionMode: 'read-only',
    executionPolicy: 'cli-only',
    runtimeId: 'mock',
    model: 'mock-model',
  });

  // Deterministic barrier: all three must start concurrently before any resolves.
  await withTimeout(
    Promise.all([semanticEntered.promise, video1Entered.promise, video2Entered.promise]),
    2_000,
    'concurrent semanticCandidates and parallel readVideos barrier',
  );
  // Resolve out of order to prove prompt preserves original link order.
  releaseVideo2.resolve();
  releaseSemantic.resolve();
  releaseVideo1.resolve();

  const flow = await finished(workspace, sent.workflow.id);
  assert.equal(flow.status, 'completed', flow.error ?? '');
  assert.equal(calls.length, 1);
  const prompt = calls[0]!.input.prompt;
  const firstIndex = prompt.indexOf('FIRST_VIDEO_MARKER');
  const secondIndex = prompt.indexOf('SECOND_VIDEO_MARKER');
  assert.ok(firstIndex > 0 && secondIndex > firstIndex, 'both videos must appear in original link order');
});

test('Controller.execute overlaps beforeSnapshot with gitWritePathsFor and preserves barrier and audit order', async (t) => {
  const f = fixture(t);
  steadyMachine(f, t);

  const gitSnapshotEntered = deferred<void>();
  const writePathsEntered = deferred<void>();
  const releaseGitSnapshot = deferred<void>();
  const releaseWritePaths = deferred<void>();

  fakeGitExecFile(t, (args, finish) => {
    gitSnapshotEntered.resolve();
    const isStatus = args.includes('status');
    void releaseGitSnapshot.promise.then(() => finish(isStatus ? '' : '0123456789abcdef0123456789abcdef01234567\n'));
  });

  f.controller.gitWritePathsFor = async () => {
    writePathsEntered.resolve();
    await releaseWritePaths.promise;
    return { paths: [] };
  };

  let adapterStarted = false;
  t.mock.method(codexAdapter, 'execute', async () => {
    adapterStarted = true;
    return result('completed', 'Synthetic write done');
  });

  const events: RunEvent[] = [];
  f.controller.on('run', ({ event }: { event: RunEvent }) => events.push(event));

  const run = await f.controller.start({
    prompt: 'Update synthetic file.',
    projectPath: f.directory,
    kind: 'general',
    permissionMode: 'workspace-write',
    runtimeId: 'mock',
    model: 'mock-model',
    effort: 'medium',
    requiresFileChanges: true,
  });

  // Deterministic barrier: gitWritePathsFor and beforeSnapshot must both be in flight together.
  await withTimeout(
    Promise.all([gitSnapshotEntered.promise, writePathsEntered.promise]),
    2_000,
    'concurrent beforeSnapshot and gitWritePathsFor barrier',
  );
  releaseWritePaths.resolve();
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(adapterStarted, false, 'adapter must wait for beforeSnapshot to settle');
  releaseGitSnapshot.resolve();
  await until(() => !f.controller.active.has(run.id), 'controller run finished');

  assert.equal(adapterStarted, true);
  const kinds = events
    .filter((event) => event.type === 'status' && typeof event.data?.kind === 'string')
    .map((event) => String(event.data!.kind));
  const routingIdx = kinds.indexOf('routing');
  const contextIdx = kinds.indexOf('execution-context');
  const ceilingIdx = kinds.indexOf('permission-ceiling');
  assert.ok(routingIdx >= 0 && contextIdx > routingIdx && ceilingIdx > contextIdx, `audit order: ${kinds.join(',')}`);
});

test('Controller.execute aborts and drains overlapped beforeSnapshot on pre-launch failure', async (t) => {
  const f = fixture(t);
  steadyMachine(f, t);

  const controllerGitAborted = deferred<void>();
  const releaseControllerGit = deferred<void>();
  let controllerGitCalls = 0;
  let controllerGitExited = 0;

  fakeGitExecFile(t, (_args, finish, signal) => {
    controllerGitCalls += 1;
    signal?.addEventListener(
      'abort',
      () => {
        controllerGitAborted.resolve();
        void releaseControllerGit.promise.then(() => {
          controllerGitExited += 1;
          finish('');
        });
      },
      { once: true },
    );
  });

  f.controller.gitWritePathsFor = async () => {
    await until(() => controllerGitCalls >= 2, 'controller git snapshot started');
    throw new Error('synthetic-write-paths-failure');
  };

  const run = await f.controller.start({
    prompt: 'Update synthetic file.',
    projectPath: f.directory,
    kind: 'general',
    permissionMode: 'workspace-write',
    runtimeId: 'mock',
    model: 'mock-model',
    effort: 'medium',
    requiresFileChanges: true,
  });

  await controllerGitAborted.promise;
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(f.controller.active.has(run.id), true, 'Controller.execute must wait for aborted git snapshot to exit');
  releaseControllerGit.resolve();
  await until(() => !f.controller.active.has(run.id), 'controller run drained after git exit');
  assert.equal(controllerGitExited, 2);
});

test('Workspace.execute aborts and drains overlapped git baseline on early image-path return', async (t) => {
  const f = fixture(t);
  steadyMachine(f, t);
  f.controller.settings.laya = { mode: 'cloud', shareTraining: false, recordTraining: false };
  closeCalls(t, f.controller);
  mkdirSync(join(f.directory, '.git'), { recursive: true });
  const project = await f.workspace.createProject(f.directory, 'Synthetic Early Exit Git');

  const workspaceGitAborted = deferred<void>();
  const releaseWorkspaceGit = deferred<void>();
  let workspaceGitCalls = 0;
  let workspaceGitExited = 0;

  fakeGitExecFile(t, (_args, finish, signal) => {
    workspaceGitCalls += 1;
    signal?.addEventListener(
      'abort',
      () => {
        workspaceGitAborted.resolve();
        void releaseWorkspaceGit.promise.then(() => {
          workspaceGitExited += 1;
          finish('');
        });
      },
      { once: true },
    );
  });

  const conversation = f.workspace.createConversation(project.id);
  await f.workspace.send(conversation.id, {
    content: '画一只戴草帽的橘猫',
    mode: 'auto',
    permissionMode: 'workspace-write',
    explicitWrite: true,
    executionPolicy: 'cli-first',
    runtimeId: 'mock',
    model: 'sora-2',
  });

  await until(() => workspaceGitCalls >= 2, 'workspace git baseline started');
  await workspaceGitAborted.promise;
  let closed = false;
  const closing = f.workspace.close().then(() => {
    closed = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(closed, false, 'Workspace.execute must wait for aborted git baseline to exit before closing');
  releaseWorkspaceGit.resolve();
  await closing;
  assert.equal(closed, true);
  assert.ok(workspaceGitCalls >= 2);
  assert.equal(workspaceGitExited, workspaceGitCalls);
});

test('fixed writable video-link turn stays webDriven; tool-less untrusted turn skips video fetch', async (t) => {
  const f = fixture(t);
  steadyMachine(f, t);
  f.controller.settings.laya = { mode: 'cloud', shareTraining: false, recordTraining: false };
  closeCalls(t, f.controller);
  const predict = t.mock.method(f.controller.laya, 'predict', () => new Promise<LayaInference>(() => {}));
  let videoReadCalls = 0;
  t.mock.method(f.workspace.videoReader, 'read', async (link: { url: string }) => {
    videoReadCalls += 1;
    return {
      url: link.url,
      title: 'Synthetic Video',
      description: '',
      source: 'subtitles' as const,
      cues: [{ start: 0, text: 'VIDEO_CONTENT' }],
      reasons: [],
    };
  });
  const calls: ExecuteContext[] = [];
  t.mock.method(codexAdapter, 'execute', async (ctx: ExecuteContext) => {
    calls.push(ctx);
    return result('completed', 'Synthetic video answer');
  });

  const project = await f.workspace.createProject(f.directory, 'Synthetic Video WebDriven');
  const conversation = f.workspace.createConversation(project.id);
  const sent = await f.workspace.send(conversation.id, {
    content: 'Watch https://youtu.be/abcdefghijk and update the synthetic summary file.',
    mode: 'auto',
    permissionMode: 'workspace-write',
    explicitWrite: true,
    executionPolicy: 'cli-first',
    runtimeId: 'mock',
    model: 'mock-model',
  });
  const flow = await finished(f.workspace, sent.workflow.id);
  assert.equal(flow.status, 'completed', flow.error ?? '');
  assert.equal(predict.mock.callCount(), 0);
  assert.equal(videoReadCalls, 1);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.input.webDriven, true, 'pinned writable video-link turn must keep sandbox via webDriven');

  // Untrusted (tool-less) conversation must not trigger host-side yt-dlp/videoReader.
  const untrustedConversation = f.workspace.createConversation(project.id);
  const saved = f.workspace.store.get<Conversation>('conversation', untrustedConversation.id)!;
  saved.untrustedContent = true;
  f.workspace.store.save('conversation', saved.id, saved.projectId, saved);
  const untrustedSent = await f.workspace.send(untrustedConversation.id, {
    content: 'Summarize https://youtu.be/abcdefghijk',
    mode: 'chat',
    permissionMode: 'read-only',
    executionPolicy: 'cli-only',
    runtimeId: 'mock',
    model: 'mock-model',
  });
  const untrustedFlow = await finished(f.workspace, untrustedSent.workflow.id);
  assert.equal(untrustedFlow.status, 'blocked');
  assert.equal(videoReadCalls, 1, 'tool-less untrusted turn must not invoke host videoReader');
});

test('failing video link aborts sibling videoReader and drains handoff.resume before workflow finishes', async (t) => {
  const f = fixture(t);
  steadyMachine(f, t);
  f.controller.settings.laya = { mode: 'cloud', shareTraining: false, recordTraining: false };
  closeCalls(t, f.controller);

  const video1Entered = deferred<void>();
  const video2Entered = deferred<void>();
  const video2Aborted = deferred<void>();
  const releaseVideo2 = deferred<void>();
  const resumeEntered = deferred<void>();
  const resumeAborted = deferred<void>();
  const releaseResume = deferred<void>();
  let video2Settled = false;
  let resumeSettled = false;

  t.mock.method(HandoffTracker.prototype, 'resume', async (_wf: Workflow, _proj: unknown, signal: AbortSignal) => {
    resumeEntered.resolve();
    if (!signal.aborted) {
      await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
    }
    resumeAborted.resolve();
    await releaseResume.promise;
    resumeSettled = true;
    return '';
  });

  t.mock.method(
    f.workspace.videoReader,
    'read',
    async (link: { url: string; key: string }, options: { signal?: AbortSignal }) => {
      if (link.key.startsWith('youtube:')) {
        video1Entered.resolve();
        await withTimeout(video2Entered.promise, 2_000, 'second video link started concurrently');
        throw new Error('synthetic-video-read-failure');
      }
      video2Entered.resolve();
      if (!options.signal?.aborted) {
        await new Promise<void>((resolve) =>
          options.signal?.addEventListener('abort', () => resolve(), { once: true }),
        );
      }
      video2Aborted.resolve();
      await releaseVideo2.promise;
      video2Settled = true;
      throw new Error('aborted-sibling');
    },
  );

  const conversation = await f.workspace.createGeneralConversation();
  const sent = await f.workspace.send(conversation.id, {
    content: 'Compare https://youtu.be/abcdefghijk and https://vimeo.com/42 briefly.',
    mode: 'chat',
    permissionMode: 'read-only',
    executionPolicy: 'cli-only',
    runtimeId: 'mock',
    model: 'mock-model',
  });

  await withTimeout(
    Promise.all([video1Entered.promise, video2Entered.promise, resumeEntered.promise]),
    2_000,
    'parallel video reads and handoff.resume entered',
  );
  await withTimeout(video2Aborted.promise, 2_000, 'sibling videoReader aborted when first link failed');
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.notEqual(
    f.workspace.store.get<Workflow>('workflow', sent.workflow.id)?.status,
    'failed',
    'Workspace must wait for aborted sibling videoReader before finishing',
  );

  releaseVideo2.resolve();
  // prepAbort in execute()'s finally must abort handoff.resume before Workspace.close() is ever called.
  await withTimeout(resumeAborted.promise, 2_000, 'handoff.resume aborted during prep failure cleanup');
  let closed = false;
  const closing = f.workspace.close().then(() => {
    closed = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(closed, false, 'Workspace must wait for aborted handoff.resume to drain before closing');

  releaseResume.resolve();
  await withTimeout(closing, 2_000, 'Workspace closed after handoff.resume drained');
  assert.equal(closed, true);
  assert.equal(video2Settled, true);
  assert.equal(resumeSettled, true);
  assert.equal(f.workspace.store.get<Workflow>('workflow', sent.workflow.id)?.status, 'blocked');
});

test('coordinator routing profile still classifies with Laya; Navigator model-override continue and pinned steer bypass Laya', async (t) => {
  const f = fixture(t);
  steadyMachine(f, t);
  f.controller.settings.laya = { mode: 'cloud', shareTraining: false, recordTraining: false };
  closeCalls(t, f.controller);
  f.controller.settings.steerOnSend = true;
  for (const snapshot of f.controller.snapshots) snapshot.capabilities.steer = true;
  const predict = t.mock.method(f.controller.laya, 'predict', async () => structuredClone(okPrediction));

  // 3a: Project/conversation routing profile supplies a coordinator card while user sent Auto.
  const project = await f.workspace.createProject(f.directory, 'Synthetic Profile Coordinator');
  const routedConv = f.workspace.createConversation(project.id);
  const storedRouted = f.workspace.store.get<Conversation>('conversation', routedConv.id)!;
  storedRouted.routing = {
    version: 2,
    text: '',
    roles: { coordinator: { runtimeId: 'mock', model: 'mock-model' } },
    rules: [],
    unparsed: [],
    chapterAgents: false,
    mask: false,
    updatedAt: new Date().toISOString(),
  };
  f.workspace.store.save('conversation', storedRouted.id, storedRouted.projectId, storedRouted);

  let holdRunningRun: ReturnType<typeof deferred<void>> | undefined;
  let runningRunEntered: ReturnType<typeof deferred<ExecuteContext['route']>> | undefined;
  const steers: string[] = [];
  const execute = async (ctx: ExecuteContext) => {
    if (runningRunEntered) {
      const entered = runningRunEntered;
      const hold = holdRunningRun!;
      runningRunEntered = undefined;
      holdRunningRun = undefined;
      ctx.registerSteer?.(async (prompt) => {
        steers.push(prompt);
      });
      entered.resolve(ctx.route);
      await hold.promise;
      ctx.registerSteer?.(undefined);
    }
    return result('completed', `Synthetic reply for ${ctx.input.prompt.slice(0, 20)}`);
  };
  t.mock.method(codexAdapter, 'execute', execute);
  t.mock.method(claudeAdapter, 'execute', execute);

  const routedSent = await f.workspace.send(routedConv.id, {
    content: 'Refactor the synthetic coordinator and check concurrency.',
    mode: 'auto',
    permissionMode: 'read-only',
    executionPolicy: 'cli-first',
  });
  const routedFlow = await finished(f.workspace, routedSent.workflow.id);
  assert.equal(routedFlow.status, 'completed', routedFlow.error ?? '');
  assert.equal(predict.mock.callCount(), 1, 'profile-routed coordinator Auto turn must still invoke Laya');
  assert.equal(routedFlow.laya?.inference.status, 'ok');

  // 3b: Navigator saved-route continuation with explicit model override clears runtimeIdFromMode and bypasses Laya.
  const navConv = await f.workspace.createGeneralConversation();
  const storedNav = f.workspace.store.get<Conversation>('conversation', navConv.id)!;
  storedNav.workMode = 'navigator';
  storedNav.navigatorRoute = { runtimeId: 'mock', model: 'mock-model' };
  f.workspace.store.save('conversation', storedNav.id, storedNav.projectId, storedNav);

  const navSent = await f.workspace.send(navConv.id, {
    content: 'Refactor the synthetic Navigator module and check concurrency.',
    mode: 'auto',
    permissionMode: 'read-only',
    executionPolicy: 'cli-first',
  });
  const navFlow = await finished(f.workspace, navSent.workflow.id);
  assert.equal(navFlow.status, 'completed', navFlow.error ?? '');
  assert.equal(predict.mock.callCount(), 2, 'initial Navigator saved-route turn must call Laya');

  const navContinuedNoOverride = await f.workspace.continue(navFlow.id, 'Continue without overriding model.');
  const navContAuto = await finished(f.workspace, navContinuedNoOverride.workflow.id);
  assert.equal(navContAuto.status, 'completed', navContAuto.error ?? '');
  assert.equal(predict.mock.callCount(), 3, 'Navigator continuation without override still calls Laya');

  const navContinuedWithModel = await f.workspace.continue(navContAuto.id, 'Continue with explicit pinned model.', {
    model: 'mock-model',
  });
  const navContPinned = await finished(f.workspace, navContinuedWithModel.workflow.id);
  assert.notEqual(navContPinned.id, navContAuto.id);
  assert.equal(navContPinned.status, 'completed', navContPinned.error ?? '');
  assert.equal(predict.mock.callCount(), 3, 'Navigator continuation with overrides.model must bypass Laya');
  assert.equal(navContPinned.laya?.inference.reason, 'manual-selection');

  // 3c: Steering message with explicit runtimeId/model into a running Auto workflow bypasses Laya.
  const steerConv = await f.workspace.createGeneralConversation();
  const entered = deferred<ExecuteContext['route']>();
  const hold = deferred<void>();
  runningRunEntered = entered;
  holdRunningRun = hold;
  const autoRun = await f.workspace.send(steerConv.id, {
    content: 'Refactor the synthetic queue and check concurrency before a steering supplement arrives.',
    mode: 'chat',
    permissionMode: 'read-only',
    executionPolicy: 'cli-first',
  });
  try {
    const activeRoute = await withTimeout(entered.promise, 2_000, 'auto workflow entered adapter');
    assert.equal(predict.mock.callCount(), 4, 'initial automatic workflow invoked Laya');

    const steered = await f.workspace.send(steerConv.id, {
      content: 'Keep the summary under three bullets.',
      mode: 'chat',
      permissionMode: 'read-only',
      executionPolicy: 'cli-first',
      runtimeId: activeRoute.runtimeId,
      model: activeRoute.model,
    });
    assert.equal(steered.workflow.id, autoRun.workflow.id, 'pinned message should steer the active workflow');
  } finally {
    hold.resolve();
  }
  const steeredFlow = await finished(f.workspace, autoRun.workflow.id);
  assert.equal(steeredFlow.status, 'completed', steeredFlow.error ?? '');
  assert.equal(steers.length, 1);
  assert.equal(predict.mock.callCount(), 4, 'pinned steering supplement into an Auto workflow must bypass Laya');
});

test('Controller.execute defers beforeSnapshot past slow file attachment conversion', async (t) => {
  const f = fixture(t);
  steadyMachine(f, t);

  const writePathsEntered = deferred<void>();
  const releaseWritePaths = deferred<void>();
  let gitCalledBeforeWritePathsReleased = false;
  let writePathsDone = false;

  fakeGitExecFile(t, (args, finish) => {
    if (!writePathsDone) gitCalledBeforeWritePathsReleased = true;
    const isStatus = args.includes('status');
    finish(isStatus ? '' : '0123456789abcdef0123456789abcdef01234567\n');
  });

  f.controller.gitWritePathsFor = async () => {
    writePathsEntered.resolve();
    await releaseWritePaths.promise;
    writePathsDone = true;
    return { paths: [] };
  };

  t.mock.method(codexAdapter, 'execute', async () => result('completed', 'Synthetic attachment write done'));

  const run = await f.controller.start({
    prompt: 'Review attached synthetic file and update output.',
    projectPath: f.directory,
    kind: 'general',
    permissionMode: 'workspace-write',
    runtimeId: 'mock',
    model: 'mock-model',
    effort: 'medium',
    requiresFileChanges: true,
    attachments: [
      {
        id: 'att-1',
        kind: 'file',
        name: 'synthetic.txt',
        mimeType: 'text/plain',
        size: 10,
        path: join(f.directory, 'missing-synthetic.txt'),
      },
    ],
  });

  await withTimeout(writePathsEntered.promise, 2_000, 'gitWritePathsFor entered');
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(
    gitCalledBeforeWritePathsReleased,
    false,
    'beforeSnapshot must be deferred when file attachments trigger localFileContext',
  );
  releaseWritePaths.resolve();
  await until(() => !f.controller.active.has(run.id), 'attachment controller run finished');
});
