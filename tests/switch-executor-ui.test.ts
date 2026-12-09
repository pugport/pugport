import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import type { AppState, ConversationMessage, Workflow } from '../src/shared/types.ts';
import { findNode, text, uiBundle, uiHarness, type UiNode } from './helpers/ui-harness.ts';

// Synthetic cards and records only; the API is a recorder.
const stamp = '2026-12-08T00:00:00.000Z';
const target = (id: string, provider: string, enabled = true) => ({
  id,
  provider,
  label: `Card ${id}`,
  enabled,
  command: 'fixture',
  environment: 'native',
});
const targets = [target('codex-b', 'codex'), target('claude-b', 'claude'), target('off', 'claude', false)];
const workflow: Workflow = {
  id: 'refused',
  conversationId: 'chat',
  projectId: 'project',
  userMessageId: 'user',
  input: {
    content: 'Synthetic request',
    mode: 'chat',
    permissionMode: 'read-only',
    executionPolicy: 'cli-first',
    runtimeId: 'codex-b',
    allowExecutorFallback: false,
  },
  status: 'blocked',
  error: 'provider-refused',
  phase: 'execute',
  plan: [],
  runIds: [],
  memoryRevision: 0,
  memoryExcerpt: '',
  createdAt: stamp,
  updatedAt: stamp,
};
const all = (tree: unknown, check: (node: UiNode) => boolean) => {
  const found: UiNode[] = [];
  findNode(tree, (node) => {
    if (check(node)) found.push(node);
    return false;
  });
  return found;
};

let switchCode: string;
let workspaceCode: string;
before(async () => {
  switchCode = await uiBundle('src/ui/SwitchExecutor.tsx');
  workspaceCode = await uiBundle('src/ui/Workspace.tsx');
});

test('the offer lists the other usable cards and sends nothing until one is picked and sent', async () => {
  const harness = uiHarness(switchCode);
  const calls: [string, unknown][] = [];
  const props = {
    workflow,
    from: 'codex-b',
    targets,
    api: async (path: string, body: unknown) => {
      calls.push([path, body]);
      return {};
    },
    notify() {},
  };
  let tree = harness.render('SwitchExecutor', props);
  const select = findNode(tree, (node) => node.type === 'select')!;
  assert.deepEqual(
    all(select, (node) => node.type === 'option').map((option) => [option.props.value, text(option)]),
    [
      ['', '选择执行器…'],
      ['claude-b', 'Card claude-b'],
    ],
    'not the card that refused, nor a card that is turned off',
  );
  const button = () => findNode(tree, (node) => node.type === 'button')!;
  assert.equal(button().props.disabled, true);
  assert.match(text(button()), /换执行器重发/);
  assert.deepEqual(calls, []);
  select.props.onChange({ target: { value: 'claude-b' } });
  tree = harness.render('SwitchExecutor', props);
  assert.equal(button().props.disabled, false);
  assert.deepEqual(calls, [], 'picking a card alone sends nothing');
  button().props.onClick();
  await new Promise((done) => setImmediate(done));
  // The body was made inside the bundle's own realm; compare it as JSON.
  assert.deepEqual(JSON.parse(JSON.stringify(calls)), [
    ['/api/workflows/refused/continue', { runtimeId: 'claude-b', uiLocale: 'zh-CN' }],
  ]);
  // Once the task was sent again, or when no other card is usable, there is nothing to offer.
  assert.equal(
    harness.render('SwitchExecutor', {
      ...props,
      workflow: { ...workflow, followUp: { workflowId: 'next', kind: 'continue', at: stamp } },
    }),
    null,
  );
  assert.equal(harness.render('SwitchExecutor', { ...props, targets: targets.slice(0, 1) }), null);
  harness.unmount();
});

test('the conversation shows the offer under the notice that carries it, and only there', () => {
  const harness = uiHarness(workspaceCode);
  const message = (id: string, patch: Partial<ConversationMessage> = {}): ConversationMessage => ({
    id,
    conversationId: 'chat',
    workflowId: workflow.id,
    role: 'assistant',
    content: `Synthetic ${id}`,
    createdAt: stamp,
    ...patch,
  });
  const notice =
    '你钉选的 Card codex-b · codex-model 被服务方按使用政策拒答了，没有交给其他执行器。要不要换个执行器重发？';
  const tree = harness.render('ConversationHistory', {
    workflows: [workflow],
    messages: [
      message('user', { role: 'user', content: 'Synthetic request' }),
      message('offer', { content: notice, systemNotice: { text: notice, switchExecutor: { from: 'codex-b' } } }),
      message('other', { content: 'Synthetic failure', systemNotice: { text: 'Synthetic failure' } }),
    ],
    state: { workflows: [workflow], targets, runtimes: [], runs: [], settings: {} } as unknown as AppState,
    api: async <T>() => ({}) as T,
    notify() {},
    onInspect() {},
  });
  const offers = all(tree, (node) => node.type?.name === 'Message')
    .filter((node) => node.props.switchExecutor)
    .map((node) => [node.props.message.id, node.props.switchExecutor.type.name, node.props.switchExecutor.props.from]);
  assert.deepEqual(offers, [['offer', 'SwitchExecutor', 'codex-b']]);
  harness.unmount();
});
