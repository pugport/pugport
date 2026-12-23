import { buildSpendOverview } from '../src/server/spend-ledger.ts';
import { spendFixture } from './helpers/spend-fixture.ts';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findNode, nextTurn, openSettingsPage, uiBundle, uiHarness, type UiNode } from './helpers/ui-harness.ts';

const studioBundle = uiBundle('src/ui/Studio.tsx', true);
const usageBundle = uiBundle('src/ui/UsagePage.tsx');
const settingsBundle = uiBundle('src/ui/AppSettings.tsx');
const appBundle = uiBundle('src/ui/App.tsx');

function text(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(text).join('');
  return node && typeof node === 'object' ? text((node as UiNode).props?.children) : '';
}
const button = (tree: unknown, label: string) =>
  findNode(tree, (node) => node.type === 'button' && text(node) === label)!;
const stamp = '2026-10-04T12:00:00Z';
const state = {
  projects: [{ id: 'p', name: 'Project', path: 'C:/Fixture' }],
  conversations: [],
  workflows: [],
  runs: [{ id: 'run-a', status: 'completed', prompt: 'Fixture run', route: { model: 'fixture' }, startedAt: stamp }],
  runtimes: [],
  targets: [],
  app: { version: 'test' },
  settings: { maxQuotaAgeSeconds: 120 },
  approvals: [],
};

test('usage navigation has one tab level and restores the old consumption selection', async () => {
  for (const selection of ['["usage","compact","","","all","task"]', 'invalid']) {
    const saved = new Map([
      ['pugport-ui-page', 'resources'],
      ['pugport-usage-selection', selection],
    ]);
    const h = uiHarness(await studioBundle, {
      __backend: { state, api: async () => ({}), reload: async () => {}, connection: 'connected' },
      sessionStorage: {
        getItem: (key: string) => saved.get(key),
        setItem: (key: string, value: string) => saved.set(key, value),
      },
    });
    const render = () => h.render('default');
    const usage = () => findNode(render(), (node) => node.type?.name === 'UsagePage');
    assert.equal(usage()!.props.view, selection === 'invalid' ? 'quota' : 'usage');
    for (const [label, view] of [
      ['额度', 'quota'],
      ['消耗', 'usage'],
    ]) {
      button(render(), label).props.onClick();
      assert.equal(usage()!.props.view, view);
    }
    button(render(), '连接').props.onClick();
    assert.equal(usage(), undefined);
    openSettingsPage(render, '任务列表');
    button(render(), '执行记录').props.onClick();
    assert.equal(button(render(), '返回对话'), undefined);
    h.unmount();
  }
});

test('opening a scheduled run keeps its archived conversation available to the workspace', async () => {
  const archived = { id: 'archived', projectId: 'p', title: 'Archived', archivedAt: stamp };
  const h = uiHarness(await studioBundle, {
    __backend: { state, api: async () => ({}), reload: async () => {}, connection: 'connected' },
  });
  const render = () => h.render('default');
  openSettingsPage(render, '任务列表');
  await findNode(render(), (node) => node.type?.name === 'ScheduledTasks')!.props.onConversation(archived);
  const split = findNode(render(), (node) => node.type?.name === 'SplitView')!;
  const pane = split.props.children('archived', 0);
  assert.equal(pane.props.conversation?.id, 'archived');
  h.unmount();
});

test('history inspection clears an old search and its empty pane asks for a record selection', async () => {
  const backend = { state, api: async () => ({}), reload: async () => {}, connection: 'connected' };
  const harness = uiHarness(await studioBundle, { __backend: backend });
  const render = () => harness.render('default');
  let tree = render();
  // Run records sit under 任务, one tab over from the queue.
  openSettingsPage(render, '任务列表');
  tree = harness.render('default');
  button(tree, '执行记录').props.onClick();
  tree = harness.render('default');
  assert.equal(findNode(tree, (node) => node.type?.name === 'EmptyState')?.props.title, '选择一条执行记录');
  const search = () => findNode(tree, (node) => node.props['aria-label'] === '搜索执行记录')!;
  search().props.onChange({ target: { value: 'does-not-match' } });
  tree = harness.render('default');
  assert.match(text(tree), /暂无匹配记录/);
  openSettingsPage(render, '用量与连接');
  tree = harness.render('default');
  button(tree, '额度').props.onClick();
  tree = harness.render('default');
  findNode(tree, (node) => node.type?.name === 'UsagePage')!.props.onInspect('run-a');
  tree = harness.render('default');
  assert.equal(search().props.value, '');
  assert.equal(findNode(tree, (node) => node.type?.name === 'RunOutput')?.props.run.id, 'run-a');
  const selectedRow = findNode(tree, (node) => node.props.className === 'run-record-item selected')!;
  assert.ok(selectedRow);
  assert.equal(selectedRow.props.children.length, 3, 'one row contains the user text, status and time');
  assert.equal(selectedRow.props.children[0].type, 'span');
  assert.equal(selectedRow.props.children[1].type.name, 'StatusPill');
  assert.equal(selectedRow.props.children[2].type, 'time');
  assert.equal(
    findNode(selectedRow, (node) => node.type === 'code'),
    undefined,
  );
  const list = findNode(tree, (node) => node.props['aria-label'] === '执行记录列表')!;
  assert.equal(
    findNode(list, (node) => node.props['aria-label'] === '搜索执行记录'),
    undefined,
    'search stays outside the horizontal record strip on narrow windows',
  );
  harness.unmount();
});

test('category navigation resets content and settings restores the selected category', async () => {
  const h = uiHarness(await studioBundle, {
    __backend: { state, api: async () => ({}), reload: async () => {}, connection: 'connected' },
  });
  const scroll = { scrollTop: 1400 };
  findNode(h.render('default'), (node) => node.props.id === 'main-content')!.props.ref.current = scroll;
  button(h.render('default'), '设置').props.onClick();
  let tree = h.render('default');
  assert.equal(scroll.scrollTop, 0);
  const shell = () => findNode(tree, (node) => node.type?.name === 'SettingsShell')!;
  shell().props.onCategory('advanced');
  tree = h.render('default');
  assert.equal(shell().props.category, 'advanced');
  assert.equal(findNode(tree, (node) => node.type?.name === 'SettingsPage')!.props.category, 'advanced');
  openSettingsPage(() => h.render('default'), '用量与连接');
  tree = h.render('default');
  assert.equal(shell(), undefined);
  button(tree, '设置').props.onClick();
  tree = h.render('default');
  assert.equal(shell().props.category, 'advanced');
  h.unmount();
});

const editableSettings = {
  ...state.settings,
  designProvider: 'claude',
  architectureProvider: 'codex',
  routineProvider: 'codex',
  notifyOnFinish: 'background',
  defaultProjectPath: 'C:/Fixture',
  reservePercent: 10,
  refreshSeconds: 60,
  preferCli: true,
  unknownQuotaPolicy: 'manual-only',
  maxConcurrentRuns: 1,
};

test('personal settings keep one personal-instructions editor: the curated memory group, not a legacy textarea', async () => {
  const writes: any[] = [];
  const props = {
    category: 'personal',
    state: { ...state, settings: { ...editableSettings, globalInstructions: 'Legacy text' } },
    api: async (...args: any[]) => {
      writes.push(args);
    },
    reload: async () => {},
    notify() {},
  };
  const h = uiHarness(await appBundle);
  const tree = h.render('SettingsPage', props);
  // The old field wrote Settings.globalInstructions while USER.md's owner block went unread: two sources of truth.
  assert.equal(
    findNode(tree, (node) => node.props.id === 'global-instructions'),
    undefined,
  );
  assert.equal(
    findNode(tree, (node) => node.props.id === 'settings-personal-instructions'),
    undefined,
  );
  h.unmount();
  await nextTurn();
  assert.equal(
    writes.some((call) => call[0] === '/api/settings' && 'globalInstructions' in (call[1] ?? {})),
    false,
  );
});

for (const failureAt of ['write', 'reload']) {
  test(`immediate settings ${failureAt} failure reports whether the value was saved`, async () => {
    const notices: any[] = [];
    const props = {
      state: { ...state, settings: { ...editableSettings } },
      api: async () => {
        if (failureAt === 'write') throw Error('write unavailable');
      },
      reload: async () => {
        throw Error('refresh unavailable');
      },
      notify: (notice: any) => notices.push(notice),
    };
    const h = uiHarness(await appBundle, { Error });
    const field = () =>
      findNode(
        h.render('SettingsPage', props),
        (node) => node.type?.name === 'SegmentedControl' && node.props.ariaLabel === '任务完成通知',
      )!;
    assert.equal(field().props.value, 'background');
    field().props.onChange('always');
    await nextTurn();
    assert.equal(field().props.value, failureAt === 'write' ? 'background' : 'always');
    assert.equal(notices.at(-1).tone, 'error');
    assert.match(
      notices.at(-1).message,
      failureAt === 'write' ? /write unavailable/ : /设置已保存，但刷新失败.*refresh unavailable/,
    );
    assert.equal(button(h.render('SettingsPage', props), '保存设置'), undefined);
    h.unmount();
  });
}

test('usage spend clears old-scope rows, retries failures, and ignores obsolete responses', async () => {
  const requests: Array<{ path: string; resolve: (value: unknown) => void; reject: (error: Error) => void }> = [];
  const response = (taskId: string) => {
    const data = buildSpendOverview(spendFixture());
    data.insights.tasks[0]!.taskId = taskId;
    return data;
  };
  const props = {
    state,
    onInspect() {},
    api: async (path: string) => new Promise((resolve, reject) => requests.push({ path, resolve, reject })),
  };
  const harness = uiHarness(await uiBundle('src/ui/UsageSpend.tsx'), {
    requestAnimationFrame: (callback: () => void) => callback(),
  });
  let tree = harness.render('UsageSpend', props);
  await nextTurn();
  assert.equal(requests[0]!.path, '/api/usage/spend?range=7d&kind=all&billing=all');
  requests[0]!.resolve(response('old-project'));
  await nextTurn();
  tree = harness.render('UsageSpend', props);
  const taskTable = () => findNode(tree, (node) => node.type?.name === 'SpendLedger');
  assert.equal(taskTable()!.props.data.insights.tasks[0].taskId, 'old-project');
  const filter = (value: string) => {
    findNode(tree, (node) => node.props['aria-label'] === '用量项目范围')!.props.onChange({ target: { value } });
    tree = harness.render('UsageSpend', props);
  };
  filter('C:/Second');
  await nextTurn();
  tree = harness.render('UsageSpend', props);
  assert.equal(taskTable(), undefined, 'old rows must not appear under the new scope while loading');
  assert.equal(new URL(requests[1]!.path, 'http://fixture.test').searchParams.get('project'), 'C:/Second');
  requests[1]!.reject(Error('insights unavailable'));
  await nextTurn();
  tree = harness.render('UsageSpend', props);
  assert.match(text(findNode(tree, (node) => node.props.role === 'alert')), /insights unavailable/);
  assert.equal(taskTable(), undefined);
  button(tree, '重试').props.onClick();
  tree = harness.render('UsageSpend', props);
  requests[2]!.resolve(response('second-project'));
  await nextTurn();
  tree = harness.render('UsageSpend', props);
  assert.equal(taskTable()!.props.data.insights.tasks[0].taskId, 'second-project');
  filter('C:/Third');
  filter('C:/Fourth');
  requests[4]!.resolve(response('fourth-project'));
  requests[3]!.resolve(response('obsolete-third-project'));
  await nextTurn();
  tree = harness.render('UsageSpend', props);
  assert.equal(taskTable()!.props.data.insights.tasks[0].taskId, 'fourth-project');
  taskTable()!.props.onDay('synthetic-account', '2026-11-03');
  tree = harness.render('UsageSpend', props);
  assert.equal(taskTable(), undefined, 'opening another account day also clears the old overview');
  assert.equal(new URL(requests[5]!.path, 'http://fixture.test').searchParams.get('account'), 'synthetic-account');
  harness.unmount();
});

for (const component of ['SettingsFolder']) {
  test(`${component} exposes a retry after status failure and never offers installation before status is known`, async () => {
    const requests: Array<{ resolve: (value: unknown) => void; reject: (error: Error) => void }> = [];
    const props = {
      kind: 'data',
      notify() {},
      api: async (path: string) =>
        path === '/api/app-info'
          ? new Promise((resolve, reject) => requests.push({ resolve, reject }))
          : { polish: null },
    };
    const harness = uiHarness(await settingsBundle, { Error });
    let tree = harness.render(component, props);
    const status = () => {
      const node = findNode(tree, (item) => item.type?.name === 'AppInfoStatus')!;
      return node.type(node.props);
    };
    assert.match(text(status()), /正在读取本机状态/);
    assert.equal(button(tree, '安装'), undefined);
    requests[0]!.reject(Error('local service unavailable'));
    await nextTurn();
    tree = harness.render(component, props);
    assert.match(text(status()), /状态读取失败.*local service unavailable/);
    assert.equal(button(tree, '安装'), undefined);
    button(status(), '重试').props.onClick();
    tree = harness.render(component, props);
    assert.match(text(status()), /正在读取本机状态/);
    requests[1]!.resolve({
      paths: { dataDir: 'C:/Fixture/data', memoryDir: 'C:/Fixture/memory' },
      tools: {
        ripgrep: true,
        markitdown: false,
        everything: 'ready',
        voice: true,
        images: { model: true, analyzed: 0 },
        memory: { model: true, passages: 0 },
      },
    });
    await nextTurn();
    tree = harness.render(component, props);
    assert.equal(status(), null);
    // The folder path is the row's description, beside its open button.
    const row = findNode(tree, (node) => node.type?.name === 'SettingsRow')!;
    assert.equal(row.props.title, '数据目录');
    const path = findNode(row.props.description, (node) => node.type === 'code')!;
    assert.equal(text(path), 'C:/Fixture/data');
    assert.equal(path.props.title, 'C:/Fixture/data');
    assert.equal(text(findNode(row.props.control, (node) => node.type === 'button')), '打开');
    harness.unmount();
  });
}

/** Opens the sidebar 对话 ⋯ menu the way its button does and returns the menu's items. */
function openChatMenu(render: () => UiNode) {
  findNode(render(), (node) => node.type?.name === 'ChatFolders')!.props.onHeadingMenu({
    defaultPrevented: false,
    preventDefault() {},
    type: 'click',
    detail: 0,
    clientX: 0,
    clientY: 0,
    currentTarget: { getBoundingClientRect: () => ({ left: 0, bottom: 0 }) },
  });
  return findNode(render(), (node) => node.type?.name === 'ContextMenu')!.props.items;
}
const menuItem = (items: any[], label: string) => items.find((item) => item !== 'separator' && item.label === label);

test('three sidebar places, a two-item footer, chat-menu archives, and scheduled-first shared task tabs', async () => {
  const active = { ...state, runs: [{ ...state.runs[0], status: 'running' }] };
  const h = uiHarness(await studioBundle, {
    __backend: { state: active, api: async () => ({}), reload: async () => {}, connection: 'connected' },
  });
  const render = () => h.render('default');
  const labels = (className: string) => {
    const area = findNode(render(), (node) => node.props.className === className)!;
    const found: string[] = [];
    findNode(area, (node) => {
      if (node.type === 'button') found.push(text(findNode(node, (child) => child.type === 'span')));
      return false;
    });
    return found;
  };
  const footer = () => findNode(render(), (node) => node.props.className === 'sidebar-tools')!;
  assert.deepEqual(labels('sidebar-places'), ['新任务', '狗群', 'Mod']);
  assert.deepEqual(labels('sidebar-tools'), ['搜索和命令', '设置']);
  button(footer(), '设置').props.onClick();
  const settingsPages = findNode(render(), (node) => node.type?.name === 'SettingsShell')!.props.pages;
  assert.equal(
    JSON.stringify(settingsPages.map((page: { label: string }) => page.label)),
    JSON.stringify(['用量与连接', '任务列表']),
  );
  openSettingsPage(render, '任务列表');
  assert.ok(findNode(render(), (node) => node.type?.name === 'ScheduledTasks'));
  const tabs = () => findNode(render(), (node) => node.props.className === 'page-tabs')!;
  assert.equal(text(tabs()), '定时任务任务队列1执行记录');
  for (const label of ['任务队列1', '执行记录', '定时任务']) {
    button(tabs(), label).props.onClick();
    assert.equal(text(tabs()), '定时任务任务队列1执行记录');
  }
  button(footer(), '设置').props.onClick();
  assert.equal(
    findNode(render(), (node) => node.props.id === 'settings-conversations'),
    undefined,
    'archives left Settings',
  );
  // Archived, Recently deleted and Removed projects live in the sidebar 对话 ⋯ menu.
  const items = openChatMenu(render);
  assert.equal(
    JSON.stringify(items.filter((item: any) => item !== 'separator').map((item: any) => item.label)),
    JSON.stringify(['全部标为已读', '已归档', '最近删除', '已移除的项目']),
  );
  assert.equal(
    findNode(render(), (node) => node.type?.name === 'RemovedProjectsSheet'),
    undefined,
  );
  menuItem(items, '已移除的项目').onSelect();
  assert.equal(
    findNode(render(), (node) => node.type?.name === 'RemovedProjectsSheet')?.type?.name,
    'RemovedProjectsSheet',
  );
  findNode(render(), (node) => node.type?.name === 'RemovedProjectsSheet')!.props.onClose();
  assert.equal(
    findNode(render(), (node) => node.type?.name === 'RemovedProjectsSheet'),
    undefined,
  );
  for (const [label, kind] of [
    ['已归档', 'archived'],
    ['最近删除', 'deleted'],
  ]) {
    menuItem(openChatMenu(render), label).onSelect();
    const panel = findNode(render(), (node) => node.type?.name === 'ConversationArchive')!;
    assert.equal(panel.props.kind, kind);
    panel.props.onClose();
  }
  h.unmount();
});

test('connector callback stays stable across Studio renders and opens Connections', async () => {
  const h = uiHarness(await studioBundle, {
    __backend: { state, api: async () => ({}), reload: async () => {}, connection: 'connected' },
  });
  const workspace = () =>
    findNode(h.render('default'), (node) => node.type?.name === 'SplitView')!.props.children('', 0);
  const callback = workspace().props.onManageConnectors;
  assert.equal(workspace().props.onManageConnectors, callback);
  callback();
  const tree = h.render('default');
  assert.equal(button(tree, 'Mod').props['aria-current'], 'page');
  assert.equal(findNode(tree, (node) => node.type?.name === 'ExtensionsHome')!.props.tab, 'connections');
  h.unmount();
});

test('the chat menu counts history, keeps purge retries and preserves full removed project state', async () => {
  const removedProjects = [
    { id: 'hidden', name: 'Hidden', path: 'C:/Synthetic/hidden', removedAt: '2026-10-26T00:00:00Z' },
    { id: 'retry', name: 'Retry', path: 'C:/Synthetic/retry', removedAt: '2026-10-26T00:00:00Z', purgePending: true },
    { id: 'new', name: 'New', path: 'C:/Synthetic/new', removedAt: '2026-10-27T01:00:00Z' },
  ];
  let fail = false;
  const backend = {
    state: {
      ...state,
      removedProjects,
      settings: { ...state.settings, removedProjectsClearedAt: '2026-10-27T00:00:00Z' },
    },
    api: async (path: string) => {
      if (path === '/api/conversation-history') {
        if (fail) throw Error('Synthetic offline');
        return { archived: 7, deleted: 3 };
      }
      return {};
    },
    reload: async () => {},
    connection: 'connected',
  };
  const h = uiHarness(await studioBundle, { __backend: backend });
  const render = () => h.render('default');
  const items = () => findNode(render(), (node) => node.type?.name === 'ContextMenu')!.props.items;
  const counts = () => ['已归档', '最近删除', '已移除的项目'].map((label) => menuItem(items(), label).count);
  try {
    openChatMenu(render);
    render();
    await nextTurn();
    assert.deepEqual(counts(), ['7', '3', '2']);
    assert.equal(items().filter((item: any) => item !== 'separator').length, 4);
    menuItem(items(), '已移除的项目').onSelect();
    const sheet = findNode(render(), (node) => node.type?.name === 'RemovedProjectsSheet')!;
    assert.equal(
      JSON.stringify(sheet.props.projects.map((project: any) => project.id)),
      JSON.stringify(['retry', 'new']),
    );
    assert.equal(
      backend.state.removedProjects,
      removedProjects,
      'The menu count filtering never replaces the full state list',
    );
    assert.equal(backend.state.removedProjects.length, 3);
    sheet.props.onClose();

    // An offline count read leaves the counts out instead of showing stale numbers; removed projects stay local.
    fail = true;
    openChatMenu(render);
    render();
    await nextTurn();
    assert.deepEqual(counts(), [undefined, undefined, '2']);
    menuItem(items(), '已归档').onSelect();
    fail = false;
    findNode(render(), (node) => node.type?.name === 'ConversationArchive')!.props.onChanged();
    render();
    await nextTurn();
    assert.deepEqual(counts(), ['7', '3', '2']);
    findNode(render(), (node) => node.type?.name === 'ConversationArchive')!.props.onClose();
  } finally {
    h.unmount();
  }
});
