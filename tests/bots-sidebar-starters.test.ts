import assert from 'node:assert/strict';
import test from 'node:test';
import { builtinBotTemplates, type BotView } from '../src/shared/bots.ts';
import { findNode, uiBundle, uiHarness, type UiNode } from './helpers/ui-harness.ts';

const sidebar = uiBundle('src/ui/bots/BotsSidebarSection.tsx');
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
  findNode(tree, byClass('bots-empty'))!.props.onClick();
  findNode(tree, byClass('bots-add'))!.props.onClick();
  assert.deepEqual(created, ['study-coach', undefined, undefined]);
  // Nothing is created by rendering the starters; no Bot rows exist.
  assert.equal(findAll(tree, byClass('bot-row-meta')).length, 0);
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
