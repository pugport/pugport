import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { codexAdapter } from '../src/server/adapters/codex.ts';
import type { ExecuteContext, MessageInput, RouteTier, Workflow } from '../src/shared/types.ts';
import { finished, fixture, result } from './helpers/session-workspace.ts';

const tierOf: Record<string, RouteTier> = {
  'gpt-6-luna': 'light',
  'gpt-6.2-sol': 'standard',
  'gpt-6.3-astra': 'strong',
};
const plain: MessageInput = {
  content: 'Hello',
  mode: 'chat',
  permissionMode: 'read-only',
  executionPolicy: 'cli-first',
  autoEscalate: true,
};
/** One Codex account with a model of each tier; every answer names the model that gave it. */
function chat(t: TestContext) {
  const f = fixture(t);
  f.controller.snapshots[0]!.models = Object.keys(tierOf).map((id) => ({
    id,
    label: id,
    efforts: ['low', 'medium', 'high', 'xhigh'],
  }));
  f.controller.snapshots.splice(1);
  f.controller.targets.splice(1);
  const calls: ExecuteContext[] = [];
  t.mock.method(codexAdapter, 'execute', async (context: ExecuteContext) => {
    calls.push(context);
    return result('completed', `Answered by ${context.route.model}`);
  });
  const done = async (sent: { workflow: Workflow }) => {
    const flow = await finished(f.workspace, sent.workflow.id);
    assert.equal(flow.status, 'completed', flow.error ?? '');
    const { model, effort } = calls.at(-1)!.route;
    return { flow, tier: tierOf[model!], effort, why: flow.laya?.policy.why };
  };
  return { ...f, calls, done };
}

test('a stronger answer goes one tier up each time and is told that the last one fell short', async (t) => {
  const { workspace, calls, done } = chat(t);
  const { id } = await workspace.createGeneralConversation();
  const first = await workspace.send(id, plain);
  assert.deepEqual(await done(first).then(({ tier, effort }) => [tier, effort]), ['light', 'low']);

  const second = await done(await workspace.resendMessage(id, first.message.id, undefined, true));
  assert.deepEqual([second.tier, second.effort], ['standard', 'medium']);
  assert.deepEqual(second.why, { tier: 'standard', cause: 'again', from: 'light' });
  assert.match(calls.at(-1)!.input.prompt, /上一次回答不满意/);

  const third = await done(await workspace.resendMessage(id, first.message.id, { runtimeId: '', model: '' }, true));
  assert.deepEqual([third.tier, third.effort], ['strong', 'high']);
  // Nothing is stronger than the strongest: it thinks longer instead.
  const fourth = await done(await workspace.resendMessage(id, first.message.id, undefined, true));
  assert.deepEqual([fourth.tier, fourth.effort], ['strong', 'xhigh']);

  // An ordinary resend is judged afresh.
  const again = await done(await workspace.resendMessage(id, first.message.id));
  assert.deepEqual([again.tier, again.why?.cause], ['light', 'judged']);
  assert.doesNotMatch(calls.at(-1)!.input.prompt, /上一次回答不满意/);
});

test('a stronger model on another account is shown the answer it has to better', async (t) => {
  const { workspace, controller, calls, done } = chat(t);
  const { id } = await workspace.createGeneralConversation();
  const first = await workspace.send(id, plain);
  await done(first);
  const [target, snapshot] = [controller.targets[0]!, controller.snapshots[0]!];
  controller.targets = [{ ...target, id: 'second' }];
  controller.snapshots = [{ ...snapshot, id: 'second', accountFingerprint: 'synthetic-second' }];
  await done(await workspace.resendMessage(id, first.message.id, undefined, true));
  assert.match(calls.at(-1)!.input.prompt, /上一次对这条消息的输出[^]*Answered by gpt-6-luna/);
});

test('a stronger answer leaves the pinned model but not the pinned account', async (t) => {
  const { workspace, done } = chat(t);
  const { id } = await workspace.createGeneralConversation();
  const first = await workspace.send(id, { ...plain, runtimeId: 'mock', model: 'gpt-6.2-sol', effort: 'low' });
  await done(first);
  const next = await done(await workspace.resendMessage(id, first.message.id, undefined, true));
  assert.deepEqual([next.tier, next.effort], ['strong', 'high']);
  assert.equal(next.flow.input.runtimeId, 'mock');
});

test('a tier chosen for one message holds for that message only', async (t) => {
  const { workspace, done } = chat(t);
  const { id } = await workspace.createGeneralConversation();
  const chosen = await done(await workspace.send(id, { ...plain, tier: 'strong' }));
  assert.deepEqual([chosen.tier, chosen.effort], ['strong', 'high']);
  assert.deepEqual(chosen.why, { tier: 'strong', cause: 'asked' });
  const next = await done(await workspace.send(id, { ...plain, content: 'Thanks' }));
  assert.equal(next.tier, 'light');
});

test('the preview answers on this computer and stores nothing', async (t) => {
  const { workspace, controller } = chat(t);
  const { id } = await workspace.createGeneralConversation();
  const ask = t.mock.method(controller.laya, 'predict', async () => assert.fail('the preview must not ask a model'));
  controller.settings.laya = { mode: 'cloud' };
  assert.equal(workspace.tierPreview('Hello', { conversationId: id }).tier, 'light');
  assert.equal(workspace.tierPreview('Hello').tier, 'light');
  assert.equal(ask.mock.callCount(), 0);
  assert.equal(workspace.store.messages(id).length, 0);
});
