import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { AppState, Conversation, Project } from '../src/shared/types.ts';
import { ConversationWorkspace } from '../src/ui/Workspace.tsx';
import { prefillDraft } from '../src/ui/WorkspaceWelcome.tsx';
import { uiBundle, uiHarness, type UiNode } from './helpers/ui-harness.ts';

const welcome = uiBundle('src/ui/WorkspaceWelcome.tsx');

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

test('new-chat starters prefill the composer and hide Pug Pack where the conversation cannot use it', async () => {
  const h = uiHarness(await welcome);
  const calls: string[] = [];
  let tree = h.render('WorkspaceWelcome', {
    onPrefill: (text: string) => calls.push(`prefill:${text}`),
    onOpenPack: () => calls.push('pack'),
  });
  const cards = findAll(tree, byClass('workspace-quick-start'));
  assert.deepEqual(
    cards.map((card) => card.props['data-quick-start']),
    ['research', 'organize', 'pack'],
  );
  for (const card of cards) card.props.onClick();
  assert.deepEqual(calls, ['prefill:帮我调研一下：', 'prefill:帮我整理这个文件夹：', 'pack']);
  tree = h.render('WorkspaceWelcome', { onPrefill: (text: string) => calls.push(`prefill:${text}`) });
  assert.deepEqual(
    findAll(tree, byClass('workspace-quick-start')).map((card) => card.props['data-quick-start']),
    ['research', 'organize'],
  );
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
};
const quickStarts = (html: string) => [...html.matchAll(/data-quick-start="([a-z]+)"/g)].map((match) => match[1]);

test('a draft chat with no conversation or project offers all welcome starters, Pug Pack included', () => {
  const html = renderToStaticMarkup(createElement(ConversationWorkspace, { ...actions, state }));
  assert.deepEqual(quickStarts(html), ['research', 'organize', 'pack']);
  assert.doesNotMatch(html, /class="conversation-empty" hidden/);
});

test('incognito chats keep the Pug Pack starter hidden', () => {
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
