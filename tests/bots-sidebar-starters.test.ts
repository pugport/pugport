import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { builtinBotTemplates, type BotTemplate, type BotView } from '../src/shared/bots.ts';
import type { AppState, Conversation, Project } from '../src/shared/types.ts';
import { ConversationWorkspace } from '../src/ui/Workspace.tsx';
import { prefillDraft } from '../src/ui/WorkspaceWelcome.tsx';
import { findNode, text, uiBundle, uiHarness, type UiNode } from './helpers/ui-harness.ts';

const sidebar = uiBundle('src/ui/bots/BotsSidebarSection.tsx');
const welcome = uiBundle('src/ui/WorkspaceWelcome.tsx');
const dialog = uiBundle('src/ui/bots/BotCreateDialog.tsx');

function findAll(tree: unknown, check: (node: UiNode) => boolean, found: UiNode[] = []): UiNode[] {
  if (Array.isArray(tree)) for (const child of tree) findAll(child, check, found);
  else if (tree && typeof tree === 'object') {
    const node = tree as UiNode;
    if (check(node)) found.push(node);
    findAll(node.props?.children, check, found);
  }
  return found;
}
const byClass = (name: string) => (node: UiNode) =>
  typeof node.props?.className === 'string' && node.props.className.split(' ').includes(name);
const fnNamed = (name: string) => (node: UiNode) => typeof node.type === 'function' && node.type.name === name;

const stamp = '2026-12-10T08:00:00Z';
const bot = (id: string, status: BotView['status'], templateId: string, avatar?: string): BotView =>
  ({
    id,
    name: id,
    templateId,
    avatar,
    enabled: status !== 'paused',
    presetId: 'standard',
    delivery: { kind: 'conversation' },
    trigger: 'schedule',
    permissionMode: 'read-only',
    requireConfirmation: false,
    status,
    running: status === 'working',
    recentRuns: [],
    createdAt: stamp,
    updatedAt: stamp,
  }) as unknown as BotView;

test('an empty Bots section offers four starter Pugs that open the create dialog on their template', async () => {
  const h = uiHarness(await sidebar);
  const created: unknown[] = [];
  const tree = h.render('BotsSidebarSection', {
    bots: [],
    templates: builtinBotTemplates,
    onSelect() {},
    onCreate: (templateId?: string) => created.push(templateId),
  });
  const starters = findAll(tree, byClass('bot-starter'));
  assert.deepEqual(
    starters.map((node) => node.props['data-template']),
    ['morning-brief', 'file-organizer', 'study-coach', 'weekly-digest'],
  );
  for (const starter of starters) assert.ok(findNode(starter, fnNamed('BotPugAvatar')), 'starter shows its pixel Pug');
  starters[2]!.props.onClick();
  const all = findNode(tree, byClass('bots-empty'))!;
  assert.equal(text(all), `全部 ${builtinBotTemplates.length} 个模板`);
  all.props.onClick();
  findNode(tree, byClass('bots-add'))!.props.onClick();
  assert.deepEqual(created, ['study-coach', undefined, undefined]);
});

test('every Bot row shows its pixel Pug with a status badge, and the section can collapse', async () => {
  const h = uiHarness(await sidebar);
  const props = {
    bots: [
      bot('a', 'working', 'morning-brief'),
      bot('b', 'needs-you', 'file-organizer', 'helper'),
      bot('c', 'idle', 'weekly-digest'),
      bot('d', 'paused', 'study-coach'),
    ],
    onSelect() {},
    onCreate() {},
  };
  let tree = h.render('BotsSidebarSection', props);
  const avatars = findAll(tree, byClass('bot-row-avatar'));
  assert.equal(avatars.length, 4);
  for (const avatar of avatars) {
    assert.ok(findNode(avatar, fnNamed('BotPugAvatar')));
    assert.ok(findNode(avatar, fnNamed('BotStatusDot')));
  }
  assert.deepEqual(
    avatars.map((avatar) => findNode(avatar, fnNamed('BotStatusDot'))!.props.status),
    ['working', 'needs-you', 'idle', 'paused'],
  );
  assert.equal(findAll(tree, byClass('bot-starter')).length, 0);
  const toggle = findNode(tree, byClass('bots-section-toggle'))!;
  assert.equal(toggle.props['aria-expanded'], true);
  toggle.props.onClick();
  tree = h.render('BotsSidebarSection', props);
  assert.equal(findNode(tree, byClass('bots-section-toggle'))!.props['aria-expanded'], false);
  assert.equal(findNode(tree, byClass('bots-section-body'))!.props.hidden, true);
});

test('new-chat starters prefill the composer and hide entries the conversation cannot use', async () => {
  const h = uiHarness(await welcome);
  const calls: string[] = [];
  let tree = h.render('WorkspaceWelcome', {
    onPrefill: (text: string) => calls.push(`prefill:${text}`),
    onOpenPack: () => calls.push('pack'),
    onCreateBot: () => calls.push('bot'),
  });
  const cards = findAll(tree, byClass('workspace-quick-start'));
  assert.deepEqual(
    cards.map((card) => card.props['data-quick-start']),
    ['research', 'organize', 'pack', 'bot'],
  );
  for (const card of cards) card.props.onClick();
  assert.deepEqual(calls, ['prefill:帮我调研一下：', 'prefill:帮我整理这个文件夹：', 'pack', 'bot']);
  tree = h.render('WorkspaceWelcome', { onPrefill() {} });
  assert.deepEqual(
    findAll(tree, byClass('workspace-quick-start')).map((card) => card.props['data-quick-start']),
    ['research', 'organize'],
  );
});

test('a sidebar starter preselects only a known, active template', async () => {
  const { starterTemplate } = uiHarness(await dialog).exports;
  const brief = starterTemplate(builtinBotTemplates, 'morning-brief');
  assert.equal(brief?.id, 'morning-brief');
  // Reopening without a starter resets to no selection.
  assert.equal(starterTemplate(builtinBotTemplates, undefined), undefined);
  assert.equal(starterTemplate(builtinBotTemplates, 'no-such-template' as BotTemplate['id']), undefined);
  const stub = builtinBotTemplates.find((template) => template.availability !== 'active')!;
  assert.equal(starterTemplate(builtinBotTemplates, stub.id), undefined);
});

test('a held Enter or Space cannot activate the focused template card; a fresh press can', async () => {
  const { ignoreRepeatedActivation } = uiHarness(await dialog).exports;
  const press = (key: string, repeat: boolean) => {
    let prevented = false;
    ignoreRepeatedActivation({ key, repeat, preventDefault: () => (prevented = true) } as never);
    return prevented;
  };
  assert.equal(press('Enter', true), true);
  assert.equal(press(' ', true), true);
  assert.equal(press('Enter', false), false);
  assert.equal(press('ArrowRight', true), false);
});

test('a welcome starter fills only an empty composer', () => {
  assert.deepEqual(prefillDraft({ content: '', quotes: 1 }, '帮我调研一下：'), {
    content: '帮我调研一下：',
    quotes: 1,
  });
  assert.deepEqual(prefillDraft({ content: '  ' }, '帮我调研一下：'), { content: '帮我调研一下：' });
  const typed = { content: '已经写好的问题' };
  assert.equal(prefillDraft(typed, '帮我调研一下：'), typed);
});

const state = {
  app: { name: 'PugPort', version: 'test', platform: 'darwin', dataDir: 'fixture' },
  targets: [],
  runtimes: [],
  runs: [],
  approvals: [],
  plugins: [],
  refreshing: false,
  settings: {
    refreshSeconds: 60,
    reservePercent: 10,
    maxQuotaAgeSeconds: 120,
    preferCli: true,
    unknownQuotaPolicy: 'manual-only',
    defaultProjectPath: '/fixture',
    maxConcurrentRuns: 1,
  },
} as unknown as AppState;
const actions = {
  api: async <T>() => ({}) as T,
  notify() {},
  reload: async () => {},
  onConversation() {},
  onAddProject() {},
  onMemory() {},
  onInspect() {},
  onCreateBot() {},
};
const quickStarts = (html: string) => [...html.matchAll(/data-quick-start="([a-z]+)"/g)].map((match) => match[1]);

test('a draft chat with no conversation or project offers all four welcome starters, Pug Pack included', () => {
  const html = renderToStaticMarkup(createElement(ConversationWorkspace, { ...actions, state }));
  assert.deepEqual(quickStarts(html), ['research', 'organize', 'pack', 'bot']);
  assert.doesNotMatch(html, /class="conversation-empty" hidden/);
});

test('incognito chats keep Pug Pack and Bot starters hidden', () => {
  const stamp = '2026-12-10T08:00:00Z';
  const project: Project = {
    id: 'p',
    name: '对话',
    path: '/fixture/chat',
    scope: 'chat',
    createdAt: stamp,
    updatedAt: stamp,
  };
  const conversation: Conversation = {
    id: 'c',
    projectId: 'p',
    title: '隐身对话',
    incognito: true,
    createdAt: stamp,
    updatedAt: stamp,
  };
  const html = renderToStaticMarkup(
    createElement(ConversationWorkspace, {
      ...actions,
      state: { ...state, projects: [project], conversations: [conversation] },
      project,
      conversation,
    }),
  );
  assert.deepEqual(quickStarts(html), ['research', 'organize']);
});
