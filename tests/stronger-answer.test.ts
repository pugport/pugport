import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { codexAdapter } from '../src/server/adapters/codex.ts';
import type { ExecuteContext, MessageInput, RouteTier, RoutingRuleSet, Workflow } from '../src/shared/types.ts';
import { closeCalls, finished, fixture, result } from './helpers/session-workspace.ts';
import { whyLines } from '../src/shared/route-why.ts';
import { canAskStronger } from '../src/ui/RouteTier.tsx';

const tierOf: Record<string, RouteTier> = {
  'gpt-6-luna': 'light',
  'gpt-6.2-sol': 'standard',
  'gpt-6.3-astra': 'strong',
};
const plain: MessageInput = {
  content: 'Hello',
  mode: 'chat',
  permissionMode: 'read-only',
  executionPolicy: 'cli-first',
  autoEscalate: true,
};
/** One Codex account with a model of each tier; every answer names the model that gave it. */
function chat(t: TestContext, answer?: (context: ExecuteContext) => unknown) {
  const f = fixture(t);
  f.controller.snapshots[0]!.models = Object.keys(tierOf).map((id) => ({
    id,
    label: id,
    efforts: ['low', 'medium', 'high', 'xhigh'],
  }));
  f.controller.snapshots.splice(1);
  f.controller.targets.splice(1);
  const calls: ExecuteContext[] = [];
  t.mock.method(codexAdapter, 'execute', async (context: ExecuteContext) => {
    calls.push(context);
    return (await answer?.(context)) ?? result('completed', `Answered by ${context.route.model}`);
  });
  const done = async (sent: { workflow: Workflow }, status = 'completed') => {
    const flow = await finished(f.workspace, sent.workflow.id);
    assert.equal(flow.status, status, flow.error ?? '');
    const { model, effort, why } = calls.at(-1)!.route;
    return { flow, tier: tierOf[model!], effort, why };
  };
  return { ...f, calls, done };
}

test('a stronger answer goes one tier up each time and is told that the last one fell short', async (t) => {
  const { workspace, calls, done } = chat(t);
  const { id } = await workspace.createGeneralConversation();
  const first = await workspace.send(id, plain);
  assert.deepEqual(await done(first).then(({ tier, effort }) => [tier, effort]), ['light', 'low']);

  const second = await done(await workspace.resendMessage(id, first.message.id, undefined, true));
  assert.deepEqual([second.tier, second.effort], ['standard', 'medium']);
  assert.deepEqual(second.why, { tier: 'standard', cause: 'again', from: 'light' });
  assert.match(calls.at(-1)!.input.prompt, /上一次回答不满意/);

  const third = await done(await workspace.resendMessage(id, first.message.id, { runtimeId: '', model: '' }, true));
  assert.deepEqual([third.tier, third.effort], ['strong', 'high']);
  // Nothing is stronger than the strongest: it thinks longer instead.
  const fourth = await done(await workspace.resendMessage(id, first.message.id, undefined, true));
  assert.deepEqual([fourth.tier, fourth.effort], ['strong', 'xhigh']);

  // An ordinary resend is judged afresh.
  const again = await done(await workspace.resendMessage(id, first.message.id));
  assert.deepEqual([again.tier, again.why?.cause], ['light', 'judged']);
  assert.doesNotMatch(calls.at(-1)!.input.prompt, /上一次回答不满意/);
});

test('saying so in words does the same, and a model can be called by its name', async (t) => {
  const { workspace, calls, done } = chat(t);
  const { id } = await workspace.createGeneralConversation();
  await done(await workspace.send(id, plain));
  const say = async (content: string) => {
    const shown = workspace.tierPreview(content, { conversationId: id })?.tier;
    const { tier, effort, why } = await done(await workspace.send(id, { ...plain, content }));
    return { shown, ran: [tier, effort], cause: why?.cause, model: calls.at(-1)!.route.model };
  };
  const up = await say('换个更强的模型再试一次');
  assert.deepEqual([up.shown, up.ran, up.cause], ['standard', ['standard', 'medium'], 'again']);
  const top = await say('Use the best model');
  assert.deepEqual([top.shown, top.ran, top.cause], ['strong', ['strong', 'high'], 'asked']);
  // The work is small, so the model named for it still answers at once.
  const named = await say('用 Sol 做');
  assert.deepEqual([named.shown, named.model], ['standard', 'gpt-6.2-sol']);
  // No account here has Opus: its tier counts, and the run says what became of the name.
  const missing = await say('用 Opus 把“谢谢”翻译成英文');
  assert.deepEqual([missing.shown, missing.model], ['strong', 'gpt-6.3-astra']);
  assert.match(calls.at(-1)!.route.reasons.join(), /消息里提到的 Opus 这次接不了，已自动改用 gpt-6\.3-astra/);
});

test('a stronger model on another account is shown the answer it has to better', async (t) => {
  const { workspace, controller, calls, done } = chat(t);
  const { id } = await workspace.createGeneralConversation();
  const first = await workspace.send(id, plain);
  await done(first);
  const [target, snapshot] = [controller.targets[0]!, controller.snapshots[0]!];
  controller.targets = [{ ...target, id: 'second' }];
  controller.snapshots = [{ ...snapshot, id: 'second', accountFingerprint: 'synthetic-second' }];
  await done(await workspace.resendMessage(id, first.message.id, undefined, true));
  assert.match(calls.at(-1)!.input.prompt, /上一次对这条消息的输出[^]*Answered by gpt-6-luna/);
  // Its own session of an earlier turn does not hold that answer either.
  const next = await workspace.send(id, { ...plain, content: 'Thanks' });
  await done(next);
  controller.targets = [target];
  controller.snapshots = [snapshot];
  await done(await workspace.resendMessage(id, next.message.id, undefined, true));
  assert.match(calls.at(-1)!.input.prompt, /续接本对话的原生会话[^]*上一次对这条消息的输出/);
});

test('a stronger answer leaves the pinned model but not the pinned account', async (t) => {
  const { workspace, done } = chat(t);
  const { id } = await workspace.createGeneralConversation();
  const first = await workspace.send(id, { ...plain, runtimeId: 'mock', model: 'gpt-6.2-sol', effort: 'low' });
  await done(first);
  const next = await done(await workspace.resendMessage(id, first.message.id, undefined, true));
  assert.deepEqual([next.tier, next.effort], ['strong', 'high']);
  assert.equal(next.flow.input.runtimeId, 'mock');
});

test('a tier chosen for one message holds for that message only', async (t) => {
  const { workspace, done } = chat(t);
  const { id } = await workspace.createGeneralConversation();
  const chosen = await done(await workspace.send(id, { ...plain, tier: 'strong' }));
  assert.deepEqual([chosen.tier, chosen.effort], ['strong', 'high']);
  assert.deepEqual(chosen.why, { tier: 'strong', cause: 'asked' });
  const next = await done(await workspace.send(id, { ...plain, content: 'Thanks' }));
  assert.equal(next.tier, 'light');
});

test('going on, or asking for the next one, is no complaint; the same request sent twice is', async (t) => {
  const { workspace, done } = chat(t);
  const { id } = await workspace.createGeneralConversation();
  const say = async (content: string) => done(await workspace.send(id, { ...plain, content }));
  await say('Hello');
  for (const content of ['continue', 'continue', 'next', 'next']) {
    assert.equal((await say(content)).why?.cause, 'judged', content);
  }
  const request = 'Translate "good morning" into French for me please';
  const first = await say(request);
  const again = await say(request);
  assert.deepEqual([again.why?.cause, again.why?.from], ['again', first.tier]);
});

test('on a pinned account "go on" keeps the tier of the work, and a part handed out is not the last turn', async (t) => {
  const { workspace, done } = chat(t);
  const { id } = await workspace.createGeneralConversation();
  const pinned = { ...plain, runtimeId: 'mock' };
  const sent = await workspace.send(id, { ...pinned, tier: 'strong' });
  await done(sent);
  const part = workspace.store.addMessage(id, 'user', 'Look this up', sent.workflow.id);
  workspace.store.save('workflow', 'part', id, {
    ...workspace.store.get<Workflow>('workflow', sent.workflow.id)!,
    id: 'part',
    userMessageId: part.id,
    delegation: { parentId: sent.workflow.id, depth: 1 },
  });
  workspace.store.save('message', part.id, id, { ...part, workflowId: 'part' });
  // Nor are many.
  for (let index = 0; index < 14; index++)
    workspace.store.addMessage(id, index % 2 ? 'assistant' : 'user', 'Look that up', 'part');
  assert.equal(workspace.tierPreview('继续', { conversationId: id })?.tier, 'strong');
  assert.equal((await done(await workspace.send(id, { ...pinned, content: '继续' }))).tier, 'strong');
});

test('work that failed goes on one tier up, unless the user picks the tier', async (t) => {
  let failing = true;
  const { workspace, done } = chat(t, () =>
    failing
      ? { nativeSessionId: 's', output: 'COMBORUNNER_TASK_RESULT: {"status":"failed","summary":"Tests still fail"}' }
      : undefined,
  );
  const { id } = await workspace.createGeneralConversation();
  const build: MessageInput = { ...plain, mode: 'build', permissionMode: 'workspace-write', explicitWrite: true };
  await done(await workspace.send(id, { ...build, autoEscalate: false }), 'blocked');
  assert.equal(workspace.tierPreview('继续', { conversationId: id })?.tier, 'standard');
  const next = await done(await workspace.send(id, { ...build, autoEscalate: false, content: '继续' }), 'blocked');
  assert.deepEqual([next.tier, next.why?.cause, next.why?.from], ['standard', 'struggled', 'light']);
  failing = false;
  const picked = await done(await workspace.send(id, { ...build, content: '继续', tier: 'light' }));
  assert.deepEqual([picked.tier, picked.why?.cause], ['light', 'asked']);
});

test('a task that goes on after another question has its own tier, not that of the question', async (t) => {
  const { workspace, done } = chat(t, ({ input }) =>
    /deadlocks/.test(input.prompt)
      ? { nativeSessionId: 's', output: 'COMBORUNNER_TASK_RESULT: {"status":"failed","summary":"Tests still fail"}' }
      : undefined,
  );
  const { id } = await workspace.createGeneralConversation();
  const build: MessageInput = { ...plain, mode: 'build', permissionMode: 'workspace-write', explicitWrite: true };
  const hard = 'Our service deadlocks about once a week in production. Find out why and fix it in src/queue.ts.';
  const failed = await done(await workspace.send(id, { ...build, autoEscalate: false, content: hard }), 'blocked');
  assert.equal(failed.tier, 'strong');
  assert.notEqual(
    (await done(await workspace.send(id, { ...plain, content: 'What does EPERM mean?' }))).tier,
    'strong',
  );
  assert.equal(workspace.tierPreview('continue', { conversationId: id })?.tier, 'strong');
  const next = await done(await workspace.send(id, { ...build, autoEscalate: false, content: 'continue' }), 'blocked');
  assert.deepEqual([next.tier, next.effort, next.why?.cause], ['strong', 'xhigh', 'struggled']);
});

test('a task that goes on with the model it had shows no tier before it is sent', async (t) => {
  const { workspace, calls, done } = chat(t, () => ({
    nativeSessionId: 's',
    output: `COMBORUNNER_TASK_RESULT: ${JSON.stringify({ status: 'blocked', summary: 'Two files', question: { text: 'Which file?' } })}`,
  }));
  const { id } = await workspace.createGeneralConversation();
  const build: MessageInput = { ...plain, mode: 'build', permissionMode: 'workspace-write', explicitWrite: true };
  await done(await workspace.send(id, { ...build, autoEscalate: false }), 'blocked');
  assert.equal(workspace.tierPreview('continue', { conversationId: id }), undefined);
  await done(await workspace.send(id, { ...build, autoEscalate: false, content: 'continue' }), 'blocked');
  assert.deepEqual([calls[1]!.route.model, calls[1]!.route.why], [calls[0]!.route.model, undefined]);
});

test('a tier picked while a task runs starts a task of its own', async (t) => {
  let release = () => {};
  const running = new Promise<void>((resolve) => (release = resolve));
  const { workspace, controller, calls, done } = chat(t, async (context) => {
    context.registerSteer?.(async () => {});
    if (calls.length === 1) await running;
  });
  const { id } = await workspace.createGeneralConversation();
  const first = await workspace.send(id, plain);
  for (let tries = 0; tries < 500 && ![...controller.active.keys()].some((run) => controller.canSteer(run)); tries++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  const second = await workspace.send(id, { ...plain, content: 'Prove it', tier: 'strong' });
  release();
  assert.notEqual(second.workflow.id, first.workflow.id);
  assert.equal((await done(second)).tier, 'strong');
});

test('words added to a task that goes on join it when the whole chat has a tier, whatever model that led to', async (t) => {
  let release = () => {};
  const running = new Promise<void>((resolve) => (release = resolve));
  t.after(release);
  const added: unknown[] = [];
  const { workspace, controller, calls, done } = chat(t, async (context) => {
    if (calls.length === 1)
      return {
        nativeSessionId: 's',
        output: `COMBORUNNER_TASK_RESULT: ${JSON.stringify({ status: 'blocked', summary: 'Two files', question: { text: 'Which file?' } })}`,
      };
    context.registerSteer?.(async (words) => void added.push(words));
    await running;
  });
  // The account has no light model, and a task that goes on keeps the model it ran on.
  controller.snapshots[0]!.models.shift();
  const { id } = await workspace.createGeneralConversation();
  const build: MessageInput = {
    ...plain,
    mode: 'build',
    permissionMode: 'workspace-write',
    explicitWrite: true,
    autoEscalate: false,
    tier: 'light',
  };
  await done(await workspace.send(id, { ...build, content: 'Rename the variable x to count in main.py' }), 'blocked');
  const next = await workspace.send(id, { ...build, content: '继续' });
  for (let tries = 0; tries < 500 && ![...controller.active.keys()].some((run) => controller.canSteer(run)); tries++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(calls[1]!.route.why, undefined);
  const more = await workspace.send(id, { ...build, content: 'And also rename y to total' });
  assert.equal(more.workflow.id, next.workflow.id);
  assert.equal(added.length, 1);
});

test('words added while a stronger answer runs join it when the whole chat has a tier', async (t) => {
  let release = () => {};
  const running = new Promise<void>((resolve) => (release = resolve));
  t.after(release);
  const added: unknown[] = [];
  const { workspace, controller, calls, done } = chat(t, async (context) => {
    if (calls.length === 1) return;
    context.registerSteer?.(async (words) => void added.push(words));
    await running;
  });
  const { id } = await workspace.createGeneralConversation();
  const light: MessageInput = { ...plain, tier: 'light' };
  const first = await workspace.send(id, light);
  await done(first);
  const redo = await workspace.resendMessage(id, first.message.id, undefined, true);
  for (let tries = 0; tries < 500 && ![...controller.active.keys()].some((run) => controller.canSteer(run)); tries++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(calls[1]!.route.why?.tier, 'standard');
  const more = await workspace.send(id, { ...light, content: 'And in French' });
  assert.equal(more.workflow.id, redo.workflow.id);
  assert.equal(added.length, 1);
});

test('the same words about another passage are another request', async (t) => {
  const { workspace, done } = chat(t);
  const { id } = await workspace.createGeneralConversation();
  await done(await workspace.send(id, plain));
  const content = 'Put this passage into simpler words for me please';
  for (const text of ['the storming of the Bastille', 'the Congress of Vienna']) {
    const messageId = workspace.store
      .messages(id)
      .filter((message) => message.role === 'assistant')
      .at(-1)!.id;
    const { why } = await done(await workspace.send(id, { ...plain, content, quotes: [{ text, messageId }] }));
    assert.equal(why?.cause, 'judged', text);
  }
  assert.equal(workspace.tierPreview(content, { conversationId: id, quotes: true })?.cause, 'judged');
});

test('a task pinned to a service goes on with a stronger model of it', async (t) => {
  const { workspace, done } = chat(t, () => ({
    nativeSessionId: 's',
    output: 'COMBORUNNER_TASK_RESULT: {"status":"failed","summary":"Tests still fail"}',
  }));
  const { id } = await workspace.createGeneralConversation();
  const build: MessageInput = { ...plain, mode: 'build', permissionMode: 'workspace-write', explicitWrite: true };
  await done(await workspace.send(id, { ...build, autoEscalate: false, provider: 'codex' }), 'blocked');
  const next = await done(await workspace.send(id, { ...build, autoEscalate: false, content: '继续' }), 'blocked');
  assert.deepEqual([next.tier, next.why?.cause, next.flow.input.provider], ['standard', 'struggled', 'codex']);
  const picked = await done(await workspace.send(id, { ...build, content: '继续', tier: 'strong' }), 'blocked');
  assert.equal(picked.tier, 'strong');
});

test('a task that only waits for a job of its own goes on with its model', async (t) => {
  let waiting = true;
  const { workspace, done } = chat(t, () =>
    waiting
      ? {
          nativeSessionId: 's',
          output: 'COMBORUNNER_TASK_RESULT: {"status":"partial","summary":"The scan is running"}',
        }
      : undefined,
  );
  workspace.backgroundWait = () => ({ kind: 'media-analysis', jobId: 'scan', done: 0, total: 1 });
  const { id } = await workspace.createGeneralConversation();
  const build: MessageInput = { ...plain, mode: 'build', permissionMode: 'workspace-write', explicitWrite: true };
  const { flow, tier } = await done(await workspace.send(id, { ...build, autoEscalate: false }), 'blocked');
  waiting = false;
  const next = await done(await workspace.continue(flow.id, 'The scan is done.', {}, { automatic: true }));
  assert.equal(next.tier, tier);
  assert.notEqual(next.why?.cause, 'struggled');
});

test('a proposal to confirm has the tier the user picked, and a resend keeps it', async (t) => {
  const { workspace, controller, done } = chat(t);
  const { id } = await workspace.createGeneralConversation();
  const first = await workspace.send(id, { ...plain, tier: 'strong' });
  await done(first);
  assert.equal((await done(await workspace.resendMessage(id, first.message.id))).tier, 'strong');
  controller.settings.decisionMode = 'confirm';
  const { workflow } = await workspace.send(id, { ...plain, tier: 'standard' });
  await workspace.tickQueue();
  const { proposal } = workspace.store.get<Workflow>('workflow', workflow.id)!.routingReview!;
  assert.deepEqual([proposal.model, proposal.effort], ['gpt-6.2-sol', 'medium']);
});

test('with the target Quality the preview names the model that runs', async (t) => {
  const { workspace, controller, done } = chat(t);
  controller.settings.routeGoal = 'quality';
  const { id } = await workspace.createGeneralConversation();
  assert.equal(workspace.tierPreview('Hello')?.tier, 'strong');
  assert.deepEqual(await done(await workspace.send(id, plain)).then(({ tier, effort }) => [tier, effort]), [
    'strong',
    'low',
  ]);
});

test('the preview answers on this computer and stores nothing', async (t) => {
  const { workspace, controller } = chat(t);
  const { id } = await workspace.createGeneralConversation();
  const ask = t.mock.method(controller.laya, 'predict', async () => assert.fail('the preview must not ask a model'));
  controller.settings.laya = { mode: 'cloud' };
  assert.equal(workspace.tierPreview('Hello', { conversationId: id })?.tier, 'light');
  assert.equal(workspace.tierPreview('Hello')?.tier, 'light');
  // A model will be asked: no tier is promised, but one the user picked or raised is.
  closeCalls(t, controller);
  assert.equal(workspace.tierPreview('Hello'), undefined);
  // Not where that model is never asked.
  assert.equal(workspace.tierPreview('Hello', { runtimeId: 'codex' })?.tier, 'light');
  controller.settings.laya = { mode: 'rules' };
  assert.equal(workspace.tierPreview('Hello')?.tier, 'light');
  assert.equal(ask.mock.callCount(), 0);
  assert.equal(workspace.store.messages(id).length, 0);
});

test('the preview counts a brief that the message names, and one it cannot read', async (t) => {
  const { workspace, directory } = chat(t);
  const project = await workspace.createProject(directory);
  const about = { projectId: project.id, writes: true };
  const missing = '请按 .design/brief-missing.md 实现';
  assert.deepEqual(workspace.tierPreview(missing, about)?.signals, ['看不到全部内容']);
  assert.notDeepEqual(workspace.tierPreview(missing, { ...about, writes: false })?.signals, ['看不到全部内容']);
});

test('what the composer shows is what runs after a brief nobody can read, also when it is confirmed first', async (t) => {
  const { workspace, controller, directory, done } = chat(t);
  const project = await workspace.createProject(directory);
  const { id } = workspace.createConversation(project.id);
  const write: MessageInput = { ...plain, permissionMode: 'workspace-write', explicitWrite: true, queue: true };
  const about = { conversationId: id, projectId: project.id, writes: true };
  await done(await workspace.send(id, { ...write, content: '请按 .design/brief-missing.md 实现' }));
  // More of the same unseen work, but a thank-you after it is just that.
  for (const [content, tier] of [
    ['谢谢', 'light'],
    ['请按 .design/brief-missing.md 实现', 'strong'],
    ['继续上一条任务', 'strong'],
  ] as const) {
    assert.equal(workspace.tierPreview(content, about)?.tier, tier, content);
    assert.equal((await done(await workspace.send(id, { ...write, content }))).tier, tier, content);
  }
  controller.settings.decisionMode = 'confirm';
  const { workflow } = await workspace.send(id, { ...write, content: '请按 .design/brief-missing.md 实现' });
  await workspace.tickQueue();
  const { proposal } = workspace.store.get<Workflow>('workflow', workflow.id)!.routingReview!;
  assert.deepEqual([proposal.model, proposal.effort], ['gpt-6.3-astra', 'high']);
});

test('an account with one model has no tiers, so a resend there forgets the one chosen for the chat', async (t) => {
  const { workspace, controller, done } = chat(t);
  controller.snapshots[0]!.models.splice(1);
  const { id } = await workspace.createGeneralConversation();
  const first = await workspace.send(id, { ...plain, runtimeId: 'mock' });
  const { tier, effort } = await done(first);
  const again = await workspace.resendMessage(id, first.message.id, {
    runtimeId: 'mock',
    model: '',
    effort: '',
    tier: 'strong',
  });
  const resent = await done(again);
  assert.deepEqual([resent.tier, resent.effort], [tier, effort]);
});

test('a rule that names the model leaves no tier to show; one that is not enforced gives way to a tier the user asks for', async (t) => {
  const { workspace, controller, done } = chat(t);
  const { id } = await workspace.createGeneralConversation();
  const content = '把这句话翻译成英文：明天上午十点开会。';
  const rules = (strict: boolean): RoutingRuleSet => ({
    version: 2,
    text: '',
    unparsed: [],
    updatedAt: '',
    rules: [
      {
        id: 'r',
        category: 'translation',
        enabled: true,
        strict,
        source: 'manual',
        candidates: [{ runtimeId: 'mock', model: 'gpt-6.2-sol' }],
      },
    ],
  });
  controller.settings.routingRules = rules(false);
  assert.equal(workspace.tierPreview(content, { conversationId: id }), undefined);
  assert.equal((await done(await workspace.send(id, { ...plain, content }))).tier, 'standard');
  assert.equal((await done(await workspace.send(id, { ...plain, content, tier: 'strong' }))).tier, 'strong');
  const other = await workspace.createGeneralConversation();
  const sent = await workspace.send(other.id, { ...plain, content });
  const first = await done(sent);
  assert.equal(first.tier, 'standard');
  assert.equal((await done(await workspace.resendMessage(other.id, sent.message.id, undefined, true))).tier, 'strong');
  controller.settings.routingRules = rules(true);
  assert.deepEqual(workspace.tierPreview(content, { conversationId: id }), { rule: '翻译' });
  const enforced = await done(await workspace.send(id, { ...plain, content, tier: 'strong' }));
  assert.equal(enforced.tier, 'standard');
  // Nothing above it can be asked for there, so no button offers that.
  const run = (flow: Workflow) => workspace.controller.store.storedRunSummary(flow.runIds.at(-1)!);
  assert.deepEqual(
    [canAskStronger(first.flow, run(first.flow)), canAskStronger(enforced.flow, run(enforced.flow))],
    [true, false],
  );
});

test('an answer from another tier than the wanted one says so, and a redo starts from the model that ran', async (t) => {
  const { workspace, controller, done } = chat(t);
  const { models } = controller.snapshots[0]!;
  const { id } = await workspace.createGeneralConversation();
  const ask = async (use: number[], tier: RouteTier) => {
    controller.snapshots[0]!.models = use.map((index) => models[index]!);
    const sent = await workspace.send(id, { ...plain, tier });
    const first = await done(sent);
    const redo = await done(await workspace.resendMessage(id, sent.message.id, undefined, true));
    return [first, redo].map(({ tier: ran, effort, why }) => [ran, effort, whyLines(why!)]);
  };
  // No Advanced model: the General one answers, and a redo can only let it think longer.
  assert.deepEqual(await ask([0, 1], 'strong'), [
    ['standard', 'high', ['按你的要求：高能力档', '这个账户没有可用的高能力档模型，由常规档回答']],
    ['standard', 'xhigh', ['再做一次：已是高能力档，这次多想一会儿', '这个账户没有可用的高能力档模型，由常规档回答']],
  ]);
  // Only an Advanced one: it answered already, so the redo is no step from Lightweight to General.
  assert.deepEqual(await ask([2], 'light'), [
    ['strong', 'low', ['按你的要求：轻量档', '这个账户没有可用的轻量档模型，由高能力档回答']],
    ['strong', 'xhigh', ['再做一次：已是高能力档，这次多想一会儿']],
  ]);
});

test('a long key or path in a message holds nothing up', async (t) => {
  const { workspace, done } = chat(t);
  for (const run of ['c0ffee42', 'a/b/c/d/']) {
    let longest = 0;
    let last = performance.now();
    const timer = setInterval(() => {
      longest = Math.max(longest, performance.now() - last);
      last = performance.now();
    }, 5);
    const { id } = await workspace.createGeneralConversation();
    await done(await workspace.send(id, { ...plain, content: run.repeat(6000) }));
    clearInterval(timer);
    // It took over four seconds.
    assert.ok(longest < 2000, `${run}: ${longest}`);
  }
});
