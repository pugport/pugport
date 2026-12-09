import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AppState, Conversation, ConversationMessage, Project, RunRecord, Workflow } from '../src/shared/types.ts';
import type { SwarmMessage } from '../src/shared/swarm.ts';
import type { Api } from '../src/ui/Workspace.tsx';
import { canShowSwarmMemberPanel, sendSwarmFanOut, swarmMembers } from '../src/ui/SwarmWorkspace.tsx';
import {
  GRAPH_MAX_DEPTH,
  GRAPH_NODE_HEIGHT,
  GRAPH_NODE_WIDTH,
  GRAPH_SIBLING_LIMIT,
  PugPackDashboardView,
  PugPackOpenButton,
  PugPackSidebarPill,
  activatePugPackTemplate,
  assignPugRoster,
  buildPugBoardTimeline,
  computePugGraphLayout,
  getPugPackTemplates,
  parseBoardTarget,
} from '../src/ui/pug-pack/index.ts';
import { findNode, nextTurn, uiBundle, uiHarness } from './helpers/ui-harness.ts';

const baseAt = '2026-12-09T12:00:00.000Z';
const conversation: Conversation = {
  id: 'conv-pack',
  projectId: 'proj-chat',
  title: 'Weekend trip planning',
  collaborationEnabled: true,
  swarm: true,
  createdAt: baseAt,
  updatedAt: baseAt,
};
const chatProject: Project = {
  id: 'proj-chat',
  name: 'Chats',
  path: '/synthetic/chats',
  scope: 'chat',
  createdAt: baseAt,
  updatedAt: baseAt,
};

function makeWorkflow(id: string, extra: Partial<Workflow> = {}): Workflow {
  return {
    id,
    conversationId: conversation.id,
    projectId: conversation.projectId,
    userMessageId: `${id}-u`,
    input: {
      content: `Task for ${id}`,
      mode: 'chat',
      permissionMode: 'read-only',
      executionPolicy: 'cli-first',
      swarm: true,
    },
    status: 'running',
    phase: 'execute',
    plan: [],
    runIds: [`${id}-run`],
    memoryRevision: 0,
    memoryExcerpt: '',
    createdAt: baseAt,
    updatedAt: baseAt,
    ...extra,
  };
}

function makeRun(id: string, extra: Partial<RunRecord> = {}): RunRecord {
  return {
    id: `${id}-run`,
    workflowId: id,
    prompt: 'SYNTHETIC_PROMPT',
    projectPath: '/synthetic/chats',
    kind: 'general',
    status: 'running',
    route: {
      runtimeId: 'rt-1',
      model: 'claude-sonnet',
      effort: 'medium',
      kind: 'general',
      reasons: [],
      warnings: [],
    },
    startedAt: baseAt,
    output: 'Public summary',
    reasoning: 'PRIVATE_REASONING_LEAK_GUARD',
    events: [],
    ...extra,
  };
}

test('everyday templates hide Code Review in ordinary chats and prefill without auto-sending', async () => {
  const chatTemplates = getPugPackTemplates('chat');
  assert.equal(chatTemplates.length, 4);
  assert.ok(!chatTemplates.some((item) => item.id === 'code-review'));
  assert.deepEqual(
    chatTemplates.map((item) => item.id),
    ['deep-research', 'compare-options', 'long-doc-fact-check', 'travel-event-planner'],
  );

  const projectTemplates = getPugPackTemplates('project');
  assert.equal(projectTemplates.length, 5);
  assert.ok(projectTemplates.some((item) => item.id === 'code-review'));

  const calls: Array<{ path: string; body: unknown; method?: string }> = [];
  let prefilled = '';
  let reloaded = false;
  const api: Api = async <T>(path: string, body?: unknown, method?: string) => {
    calls.push({ path, body, method });
    return {} as T;
  };
  await activatePugPackTemplate({
    api,
    conversationId: 'chat-42',
    template: chatTemplates[0]!,
    onPrefill: (prompt) => {
      prefilled = prompt;
    },
    reload: async () => {
      reloaded = true;
    },
  });
  assert.deepEqual(calls, [
    { path: '/api/conversations/chat-42', body: { collaborationEnabled: true, swarm: true }, method: 'PATCH' },
  ]);
  assert.equal(prefilled, chatTemplates[0]!.prompt);
  assert.equal(reloaded, true);
});

test('canShowSwarmMemberPanel unlocks ordinary chats only when collaborationEnabled is true', async () => {
  assert.equal(canShowSwarmMemberPanel(chatProject, { ...conversation, collaborationEnabled: undefined }), false);
  assert.equal(canShowSwarmMemberPanel(chatProject, { ...conversation, collaborationEnabled: false }), false);
  assert.equal(canShowSwarmMemberPanel(chatProject, { ...conversation, collaborationEnabled: true }), true);
  assert.equal(
    canShowSwarmMemberPanel({ ...chatProject, scope: 'project' }, { ...conversation, collaborationEnabled: false }),
    true,
  );

  // Also verify SwarmWorkspace mounts and fetches /swarm for an opted-in ordinary chat.
  const calls: string[] = [];
  const harness = uiHarness(await uiBundle('src/ui/SwarmWorkspace.tsx'));
  const view = harness.render('SwarmWorkspace', {
    state: { projects: [chatProject], targets: [], runs: [], workflows: [] } as unknown as AppState,
    conversation,
    api: async (path: string) => {
      calls.push(path);
      return { workflows: [] };
    },
    reload: async () => {},
    notify() {},
    onInspect() {},
  });
  assert.notEqual(view, null);
  await nextTurn();
  assert.ok(calls.some((path) => path.endsWith('/api/conversations/conv-pack/swarm')));
  harness.unmount();
});

test('board timeline orders messages chronologically with #seq, deduplicates ids, and interleaves milestones', () => {
  const root = makeWorkflow('root', { createdAt: '2026-12-09T12:00:00.000Z' });
  const researcher = makeWorkflow('res', {
    createdAt: '2026-12-09T12:01:00.000Z',
    updatedAt: '2026-12-09T12:05:00.000Z',
    status: 'completed',
    delegation: { parentId: 'root', requestId: 'r1', role: 'scout', agent: { label: '研究员' } },
  });
  const failed = makeWorkflow('fail', {
    createdAt: '2026-12-09T12:02:00.000Z',
    updatedAt: '2026-12-09T12:06:00.000Z',
    status: 'failed',
    delegation: { parentId: 'root', requestId: 'r2', role: 'worker', agent: { label: '分析师' } },
  });
  const members = swarmMembers(
    [root, researcher, failed],
    [
      makeRun('root'),
      makeRun('res', { status: 'completed', endedAt: '2026-12-09T12:05:00.000Z' }),
      makeRun('fail', { status: 'failed', endedAt: '2026-12-09T12:06:00.000Z' }),
    ],
    [{ id: 'rt-1', label: 'Claude A' } as AppState['targets'][number]],
  );
  const human: SwarmMessage[] = [
    {
      id: 'm2',
      rootWorkflowId: 'root',
      source: 'human',
      toWorkflowId: 'res',
      text: 'Focus on train fares.',
      createdAt: '2026-12-09T12:03:00.000Z',
      status: 'delivered',
    },
  ];
  const comms = [
    {
      id: 'm1',
      from: 'root',
      to: 'res',
      text: 'Check transit options.',
      at: '2026-12-09T12:01:30.000Z',
      runId: 'root-run',
    },
    {
      id: 'm2',
      from: 'root',
      to: 'res',
      text: 'Duplicate id ignored',
      at: '2026-12-09T12:03:00.000Z',
      runId: 'root-run',
    },
  ];
  const timeline = buildPugBoardTimeline(members, human, comms);
  const msgs = timeline.filter((entry) => entry.kind === 'message');
  assert.equal(msgs.length, 2);
  assert.deepEqual(
    msgs.map((entry) => [entry.seq, entry.id, entry.source]),
    [
      [1, 'm1', 'agent'],
      [2, 'm2', 'human'],
    ],
  );
  const milestones = timeline.filter((entry) => entry.kind === 'milestone');
  assert.deepEqual(
    milestones.map((entry) => [entry.memberId, entry.event]),
    [
      ['res', 'joined'],
      ['fail', 'joined'],
      ['res', 'done'],
      ['fail', 'failed'],
    ],
  );

  // Target parsing supports @all, @全体成员, and @member role matching.
  assert.deepEqual(parseBoardTarget('@all Please wrap up', members), { target: 'all', body: 'Please wrap up' });
  assert.deepEqual(parseBoardTarget('@全体成员 汇总进度', members), { target: 'all', body: '汇总进度' });
  assert.deepEqual(parseBoardTarget('@研究员 补上来源', members), { target: 'res', body: '补上来源' });
});

test('sequential @all fan-out skips external agents and reports partial failures cleanly', async () => {
  const root = makeWorkflow('root');
  const worker = makeWorkflow('worker', {
    delegation: { parentId: 'root', requestId: 'r1', role: 'worker', agent: { label: '撰稿员' } },
  });
  const ext = makeWorkflow('ext', {
    delegation: {
      parentId: 'root',
      requestId: 'r2',
      role: 'scout',
      agent: { label: 'Grok', externalAgentId: 'grok-bot' },
    },
  });
  const members = swarmMembers([root, worker, ext], [], []);
  const called: string[] = [];
  const api: Api = async <T>(path: string) => {
    called.push(path);
    if (path.includes('/worker/')) throw new Error('worker busy');
    return { ok: true, delivery: 'delivered', workflowId: 'root' } as T;
  };
  const result = await sendSwarmFanOut(api, members, 'Sync check');
  assert.equal(called.length, 2);
  assert.ok(!called.some((path) => path.includes('/ext/')), 'external agents are skipped during @all fan-out');
  assert.equal(result.sent, 1);
  assert.equal(result.queued, 0);
  assert.equal(result.skippedExternal, 1);
  assert.equal(result.failed.length, 1);
  assert.equal(result.failed[0]!.memberId, 'worker');
});

test('graph layout enforces depth <= 4, 160x48 cards, solid/dashed edges, and > 8 sibling collapse', () => {
  const root = makeWorkflow('root');
  const children = Array.from({ length: 10 }, (_, i) =>
    makeWorkflow(`c${i}`, {
      createdAt: `2026-12-09T12:00:0${Math.min(9, i)}.000Z`,
      delegation: {
        parentId: 'root',
        requestId: `rc-${i}`,
        role: 'worker',
        ...(i === 1 ? { dependsOn: ['c0'] } : {}),
      },
    }),
  );
  // Deep chain past depth 4: c0 -> d2 -> d3 -> d4 -> d5
  const d2 = makeWorkflow('d2', { delegation: { parentId: 'c0', requestId: 'd2', role: 'scout' } });
  const d3 = makeWorkflow('d3', { delegation: { parentId: 'd2', requestId: 'd3', role: 'scout' } });
  const d4 = makeWorkflow('d4', { delegation: { parentId: 'd3', requestId: 'd4', role: 'scout' } });
  const d5 = makeWorkflow('d5', { delegation: { parentId: 'd4', requestId: 'd5', role: 'reviewer' } });
  const members = swarmMembers([root, ...children, d2, d3, d4, d5], [], []);

  const collapsed = computePugGraphLayout(members, [
    { id: 'comm1', from: 'c0', to: 'c1', text: 'hi', at: baseAt, runId: 'r' },
  ]);
  for (const node of collapsed.nodes) {
    assert.equal(node.width, GRAPH_NODE_WIDTH);
    assert.equal(node.height, GRAPH_NODE_HEIGHT);
    assert.ok(node.depth <= GRAPH_MAX_DEPTH, `${node.id} depth ${node.depth} exceeds ${GRAPH_MAX_DEPTH}`);
  }
  const directUnderRoot = collapsed.nodes.filter((node) => node.depth === 1);
  assert.equal(directUnderRoot.length, GRAPH_SIBLING_LIMIT);
  assert.equal(collapsed.overflow.length, 1);
  assert.equal(collapsed.overflow[0]!.hiddenCount, 2);
  assert.ok(collapsed.edges.some((edge) => edge.kind === 'delegation' && edge.from === 'root' && edge.to === 'c0'));
  assert.ok(collapsed.edges.some((edge) => edge.kind === 'depends' && edge.from === 'c0' && edge.to === 'c1'));
  assert.ok(
    collapsed.edges.some(
      (edge) => edge.kind === 'message' && edge.from === 'c0' && edge.to === 'c1' && edge.count === 1,
    ),
  );

  // Expanding parent shows all 10 siblings.
  const expanded = computePugGraphLayout(members, [], new Set(['root']));
  assert.equal(expanded.nodes.filter((node) => node.depth === 1).length, 10);
  assert.equal(expanded.overflow[0]!.expanded, true);
});

test('dashboard renders all 4 tabs, blocks fake pause buttons, disables external nudge, and protects private reasoning', () => {
  const root = makeWorkflow('root', {
    taskList: {
      updatedAt: baseAt,
      items: [{ id: 'item-1', title: 'Gather transit options', kind: 'read' }],
    },
  });
  const researcher = makeWorkflow('res', {
    delegation: {
      parentId: 'root',
      requestId: 'r1',
      role: 'scout',
      planItem: 'item-1',
      agent: { label: '研究员' },
      checkpoints: [{ at: baseAt, progress: 'Checking express train schedules' }],
    },
  });
  const external = makeWorkflow('ext', {
    delegation: {
      parentId: 'root',
      requestId: 'r2',
      role: 'scout',
      agent: { label: 'Grok Bot', externalAgentId: 'grok-bot' },
    },
  });
  const runs = [makeRun('root'), makeRun('res'), makeRun('ext')];
  const members = swarmMembers([root, researcher, external], runs, []);
  const roster = assignPugRoster(members);
  const messages: ConversationMessage[] = [
    {
      id: 'msg1',
      conversationId: conversation.id,
      workflowId: 'res',
      role: 'assistant',
      content: 'Found 3 routes.',
      createdAt: baseAt,
    },
  ];
  const baseProps = {
    conversation,
    project: chatProject,
    runs,
    workflows: [root, researcher, external],
    members,
    roster,
    saved: '并行省了约 8 分钟',
    communications: [{ id: 'c1', from: 'root', to: 'res', text: 'Start with trains.', at: baseAt, runId: 'root-run' }],
    memberMessages: [],
    messages,
    loading: false,
    onTabChange() {},
    selectedId: 'res',
    onSelectMember() {},
    sending: false,
    boardDraft: '',
    onBoardDraft() {},
    memberDraft: '',
    onMemberDraft() {},
    onSendMember: async () => true,
    onSendAll: async () => undefined,
    onInspect() {},
    onPickTemplate() {},
    onRefresh() {},
    onCancel() {},
    onBackToChat() {},
  };

  // Tab 1: Overview
  const overviewHtml = renderToStaticMarkup(createElement(PugPackDashboardView, { ...baseProps, tab: 'overview' }));
  assert.match(overviewHtml, /当前目标/);
  assert.match(overviewHtml, /并行省了约 8 分钟/);
  assert.match(overviewHtml, /Checking express train schedules/);
  assert.match(overviewHtml, /Gather transit options/);
  assert.doesNotMatch(overviewHtml, /PRIVATE_REASONING_LEAK_GUARD/);

  // Tab 2: Board
  const boardHtml = renderToStaticMarkup(createElement(PugPackDashboardView, { ...baseProps, tab: 'board' }));
  assert.match(boardHtml, /#1/);
  assert.match(boardHtml, /@全体成员/);
  assert.match(boardHtml, /将跳过 1 位外部智能体|Start with trains/);

  // Tab 3: Members (normal + external agent)
  const membersHtml = renderToStaticMarkup(
    createElement(PugPackDashboardView, { ...baseProps, tab: 'members', selectedId: 'res' }),
  );
  assert.match(membersHtml, /团队成员/);
  assert.match(membersHtml, /停止此成员/);
  assert.doesNotMatch(membersHtml, /暂停此成员|Pause member/i, 'never render a fake pause button');

  const externalHtml = renderToStaticMarkup(
    createElement(PugPackDashboardView, { ...baseProps, tab: 'members', selectedId: 'ext' }),
  );
  assert.match(externalHtml, /外部智能体暂不支持在狗群中直接留言/);
  assert.match(externalHtml, /<textarea[^>]*disabled=""/);

  // Tab 4: Graph
  const graphHtml = renderToStaticMarkup(createElement(PugPackDashboardView, { ...baseProps, tab: 'graph' }));
  assert.match(graphHtml, /pug-graph-edges/);
  assert.match(graphHtml, /pug-graph-node/);
  assert.match(graphHtml, /显示留言连线/);

  // Empty state renders everyday template picker (no Code Review for scope='chat')
  const emptyHtml = renderToStaticMarkup(
    createElement(PugPackDashboardView, { ...baseProps, members: [], workflows: [], runs: [], tab: 'overview' }),
  );
  assert.match(emptyHtml, /深度调研团/);
  assert.doesNotMatch(emptyHtml, /项目代码审查团/);

  // Wave 2B Sidebar Pill & Open Pack Button
  assert.equal(
    renderToStaticMarkup(
      createElement(PugPackSidebarPill, { activeCount: 0, memberCount: 0, isOpen: false, onOpen() {} }),
    ),
    '',
  );
  const pillHtml = renderToStaticMarkup(
    createElement(PugPackSidebarPill, { activeCount: 2, memberCount: 3, isOpen: false, onOpen() {} }),
  );
  assert.match(pillHtml, /狗群/);
  assert.match(pillHtml, /2 位进行中/);

  const openBtnHtml = renderToStaticMarkup(
    createElement(PugPackOpenButton, { open: false, activeCount: 1, onClick() {} }),
  );
  assert.match(openBtnHtml, /打开狗群看板/);
  assert.match(openBtnHtml, /pug-pack-open-dot/);
});

test('interactive dashboard switches to Members on graph node click and opts ordinary chat in via template', async () => {
  const code = await uiBundle('src/ui/pug-pack/PugPackDashboard.tsx');
  const h = uiHarness(code);
  const calls: Array<{ path: string; body: unknown; method?: string }> = [];
  let prefilled = '';
  let returnedToChat = false;

  // Ordinary chat NOT yet opted into collaboration shows everyday template picker without fetching /swarm.
  const freshChat: Conversation = { ...conversation, collaborationEnabled: undefined, swarm: false };
  const api: Api = async <T>(path: string, body?: unknown, method?: string) => {
    calls.push({ path, body, method });
    return { workflows: [] } as T;
  };
  let tree = h.render('PugPackDashboard', {
    state: { projects: [chatProject], targets: [], runs: [], workflows: [] } as unknown as AppState,
    conversation: freshChat,
    api,
    reload: async () => {},
    notify() {},
    onInspect() {},
    onBackToChat: () => {
      returnedToChat = true;
    },
    onPrefillComposer: (prompt: string) => {
      prefilled = prompt;
    },
  });
  await nextTurn();
  assert.equal(calls.length, 0, 'does not fetch /swarm before ordinary chat opts in');
  assert.equal(tree.type?.name, 'PugPackDashboardView');
  assert.equal(tree.props.loading, false, 'onboarding view is immediately ready without waiting on /swarm');
  assert.equal(tree.props.members.length, 0);
  const chatTemplate = getPugPackTemplates('chat')[0]!;
  tree.props.onPickTemplate(chatTemplate);
  await nextTurn();
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.method, 'PATCH');
  assert.deepEqual(JSON.parse(JSON.stringify(calls[0]!.body)), { collaborationEnabled: true, swarm: true });
  assert.equal(prefilled, chatTemplate.prompt, 'prefills composer without auto-sending');
  assert.equal(returnedToChat, true);
  h.unmount();

  // Clicking a graph node in PugPackDashboardView selects that member and switches tab to 'members'.
  const root = makeWorkflow('root');
  const worker = makeWorkflow('worker', {
    delegation: { parentId: 'root', requestId: 'r1', role: 'worker', agent: { label: '研究员' } },
  });
  const members = swarmMembers([root, worker], [makeRun('root'), makeRun('worker')], []);
  const roster = assignPugRoster(members);
  let activeTab = 'graph';
  let pickedMember = '';
  const h2 = uiHarness(code);
  const graphView = h2.render('PugPackDashboardView', {
    conversation,
    project: chatProject,
    runs: [makeRun('root'), makeRun('worker')],
    workflows: [root, worker],
    members,
    roster,
    communications: [],
    memberMessages: [],
    messages: [],
    loading: false,
    tab: 'graph',
    onTabChange: (tab: string) => {
      activeTab = tab;
    },
    selectedId: 'root',
    onSelectMember: (id: string) => {
      pickedMember = id;
    },
    sending: false,
    boardDraft: '',
    onBoardDraft() {},
    memberDraft: '',
    onMemberDraft() {},
    onSendMember: async () => true,
    onSendAll: async () => undefined,
    onInspect() {},
    onPickTemplate() {},
    onRefresh() {},
  });
  const graphComp = findNode(graphView, (node) => node.type?.name === 'PugPackGraph');
  assert.ok(graphComp);
  graphComp!.props.onSelectMember('worker');
  assert.equal(pickedMember, 'worker');
  assert.equal(activeTab, 'members');
  h2.unmount();
});
