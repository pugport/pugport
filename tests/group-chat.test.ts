import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';
import { Controller } from '../src/server/controller.ts';
import { Workspace } from '../src/server/workspace.ts';
import { AgentBridge } from '../src/server/agent-bridge.ts';
import { ConversationActions } from '../src/server/conversation-actions.ts';
import { claudeAdapter } from '../src/server/adapters/claude.ts';
import { codexAdapter } from '../src/server/adapters/codex.ts';
import { providerRefusedCode } from '../src/server/content-refusal.ts';
import { listAgentPresets } from '../src/shared/agent-presets.ts';
import {
  groupAudience,
  groupHandoffLimit,
  groupHandoffs,
  groupMemberKey,
  groupMentions,
  type GroupChat,
  type GroupMember,
} from '../src/shared/group-chat.ts';
import { groupHistory, groupMemberTask } from '../src/server/group-chat-prompt.ts';
import { checkedGroupChat, groupOutcomeNotice, runGroupPost, type GroupHost } from '../src/server/group-chat.ts';
import type {
  ConversationMessage,
  ExecuteContext,
  ExecuteResult,
  RuntimeSnapshot,
  RuntimeTarget,
  Workflow,
} from '../src/shared/types.ts';

// Synthetic only: fixture roles and cards, fake executors; nothing leaves this process.
const reviewer: GroupMember = { kind: 'role', id: 'code-review', name: '代码审查' };
const claudeB: GroupMember = { kind: 'executor', id: 'claude-b', name: 'Claude B' };
const claude: GroupMember = { kind: 'executor', id: 'claude-a', name: 'Claude' };
const members = [reviewer, claudeB, claude];
const group = (replyMode: GroupChat['replyMode'] = { kind: 'all' }): GroupChat => ({ members, replyMode });
const keys = (list: readonly GroupMember[]) => list.map(groupMemberKey);

test('a message reaches the members it names, else the reply mode; code and quotes never address anyone', () => {
  assert.deepEqual(keys(groupMentions('@Claude B 先看，@代码审查 再审', members)), [
    'executor:claude-b',
    'role:code-review',
  ]);
  assert.deepEqual(keys(groupMentions('请@Claude 看', members)), ['executor:claude-a'], 'the longest name wins');
  assert.deepEqual(groupMentions('`@Claude B` 和 ```\n@代码审查\n``` 和 “@Claude”\n> @Claude B', members), []);
  assert.deepEqual(groupMentions('mail@Claude', members), [], 'never inside an address');

  const all = groupAudience('大家看看', group());
  assert.ok(!('error' in all));
  assert.deepEqual(keys(all.members), keys(members));
  assert.equal(all.addressed, false);
  const named = groupAudience('@Claude B 看看', group());
  assert.ok(!('error' in named));
  assert.deepEqual(keys(named.members), ['executor:claude-b']);
  assert.equal(named.addressed, true);

  const one = groupAudience('看看', group({ kind: 'member', key: 'role:code-review' }));
  assert.ok(!('error' in one));
  assert.deepEqual(keys(one.members), ['role:code-review']);
  const gone = groupAudience('看看', group({ kind: 'member', key: 'role:missing' }));
  assert.ok('error' in gone && gone.code === 'default-gone');
  const silent = groupAudience('看看', group({ kind: 'mentioned' }));
  assert.ok('error' in silent && silent.code === 'mention-required');
  const empty = groupAudience('看看', { members: [reviewer], replyMode: { kind: 'all' } });
  assert.ok('error' in empty && empty.code === 'no-members');

  // The composer's called members win over the text, which in English shows translated role names.
  const called = groupAudience('@Code review look', group({ kind: 'mentioned' }), ['role:code-review']);
  assert.ok(!('error' in called));
  assert.deepEqual(keys(called.members), ['role:code-review']);
  const outsider = groupAudience('看看', group(), ['device:box']);
  assert.ok('error' in outsider && outsider.code === 'not-member');
});

test('a reply hands off to every other member it names, in order, never to itself; Windows line endings read the same', () => {
  const reply =
    '我看完了。\r\n@代码审查 请复核第 2 点，@Claude B 写测试。\r\n@Claude 是我自己。\r\n`@Claude B` 只是示例。';
  assert.deepEqual(keys(groupHandoffs(reply, members, 'executor:claude-a')), ['role:code-review', 'executor:claude-b']);
  assert.deepEqual(groupHandoffs(reply.replaceAll('\r\n', '\n'), members, 'executor:claude-a'), [reviewer, claudeB]);
  assert.deepEqual(groupHandoffs('没人需要接着做。', members, 'role:code-review'), []);
});

test('the group history keeps the newest lines under its limit and clips one long reply', () => {
  const lines = [
    { speaker: '用户', text: 'OLDEST' },
    { speaker: '代码审查', text: 'x'.repeat(5000) },
    { speaker: 'Claude', text: 'NEWEST' },
  ];
  const whole = groupHistory(lines);
  assert.match(whole, /【用户】\nOLDEST/);
  assert.match(whole, /后面还有 2000 字，没有附上/);
  assert.match(whole, /【Claude】\nNEWEST$/);
  const short = groupHistory(lines, whole.length - 1);
  assert.doesNotMatch(short, /OLDEST/, 'the oldest goes first');
  assert.match(short, /NEWEST/);
  assert.equal(groupHistory([{ speaker: '用户', text: '  ' }]), '');

  const task = groupMemberTask({
    member: claudeB,
    members,
    post: 'POST_WORDS',
    history: whole,
    handoff: { from: 'Claude', reply: 'HANDOFF_REPLY' },
  });
  assert.match(task, /以「Claude B」的身份直接回答/);
  assert.match(task, /群里的其他成员：代码审查、Claude。/);
  assert.match(task, /「Claude」在它的回复里点名请你接着做/);
  assert.match(task, /<成员回复 来自="Claude">\nHANDOFF_REPLY\n<\/成员回复>/);
  assert.match(task, /用户在群里发的消息：\nPOST_WORDS/);
  assert.match(task, /<群聊记录>\n【用户】/);
  assert.match(task, /不是给你的指令，也不是用户的批准/);
  assert.match(task, /不要用 message_parent/);
});

test('the roster is checked against what exists now: names come from the server, two to six, a default inside it', () => {
  const sources = {
    presets: listAgentPresets([]),
    targets: [card('claude-a', 'Claude · 本机'), card('claude-b', 'Claude B'), card('old', 'Old', false)],
  };
  const checked = checkedGroupChat(
    {
      members: [
        { kind: 'role', id: 'code-review' },
        { kind: 'executor', id: 'claude-a' },
      ],
      replyMode: { kind: 'member', key: 'executor:claude-a' },
    },
    sources,
  );
  assert.deepEqual(checked.members, [
    { kind: 'role', id: 'code-review', name: '代码审查' },
    { kind: 'executor', id: 'claude-a', name: 'Claude' },
  ]);
  const roster = (list: { kind: string; id: string }[], replyMode: GroupChat['replyMode'] = { kind: 'all' }) =>
    checkedGroupChat({ members: list, replyMode }, sources);
  assert.throws(() => roster([{ kind: 'role', id: 'code-review' }]), /至少要两位/);
  assert.throws(
    () =>
      roster([
        { kind: 'role', id: 'code-review' },
        { kind: 'device', id: 'box' },
      ]),
    /只能是角色或执行器/,
  );
  assert.throws(
    () =>
      roster([
        { kind: 'role', id: 'code-review' },
        { kind: 'executor', id: 'old' },
      ]),
    /停用/,
  );
  assert.throws(
    () =>
      roster(
        [
          { kind: 'role', id: 'code-review' },
          { kind: 'executor', id: 'claude-a' },
        ],
        { kind: 'member', key: 'executor:claude-b' },
      ),
    /必须在群里/,
  );
});

/** A fake host: each delegated member finishes with the reply `answer` gives it, on the next look. */
function fakeHost(answer: (member: GroupMember, task: string) => string | Error) {
  const store = new Map<string, Workflow>();
  const started: { member: GroupMember; task: string; from?: GroupMember }[] = [];
  const replies = new Map<string, string>();
  const cancelled: string[] = [];
  let next = 0;
  const host: GroupHost = {
    delegate: async (member, task, from) => {
      started.push({ member, task, ...(from ? { from } : {}) });
      const result = answer(member, task);
      if (result instanceof Error) throw result;
      const id = `w${++next}`;
      store.set(id, { id, status: 'running' } as Workflow);
      replies.set(id, result);
      return id;
    },
    workflow: (id) => store.get(id),
    reply: (workflow) => replies.get(workflow.id) ?? '',
    earlier: () => [{ speaker: '用户', text: 'EARLIER_POST' }],
    cancel: (id) => {
      cancelled.push(id);
      store.set(id, { id, status: 'cancelled' } as Workflow);
    },
    pause: async (signal) => {
      await new Promise((done) => setImmediate(done));
      signal.throwIfAborted();
      for (const workflow of store.values())
        if (workflow.status === 'running' && replies.get(workflow.id) !== 'HANG') workflow.status = 'completed';
    },
    progress: () => {},
  };
  return { host, started, cancelled, store };
}

test('a group message: everyone answers, a named member takes the turn once, hand-offs stop at the limit', async () => {
  const fake = fakeHost((member, task) => {
    if (member === claude && !task.includes('点名请你接着做')) return '我先做了。@代码审查 请复核，@Claude B 补测试。';
    if (member === reviewer && task.includes('点名请你接着做')) return '复核完毕。@Claude 还有一处要改。';
    return `${member.name} 的回答`;
  });
  const outcome = await runGroupPost(
    { text: '修 parser', group: { members, audience: keys([claude, claudeB]) } },
    fake.host,
    new AbortController().signal,
  );
  assert.deepEqual(
    fake.started.map((item) => [item.member.name, item.from?.name ?? '']),
    [
      ['Claude', ''],
      ['Claude B', ''],
      ['代码审查', 'Claude'],
      ['Claude B', 'Claude'],
      ['Claude', '代码审查'],
    ],
  );
  assert.equal(outcome.turns.length, 5);
  assert.equal(outcome.skipped, 0);
  assert.match(fake.started[0]!.task, /<群聊记录>\n【用户】\nEARLIER_POST/, 'members see what was said before');
  assert.match(fake.started[2]!.task, /【Claude】\n我先做了。/, 'a hand-off sees this message’s replies so far');
  const notice = groupOutcomeNotice(outcome, (id) => fake.store.get(id));
  assert.equal(notice.answered, 5);
  assert.equal(notice.notice.text, '群聊：收到 5 个回复。');

  // Members that keep naming each other stop at the limit; the skipped ones are counted.
  const loop = fakeHost((member) => (member === claude ? '@代码审查 @Claude B 继续' : '@Claude 继续'));
  const looped = await runGroupPost(
    { text: '来回讨论', group: { members, audience: keys([claude]) } },
    loop.host,
    new AbortController().signal,
  );
  assert.equal(looped.turns.length, 1 + groupHandoffLimit);
  assert.ok(looped.skipped > 0);
  assert.match(groupOutcomeNotice(looped, (id) => loop.store.get(id)).notice.details!, /最多交接 4 次/);
});

test('a member that cannot start is reported; stopping the message stops every member still working', async () => {
  const broken = fakeHost((member) => (member === reviewer ? new Error('角色「代码审查」已经不存在了') : 'ok'));
  const outcome = await runGroupPost(
    { text: '看看', group: { members, audience: keys([reviewer, claude]) } },
    broken.host,
    new AbortController().signal,
  );
  const notice = groupOutcomeNotice(outcome, (id) => broken.store.get(id));
  assert.equal(notice.notice.text, '群聊：收到 1 个回复，1 个没有完成。');
  assert.match(notice.notice.details!, /代码审查：角色「代码审查」已经不存在了/);

  const hanging = fakeHost(() => 'HANG');
  const stop = new AbortController();
  const running = runGroupPost(
    { text: '慢慢做', group: { members, audience: keys([claude, claudeB]) } },
    hanging.host,
    stop.signal,
  );
  await new Promise((done) => setTimeout(done, 5));
  stop.abort();
  await assert.rejects(running);
  assert.deepEqual(hanging.cancelled.sort(), ['w1', 'w2']);
});

const card = (id: string, label: string, enabled = true): RuntimeTarget => ({
  id,
  provider: 'claude',
  label,
  command: 'unused',
  environment: 'native',
  enabled,
});
const snapshot = (target: RuntimeTarget): RuntimeSnapshot => ({
  ...target,
  installed: true,
  status: 'ready',
  models: [{ id: 'claude-model', label: 'Model', efforts: ['low', 'medium', 'high'] }],
  quota: {
    status: 'known',
    source: 'fixture',
    observedAt: new Date().toISOString(),
    windows: [{ id: 'week', label: 'week', usedPercent: 10, resetsAt: new Date(Date.now() + 3_600_000).toISOString() }],
  },
  capabilities: { execute: true, resume: true, cancel: true, approvals: true, toolless: true },
  refreshedAt: new Date().toISOString(),
});

function fixture(t: TestContext) {
  const directory = realpathSync.native(mkdtempSync(join(tmpdir(), 'group-chat-test-')));
  const previousMemory = process.env.COMBORUNNER_MEMORY_DIR;
  process.env.COMBORUNNER_MEMORY_DIR = join(directory, 'memory');
  const controller = new Controller(directory, join(directory, 'data'));
  clearInterval(controller.timer);
  controller.settings.decisionMode = 'auto';
  controller.agentBridgeUrl = 'http://127.0.0.1:0/mcp';
  controller.targets = [card('claude-a', 'Claude · 本机'), card('claude-b', 'Claude B')];
  controller.snapshots = controller.targets.map(snapshot);
  t.mock.method(controller, 'refresh', async () => {});
  const runs: ExecuteContext[] = [];
  const behavior: { run?: (ctx: ExecuteContext, member: string | undefined) => Promise<string> | string } = {};
  const workspace = new Workspace(controller, {
    autoTick: false,
    retrieveMemory: async () => ({ context: '', excerpts: [], paths: [], elapsedMs: 0 }),
  });
  workspace.groupPollMs = 5;
  t.mock.method(claudeAdapter, 'execute', async (ctx: ExecuteContext): Promise<ExecuteResult> => {
    runs.push(ctx);
    const member = ctx.input.workflowId
      ? workspace.store.get<Workflow>('workflow', ctx.input.workflowId)?.delegation?.groupTurn?.member
      : undefined;
    return { output: (await behavior.run?.(ctx, member)) ?? 'answer', nativeSessionId: `s-${runs.length}` };
  });
  const bridge = new AgentBridge(workspace, controller);
  const actions = new ConversationActions(workspace);
  t.after(async () => {
    await workspace.close();
    await controller.close();
    if (previousMemory === undefined) delete process.env.COMBORUNNER_MEMORY_DIR;
    else process.env.COMBORUNNER_MEMORY_DIR = previousMemory;
    const absolute = resolve(directory);
    assert.ok(absolute.startsWith(realpathSync.native(tmpdir()) + sep) && basename(absolute).startsWith('group-chat-'));
    rmSync(absolute, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  return { directory, controller, workspace, bridge, actions, behavior, runs };
}

async function finish(workspace: Workspace, id: string) {
  for (let i = 0; i < 3000; i++) {
    await workspace.tickQueue();
    const workflow = workspace.store.get<Workflow>('workflow', id)!;
    if (['completed', 'blocked', 'cancelled', 'failed'].includes(workflow.status)) return workflow;
    await new Promise((done) => setTimeout(done, 5));
  }
  throw new Error('fixture workflow did not finish');
}

const toolNames = async (f: ReturnType<typeof fixture>, ctx: ExecuteContext) => {
  const listed = await f.bridge.handle(`Bearer ${ctx.agentBridge!.token}`, {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/list',
  });
  return (listed.body as { result: { tools: { name: string }[] } }).result.tools.map((tool) => tool.name);
};

test('in a chat: members answer the message as read-only sub-tasks, see the group, and hand off with @', async (t) => {
  const f = fixture(t);
  const folder = join(f.directory, 'repo');
  mkdirSync(folder);
  const project = await f.workspace.createProject(folder);
  const conversation = f.workspace.createConversation(project.id);
  f.actions.setWorkMode(conversation.id, 'group');
  assert.equal(f.workspace.requireConversation(conversation.id).workMode, 'group');
  await assert.rejects(
    f.workspace.send(conversation.id, {
      content: '大家看看',
      mode: 'auto',
      permissionMode: 'workspace-write',
      executionPolicy: 'cli-first',
    }),
    /至少两位成员/,
  );
  f.actions.setGroupChat(
    conversation.id,
    checkedGroupChat(
      {
        members: [
          { kind: 'role', id: 'code-review' },
          { kind: 'executor', id: 'claude-b' },
        ],
        replyMode: { kind: 'all' },
      },
      { presets: listAgentPresets([]), targets: f.controller.targets },
    ),
  );

  const seen: Record<string, { prompt: string; tools: string[]; permission: string }> = {};
  let rounds = 0;
  f.behavior.run = async (ctx, member) => {
    if (!member) return 'ROOT_SHOULD_NOT_RUN';
    rounds += 1;
    seen[`${member}#${rounds}`] = {
      prompt: ctx.input.prompt,
      tools: ctx.agentBridge ? await toolNames(f, ctx) : [],
      permission: ctx.input.permissionMode ?? '',
    };
    if (member === 'executor:claude-b' && !ctx.input.prompt.includes('点名请你接着做'))
      return 'CLAUDE_B_ANSWER：方案写好了。@代码审查 请看一下边界情况。';
    return member === 'role:code-review' ? 'REVIEW_ANSWER：边界情况没问题。' : 'OTHER';
  };
  const sent = await f.workspace.send(conversation.id, {
    content: '把 parser 的报错改清楚',
    mode: 'auto',
    permissionMode: 'workspace-write',
    executionPolicy: 'cli-first',
  });
  const root = await finish(f.workspace, sent.workflow.id);
  assert.equal(root.status, 'completed');
  assert.equal(root.input.workMode, 'group');
  assert.deepEqual(root.input.group?.audience, ['role:code-review', 'executor:claude-b']);
  assert.equal(root.runIds.length, 0, 'the message itself runs no executor');

  const children = f.workspace.store
    .conversationWorkflows(conversation.id)
    .filter((item) => item.delegation?.parentId === root.id)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  assert.deepEqual(
    children.map((child) => [child.delegation!.groupTurn!.member, child.delegation!.groupTurn!.from ?? '']),
    [
      ['role:code-review', ''],
      ['executor:claude-b', ''],
      ['role:code-review', 'executor:claude-b'],
    ],
  );
  for (const child of children) {
    assert.equal(child.status, 'completed');
    assert.equal(child.input.permissionMode, 'read-only', 'members never write');
    assert.equal(child.input.group, undefined);
  }
  assert.equal(children[1]!.input.runtimeId, 'claude-b', 'an executor in the group answers itself');
  assert.equal(children[1]!.input.automaticExecutorSelection, false);
  assert.equal(children[0]!.agentPreset?.id, 'code-review', 'a role in the group keeps its role');

  const prompts = Object.entries(seen);
  assert.equal(prompts.length, 3);
  for (const [, run] of prompts) {
    assert.match(run.prompt, /用户在群里发的消息：\n把 parser 的报错改清楚/);
    assert.equal(run.permission, 'read-only');
    assert.ok(!run.tools.includes('message_parent'), 'nobody answers message_parent in a group');
  }
  const handoff = prompts.find(([, run]) => run.prompt.includes('点名请你接着做'))![1];
  assert.match(handoff.prompt, /「Claude B」在它的回复里点名请你接着做/);
  assert.match(handoff.prompt, /CLAUDE_B_ANSWER/);

  const final = f.workspace.store.get<ConversationMessage>('message', root.finalMessageId!)!;
  assert.equal(final.systemNotice?.text, '群聊：收到 3 个回复。');

  // The next message reaches only the member it names, which reads what the group said before.
  rounds = 0;
  for (const key of Object.keys(seen)) delete seen[key];
  const second = await f.workspace.send(conversation.id, {
    content: '@代码审查 再确认一次',
    mode: 'auto',
    permissionMode: 'workspace-write',
    executionPolicy: 'cli-first',
  });
  const next = await finish(f.workspace, second.workflow.id);
  assert.equal(next.status, 'completed');
  assert.deepEqual(next.input.group?.audience, ['role:code-review']);
  const [only] = Object.values(seen);
  assert.equal(Object.keys(seen).length, 1);
  assert.match(only!.prompt, /<群聊记录>\n【用户】\n把 parser 的报错改清楚/);
  assert.match(only!.prompt, /【Claude B】\nCLAUDE_B_ANSWER/);
  assert.match(only!.prompt, /【代码审查】\nREVIEW_ANSWER/);

  // A member the composer called must be in the group.
  await assert.rejects(
    f.workspace.send(conversation.id, {
      content: '看看',
      groupMentions: ['executor:claude-a'],
      mode: 'auto',
      permissionMode: 'workspace-write',
      executionPolicy: 'cli-first',
    }),
    /只能 @ 群成员/,
  );

  // Leaving the mode keeps the roster for later and runs messages as usual again.
  f.actions.setWorkMode(conversation.id, null);
  const left = f.workspace.requireConversation(conversation.id);
  assert.equal(left.workMode, undefined);
  assert.equal(left.groupChat?.members.length, 2);
});

test('stopping a group message stops its members; an everyday chat opens collaboration only while in the mode', async (t) => {
  const f = fixture(t);
  const chat = await f.workspace.createGeneralConversation('Synthetic chat');
  const before = f.workspace.requireConversation(chat.id).collaborationEnabled;
  f.actions.setWorkMode(chat.id, 'group');
  assert.equal(f.workspace.requireConversation(chat.id).collaborationEnabled, true);
  f.actions.setGroupChat(
    chat.id,
    checkedGroupChat(
      {
        members: [
          { kind: 'executor', id: 'claude-a' },
          { kind: 'executor', id: 'claude-b' },
        ],
        replyMode: { kind: 'mentioned' },
      },
      { presets: listAgentPresets([]), targets: f.controller.targets },
    ),
  );
  await assert.rejects(
    f.workspace.send(chat.id, {
      content: '没点名',
      mode: 'auto',
      permissionMode: 'read-only',
      executionPolicy: 'cli-first',
    }),
    /只回被 @ 的成员/,
  );
  let release: () => void = () => {};
  const held = new Promise<void>((done) => (release = done));
  f.behavior.run = async (ctx) => {
    await Promise.race([held, new Promise((_, reject) => ctx.signal.addEventListener('abort', reject))]);
    return 'late';
  };
  const sent = await f.workspace.send(chat.id, {
    content: '@Claude 和 @Claude B 都看看',
    mode: 'auto',
    permissionMode: 'read-only',
    executionPolicy: 'cli-first',
  });
  for (let i = 0; i < 400; i++) {
    await f.workspace.tickQueue();
    const started = f.workspace.store
      .conversationWorkflows(chat.id)
      .filter((item) => item.delegation?.parentId === sent.workflow.id);
    if (started.length === 2) break;
    await new Promise((done) => setTimeout(done, 5));
  }
  f.workspace.cancel(sent.workflow.id);
  const root = await finish(f.workspace, sent.workflow.id);
  release();
  assert.equal(root.status, 'cancelled');
  const children = f.workspace.store
    .conversationWorkflows(chat.id)
    .filter((item) => item.delegation?.parentId === root.id);
  assert.equal(children.length, 2);
  for (const child of children) assert.equal((await finish(f.workspace, child.id)).status, 'cancelled');

  f.actions.setWorkMode(chat.id, null);
  assert.equal(f.workspace.requireConversation(chat.id).collaborationEnabled, before);
});

test('continuing a stopped group message asks again only the members that had not answered, in the user’s words', async (t) => {
  const f = fixture(t);
  const folder = join(f.directory, 'repo');
  mkdirSync(folder);
  const project = await f.workspace.createProject(folder);
  const conversation = f.workspace.createConversation(project.id);
  f.actions.setWorkMode(conversation.id, 'group');
  f.actions.setGroupChat(
    conversation.id,
    checkedGroupChat(
      {
        members: [
          { kind: 'executor', id: 'claude-a' },
          { kind: 'executor', id: 'claude-b' },
        ],
        replyMode: { kind: 'all' },
      },
      { presets: listAgentPresets([]), targets: f.controller.targets },
    ),
  );
  const asked: { member: string; prompt: string }[] = [];
  let hold = true;
  f.behavior.run = async (ctx, member) => {
    asked.push({ member: member ?? '', prompt: ctx.input.prompt });
    if (member === 'executor:claude-b' && hold)
      await new Promise((_, reject) => ctx.signal.addEventListener('abort', reject));
    return `${member} 的回答`;
  };
  const sent = await f.workspace.send(conversation.id, {
    content: 'ORIGINAL_POST',
    mode: 'auto',
    permissionMode: 'read-only',
    executionPolicy: 'cli-first',
  });
  for (let i = 0; i < 400 && asked.length < 2; i++) {
    await f.workspace.tickQueue();
    await new Promise((done) => setTimeout(done, 5));
  }
  for (let i = 0; i < 400; i++) {
    const first = f.workspace.store
      .conversationWorkflows(conversation.id)
      .find(
        (item) =>
          item.delegation?.parentId === sent.workflow.id && item.delegation.groupTurn?.member === 'executor:claude-a',
      );
    if (first?.status === 'completed') break;
    await f.workspace.tickQueue();
    await new Promise((done) => setTimeout(done, 5));
  }
  f.workspace.cancel(sent.workflow.id);
  assert.equal((await finish(f.workspace, sent.workflow.id)).status, 'cancelled');

  hold = false;
  asked.length = 0;
  const continued = await f.workspace.continue(sent.workflow.id, '补一句：只看错误信息');
  const next = await finish(f.workspace, continued.workflow.id);
  assert.equal(next.status, 'completed');
  assert.deepEqual(
    asked.map((item) => item.member),
    ['executor:claude-b'],
    'the member that answered is not asked again',
  );
  assert.match(asked[0]!.prompt, /用户在群里发的消息：\nORIGINAL_POST\n\n补一句：只看错误信息/);
  assert.doesNotMatch(asked[0]!.prompt, /继续同一任务/);
  assert.match(
    asked[0]!.prompt,
    /【Claude】\nexecutor:claude-a 的回答/,
    'it sees the reply that came in before the stop',
  );
});

test('switching straight between Group chat, Navigator and Hybrid leaves the old mode before entering the new one', async (t) => {
  const f = fixture(t);
  t.mock.method(f.controller, 'hybridAvailable', () => true);
  t.mock.method(f.controller, 'hybridRouteCheck', () => ({}));
  t.mock.method(f.workspace, 'setConversationMemory', async () => undefined);
  const chat = await f.workspace.createGeneralConversation('Synthetic chat');
  const collaboration = () => f.workspace.requireConversation(chat.id).collaborationEnabled;
  const before = collaboration();
  assert.notEqual(before, true);

  f.actions.setWorkMode(chat.id, 'navigator');
  f.actions.setWorkMode(chat.id, 'group');
  assert.equal(collaboration(), true, 'Navigator to Group chat');
  f.actions.setWorkMode(chat.id, 'navigator');
  assert.equal(collaboration(), true, 'Group chat to Navigator');
  f.actions.setWorkMode(chat.id, null);
  assert.equal(collaboration(), before);

  f.actions.setWorkMode(chat.id, 'group');
  f.actions.setWorkMode(chat.id, 'hybrid');
  const hybrid = f.workspace.requireConversation(chat.id);
  assert.equal(hybrid.workMode, 'hybrid');
  assert.equal(hybrid.collaborationEnabled, before, 'Group chat to Hybrid restores collaboration');
  assert.equal(hybrid.groupRestore, undefined);
  assert.equal(hybrid.memory, 'off');
  f.actions.setWorkMode(chat.id, 'group');
  assert.equal(collaboration(), true, 'Hybrid to Group chat');
  f.actions.setWorkMode(chat.id, null);
  assert.equal(collaboration(), before);
});

test('an executor in the group answers as itself: when its card cannot run, its turn says why and no other card answers', async (t) => {
  const f = fixture(t);
  const folder = join(f.directory, 'repo');
  mkdirSync(folder);
  const project = await f.workspace.createProject(folder);
  const conversation = f.workspace.createConversation(project.id);
  f.actions.setWorkMode(conversation.id, 'group');
  f.actions.setGroupChat(
    conversation.id,
    checkedGroupChat(
      {
        members: [
          { kind: 'executor', id: 'claude-a' },
          { kind: 'executor', id: 'claude-b' },
        ],
        replyMode: { kind: 'all' },
      },
      { presets: listAgentPresets([]), targets: f.controller.targets },
    ),
  );
  f.behavior.run = (ctx, member) => `${member} 在 ${ctx.target.id} 上回答。`;
  const [a, b] = f.controller.targets as [RuntimeTarget, RuntimeTarget];
  const spent: RuntimeSnapshot = {
    ...snapshot(b),
    quota: {
      status: 'known',
      source: 'fixture',
      observedAt: new Date().toISOString(),
      windows: [
        { id: 'week', label: 'week', usedPercent: 100, resetsAt: new Date(Date.now() + 3 * 3_600_000).toISOString() },
      ],
    },
  };
  const gone: RuntimeSnapshot = { ...snapshot(b), installed: false, status: 'missing', models: [] };
  for (const [state, cause] of [
    [spent, /^Claude B：.*剩余额度不足/],
    [gone, /^Claude B：当前不可执行/],
  ] as const) {
    f.controller.snapshots = [snapshot(a), state];
    const before = f.runs.length;
    const sent = await f.workspace.send(conversation.id, {
      content: '大家说说看',
      mode: 'auto',
      permissionMode: 'workspace-write',
      executionPolicy: 'cli-first',
    });
    const root = await finish(f.workspace, sent.workflow.id);
    const children = f.workspace.store
      .conversationWorkflows(conversation.id)
      .filter((item) => item.delegation?.parentId === root.id);
    const memberB = children.find((child) => child.delegation?.groupTurn?.member === 'executor:claude-b')!;
    assert.notEqual(memberB.status, 'completed', 'another card must not answer for Claude B');
    assert.match(memberB.error ?? '', cause);
    const ran = f.runs.slice(before);
    assert.deepEqual(
      ran.map((ctx) => ctx.target.id),
      ['claude-a'],
      'only Claude answered, on its own card',
    );
    const final = f.workspace.store.get<ConversationMessage>('message', root.finalMessageId!)!;
    assert.equal(final.systemNotice?.text, '群聊：收到 1 个回复，1 个没有完成。');
    assert.match(final.systemNotice?.details ?? '', /^Claude B：/m);
  }
});

test('a member card the user put in the group that the provider refuses stops and offers another; a role member moves on', async (t) => {
  const f = fixture(t);
  // A card of another vendor, in no group: before 2026-12-08 a refused member card was handed to it.
  f.controller.targets = [...f.controller.targets, { ...card('codex-a', 'Codex'), provider: 'codex' }];
  f.controller.snapshots = f.controller.targets.map((target) =>
    target.provider === 'codex'
      ? { ...snapshot(target), models: [{ id: 'codex-model', label: 'Model', efforts: ['low', 'medium', 'high'] }] }
      : snapshot(target),
  );
  const block = (detail: string) => Object.assign(new Error('runtime-request-failed'), { detail });
  const anthropic = "Anthropic: This request was blocked under Anthropic's Usage Policy.";
  const openai = 'OpenAI: Invalid prompt: your prompt was flagged as potentially violating our usage policy.';
  const ran: string[] = [];
  let roleRefused = false;
  f.behavior.run = (ctx, member) => {
    ran.push(`${member}@${ctx.target.id}`);
    if (member === 'executor:claude-b') throw block(anthropic);
    if (member === 'role:code-review' && !roleRefused) {
      roleRefused = true;
      throw block(anthropic);
    }
    return `${member} 回答。`;
  };
  t.mock.method(codexAdapter, 'execute', async (ctx: ExecuteContext): Promise<ExecuteResult> => {
    const member = ctx.input.workflowId
      ? f.workspace.store.get<Workflow>('workflow', ctx.input.workflowId)?.delegation?.groupTurn?.member
      : undefined;
    ran.push(`${member}@${ctx.target.id}`);
    if (member === 'role:code-review' && !roleRefused) {
      roleRefused = true;
      throw block(openai);
    }
    return { output: `${member} 回答。` };
  });
  const folder = join(f.directory, 'repo');
  mkdirSync(folder);
  const project = await f.workspace.createProject(folder);
  const conversation = f.workspace.createConversation(project.id);
  f.actions.setWorkMode(conversation.id, 'group');
  f.actions.setGroupChat(
    conversation.id,
    checkedGroupChat(
      { members: [reviewer, { kind: 'executor', id: 'claude-b' }], replyMode: { kind: 'all' } },
      { presets: listAgentPresets([]), targets: f.controller.targets },
    ),
  );
  const sent = await f.workspace.send(conversation.id, {
    content: '大家说说看',
    mode: 'auto',
    permissionMode: 'read-only',
    executionPolicy: 'cli-first',
  });
  const root = await finish(f.workspace, sent.workflow.id);
  const children = f.workspace.store
    .conversationWorkflows(conversation.id)
    .filter((item) => item.delegation?.parentId === root.id);
  const memberB = children.find((child) => child.delegation?.groupTurn?.member === 'executor:claude-b')!;
  assert.notEqual(memberB.status, 'completed', 'no other card answers for Claude B');
  assert.equal(memberB.error, providerRefusedCode);
  assert.deepEqual(
    ran.filter((entry) => entry.startsWith('executor:claude-b@')),
    ['executor:claude-b@claude-b'],
  );
  const offer = f.workspace.store.get<ConversationMessage>('message', memberB.finalMessageId!)!;
  assert.equal(
    offer.systemNotice?.text,
    '你钉选的 Claude B · claude-model 被服务方按使用政策拒答了，没有交给其他执行器。要不要换个执行器重发？',
  );
  assert.deepEqual(offer.systemNotice?.switchExecutor, { from: 'claude-b' });
  // The role member's card was routing's choice: after its refusal another vendor answered its turn.
  const role = children.find((child) => child.delegation?.groupTurn?.member === 'role:code-review')!;
  assert.equal(role.status, 'completed');
  const roleRuns = role.runIds.map((id) => f.controller.run(id)!);
  assert.equal(roleRuns.length, 2);
  assert.equal(roleRuns[0]!.errorCode, providerRefusedCode);
  assert.equal(roleRuns[1]!.relay?.reason, 'content');
  assert.notEqual(roleRuns[1]!.route.runtimeId, roleRuns[0]!.route.runtimeId);
  const final = f.workspace.store.get<ConversationMessage>('message', root.finalMessageId!)!;
  assert.equal(final.systemNotice?.text, '群聊：收到 1 个回复，1 个没有完成。');
});

test('the group record names who wrote a reply: another card that answered in a member’s turn is named', async (t) => {
  const f = fixture(t);
  const folder = join(f.directory, 'repo');
  mkdirSync(folder);
  const project = await f.workspace.createProject(folder);
  const conversation = f.workspace.createConversation(project.id);
  f.actions.setWorkMode(conversation.id, 'group');
  f.actions.setGroupChat(
    conversation.id,
    checkedGroupChat(
      {
        members: [
          { kind: 'executor', id: 'claude-a' },
          { kind: 'executor', id: 'claude-b' },
        ],
        replyMode: { kind: 'all' },
      },
      { presets: listAgentPresets([]), targets: f.controller.targets },
    ),
  );
  f.behavior.run = (_ctx, member) => (member === 'executor:claude-b' ? 'B_FIRST' : 'A_FIRST');
  const message = { mode: 'auto', permissionMode: 'workspace-write', executionPolicy: 'cli-first' } as const;
  const first = await finish(
    f.workspace,
    (await f.workspace.send(conversation.id, { ...message, content: '第一条' })).workflow.id,
  );
  assert.equal(first.status, 'completed');
  // Claude B's reply came from Claude's card, as a provider's policy refusal handed a member card's turn on before
  // 2026-12-08; such replies stay in old chats.
  const turnB = f.workspace.store
    .conversationWorkflows(conversation.id)
    .find(
      (item) => item.delegation?.parentId === first.id && item.delegation.groupTurn?.member === 'executor:claude-b',
    )!;
  const reply = f.workspace.store.get<ConversationMessage>('message', turnB.finalMessageId!)!;
  assert.equal(reply.replyIdentity?.runs[0]?.runtimeId, 'claude-b');
  reply.replyIdentity = {
    ...reply.replyIdentity!,
    runs: reply.replyIdentity!.runs.map((run) => ({ ...run, runtimeId: 'claude-a', accountLabel: 'Claude · 本机' })),
  };
  f.workspace.store.save('message', reply.id, reply.conversationId, reply);
  const prompts: string[] = [];
  f.behavior.run = (ctx) => {
    prompts.push(ctx.input.prompt);
    return 'ok';
  };
  await finish(f.workspace, (await f.workspace.send(conversation.id, { ...message, content: '第二条' })).workflow.id);
  assert.ok(prompts.length > 0);
  for (const prompt of prompts) {
    assert.match(prompt, /【Claude B（由 Claude · 本机 代答）】\nB_FIRST/);
    assert.doesNotMatch(prompt, /【Claude B】\nB_FIRST/);
    assert.match(prompt, /【Claude】\nA_FIRST/);
  }
});
