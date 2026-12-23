import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AppState, Conversation, ConversationMessage, Project, RunRecord, Workflow } from '../src/shared/types.ts';
import type { SwarmMessage } from '../src/shared/swarm.ts';
import type { Api } from '../src/ui/Workspace.tsx';
import {
  canShowSwarmMemberPanel,
  currentSwarmFamily,
  memberState,
  sendSwarmFanOut,
  swarmMembers,
  swarmMessageIneligibleReason,
} from '../src/ui/SwarmWorkspace.tsx';
import {
  BOARD_PAGE_SIZE,
  GRAPH_MAX_DEPTH,
  GRAPH_NODE_HEIGHT,
  GRAPH_NODE_WIDTH,
  GRAPH_SIBLING_LIMIT,
  PugPackBoard,
  PugPackDashboardView,
  PugPackOpenButton,
  PugPackSidebarPill,
  activatePugPackTemplate,
  assignPugRoster,
  buildPugBoardTimeline,
  computePugGraphLayout,
  countActiveDescendants,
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
  const activatedChat = await activatePugPackTemplate({
    api,
    conversationId: 'chat-42',
    projectScope: 'chat',
    template: chatTemplates[0]!,
    onPrefill: (prompt) => {
      prefilled = prompt;
    },
    reload: async () => {
      reloaded = true;
    },
  });
  assert.equal(activatedChat, true);
  assert.deepEqual(calls, [
    {
      path: '/api/conversations/chat-42/work/settings',
      body: { collaborationEnabled: true, childWorkspaceMode: 'snapshot' },
      method: 'PATCH',
    },
  ]);
  assert.equal(prefilled, chatTemplates[0]!.prompt);
  assert.equal(reloaded, true);

  // Project scope activates swarm via PATCH /api/conversations/:id, and stale conversation switches abort before prefill.
  calls.length = 0;
  prefilled = '';
  const activatedProject = await activatePugPackTemplate({
    api,
    conversationId: 'proj-chat-7',
    projectScope: 'project',
    template: projectTemplates[4]!,
    onPrefill: (prompt) => {
      prefilled = prompt;
    },
  });
  assert.equal(activatedProject, true);
  assert.deepEqual(calls, [{ path: '/api/conversations/proj-chat-7', body: { swarm: true }, method: 'PATCH' }]);
  assert.equal(prefilled, projectTemplates[4]!.prompt);

  prefilled = '';
  const stale = await activatePugPackTemplate({
    api,
    conversationId: 'chat-stale',
    projectScope: 'chat',
    template: chatTemplates[0]!,
    onPrefill: (prompt) => {
      prefilled = prompt;
    },
    isCurrent: () => false,
  });
  assert.equal(stale, false);
  assert.equal(prefilled, '', 'switching chats mid-PATCH never prefills into another chat');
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

  // Target parsing supports @all, @全体成员, zh-TW @全體成員, @member, bare @all, and detects unknown/ambiguous mentions.
  assert.deepEqual(parseBoardTarget('@all Please wrap up', members), { kind: 'all', body: 'Please wrap up' });
  assert.deepEqual(parseBoardTarget('@all', members), { kind: 'all', body: '' });
  assert.deepEqual(parseBoardTarget('@全体成员 汇总进度', members), { kind: 'all', body: '汇总进度' });
  assert.deepEqual(parseBoardTarget('@全體成員 匯總進度', members), { kind: 'all', body: '匯總進度' });
  assert.deepEqual(parseBoardTarget('@研究员 补上来源', members), {
    kind: 'member',
    memberId: 'res',
    body: '补上来源',
  });
  assert.deepEqual(parseBoardTarget('@Missing hello', members), { kind: 'unknown', token: 'Missing', body: 'hello' });

  const dupA = makeWorkflow('dup-a', {
    delegation: { parentId: 'root', requestId: 'da', role: 'worker', agent: { label: '研究员' } },
  });
  const dupMembers = swarmMembers([root, researcher, dupA], [], []);
  const ambiguous = parseBoardTarget('@研究员 check', dupMembers);
  assert.equal(ambiguous?.kind, 'ambiguous');
  if (ambiguous?.kind === 'ambiguous') {
    assert.equal(ambiguous.candidates.length, 2);
  }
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
  assert.match(externalHtml, /这个智能体已从 PugPort 移除，不能再给它留言/);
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
  assert.equal(calls[0]!.path, '/api/conversations/conv-pack/work/settings');
  assert.deepEqual(JSON.parse(JSON.stringify(calls[0]!.body)), {
    collaborationEnabled: true,
    childWorkspaceMode: 'snapshot',
  });
  assert.equal(prefilled, chatTemplate.prompt, 'prefills composer without auto-sending');
  assert.equal(returnedToChat, true);

  // Incognito ordinary chats are excluded from onboarding (server rejects collaboration settings on incognito chats).
  const incognitoTree = h.render('PugPackDashboard', {
    state: { projects: [chatProject], targets: [], runs: [], workflows: [] } as unknown as AppState,
    conversation: { ...freshChat, incognito: true },
    api,
    reload: async () => {},
    notify() {},
    onInspect() {},
  });
  assert.equal(incognitoTree, null);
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

test('two-root conversation scopes dashboard & @all strictly to the active root family and never wakes old packs', async () => {
  const oldRoot = makeWorkflow('old-root', { status: 'completed', createdAt: '2026-12-09T10:00:00.000Z' });
  const oldChild = makeWorkflow('old-child', {
    status: 'completed',
    createdAt: '2026-12-09T10:01:00.000Z',
    delegation: { parentId: 'old-root', requestId: 'o1', role: 'scout', agent: { label: '旧研究员' } },
  });
  const newRoot = makeWorkflow('new-root', { status: 'running', createdAt: '2026-12-09T12:00:00.000Z' });
  const newChild = makeWorkflow('new-child', {
    status: 'running',
    createdAt: '2026-12-09T12:01:00.000Z',
    delegation: { parentId: 'new-root', requestId: 'n1', role: 'worker', agent: { label: '新策划师' } },
  });
  const allMembers = swarmMembers([oldRoot, oldChild, newRoot, newChild], [], []);
  const activeFamily = currentSwarmFamily(allMembers);
  assert.deepEqual(
    activeFamily.map((member) => member.id),
    ['new-root', 'new-child'],
  );

  // Connected PugPackDashboard exposes and broadcasts strictly to the active family, and preserves separate board/member draft slots.
  const sentPaths: string[] = [];
  const api: Api = async <T>(path: string) => {
    if (path.endsWith('/swarm')) return { workflows: [oldRoot, oldChild, newRoot, newChild], messages: [] } as T;
    if (path.endsWith('/execution-record')) return { workflow: newRoot, runs: [], relatedRuns: [], messages: [] } as T;
    if (path.endsWith('/swarm-message')) {
      sentPaths.push(path);
      return { ok: true, delivery: 'delivered', workflowId: path.split('/')[3] } as T;
    }
    return { messages: [] } as T;
  };
  const h = uiHarness(await uiBundle('src/ui/pug-pack/PugPackDashboard.tsx'));
  const props = {
    state: { projects: [chatProject], targets: [], runs: [], workflows: [] } as unknown as AppState,
    conversation,
    api,
    reload: async () => {},
    notify() {},
    onInspect() {},
  };
  h.render('PugPackDashboard', props);
  await nextTurn();
  let view = h.render('PugPackDashboard', props);
  assert.deepEqual(
    Array.from(view.props.members, (member: { id: string }) => member.id),
    ['new-root', 'new-child'],
  );
  // Lifted boardTarget survives tab switches and board sends do not wipe an unrelated member draft slot.
  view.props.onBoardTargetChange('new-child');
  view.props.onMemberDraft('new-child', 'Same text');
  view.props.onBoardDraft('Same text');
  view.props.onTabChange('members');
  view.props.onTabChange('board');
  view = h.render('PugPackDashboard', props);
  assert.equal(view.props.boardTarget, 'new-child');
  await view.props.onSendBoardMember(view.props.members[1], 'Same text', 'Same text');
  view = h.render('PugPackDashboard', props);
  assert.equal(view.props.boardDraft, '');
  view.props.onSelectMember('new-child');
  view = h.render('PugPackDashboard', props);
  assert.equal(view.props.memberDraft, 'Same text', 'board send clears only the board draft slot');

  sentPaths.length = 0;
  await view.props.onSendAll('Update for current pack only', 'Update for current pack only');
  assert.deepEqual(sentPaths, ['/api/workflows/new-root/swarm-message', '/api/workflows/new-child/swarm-message']);

  // Turning collaborationEnabled off clears loaded members immediately so stale members cannot be acted on.
  const disabledView = h.render('PugPackDashboard', {
    ...props,
    conversation: { ...conversation, collaborationEnabled: false },
  });
  await nextTurn();
  const afterDisable = h.render('PugPackDashboard', {
    ...props,
    conversation: { ...conversation, collaborationEnabled: false },
  });
  assert.equal(disabledView.props.members.length, 0);
  assert.equal(afterDisable.props.members.length, 0);
  h.unmount();
});

test('eligibility rules, editable board textarea, stopped roots, waiting blocked, continuations, paging, graph offsets, and stop scope', async () => {
  // 1. Shared eligibility excludes stopped/cancelled members, external agents, and children of a stopped root.
  const stoppedRoot = makeWorkflow('s-root', { status: 'cancelled', stopped: true });
  const childOfStopped = makeWorkflow('s-child', {
    status: 'completed',
    delegation: { parentId: 's-root', requestId: 'sc1', role: 'worker', agent: { label: '助手' } },
  });
  const stoppedFamily = swarmMembers([stoppedRoot, childOfStopped], [], []);
  assert.equal(swarmMessageIneligibleReason(stoppedFamily[0]!, stoppedFamily), 'stopped');
  assert.equal(swarmMessageIneligibleReason(stoppedFamily[1]!, stoppedFamily), 'root-stopped');

  const fanCalls: string[] = [];
  const fanRes = await sendSwarmFanOut(
    async <T>(path: string) => {
      fanCalls.push(path);
      return { ok: true, delivery: 'delivered', workflowId: 'x' } as T;
    },
    stoppedFamily,
    'Hello',
  );
  assert.equal(fanCalls.length, 0);
  assert.equal(fanRes.skippedIneligible, 2);

  // 2. Waiting blocked (waitingOn) classifies as 'waiting', not failed milestone; continuations keep immutable joinedAt.
  const root = makeWorkflow('root', { createdAt: '2026-12-09T12:00:00.000Z' });
  const waitingBlocked = makeWorkflow('wb', {
    status: 'blocked',
    waitingOn: { kind: 'media-analysis', jobId: 'j1', done: 1, total: 3 },
    createdAt: '2026-12-09T12:01:00.000Z',
    delegation: { parentId: 'root', requestId: 'wb1', role: 'scout', agent: { label: '侦察员' } },
  });
  const firstRun = makeWorkflow('cont-1', {
    status: 'completed',
    createdAt: '2026-12-09T12:02:00.000Z',
    delegation: { parentId: 'root', requestId: 'c1', role: 'worker', agent: { label: '撰稿员' } },
  });
  const secondRun = makeWorkflow('cont-2', {
    parentWorkflowId: 'cont-1',
    status: 'running',
    createdAt: '2026-12-09T12:15:00.000Z',
    delegation: { parentId: 'root', requestId: 'c1', role: 'worker', agent: { label: '撰稿员' } },
  });
  const ext = makeWorkflow('ext', {
    createdAt: '2026-12-09T12:03:00.000Z',
    delegation: {
      parentId: 'root',
      requestId: 'e1',
      role: 'scout',
      agent: { label: 'Grok', externalAgentId: 'grok-bot' },
    },
  });
  const members = swarmMembers([root, waitingBlocked, firstRun, secondRun, ext], [], []);
  const wbMember = members.find((member) => member.id === 'wb')!;
  const contMember = members.find((member) => member.id === 'cont-1')!;
  assert.equal(memberState(wbMember), 'waiting');
  assert.equal(contMember.joinedAt, '2026-12-09T12:02:00.000Z', 'continuation preserves original join timestamp');

  const timeline = buildPugBoardTimeline(
    members,
    [
      {
        id: 'archived-msg',
        rootWorkflowId: 'root',
        source: 'human',
        toWorkflowId: 'gone-member',
        text: 'Old note',
        createdAt: '2026-12-09T12:04:00.000Z',
        status: 'delivered',
      },
    ],
    [],
  );
  assert.ok(
    !timeline.some((entry) => entry.kind === 'milestone' && entry.memberId === 'wb' && entry.event === 'failed'),
  );
  const contJoin = timeline.find(
    (entry) => entry.kind === 'milestone' && entry.memberId === 'cont-1' && entry.event === 'joined',
  );
  assert.equal(contJoin?.at, '2026-12-09T12:02:00.000Z');

  // 3. Board textarea stays editable when typing @External or @Unknown (only submit is disabled), and unavailable pills render as <span>.
  const roster = assignPugRoster(members);
  const extBoardHtml = renderToStaticMarkup(
    createElement(PugPackBoard, {
      members,
      roster,
      timeline,
      memberMessages: [],
      communications: [],
      loading: false,
      sending: false,
      draft: '@Grok hello',
      onDraft() {},
      onSelectMember() {},
      onSendMember: async () => true,
      onSendAll: async () => undefined,
    }),
  );
  assert.doesNotMatch(extBoardHtml, /<textarea[^>]*disabled/, 'typing @External never locks the board textarea');
  assert.match(extBoardHtml, /<button type="submit"[^>]*disabled=""/);
  assert.match(extBoardHtml, /<span class="pug-mention-pill unavailable"/);

  // @all disables submit when every member is external.
  const onlyExternalHtml = renderToStaticMarkup(
    createElement(PugPackBoard, {
      members: [members.find((member) => member.id === 'ext')!],
      roster,
      memberMessages: [],
      communications: [],
      loading: false,
      sending: false,
      target: 'all',
      draft: 'Hello everyone',
      onDraft() {},
      onSelectMember() {},
      onSendMember: async () => true,
      onSendAll: async () => undefined,
    }),
  );
  assert.match(onlyExternalHtml, /<button type="submit"[^>]*disabled=""/);
  assert.match(onlyExternalHtml, /没有可接收留言的成员/);

  // 4. Board pages long histories with a "加载更早记录" button.
  const manyMsgs: SwarmMessage[] = Array.from({ length: BOARD_PAGE_SIZE + 5 }, (_, idx) => ({
    id: `bm-${String(idx).padStart(3, '0')}`,
    rootWorkflowId: 'root',
    source: 'human',
    toWorkflowId: 'root',
    text: `Message ${idx}`,
    createdAt: `2026-12-09T12:05:${String(idx % 60).padStart(2, '0')}.${String(idx).padStart(3, '0')}Z`,
    status: 'delivered',
  }));
  const pagedHtml = renderToStaticMarkup(
    createElement(PugPackBoard, {
      members: [members[0]!],
      roster,
      memberMessages: manyMsgs,
      communications: [],
      loading: false,
      sending: false,
      draft: '',
      onDraft() {},
      onSelectMember() {},
      onSendMember: async () => true,
      onSendAll: async () => undefined,
    }),
  );
  assert.match(pagedHtml, /加载更早记录（还有 5 条）/);

  // 5. Graph offsets reciprocal message edges so a->b and b->a never collide, and stop button names active descendants.
  const layout = computePugGraphLayout(members, [
    { id: 'ab', from: 'root', to: 'wb', text: 'a', at: baseAt, runId: 'r' },
    { id: 'ba', from: 'wb', to: 'root', text: 'b', at: baseAt, runId: 'r' },
  ]);
  const ab = layout.edges.find((edge) => edge.kind === 'message' && edge.from === 'root' && edge.to === 'wb')!;
  const ba = layout.edges.find((edge) => edge.kind === 'message' && edge.from === 'wb' && edge.to === 'root')!;
  assert.notEqual(ab.mid.x, ba.mid.x, 'reciprocal message edge midpoints do not overlap');

  assert.equal(countActiveDescendants('root', members), 3);
  const stopBranchHtml = renderToStaticMarkup(
    createElement(PugPackDashboardView, {
      conversation,
      project: chatProject,
      runs: [],
      workflows: [root, waitingBlocked, firstRun, secondRun, ext],
      members,
      roster,
      communications: [],
      memberMessages: [],
      messages: [],
      loading: false,
      tab: 'members',
      onTabChange() {},
      selectedId: 'root',
      onSelectMember() {},
      sending: false,
      boardDraft: '',
      onBoardDraft() {},
      memberDraft: '',
      onMemberDraft() {},
      onSendMember: async () => true,
      onSendAll: async () => undefined,
      onInspect() {},
      onRefresh() {},
      onCancel() {},
    }),
  );
  assert.match(stopBranchHtml, /停止此成员及 3 位下级/);
});

test('partial @all failure preserves draft and retries only failed members; template activation matches server contract', async () => {
  const root = makeWorkflow('root');
  const a = makeWorkflow('a', {
    delegation: { parentId: 'root', requestId: 'a', role: 'scout', agent: { label: '研究员' } },
  });
  const b = makeWorkflow('b', {
    delegation: { parentId: 'root', requestId: 'b', role: 'worker', agent: { label: '分析师' } },
  });
  const members = swarmMembers([root, a, b], [], []);
  const roster = assignPugRoster(members);

  const sentSubsets: Array<string[] | undefined> = [];
  const h = uiHarness(await uiBundle('src/ui/pug-pack/PugPackBoard.tsx'));
  let draftValue = 'Sync check';
  let attempt = 0;
  const renderBoard = () =>
    h.render('PugPackBoard', {
      members,
      roster,
      memberMessages: [],
      communications: [],
      loading: false,
      sending: false,
      target: 'all',
      draft: draftValue,
      onDraft: (next: string) => {
        draftValue = next;
      },
      onSelectMember() {},
      onSendMember: async () => true,
      onSendAll: async (_text: string, _submitted: string, subset?: readonly { id: string }[]) => {
        attempt++;
        sentSubsets.push(subset?.map((item) => item.id));
        if (attempt === 1) {
          return {
            sent: 2,
            queued: 0,
            skippedExternal: 0,
            skippedIneligible: 0,
            failed: [{ memberId: 'b', role: '分析师', error: 'temporary timeout' }],
          };
        }
        draftValue = '';
        return { sent: 1, queued: 0, skippedExternal: 0, skippedIneligible: 0, failed: [] };
      },
    });

  let tree = renderBoard();
  const form = findNode(tree, (node) => node.type === 'form');
  assert.ok(form);
  form!.props.onSubmit({ preventDefault() {} });
  await nextTurn();
  assert.equal(draftValue, 'Sync check', 'partial failure preserves draft for targeted retry');

  tree = renderBoard();
  const retryBtn = findNode(tree, (node) => node.type === 'button' && node.props.children === '仅重试失败成员');
  assert.ok(retryBtn, 'renders targeted retry button for failed members');
  retryBtn!.props.onClick();
  await nextTurn();
  assert.deepEqual(sentSubsets, [undefined, ['b']], 'second send retries ONLY the failed member');
  assert.equal(draftValue, '');
  h.unmount();

  // Verify real ConversationActions.setSwarm rejects scope='chat' while ordinary-chat template uses /work/settings instead.
  const { ConversationActions } = await import('../src/server/conversation-actions.ts');
  const saved: Record<string, unknown> = {};
  const fakeWorkspace = {
    store: {
      get: (kind: string, id: string) =>
        kind === 'conversation'
          ? { ...conversation, id, collaborationEnabled: false, swarm: false }
          : kind === 'project'
            ? chatProject
            : undefined,
      save: (_kind: string, _id: string, _owner: string, value: unknown) => {
        saved.value = value;
      },
    },
    notifyConversationChanged() {},
  };
  const actions = new ConversationActions(fakeWorkspace as never);
  assert.throws(() => actions.setSwarm(conversation.id, true), /只有项目对话可以开启蜂群模式/);
  const routesHit: string[] = [];
  await activatePugPackTemplate({
    api: async <T>(path: string, body?: unknown) => {
      routesHit.push(path);
      if (path.endsWith(`/api/conversations/${conversation.id}`)) {
        actions.setSwarm(conversation.id, Boolean((body as { swarm?: boolean })?.swarm));
      }
      return {} as T;
    },
    conversationId: conversation.id,
    projectScope: chatProject.scope,
    template: getPugPackTemplates('chat')[0]!,
    onPrefill() {},
  });
  assert.deepEqual(routesHit, [`/api/conversations/${conversation.id}/work/settings`]);
});

test('unmount stops pending template/fan-out, leading-space mentions, Enter retries failed-only, waiting root priority, archived history, exact cancel scope, and folded graph deps', async () => {
  // 1. Unmount mid-template PATCH prevents prefill/onBackToChat; unmount mid-fanOutAll stops remaining sends.
  const dashCode = await uiBundle('src/ui/pug-pack/PugPackDashboard.tsx');
  let resolvePatch!: () => void;
  let prefilledAfterUnmount = false;
  let backedAfterUnmount = false;
  const hUnmount = uiHarness(dashCode);
  const freshChat: Conversation = { ...conversation, collaborationEnabled: undefined, swarm: false };
  const unmountTree = hUnmount.render('PugPackDashboard', {
    state: { projects: [chatProject], targets: [], runs: [], workflows: [] } as unknown as AppState,
    conversation: freshChat,
    api: async () =>
      new Promise<unknown>((resolve) => {
        resolvePatch = () => resolve({});
      }),
    reload: async () => {},
    notify() {},
    onInspect() {},
    onPrefillComposer: () => {
      prefilledAfterUnmount = true;
    },
    onBackToChat: () => {
      backedAfterUnmount = true;
    },
  });
  unmountTree.props.onPickTemplate(getPugPackTemplates('chat')[0]!);
  hUnmount.unmount();
  resolvePatch();
  await nextTurn();
  assert.equal(prefilledAfterUnmount, false, 'unmounted dashboard does not prefill after late PATCH');
  assert.equal(backedAfterUnmount, false, 'unmounted dashboard does not navigate back after late PATCH');

  // Unmount mid-fanOutAll stops posting to subsequent members.
  const r1 = makeWorkflow('r1');
  const w1 = makeWorkflow('w1', { delegation: { parentId: 'r1', requestId: '1', role: 'worker' } });
  let releaseFirstSend!: () => void;
  const fanPaths: string[] = [];
  const hFan = uiHarness(dashCode);
  const fanProps = {
    state: { projects: [chatProject], targets: [], runs: [], workflows: [] } as unknown as AppState,
    conversation,
    api: async <T>(path: string) => {
      if (path.endsWith('/swarm')) return { workflows: [r1, w1], messages: [] } as T;
      if (path.endsWith('/execution-record')) return { workflow: r1, runs: [], relatedRuns: [], messages: [] } as T;
      if (path.endsWith('/swarm-message')) {
        fanPaths.push(path);
        return new Promise<T>((resolve) => {
          releaseFirstSend = () => resolve({ ok: true, delivery: 'delivered', workflowId: 'r1' } as T);
        });
      }
      return { messages: [] } as T;
    },
    reload: async () => {},
    notify() {},
    onInspect() {},
  };
  hFan.render('PugPackDashboard', fanProps);
  await nextTurn();
  const fanView = hFan.render('PugPackDashboard', fanProps);
  const pendingFan = fanView.props.onSendAll('Broadcast', 'Broadcast');
  await nextTurn();
  hFan.unmount();
  releaseFirstSend();
  const fanOutcome = await pendingFan;
  assert.equal(fanOutcome, undefined);
  assert.deepEqual(fanPaths, ['/api/workflows/r1/swarm-message'], 'unmount halts remaining sequential fan-out sends');

  // 2. Leading whitespace before @Unknown still parses as unknown (never falls back to Lead); pressing Enter after partial failure retries only failed members.
  const members2 = swarmMembers([r1, w1], [], []);
  assert.deepEqual(parseBoardTarget('  @Unknown hi', members2), { kind: 'unknown', token: 'Unknown', body: 'hi' });
  assert.deepEqual(parseBoardTarget('  @all hi', members2), { kind: 'all', body: 'hi' });

  const enterSubsets: Array<string[] | undefined> = [];
  const hBoard = uiHarness(await uiBundle('src/ui/pug-pack/PugPackBoard.tsx'));
  let boardAttempt = 0;
  let boardDraft = 'Retry via Enter';
  const renderEnterBoard = () =>
    hBoard.render('PugPackBoard', {
      members: members2,
      roster: assignPugRoster(members2),
      memberMessages: [],
      communications: [],
      loading: false,
      sending: false,
      target: 'all',
      draft: boardDraft,
      onDraft: (next: string) => {
        boardDraft = next;
      },
      onSelectMember() {},
      onSendMember: async () => true,
      onSendAll: async (_t: string, _s: string, subset?: readonly { id: string }[]) => {
        boardAttempt++;
        enterSubsets.push(subset?.map((m) => m.id));
        if (boardAttempt === 1) {
          return {
            sent: 1,
            queued: 0,
            skippedExternal: 0,
            skippedIneligible: 0,
            failed: [{ memberId: 'w1', role: '实现', error: 'busy' }],
          };
        }
        boardDraft = '';
        return { sent: 1, queued: 0, skippedExternal: 0, skippedIneligible: 0, failed: [] };
      },
    });
  let boardTree = renderEnterBoard();
  findNode(boardTree, (node) => node.type === 'form')!.props.onSubmit({ preventDefault() {} });
  await nextTurn();
  boardTree = renderEnterBoard();
  // Pressing Enter submits the form again — must retry ONLY 'w1', NOT resend to everyone.
  findNode(boardTree, (node) => node.type === 'form')!.props.onSubmit({ preventDefault() {} });
  await nextTurn();
  assert.deepEqual(enterSubsets, [undefined, ['w1']]);
  hBoard.unmount();

  // 3. blocked && waitingOn root sorts ahead of a newer completed root.
  const waitingRoot = makeWorkflow('wait-root', {
    status: 'blocked',
    waitingOn: { kind: 'media-analysis', jobId: 'j1', done: 1, total: 2 },
    createdAt: '2026-12-09T10:00:00.000Z',
  });
  const newerDoneRoot = makeWorkflow('done-root', { status: 'completed', createdAt: '2026-12-09T12:00:00.000Z' });
  const orderedRoots = swarmMembers([newerDoneRoot, waitingRoot], [], []);
  assert.equal(orderedRoots[0]!.id, 'wait-root');
  assert.deepEqual(
    currentSwarmFamily(orderedRoots).map((m) => m.id),
    ['wait-root'],
  );

  // 4. Archived family members keep historical Board messages visible with resolved role labels (non-clickable pill).
  const archivedChild = makeWorkflow('arch', {
    archivedAt: '2026-12-09T12:10:00.000Z',
    delegation: { parentId: 'r1', requestId: 'a1', role: 'scout', agent: { label: '已归档研究员' } },
  });
  const fullFamily = swarmMembers([r1, archivedChild], [], []);
  const visibleMembers = fullFamily.filter((m) => !m.workflow.archivedAt);
  const archTimeline = buildPugBoardTimeline(
    visibleMembers,
    [
      {
        id: 'arch-msg',
        rootWorkflowId: 'r1',
        source: 'human',
        toWorkflowId: 'arch',
        text: 'Historical question',
        createdAt: '2026-12-09T12:05:00.000Z',
        status: 'delivered',
      },
    ],
    [],
    fullFamily,
  );
  const archEntry = archTimeline.find((e) => e.kind === 'message' && e.id === 'arch-msg');
  assert.equal(archEntry?.kind, 'message');
  if (archEntry?.kind === 'message') assert.equal(archEntry.toLabel, '已归档研究员');

  // 5. countActiveDescendants uses exact workflow.id parent linkage, and Graph announces folded dependencies.
  const oldRootRun = makeWorkflow('root-v1', { status: 'completed', createdAt: '2026-12-09T12:00:00.000Z' });
  const newRootRun = makeWorkflow('root-v2', {
    parentWorkflowId: 'root-v1',
    status: 'running',
    createdAt: '2026-12-09T12:05:00.000Z',
  });
  const childOfOldRun = makeWorkflow('child-old', {
    status: 'running',
    delegation: { parentId: 'root-v1', requestId: 'co', role: 'worker' },
  });
  const childOfCurrentRun = makeWorkflow('child-new', {
    status: 'running',
    delegation: { parentId: 'root-v2', requestId: 'cn', role: 'worker' },
  });
  const contFamily = swarmMembers([oldRootRun, newRootRun, childOfOldRun, childOfCurrentRun], [], []);
  assert.equal(countActiveDescendants('root-v1', contFamily), 1, 'only counts active children of current workflow.id');

  // Folded dependency (>8 siblings so c9 is collapsed into +2) is still announced on c0's graph node aria-label.
  const foldRoot = makeWorkflow('f-root');
  const foldKids = Array.from({ length: 10 }, (_, idx) =>
    makeWorkflow(`fk-${idx}`, {
      createdAt: `2026-12-09T12:00:${String(idx).padStart(2, '0')}.000Z`,
      delegation: {
        parentId: 'f-root',
        requestId: `fk-${idx}`,
        role: 'worker',
        agent: { label: `成员${idx}` },
        ...(idx === 0 ? { dependsOn: ['fk-9'] } : {}),
      },
    }),
  );
  const foldMembers = swarmMembers([foldRoot, ...foldKids], [], []);
  const foldGraphHtml = renderToStaticMarkup(
    createElement(PugPackDashboardView, {
      conversation,
      project: chatProject,
      runs: [],
      workflows: [foldRoot, ...foldKids],
      members: foldMembers,
      roster: assignPugRoster(foldMembers),
      communications: [],
      memberMessages: [],
      messages: [],
      loading: false,
      tab: 'graph',
      onTabChange() {},
      onSelectMember() {},
      sending: false,
      boardDraft: '',
      onBoardDraft() {},
      memberDraft: '',
      onMemberDraft() {},
      onSendMember: async () => true,
      onSendAll: async () => undefined,
      onInspect() {},
      onRefresh() {},
    }),
  );
  assert.match(foldGraphHtml, /依赖 成员9/, 'announces folded prerequisite dependency in node aria-label');
});
