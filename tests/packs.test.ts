import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { claudeAdapter } from '../src/server/adapters/claude.ts';
import { codexAdapter } from '../src/server/adapters/codex.ts';
import { ConversationActions } from '../src/server/conversation-actions.ts';
import { workflowAttention } from '../src/shared/conversation-activity.ts';
import { builtinPacks, packPrompt, validatePack, type Pack } from '../src/shared/packs.ts';
import type { ExecuteContext, Workflow } from '../src/shared/types.ts';
import { idleMachineReading } from './helpers/machine-reading.ts';
import { readBridge } from './helpers/read-bridge.ts';
import { fixture, input, result, settled } from './helpers/session-workspace.ts';

const pack: Pack = {
  id: 'pack-1',
  name: 'Synthetic pack',
  goal: 'Check a claim.',
  lead: { runtimeId: 'other', model: 'mock-model', effort: 'high' },
  members: [
    { name: 'Finder', job: 'Collect sources.', executor: { runtimeId: 'other', model: 'mock-model' } },
    { name: 'Checker', job: 'Check them.' },
  ],
};

test('a pack is checked before it is saved: members, names, limits and unknown fields', () => {
  const draft = { name: ' Mine ', goal: '', members: [{ name: 'A', job: '' }] };
  assert.deepEqual(validatePack({ ...draft, extra: 1 }, 'x'), {
    id: 'x',
    name: 'Mine',
    goal: '',
    members: [{ name: 'A', job: '' }],
  });
  assert.throws(() => validatePack({ ...draft, members: [] }, 'x'), /至少要有一位成员/);
  assert.throws(() => validatePack({ ...draft, members: Array(7).fill({ name: 'A', job: '' }) }, 'x'), /最多 6 位/);
  assert.throws(
    () =>
      validatePack(
        {
          ...draft,
          members: [
            { name: 'A b', job: '' },
            { name: 'aB', job: '' },
          ],
        },
        'x',
      ),
    /不能重复/,
  );
  assert.throws(() => validatePack({ ...draft, name: ' ' }, 'x'), /狗群名称无效/);
  assert.throws(() => validatePack({ ...draft, lead: { model: 'm' } }, 'x'), /执行器无效/);
  for (const item of builtinPacks) assert.doesNotThrow(() => validatePack(item, item.id));
  assert.equal(new Set(builtinPacks.map((item) => item.id)).size, builtinPacks.length);
});

type Lead = (bridge: ReturnType<typeof readBridge>, ctx: ExecuteContext) => Promise<void>;
async function packChat(t: TestContext, saved: Pack, everyday = false) {
  const f = fixture(t, false);
  t.mock.method(f.controller, 'machineReading', idleMachineReading);
  f.controller.settings.packs = [saved];
  const bridge = readBridge(t, f.directory, undefined, f.workspace);
  // The bridge under test sees the same cards and running tasks as the workspace.
  Object.assign(bridge.controller, {
    targets: f.controller.targets,
    snapshots: f.controller.snapshots,
    settings: f.controller.settings,
    active: f.controller.active,
    run: f.controller.run.bind(f.controller),
  });
  const calls: ExecuteContext[] = [];
  let lead: Lead = async () => {};
  const execute = async (ctx: ExecuteContext) => {
    calls.push(ctx);
    if (!ctx.input.agentChild) {
      Object.assign(bridge.caller, {
        target: f.controller.targets.find((target) => target.id === ctx.target.id),
        delegate: true,
        write: false,
      });
      bridge.caller.run.workflowId = ctx.input.workflowId;
      // The host runs the lead again to sum up its members' results; it plans and hands out work only once.
      const once = lead;
      lead = async () => {};
      await once(bridge, ctx);
    }
    return result('completed', 'Synthetic reply.');
  };
  t.mock.method(codexAdapter, 'execute', execute);
  t.mock.method(claudeAdapter, 'execute', execute);
  const actions = new ConversationActions(f.workspace);
  const conversation = everyday
    ? await f.workspace.createGeneralConversation()
    : f.workspace.createConversation((await f.workspace.createProject(f.directory)).id);
  const send = async (content: string, during: Lead = async () => {}) => {
    lead = during;
    const sent = await f.workspace.send(conversation.id, { ...input, mode: 'auto', content });
    const flow = await settled(f.workspace, sent.workflow.id);
    assert.equal(flow.status, 'completed', flow.error ?? '');
    return flow;
  };
  return { ...f, calls, actions, conversation, send };
}
const text = (value: { content: { text: string }[] }) => value.content[0]!.text;

for (const everyday of [false, true])
  test(`the lead plans on its card and hands work to the members the user set up (${everyday ? 'everyday chat' : 'project'})`, async (t) => {
    const f = await packChat(t, pack, everyday);
    f.actions.setPack(f.conversation.id, pack.id);
    const flow = await f.send('Is the synthetic claim in the notes right? Research it properly.', async (bridge) => {
      assert.match(
        text(await bridge.call('delegate', { task: 'Look it up' })),
        /请用 member 写清交给谁：Finder、Checker/,
      );
      assert.match(text(await bridge.call('delegate', { task: 'Look it up', member: 'Nobody' })), /Finder、Checker/);
      const many = await bridge.call('delegate_many', {
        tasks: [
          {
            id: 'find',
            task: 'Collect two sources',
            member: 'finder',
            agent: 'Synthetic',
            acceptance: { criteria: 'Two sources are named.' },
          },
          { id: 'check', task: 'Check the sources', member: 'Checker', depends_on: ['find'] },
        ],
      });
      assert.ok(!many.isError, text(many));
      for (const child of f.workspace.store.conversationWorkflows(f.conversation.id))
        if (child.delegation) await settled(f.workspace, child.id);
    });
    const leadRun = f.calls.find((ctx) => ctx.input.workflowId === flow.id)!;
    assert.equal(leadRun.target.id, 'other');
    assert.ok(leadRun.input.prompt.includes(packPrompt(pack, false)));
    const children = f.workspace.store
      .conversationWorkflows(f.conversation.id)
      .filter((item) => item.delegation)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    assert.deepEqual(
      children.map((item) => [item.delegation!.agent!.label, item.input.runtimeId, item.input.model]),
      [
        ['Finder', 'other', 'mock-model'],
        ['Checker', undefined, undefined],
      ],
    );
    assert.match(children[0]!.input.content, /你的分工：Collect sources\./);
    // Written criteria are part of the work, not evidence the next member waits for in vain.
    assert.match(children[0]!.input.content, /验收标准：Two sources are named\./);
    assert.deepEqual(
      children.map((item) => item.status),
      ['completed', 'completed'],
    );
    assert.equal(children[0]!.input.pack, undefined);
    assert.equal(children[0]!.input.allowExecutorFallback, true, 'an account that ran out is relayed, not a dead end');
    // Editing or deleting the saved pack leaves this chat's copy alone; leaving it restores an ordinary chat.
    f.controller.settings.packs = [];
    assert.equal(f.workspace.conversation(f.conversation.id).conversation.pack?.name, pack.name);
    const left = f.actions.setPack(f.conversation.id, null);
    assert.equal(left.pack, undefined);
    assert.equal(left.workMode, undefined);
    assert.throws(() => f.actions.setPack(f.conversation.id, pack.id), /已不存在/);
  });

test('a pack that shows its plan first cannot start until the user answers, once per request', async (t) => {
  const f = await packChat(t, { ...pack, confirmPlan: true });
  f.actions.setPack(f.conversation.id, pack.id);
  const plan = { items: [{ id: '1', title: 'Collect', kind: 'read', assignee: 'Finder' }] };
  const refused = /用户要先看计划/;
  const first = await f.send('Research the synthetic claim properly.', async (bridge) => {
    assert.match(text(await bridge.call('delegate', { task: 'Collect', member: 'Finder' })), refused);
    await bridge.call('set_plan', plan);
    f.workspace.setUserQuestion(bridge.caller.run.workflowId!, {
      text: 'Start?',
      options: ['开始', '改一下'],
      askedAt: new Date().toISOString(),
    });
  });
  assert.equal(first.input.packConfirmed, undefined);
  const second = await f.send('开始', async (bridge) => {
    const started = await bridge.call('delegate', { task: 'Collect', member: 'Finder', wait_seconds: 0 });
    assert.doesNotMatch(text(started), refused);
    await bridge.call('set_plan', plan);
    for (const child of f.workspace.store.conversationWorkflows(f.conversation.id))
      if (child.delegation) await settled(f.workspace, child.id);
  });
  assert.equal(second.input.packConfirmed, true);
  const third = await f.send('Now research another synthetic claim.', async (bridge) => {
    assert.match(text(await bridge.call('delegate', { task: 'Collect', member: 'Finder' })), refused);
  });
  assert.equal((third as Workflow).input.packConfirmed, undefined);
});

test('a member whose account is off runs on automatic; member is refused outside a pack', async (t) => {
  const f = await packChat(t, pack);
  f.controller.targets.push({
    id: 'gone',
    provider: 'claude',
    label: 'Gone',
    command: 'unused',
    environment: 'native',
    enabled: false,
  });
  f.controller.settings.packs = [
    { ...pack, lead: undefined, members: [{ name: 'Solo', job: '', executor: { runtimeId: 'gone', model: 'x' } }] },
  ];
  f.actions.setPack(f.conversation.id, pack.id);
  await f.send('Research the synthetic claim properly.', async (bridge) => {
    await bridge.call('delegate', { task: 'Collect', member: 'Solo', wait_seconds: 0 });
    for (const child of f.workspace.store.conversationWorkflows(f.conversation.id))
      if (child.delegation) await settled(f.workspace, child.id);
  });
  const child = f.workspace.store.conversationWorkflows(f.conversation.id).find((item) => item.delegation)!;
  assert.deepEqual([child.input.runtimeId, child.input.model], [undefined, undefined]);
  f.actions.setWorkMode(f.conversation.id, 'navigator');
  const value = f.workspace.requireConversation(f.conversation.id);
  delete value.pack;
  f.workspace.store.save('conversation', value.id, value.projectId, value);
  await f.send('Research one more synthetic claim properly.', async (bridge) => {
    assert.match(text(await bridge.call('delegate', { task: 'Collect', member: 'Solo' })), /没有用狗群/);
  });
});

test('a plan the user already answered is not asked again by the turn that is still ending', async (t) => {
  const f = await packChat(t, { ...pack, confirmPlan: true });
  f.actions.setPack(f.conversation.id, pack.id);
  const ask = (workflowId: string) =>
    f.workspace.setUserQuestion(workflowId, {
      text: 'Start?',
      options: ['开始', '改一下'],
      askedAt: new Date().toISOString(),
    });
  let answer = '';
  let next = '';
  const first = await f.send('Research the synthetic claim properly.', async (bridge) => {
    const id = bridge.caller.run.workflowId!;
    ask(id);
    const sent = await f.workspace.send(
      f.conversation.id,
      { ...input, mode: 'auto', content: '开始' },
      undefined,
      undefined,
      { incomingUserMessage: true },
    );
    answer = sent.message.id;
    next = sent.workflow.id;
    ask(id);
  });
  assert.equal(first.userQuestion?.answeredMessageId, answer);
  assert.equal(workflowAttention(first), undefined);
  await settled(f.workspace, next);
  // A question nobody has answered still waits.
  const open = await f.send('Research one more synthetic claim.', async (bridge) => ask(bridge.caller.run.workflowId!));
  assert.equal(workflowAttention(open)?.kind, 'question');
});

test('the lead is told that a read-only member cannot run commands', () => {
  assert.match(packPrompt(pack, false), /without write=true can only read files: it cannot run tests/);
  assert.match(packPrompt(pack, false), /Start every task with a title line/);
});
