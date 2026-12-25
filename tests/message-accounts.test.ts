import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { claudeAdapter } from '../src/server/adapters/claude.ts';
import { codexAdapter } from '../src/server/adapters/codex.ts';
import { desktopPermissionChange } from '../src/server/permission-change.ts';
import type { ExecuteContext, MessageInput, Workflow } from '../src/shared/types.ts';
import { finished, fixture, input, result, settled } from './helpers/session-workspace.ts';

const question: MessageInput = { ...input, mode: 'chat', permissionMode: 'read-only' };

/** A Codex account ("mock") and a Claude account ("other"); every run is recorded. */
function accounts(t: TestContext, answer?: (context: ExecuteContext) => unknown) {
  const f = fixture(t);
  const calls: ExecuteContext[] = [];
  for (const adapter of [codexAdapter, claudeAdapter])
    t.mock.method(adapter, 'execute', async (context: ExecuteContext) => {
      calls.push(context);
      return (await answer?.(context)) ?? result('completed', `Answered by ${context.route.runtimeId}`);
    });
  return { ...f, calls, ran: () => [...new Set(calls.map(({ route }) => route.runtimeId))] };
}

test('an account that the message rules out does not come back when a check fails', async (t) => {
  const { workspace, controller, directory, ran } = accounts(t);
  for (const { models } of controller.snapshots) models[0]!.efforts = ['medium'];
  let checks = 0;
  t.mock.method(controller, 'verify', async () => ({
    command: 'test',
    status: ++checks % 2 ? 'failed' : 'passed',
    exitCode: checks % 2,
    output: 'synthetic',
  }));
  const project = await workspace.createProject(directory);
  const permission = { kind: 'verification', projectId: project.id, command: 'test' } as const;
  await desktopPermissionChange(
    workspace,
    permission,
    true,
    await desktopPermissionChange(workspace, permission, false),
  );
  const fix = async (content: string) => {
    const { id } = workspace.createConversation(project.id);
    const sent = await workspace.send(id, { ...input, content, verificationCommand: 'test' });
    return (await finished(workspace, sent.workflow.id)).status;
  };
  assert.equal(await fix("Fix the failing test in src/parser.ts. Don't use Claude."), 'blocked');
  assert.deepEqual(ran(), ['mock']);
  checks = 0;
  assert.equal(await fix('Fix the failing test in src/parser.ts.'), 'completed');
  assert.deepEqual(ran(), ['mock', 'other']);
});

test('nor as the reviewer, nor when the task goes on after a crash', async (t) => {
  let crash = false;
  const { workspace, directory, calls, ran } = accounts(t, () => {
    if (crash) throw new Error('runtime-process-closed');
  });
  const project = await workspace.createProject(directory);
  const { workflow: reviewed } = await workspace.send(workspace.createConversation(project.id).id, {
    ...input,
    content: "Split src/parser.ts into two files. Don't use Claude.",
    review: true,
  });
  await settled(workspace, reviewed.id);
  for (const { id } of workspace.store.workflows(reviewed.conversationId)) await settled(workspace, id);
  assert.ok(calls.some((call) => call.input.verifierOf));
  assert.deepEqual(ran(), ['mock']);

  crash = true;
  const { id } = await workspace.createGeneralConversation();
  const sent = await workspace.send(id, { ...question, content: "Explain closures. Don't use Codex." });
  assert.equal((await finished(workspace, sent.workflow.id)).status, 'blocked');
  const next = await workspace.continue(sent.workflow.id);
  let ruledOut: string[] | undefined;
  for (let tries = 0; tries < 500 && !ruledOut; tries++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    ruledOut = workspace.store.get<Workflow>('workflow', next.workflow.id)!.laya?.policy.excludeRuntimeIds;
  }
  assert.deepEqual(ruledOut, ['mock']);
});

test('while a task runs, a message for another account starts its own task; a name in passing does not', async (t) => {
  let release: (() => void) | undefined;
  t.after(() => release?.());
  const steered: string[] = [];
  const { workspace, controller, calls } = accounts(t, async (context) => {
    if (release) return;
    context.registerSteer?.(async (prompt) => void steered.push(prompt));
    await new Promise<void>((resolve) => (release = resolve));
  });
  for (const [content, own] of [
    ['Use Codex for this: what is a mutex?', true],
    ["Don't use Claude. What is a mutex?", true],
    ['Also explain what Codex does here', false],
  ] as const) {
    release = undefined;
    const { id } = await workspace.createGeneralConversation();
    const say = (content: string) => workspace.send(id, { ...question, content });
    const first = await say('Explain the event loop');
    for (let tries = 0; tries < 500 && ![...controller.active.keys()].some((run) => controller.canSteer(run)); tries++)
      await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(calls.at(-1)!.route.runtimeId, 'other');
    const second = await say(content);
    release!();
    assert.equal((await finished(workspace, second.workflow.id)).status, 'completed');
    assert.equal(second.workflow.id !== first.workflow.id, own, content);
    assert.equal(calls.at(-1)!.route.runtimeId, own ? 'mock' : 'other', content);
    assert.equal(steered.length, own ? 0 : 1);
  }
});
