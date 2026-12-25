import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ConversationActions } from '../src/server/conversation-actions.ts';
import type { MessageInput, RoutingRuleSet, Workflow } from '../src/shared/types.ts';
import { result, tieredChat as chat } from './helpers/session-workspace.ts';

const plain: MessageInput = {
  content: 'Hello',
  mode: 'chat',
  permissionMode: 'read-only',
  executionPolicy: 'cli-first',
  autoEscalate: true,
};
const risks = '用 Opus 分析一下这个方案的风险';
const followed = /消息里关于用哪个模型的话由 PugPort 处理/;

test('a named model yields to an enforced rule and comes before a preferred one, and the trace says which', async (t) => {
  const { workspace, controller, done } = chat(t);
  const { id } = await workspace.createGeneralConversation();
  const content = '用 Opus 把这句话翻译成英文：明天上午十点开会。';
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
  controller.settings.routingRules = rules(true);
  const enforced = (await done(await workspace.send(id, { ...plain, content }))).route;
  assert.equal(enforced.model, 'gpt-6.2-sol');
  assert.match(enforced.reasons.join(), /消息里提到的 Opus 这次接不了/);

  controller.settings.routingRules = rules(false);
  const other = await workspace.createGeneralConversation();
  assert.equal(workspace.tierPreview(content, { conversationId: other.id })?.tier, 'strong');
  const named = (await done(await workspace.send(other.id, { ...plain, content }))).route;
  // A sentence to translate needs no long thinking, whatever model does it.
  assert.deepEqual([named.model, named.effort], ['opus', 'low']);
  assert.match(named.reasons.join(), /没有消息里点名的模型/);
  assert.doesNotMatch(named.reasons.join(), /尚无可用模型目录/);
});

test('when the account of the named model fails, another account takes the message', async (t) => {
  const { workspace, calls, done } = chat(t, ({ route }) => {
    if (route.runtimeId === 'other') throw new Error('runtime-network-error');
  });
  const { id } = await workspace.createGeneralConversation();
  await done(await workspace.send(id, { ...plain, content: risks }));
  assert.deepEqual(
    calls.map(({ route }) => route.model),
    ['opus', 'gpt-6.3-astra'],
  );
});

test('a proposal to confirm has the model that the message names', async (t) => {
  const { workspace, controller, done } = chat(t);
  controller.settings.decisionMode = 'confirm';
  const { id } = await workspace.createGeneralConversation();
  const sent = await workspace.send(id, { ...plain, content: risks });
  let flow = sent.workflow;
  for (let tries = 0; tries < 500 && flow.status !== 'waiting-confirmation'; tries++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    flow = workspace.store.get<Workflow>('workflow', flow.id)!;
  }
  const { proposal, id: review } = flow.routingReview!;
  assert.deepEqual([proposal.runtimeId, proposal.model], ['other', 'opus']);
  workspace.confirm(flow.id, review);
  assert.equal((await done(sent)).route.model, 'opus');
});

test('asked for another model while a task runs, the next task gets it and is told so', async (t) => {
  let release = () => {};
  const running = new Promise<void>((resolve) => (release = resolve));
  t.after(release);
  const { workspace, controller, calls, done } = chat(t, async (context) => {
    context.registerSteer?.(async () => {});
    if (calls.length === 1) await running;
  });
  const { id } = await workspace.createGeneralConversation();
  const first = await workspace.send(id, plain);
  for (let tries = 0; tries < 500 && ![...controller.active.keys()].some((run) => controller.canSteer(run)); tries++)
    await new Promise((resolve) => setTimeout(resolve, 10));
  const second = await workspace.send(id, { ...plain, content: '用 Opus 重做' });
  release();
  assert.notEqual(second.workflow.id, first.workflow.id);
  const { route, input } = await done(second);
  assert.equal(route.model, 'opus');
  assert.match(input.prompt, followed);
  assert.doesNotMatch(calls[0]!.input.prompt, followed);
});

test('the lead of a team keeps its own model and leaves the name to the team', async (t) => {
  const { workspace, done } = chat(t);
  const { id } = await workspace.createGeneralConversation();
  new ConversationActions(workspace).setWorkMode(id, 'navigator');
  const { route, input } = await done(
    await workspace.send(id, { ...plain, content: '用 Haiku 审一下这个方案，列出风险' }),
  );
  assert.deepEqual([route.model, route.effort, route.why?.tier], ['gpt-6.3-astra', 'high', 'strong']);
  assert.doesNotMatch(route.reasons.join(), /按你的要求/);
  assert.doesNotMatch(input.prompt, followed);
});

test('a model or an account that the message names does the work, also when it is planned first', async (t) => {
  const steps = ['Find the cause', 'Fix it'].map((title, index) => ({
    id: `s${index + 1}`,
    title,
    instruction: `${title} in src/login.ts`,
    writes: index > 0,
    kind: 'general',
    transport: 'auto',
    dependsOn: index ? ['s1'] : [],
    acceptance: 'Done',
  }));
  const { workspace, controller, directory, calls, done } = chat(t, ({ input }) =>
    input.stepId ? undefined : result('completed', JSON.stringify({ steps })),
  );
  // Usage alone would pick the other account, and reading it takes a moment.
  controller.snapshots[1]!.quota.windows[0]!.usedPercent = 60;
  t.mock.method(controller, 'refresh', () => new Promise((resolve) => setTimeout(resolve, 200)));
  const project = await workspace.createProject(directory);
  for (const [content, model] of [
    ['Use Opus to fix the login bug.', /^opus$/],
    ['Use Claude to fix the login bug.', /^(?:haiku|sonnet|opus)$/],
  ] as const) {
    calls.length = 0;
    const { id } = workspace.createConversation(project.id);
    await done(await workspace.send(id, { ...plain, content, mode: 'auto', permissionMode: 'workspace-write' }));
    assert.ok(calls.length > 1, content);
    for (const { input, route } of calls) if (input.stepId) assert.match(route.model ?? '', model, content);
  }
});
