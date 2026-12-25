import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ExecuteContext, MessageInput, RouteTier, Workflow } from '../src/shared/types.ts';
import { judgeDifficulty } from '../src/server/difficulty.ts';
import { chooseTier } from '../src/server/tier-choice.ts';
import { isCourtesy, worksOnFiles } from '../src/server/task-rules.ts';
import { finished, tieredChat as chat } from './helpers/session-workspace.ts';

const plain: MessageInput = {
  content: 'Hello',
  mode: 'chat',
  permissionMode: 'read-only',
  executionPolicy: 'cli-first',
  autoEscalate: false,
};
const write: MessageInput = { ...plain, mode: 'auto', permissionMode: 'workspace-write', explicitWrite: true };
const hard = 'Our service deadlocks about once a week in production. Find out why and fix it in src/queue.ts.';
const small = 'Change the button color to blue in src/App.css';
/** What the composer sends with a resend while it holds nothing. */
const nothing = { runtimeId: '', model: '', effort: '' };
const ran = ({ route }: ExecuteContext) => [route.model, route.effort];

test('a turn that never started still says how strong the next one has to be', async (t) => {
  const { workspace, controller, calls, done } = chat(t);
  const { id } = await workspace.createGeneralConversation();
  const signedOut = (out: boolean) =>
    controller.snapshots.forEach((card) => (card.status = out ? 'auth-required' : 'ready'));
  const first = await workspace.send(id, plain);
  await done(first);
  signedOut(true);
  const chosen = await workspace.send(id, { ...plain, content: 'What is a mutex?', tier: 'strong' });
  await workspace.tickQueue();
  await workspace.cancel(chosen.workflow.id);
  await finished(workspace, chosen.workflow.id);
  assert.equal(workspace.tierPreview('go on', { conversationId: id })?.tier, 'strong');
  // It did not run, so it did not go wrong either.
  assert.equal(workspace.tierPreview('still wrong', { conversationId: id })?.cause, 'judged');

  const redo = await workspace.resendMessage(id, chosen.message.id, nothing);
  await workspace.tickQueue();
  await workspace.cancel(redo.workflow.id);
  await finished(workspace, redo.workflow.id);
  signedOut(false);
  assert.equal(calls.length, 1);
  assert.equal((await done(await workspace.send(id, { ...plain, content: 'go on' }))).route.why?.tier, 'strong');
});

test('a stronger answer can be asked for again after the first try never started', async (t) => {
  const { workspace, controller, done } = chat(t);
  const { id } = await workspace.createGeneralConversation();
  const { workflow, message } = await workspace.send(id, plain);
  await done({ workflow });
  controller.snapshots.forEach((card) => (card.status = 'auth-required'));
  const failed = await workspace.resendMessage(id, message.id, nothing, true);
  await workspace.tickQueue();
  await workspace.cancel(failed.workflow.id);
  await finished(workspace, failed.workflow.id);
  controller.snapshots.forEach((card) => (card.status = 'ready'));
  const { route } = await done(await workspace.resendMessage(id, message.id, nothing, true));
  assert.deepEqual([route.why?.tier, route.why?.from], ['standard', 'light']);
});

test('a resend keeps the tier picked for that message, and follows the one kept for the chat', async (t) => {
  const { workspace, done } = chat(t);
  const { id } = await workspace.createGeneralConversation();
  const own = await workspace.send(id, { ...plain, tier: 'strong' });
  await done(own);
  const again = async (messageId: string, tier?: RouteTier) =>
    (await done(await workspace.resendMessage(id, messageId, { ...nothing, tier }))).route.why;
  assert.deepEqual(await again(own.message.id), { tier: 'strong', cause: 'asked' });
  assert.equal((await again(own.message.id, 'standard'))?.tier, 'standard');
  // That was the chat's own: since it was taken back, the message is judged.
  assert.equal((await again(own.message.id))?.cause, 'judged');
});

test('the strongest model, picked by hand, thinks longer itself', async (t) => {
  const { workspace, controller, done } = chat(t);
  // Stronger than what routing itself would pick for hard work.
  controller.snapshots[1]!.models.push({ id: 'fable', label: 'fable', efforts: ['low', 'medium', 'high', 'xhigh'] });
  const { id } = await workspace.createGeneralConversation();
  const picked = await workspace.send(id, { ...plain, runtimeId: 'other', model: 'fable', effort: 'high' });
  await done(picked);
  assert.deepEqual(ran(await done(await workspace.resendMessage(id, picked.message.id, nothing, true))), [
    'fable',
    'xhigh',
  ]);
  // The same goes for one that the message calls by its name.
  const named = await workspace.send(id, { ...plain, content: '用 Opus 分析一下这个方案的风险' });
  assert.equal((await done(named)).route.model, 'opus');
  assert.deepEqual(ran(await done(await workspace.resendMessage(id, named.message.id, nothing, true))), [
    'opus',
    'xhigh',
  ]);
});

test('a small change to files never gets the smallest model, nor does going on with it', async (t) => {
  for (const [card, middle] of [
    ['mock', 'gpt-6.1-terra'],
    ['other', 'sonnet'],
  ] as const) {
    await t.test(card, async (t) => {
      const { workspace, controller, directory, done } = chat(t);
      controller.targets = controller.targets.filter(({ id }) => id === card);
      const project = await workspace.createProject(directory);
      const { id } = workspace.createConversation(project.id);
      const about = { conversationId: id, projectId: project.id, writes: true };
      const say = async (content: string, input = write) => {
        const shown = workspace.tierPreview(content, { ...about, writes: input === write });
        const call = await done(await workspace.send(id, { ...input, content }));
        assert.deepEqual(call.route.why, shown, content);
        return ran(call);
      };
      assert.deepEqual(await say(small), [middle, 'low']);
      assert.deepEqual(await say('do it'), [middle, 'low']);
      assert.notEqual((await say('What does EPERM mean?', plain))[0], middle);
    });
  }
});

test('a small change to confirm is not proposed for the smallest model', async (t) => {
  const { workspace, controller, directory } = chat(t);
  controller.settings.decisionMode = 'confirm';
  controller.targets.splice(1);
  const project = await workspace.createProject(directory);
  const { id } = workspace.createConversation(project.id);
  const { workflow } = await workspace.send(id, { ...write, content: small });
  await workspace.tickQueue();
  const { proposal } = workspace.store.get<Workflow>('workflow', workflow.id)!.routingReview!;
  assert.deepEqual([proposal.model, proposal.effort], ['gpt-6.1-terra', 'low']);
});

test('what asks for a change to files, and what only asks', () => {
  for (const text of [
    'Add a .gitignore for node_modules',
    'Sort the imports in app.py',
    'Set the timeout to 30 seconds in config.yaml',
    'Can you fix the typo in the README?',
    '把 README 里的错别字改一下',
    '把 config.json 里的端口改成 8080',
    '可以把 main.py 里的 x 改名成 count 吗？',
  ])
    assert.ok(worksOnFiles(text), text);
  for (const text of [
    'continue',
    '继续',
    'What does src/queue.ts do?',
    'Why is app.py so slow?',
    'config.json 里的端口是多少？',
    'Translate "good morning" into French for me please',
    '把这句话翻译成英文：明天上午十点开会。',
    '谢谢',
  ])
    assert.ok(!worksOnFiles(text), text);
  // Nothing is raised where files can't change, or when saving comes first.
  const why = (options: object) => chooseTier({ text: small }, { words: small, ...options }).why;
  assert.deepEqual(
    [why({ writes: true }).near, why({}).near, why({ writes: true, goal: 'save' }).near],
    [true, undefined, undefined],
  );
});

test('what is only a courtesy, and what is more', () => {
  for (const text of [
    '谢谢',
    'ok 谢谢',
    '好的，非常感谢！',
    '太棒了，辛苦了',
    'Great, thanks a lot!',
    'Perfect.',
    'ok',
    'Merci beaucoup !',
    'Thanks for your help! 🙏',
    'Thanks, that fixed it',
    '谢谢你的帮助',
    '谢谢，搞定了',
    'Merci, ça marche',
  ])
    assert.ok(isCourtesy(text), text);
  for (const text of [
    '不行',
    '不好',
    '太多了',
    '好了吗？',
    '好的，继续',
    'ok do it',
    'great idea, add a test',
    'Thanks, now in French',
    'Thanks, but it still fails',
    '搞定',
    'so',
    '',
  ])
    assert.ok(!isCourtesy(text), text);
});

test('praise for hard work is small talk, unless it may answer a question', () => {
  const tier = (text: string, end: string) => {
    const before = { user: hard, end, tier: 'strong' } as const;
    return chooseTier({ text, follow: true, before }, { last: before, words: text }).why.tier;
  };
  const did = 'I changed the lock order in both places. All tests pass.';
  for (const text of ['Perfect.', '太棒了，辛苦了', 'ok, thank you', 'it works now, thanks'])
    assert.equal(tier(text, did), 'light', text);
  assert.equal(tier('Perfect.', `${did} Shall I rewrite the queue without locks as well?`), 'strong');
});

test('thanks in between do not make the work before them any smaller', async (t) => {
  const { workspace, done } = chat(t);
  const { id } = await workspace.createGeneralConversation();
  await done(await workspace.send(id, { ...plain, content: hard }));
  for (const content of ['谢谢', 'ok, thank you'])
    assert.equal((await done(await workspace.send(id, { ...plain, content }))).route.why?.tier, 'light');
  for (const content of ['still broken', '继续'])
    assert.equal(workspace.tierPreview(content, { conversationId: id })?.tier, 'strong', content);
  assert.equal((await done(await workspace.send(id, { ...plain, content: '继续' }))).route.why?.tier, 'strong');
});

test('what the composer shows counts imported messages exactly as the turn does', async (t) => {
  const { workspace, done } = chat(t);
  const { id } = await workspace.createGeneralConversation();
  const add = (role: 'user' | 'assistant', content: string) => {
    const message = workspace.store.addMessage(id, role, content);
    workspace.store.save('message', message.id, id, { ...message, untrustedContent: true });
  };
  add('user', hard);
  add('assistant', 'Two locks are taken in a different order. Shall I change that in src/queue.ts?');
  for (const content of ['yes, both places', 'and the tests?']) {
    const shown = workspace.tierPreview(content, { conversationId: id });
    assert.deepEqual((await done(await workspace.send(id, { ...plain, content }))).route.why, shown, content);
  }
});

test('a tier picked for "continue" replaces the model that was picked by hand before', async (t) => {
  const { workspace, done } = chat(t, () => ({
    nativeSessionId: 's',
    output: `COMBORUNNER_TASK_RESULT: ${JSON.stringify({ status: 'blocked', summary: 'Two files', question: { text: 'Which file?' } })}`,
  }));
  const build: MessageInput = { ...write, mode: 'build' };
  for (const account of ['mock', undefined]) {
    const { id } = await workspace.createGeneralConversation();
    const byHand = { runtimeId: account, model: 'gpt-6-luna', effort: 'low', allowExecutorFallback: !account };
    await done(await workspace.send(id, { ...build, ...byHand }), 'blocked');
    const { route } = await done(await workspace.send(id, { ...build, content: '继续', tier: 'strong' }), 'blocked');
    assert.deepEqual([route.why?.tier, route.why?.cause], ['strong', 'asked']);
    if (account) assert.equal(route.model, 'gpt-6.3-astra');
    // The button does the same with the tier kept for the chat.
    const last = workspace.store.conversationWorkflows(id).at(-1)!;
    assert.equal(last.input.runtimeId, account);
    const button = await workspace.continue(last.id, undefined, { tier: 'standard', tierFromChat: true });
    assert.equal((await done(button, 'blocked')).route.why?.tier, 'standard');
  }
});

test('words about the model go before the tier kept for the chat, not before one picked for the message', async (t) => {
  const { workspace, calls, done } = chat(t);
  const { id } = await workspace.createGeneralConversation();
  const content = 'Use the best model: what is a mutex?';
  const kept = { ...plain, content, tier: 'light', tierFromChat: true } as const;
  assert.equal(workspace.tierPreview(content, { conversationId: id, tier: 'light' })?.tier, 'strong');
  assert.equal((await done(await workspace.send(id, kept))).route.why?.tier, 'strong');
  assert.match(calls.at(-1)!.input.prompt, /由 PugPort 处理/);
  assert.equal(workspace.tierPreview('What is a mutex?', { conversationId: id, tier: 'light' })?.cause, 'asked');
  const own = await done(await workspace.send(id, { ...kept, tierFromChat: undefined }));
  assert.equal(own.route.why?.tier, 'light');
  assert.match(own.input.prompt, /这次不算数/);
});

test('a branch knows what tier its messages were answered on', async (t) => {
  const { workspace, done } = chat(t);
  const { id } = await workspace.createGeneralConversation();
  await done(await workspace.send(id, { ...plain, tier: 'strong' }));
  const answer = (chatId: string) => workspace.store.messages(chatId).at(-1)!.id;
  const branch = workspace.forkConversation(id, answer(id));
  const second = workspace.forkConversation(branch.id, answer(branch.id));
  for (const conversationId of [branch.id, second.id])
    assert.equal(workspace.tierPreview('go on', { conversationId })?.tier, 'strong');
  assert.equal((await done(await workspace.send(second.id, { ...plain, content: 'go on' }))).route.why?.tier, 'strong');
});

test('the same request after a task that went on starts above the model that failed last', async (t) => {
  const { workspace, done } = chat(t, () => ({
    nativeSessionId: 's',
    output: 'COMBORUNNER_TASK_RESULT: {"status":"failed","summary":"Tests still fail"}',
  }));
  const { id } = await workspace.createGeneralConversation();
  const build: MessageInput = { ...write, mode: 'build', content: 'Rename the variable x to count in main.py' };
  const say = async (content: string) =>
    (await done(await workspace.send(id, { ...build, content }), 'blocked')).route.why;
  assert.equal((await say(build.content))?.tier, 'light');
  assert.equal((await say('continue'))?.tier, 'standard');
  assert.deepEqual(await say(build.content), { tier: 'strong', cause: 'struggled', from: 'standard' });
});

test('a stronger answer skips the tier that would be the same model again', async (t) => {
  const { workspace, controller, directory, done } = chat(t);
  controller.targets.shift();
  controller.snapshots.shift();
  const project = await workspace.createProject(directory);
  const { id } = workspace.createConversation(project.id);
  const first = await workspace.send(id, { ...write, content: small });
  assert.deepEqual(ran(await done(first)), ['sonnet', 'low']);
  assert.equal(
    workspace.tierPreview('use a stronger model', { conversationId: id, projectId: project.id, writes: true })?.tier,
    'strong',
  );
  assert.deepEqual(ran(await done(await workspace.resendMessage(id, first.message.id, nothing, true))), [
    'opus',
    'high',
  ]);
});

test('the composer says so when a long chat stays on the stronger model it has', async (t) => {
  const { workspace, controller, directory, done } = chat(t);
  const project = await workspace.createProject(directory);
  const { id } = workspace.createConversation(project.id);
  const first = await done(await workspace.send(id, { ...write, content: hard }));
  const about = { conversationId: id, projectId: project.id, writes: true };
  const content = 'What does EPERM mean?';
  assert.equal(workspace.tierPreview(content, about)?.tier, 'light');
  const run = controller.store.run(workspace.store.conversationWorkflows(id)[0]!.runIds.at(-1)!)!;
  controller.store.saveRun({ ...run, context: { tokens: 120_000, window: 400_000, at: new Date().toISOString() } });
  const shown = workspace.tierPreview(content, about);
  assert.equal(shown?.cause, 'kept');
  const { route } = await done(await workspace.send(id, { ...write, content }));
  assert.deepEqual([route.model, route.why?.cause], [first.route.model, 'kept']);
});

test('a go-ahead for an offer is judged, and thanks for it are not', () => {
  const settled = (text: string, end: string) =>
    judgeDifficulty({ text, follow: true, before: { user: hard, end } }).notLight === 0;
  const offer = 'If you like, I can also add the integration tests.';
  for (const text of ['Yes, thanks', 'Perfect', '好的，辛苦你了']) assert.ok(!settled(text, offer), text);
  for (const text of ['Thanks!', '谢谢你的帮助']) assert.ok(settled(text, offer), text);
  assert.ok(settled('Great, thanks!', 'All tests pass. Let me know if you need anything else.'));
});

test('thinking longer keeps the model picked by hand only on the account it was picked on', async (t) => {
  const { workspace, done } = chat(t);
  const { id } = await workspace.createGeneralConversation();
  const picked = await workspace.send(id, { ...plain, runtimeId: 'other', model: 'opus' });
  await done(picked);
  const moved = { ...nothing, runtimeId: 'mock' };
  const { route } = await done(await workspace.resendMessage(id, picked.message.id, moved, true));
  assert.deepEqual([route.runtimeId, route.effort, route.why?.tier], ['mock', 'xhigh', 'strong']);
});

test('an "ok" that started work is the turn before; "go on" with no tier on record is not', async (t) => {
  const { workspace, done } = chat(t);
  const { id } = await workspace.createGeneralConversation();
  const say = async (content: string, more = {}) => done(await workspace.send(id, { ...plain, content, ...more }));
  await say('What is a mutex?');
  await say('ok', { tier: 'strong' });
  assert.deepEqual(workspace.tierPreview('still broken', { conversationId: id })?.from, 'strong');
  const byHand = { runtimeId: 'other', model: 'opus' };
  await say(hard, byHand);
  await say('go on', byHand);
  assert.equal(workspace.tierPreview('go on', { conversationId: id })?.tier, 'strong');
});

test('Continue ignores a tier the composer does not show, on an account with one model', async (t) => {
  const { workspace, controller, done } = chat(t);
  controller.snapshots[1]!.models.length = 1;
  const { id } = await workspace.createGeneralConversation();
  const { workflow } = await workspace.send(id, { ...plain, runtimeId: 'other' });
  await done({ workflow });
  const again = await workspace.continue(workflow.id, undefined, { tier: 'strong', tierFromChat: true });
  assert.equal(again.workflow.input.tier, undefined);
});
