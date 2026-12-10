import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { mkdirSync, readFileSync } from 'node:fs';
import type { MemoryRollbackEntry } from '../src/shared/memory.ts';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { fixture, input, result } from './helpers/session-workspace.ts';
import { settledWorkflow } from './helpers/workflow-state.ts';
import { codexAdapter } from '../src/server/adapters/codex.ts';
import express from 'express';
import { createServer } from 'node:http';
import { callerGuards } from '../src/server/caller-identity.ts';
import {
  PersonalMemoryService,
  fileProjectMemory,
  registerMemoryRoutes,
  syncOwnerInstructions,
} from '../src/server/personal-memory.ts';
import { replaceSyncedSettings } from '../src/shared/account-sync.ts';
import { buildMemoryCallerContext, memoryInjectionLevel } from '../src/server/memory-caller.ts';
import { Store, summarizeRun } from '../src/server/store.ts';
import { deriveStoryTrajectory } from '../src/shared/story-trajectory.ts';
import { runMemoryNotices } from '../src/shared/memory.ts';
import { StorySummaryStrip } from '../src/ui/trajectory/StorySummaryStrip.tsx';
import { MemoryWriteToast } from '../src/ui/memory/MemoryWriteToast.tsx';
import type { Conversation, ConversationMessage, ExecuteContext, RunRecord, Workflow } from '../src/shared/types.ts';

const owner = { conversationId: 'owner-chat', projectScope: 'chat' as const, permissionOriginSource: 'user' };

async function setup(t: TestContext) {
  const f = fixture(t);
  const path = join(f.directory, 'project');
  mkdirSync(path);
  const memory = new PersonalMemoryService(f.controller.dataDir, {
    projectMemory: fileProjectMemory(f.controller.dataDir),
  });
  f.workspace.personalMemory = memory;
  memory.updateUserOwnerBlock('SYNTHETIC_OWNER_INSTRUCTION');
  const added = memory.applyToolMutation(owner, {
    action: 'add',
    target: 'user',
    content: 'SYNTHETIC_CURATED_PREFERENCE',
  });
  assert.equal(added.ok, true);
  return { ...f, memory, project: await f.workspace.createProject(path) };
}

async function promptFor(
  t: TestContext,
  f: Awaited<ReturnType<typeof setup>>,
  conversationId: string,
  extra: Record<string, unknown> = {},
) {
  let prompt = '';
  t.mock.method(codexAdapter, 'execute', async (ctx: ExecuteContext) => {
    prompt += ctx.input.prompt;
    return result('completed', 'Done');
  });
  const sent = await f.workspace.send(conversationId, { ...input, runtimeId: 'mock', ...extra });
  await settledWorkflow(f.workspace, sent.workflow!.id);
  return prompt;
}

// --- Must-Fix #1: owner edits apply from the very next turn ---

test('owner instruction edits, owner entry edits and undo invalidate frozen snapshots; agent writes do not', (t) => {
  const f = fixture(t);
  const memory = new PersonalMemoryService(f.controller.dataDir);
  memory.updateUserOwnerBlock('Before');
  const frozen = memory.loadSessionSnapshot({ conversationId: 'active' });
  assert.match(frozen.promptPrefix, /Before/);

  // An agent write keeps the session's byte-stable prefix (prompt cache).
  const agent = memory.applyToolMutation(owner, { action: 'add', target: 'memory', content: 'Agent noted fact' });
  assert.equal(agent.ok, true);
  assert.equal(memory.loadSessionSnapshot({ conversationId: 'active' }).promptPrefix, frozen.promptPrefix);

  memory.updateUserOwnerBlock('After');
  const next = memory.loadSessionSnapshot({ conversationId: 'active' });
  assert.match(next.promptPrefix, /After/);
  assert.doesNotMatch(next.promptPrefix, /Before/);

  // Undoing a remembered entry is the owner's correction: the very next turn no longer sees it.
  assert.match(next.promptPrefix, /Agent noted fact/);
  assert.equal(memory.undoWrite(agent.ok ? agent.rollback.id : '').ok, true);
  assert.doesNotMatch(memory.loadSessionSnapshot({ conversationId: 'active' }).promptPrefix, /Agent noted fact/);

  // An entry the owner adds by hand in Memory settings applies at once too.
  memory.applyToolMutation(owner, { action: 'add', target: 'user', content: 'Owner typed preference', source: 'user' });
  assert.match(memory.loadSessionSnapshot({ conversationId: 'active' }).promptPrefix, /Owner typed preference/);
});

// --- Must-Fix #3: curated memory never reaches other people's, outside agents' or devices' turns ---

test('caller gate: only a local owner turn gets curated memory; foreign turns get nothing; automation gets owner text', (t) => {
  const f = fixture(t);
  const store = f.workspace.store;
  const stamp = new Date().toISOString();
  const make = (
    label: string,
    options: {
      input?: Partial<Workflow['input']>;
      message?: Partial<ConversationMessage>;
      conversation?: Partial<Conversation>;
      external?: boolean;
    } = {},
  ) => {
    const conversationId = randomUUID();
    store.save('conversation', conversationId, 'project', {
      id: conversationId,
      projectId: 'project',
      title: label,
      createdAt: stamp,
      updatedAt: stamp,
      ...options.conversation,
    });
    if (options.external) store.save('external-conversation', conversationId, conversationId, { id: conversationId });
    const messageId = `msg-${label}`;
    store.save('message', messageId, conversationId, {
      id: messageId,
      conversationId,
      role: 'user',
      content: 'hello',
      createdAt: stamp,
      ...options.message,
    });
    const workflowId = `wf-${label}`;
    store.save('workflow', workflowId, conversationId, {
      id: workflowId,
      conversationId,
      projectId: 'project',
      userMessageId: messageId,
      input: { ...input, ...options.input },
      status: 'running',
      phase: 'execute',
      plan: [],
      runIds: [],
      memoryExcerpt: '',
      createdAt: stamp,
      updatedAt: stamp,
    });
    return memoryInjectionLevel(buildMemoryCallerContext(store, { id: `run-${label}`, workflowId }));
  };
  assert.equal(make('local'), 'full');
  // Outside agents (external tasks), owner CLIs calling in, paired devices and other people get nothing.
  assert.equal(
    make('external-origin', { input: { permissionOrigin: { mode: 'read-only', source: 'external' } } }),
    'none',
  );
  assert.equal(make('caller-origin', { input: { permissionOrigin: { mode: 'read-only', source: 'caller' } } }), 'none');
  assert.equal(make('device-origin', { input: { permissionOrigin: { mode: 'read-only', source: 'device' } } }), 'none');
  assert.equal(make('device-task', { input: { deviceId: 'synthetic-device' } }), 'none');
  assert.equal(
    make('shared', { input: { permissionOrigin: { mode: 'read-only', source: 'parent', shared: true } } }),
    'none',
  );
  assert.equal(
    make('slack-other', { message: { externalRequest: { thirdParty: true } } as Partial<ConversationMessage> }),
    'none',
  );
  assert.equal(make('external-chat', { external: true }), 'none');
  assert.equal(make('untrusted', { input: { untrustedContent: true } }), 'none');
  assert.equal(make('incognito', { conversation: { incognito: true } }), 'none');
  // The owner's own automation and memory-off chats keep the owner's words but no agent-curated memory.
  assert.equal(make('routine', { input: { backgroundTrigger: { kind: 'schedule', id: 'synthetic' } } }), 'owner');
  assert.equal(make('memory-off', { conversation: { memory: 'off' } }), 'owner');
});

test('external-agent turns never receive the owner instructions or curated memory; local turns do', async (t) => {
  const f = await setup(t);
  const local = f.workspace.createConversation(f.project.id);
  const localPrompt = await promptFor(t, f, local.id);
  assert.match(localPrompt, /SYNTHETIC_OWNER_INSTRUCTION/);
  assert.match(localPrompt, /SYNTHETIC_CURATED_PREFERENCE/);

  const outside = f.workspace.createConversation(f.project.id);
  t.mock.restoreAll();
  const outsidePrompt = await promptFor(t, f, outside.id, {
    permissionMode: 'read-only',
    permissionOrigin: { mode: 'read-only', source: 'external' },
  });
  assert.ok(outsidePrompt.length > 0);
  assert.doesNotMatch(outsidePrompt, /SYNTHETIC_CURATED_PREFERENCE|SYNTHETIC_OWNER_INSTRUCTION/);
});

// --- Should-Fix #5: agent project notes stay out of the user's project memory and its trust level ---

test('agent project notes live apart from the user project memory and are labeled below it', async (t) => {
  const f = await setup(t);
  f.workspace.store.setMemory(f.project.id, 'SYNTHETIC_USER_PROJECT_MEMORY');
  const conversation = f.workspace.createConversation(f.project.id);
  const written = f.memory.applyToolMutation(
    { ...owner, conversationId: conversation.id, projectId: f.project.id, projectScope: f.project.scope },
    { action: 'add', target: 'project', content: 'SYNTHETIC_AGENT_PROJECT_NOTE' },
  );
  assert.equal(written.ok, true);
  // The project memory the user edits is untouched: no agent text, no PugPort block markers.
  assert.equal(f.workspace.store.memory(f.project.id).content, 'SYNTHETIC_USER_PROJECT_MEMORY');
  assert.match(
    readFileSync(join(f.controller.dataDir, 'memory', `project-${f.project.id}.md`), 'utf8'),
    /AGENT_PROJECT_NOTE/,
  );

  const prompt = await promptFor(t, f, conversation.id);
  const userSection = prompt.slice(prompt.indexOf('用户维护的项目记忆：'));
  assert.match(userSection, /^用户维护的项目记忆：\nSYNTHETIC_USER_PROJECT_MEMORY\n/);
  assert.match(prompt, /智能体整理的跨会话项目笔记（供参考，不高于当前指令）：\n.*SYNTHETIC_AGENT_PROJECT_NOTE/);
  assert.doesNotMatch(userSection.split('\n\n')[0]!, /SYNTHETIC_AGENT_PROJECT_NOTE|pugport:/);
  assert.throws(() => fileProjectMemory(f.controller.dataDir).read('../escape'), /Invalid project id/);
});

test('project memory is not read into a new workflow when memory is off: memoryRevision stays absent', async (t) => {
  const f = await setup(t);
  const conversation = f.workspace.createConversation(f.project.id);
  await f.workspace.setConversationMemory(conversation.id, true);
  t.mock.method(codexAdapter, 'execute', async () => result('completed', 'Done'));
  const sent = await f.workspace.send(conversation.id, { ...input, runtimeId: 'mock' });
  const finished = await settledWorkflow(f.workspace, sent.workflow!.id);
  assert.equal(finished.memoryRevision, undefined);
  const on = f.workspace.createConversation(f.project.id);
  const second = await f.workspace.send(on.id, { ...input, runtimeId: 'mock' });
  assert.equal(typeof (await settledWorkflow(f.workspace, second.workflow!.id)).memoryRevision, 'number');
});

// --- Must-Fix #2 / Should-Fix #6: completed replies keep their story counts and memory notices ---

const at = (sec: number) => new Date(Date.UTC(2026, 11, 9, 10, 0, sec)).toISOString();
function finishedRun(): RunRecord {
  const tool = (seq: number, status: string, extra: Record<string, unknown> = {}) => ({
    seq,
    at: at(seq),
    type: 'tool' as const,
    data: {
      tool: 'read_file',
      toolCallId: 'call-read',
      status,
      arguments: { path: '/synthetic/project/a.ts' },
      ...extra,
    },
  });
  return {
    id: 'run-story',
    workflowId: 'wf-story',
    prompt: 'synthetic prompt',
    projectPath: '/synthetic/project',
    kind: 'routine',
    status: 'completed',
    startedAt: at(0),
    endedAt: at(30),
    output: 'Done.',
    route: {
      runtimeId: 'mock',
      model: 'mock-model',
      kind: 'routine',
      targetTier: 'standard',
      reasons: [],
      warnings: [],
    },
    events: [
      tool(1, 'started'),
      tool(2, 'completed', { result: 'export const a = 1;' }),
      {
        seq: 3,
        at: at(3),
        type: 'status',
        text: '已记住：偏好简短回复',
        data: {
          source: 'pugport',
          kind: 'memory-write',
          detail: { rollbackId: 'rb-1', target: 'user', action: 'add', summary: '偏好简短回复', at: at(3) },
        },
      },
    ],
  } as RunRecord;
}

test('a run summary keeps bounded story counts and memory notices that its dropped events would have shown', (t) => {
  const run = finishedRun();
  const live = deriveStoryTrajectory({ run });
  const summary = summarizeRun(run);
  assert.deepEqual(summary.events, []);
  assert.equal(summary.storySummary?.stepCount, live.summary.stepCount);
  assert.ok(summary.storySummary!.stepCount >= 2, 'tool step + answer step, not a misleading "1 步"');
  assert.equal(summary.storySummary?.toolCallCount, 1);
  assert.equal(summary.storySummary?.sourceCount, live.summary.sourceCount);
  assert.equal(summary.storySummary?.durationMs, 30_000);
  assert.equal(summary.storySummary?.outcome, 'completed');
  assert.deepEqual(
    summary.memoryNotices?.map((notice) => [notice.rollbackId, notice.target, notice.summary]),
    [['rb-1', 'user', '偏好简短回复']],
  );
  // No prompt, output or file path enters the bounded summary.
  assert.doesNotMatch(JSON.stringify(summary.storySummary), /synthetic|export const/);
  // The broadcast summary (no events) derives the same strip text as the live run did.
  assert.equal(deriveStoryTrajectory({ run: summary }).summary.compactText, live.summary.compactText);
  const html = renderToStaticMarkup(createElement(StorySummaryStrip, { run: summary }));
  assert.match(html, new RegExp(`${live.summary.stepCount} 步`));
  // A running run is not summarized into counts yet.
  assert.equal(summarizeRun({ ...run, status: 'running' }).storySummary, undefined);
  // An unusual run shape never stops saveRun.
  const store = new Store(join(fixture(t).directory, 'store'));
  try {
    assert.doesNotThrow(() => store.saveRun({ ...run, id: 'odd', route: {} as RunRecord['route'] }));
  } finally {
    store.close();
  }
});

test('undo state follows the server: an undone notice stays undone after reload and refused undos are not offered', async (t) => {
  const f = fixture(t);
  const run = finishedRun();
  f.controller.store.saveRun(run);
  f.controller.markMemoryNoticeUndone(run.id, 'rb-1', at(40));
  const reloaded = f.controller.store.runSummaries().find((item) => item.id === run.id)!;
  assert.deepEqual(
    runMemoryNotices(reloaded).map((notice) => notice.undoneAt),
    [at(40)],
  );
  // Live events without undoneAt never resurrect the undo once the run records it.
  assert.equal(runMemoryNotices(f.controller.store.storedRun(run.id))[0]?.undoneAt, at(40));
  const undone = renderToStaticMarkup(
    createElement(MemoryWriteToast, { notice: runMemoryNotices(reloaded)[0]!, onUndo() {} }),
  );
  assert.match(undone, /已撤销/);
  assert.doesNotMatch(undone, /<button/);
  const refused = renderToStaticMarkup(
    createElement(MemoryWriteToast, {
      notice: { ...runMemoryNotices(run)[0]! },
      unavailable: '该记忆条目已被后续修改或删除，无法自动撤销。',
      onUndo() {},
    }),
  );
  assert.match(refused, /无法撤销/);
  assert.doesNotMatch(refused, /<button/);
});

test('the memory tool records notices on the run itself, bounded, so they outlive the event window', (t) => {
  const f = fixture(t);
  const run = { ...finishedRun(), events: [] };
  f.controller.store.saveRun(run);
  for (let index = 0; index < 25; index++)
    f.controller.recordRunEvent(run.id, {
      at: at(index),
      type: 'status',
      text: `note ${index}`,
      data: {
        source: 'pugport',
        kind: 'memory-write',
        detail: { rollbackId: `rb-${index}`, target: 'memory', action: 'add', summary: `note ${index}`, at: at(index) },
      },
    });
  const stored = f.controller.store.storedRun(run.id)!;
  assert.equal(stored.memoryNotices?.length, 20);
  assert.equal(stored.memoryNotices?.at(-1)?.rollbackId, 'rb-24');
});

// --- Should-Fix #9 / #6: memory writes refuse executors; undo reports back to the run and 409s carry a reason ---

test('memory write routes refuse PugPort executors, keep reads open, and report saves and undos', async (t) => {
  const f = fixture(t);
  const memory = new PersonalMemoryService(f.controller.dataDir);
  const saved: string[] = [];
  const undone: MemoryRollbackEntry[] = [];
  const app = express();
  app.use(express.json());
  const { refuseExecutors } = callerGuards(async () => false);
  app.use('/api/memory', refuseExecutors);
  registerMemoryRoutes(app, {
    memory,
    onUserInstructionsSaved: (content) => saved.push(content),
    onRollbackUndone: (entry) => undone.push(entry),
  });
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const executor = { 'content-type': 'application/json', 'x-pugport-executor': '1' };
  const owner = { 'content-type': 'application/json' };
  const writes: [string, string, unknown][] = [
    ['PUT', '/api/memory/user-instructions', { content: 'Executor text' }],
    ['POST', '/api/memory/entries', { action: 'add', target: 'memory', content: 'Executor fact' }],
    ['POST', '/api/memory/rollback/any-id/undo', {}],
    ['POST', '/api/memory/clear', {}],
  ];
  for (const [method, path, body] of writes) {
    const response = await fetch(base + path, { method, headers: executor, body: JSON.stringify(body) });
    assert.equal(response.status, 403, `${method} ${path}`);
  }
  assert.equal(memory.readFile('user').ownerBlock, '');
  assert.equal(memory.readFile('memory').entries.length, 0);
  assert.equal((await fetch(`${base}/api/memory/overview`, { headers: executor })).status, 200);

  const put = await fetch(`${base}/api/memory/user-instructions`, {
    method: 'PUT',
    headers: owner,
    body: JSON.stringify({ content: 'Owner text' }),
  });
  assert.equal(put.status, 200);
  assert.deepEqual(saved, ['Owner text']);

  const added = memory.applyToolMutation(
    { conversationId: 'c', projectScope: 'chat', permissionOriginSource: 'user', runId: 'run-1' },
    { action: 'add', target: 'memory', content: 'Agent fact' },
  );
  assert.equal(added.ok, true);
  const rollbackId = added.ok ? added.rollback.id : '';
  const first = await fetch(`${base}/api/memory/rollback/${rollbackId}/undo`, { method: 'POST', headers: owner });
  assert.equal(first.status, 200);
  assert.equal(undone[0]?.runId, 'run-1');
  assert.equal(typeof undone[0]?.undoneAt, 'string');
  // Undoing again is idempotent (already undone).
  assert.equal(
    (await fetch(`${base}/api/memory/rollback/${rollbackId}/undo`, { method: 'POST', headers: owner })).status,
    200,
  );
  // An undo the log cannot honour answers 409 with a readable reason the reply footer shows.
  const missing = await fetch(`${base}/api/memory/rollback/no-such-id/undo`, { method: 'POST', headers: owner });
  assert.equal(missing.status, 409);
  assert.match(((await missing.json()) as { error: string }).error, /未找到/);
});

test('main.ts guards memory and bots writes before their routes and syncs settings into USER.md', () => {
  const source = readFileSync(join(import.meta.dirname, '..', 'src', 'server', 'main.ts'), 'utf8');
  const guard = source.indexOf("app.use('/api/memory', refuseExecutors);");
  assert.ok(guard > 0 && guard < source.indexOf('registerMemoryRoutes(app, {'));
  assert.ok(source.indexOf("app.use('/api/bots', refuseExecutors);") < source.indexOf('botRoutes(app'));
  assert.match(
    source,
    /if \(patch\.globalInstructions !== undefined\) personalMemory\.updateUserOwnerBlock\(patch\.globalInstructions\);/,
  );
  assert.match(source, /projectMemory: fileProjectMemory\(dataDir\)/);
});

// --- Round 2 blocking: account sync inbound globalInstructions reaches USER.md and the next turn ---

test('account sync updating or clearing personal instructions reaches GET /api/memory and the next turn', async (t) => {
  const f = fixture(t);
  const path = join(f.directory, 'project');
  mkdirSync(path);
  const project = await f.workspace.createProject(path);
  const memory = new PersonalMemoryService(f.controller.dataDir);
  f.workspace.personalMemory = memory;
  f.controller.settings.globalInstructions = 'SYNTHETIC_FIRST_COMPUTER';
  const app = express();
  app.use(express.json());
  registerMemoryRoutes(app, { memory, getGlobalInstructions: () => f.controller.settings.globalInstructions });
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const ownerBlock = async () =>
    ((await (await fetch(`${base}/api/memory/overview`)).json()) as { user: { ownerBlock: string } }).user.ownerBlock;
  const conversation = f.workspace.createConversation(project.id);
  let prompt = '';
  t.mock.method(codexAdapter, 'execute', async (ctx: ExecuteContext) => {
    prompt += ctx.input.prompt;
    return result('completed', 'Done');
  });
  const turn = async () => {
    prompt = '';
    const sent = await f.workspace.send(conversation.id, { ...input, runtimeId: 'mock' });
    await settledWorkflow(f.workspace, sent.workflow!.id);
    return prompt;
  };
  // The first turn migrates the legacy setting; from then on USER.md is what the prompt reads.
  assert.match(await turn(), /SYNTHETIC_FIRST_COMPUTER/);
  assert.equal(await ownerBlock(), 'SYNTHETIC_FIRST_COMPUTER');

  // What main.ts's account sync `applied` callback does with settings from another computer.
  const applied = (globalInstructions: string | undefined) => {
    const incoming: Record<string, unknown> = { ...f.controller.settings };
    if (globalInstructions === undefined) delete incoming.globalInstructions;
    else incoming.globalInstructions = globalInstructions;
    replaceSyncedSettings(f.controller.settings, incoming as never);
    syncOwnerInstructions(memory, f.controller.settings.globalInstructions);
  };
  applied('SYNTHETIC_SYNCED_UPDATE');
  assert.equal(await ownerBlock(), 'SYNTHETIC_SYNCED_UPDATE');
  const updated = await turn();
  assert.match(updated, /SYNTHETIC_SYNCED_UPDATE/);
  assert.doesNotMatch(updated, /SYNTHETIC_FIRST_COMPUTER/);

  // Cleared on the other computer: the synced settings no longer carry the field at all.
  applied(undefined);
  assert.equal(await ownerBlock(), '');
  assert.doesNotMatch(await turn(), /SYNTHETIC_SYNCED_UPDATE|SYNTHETIC_FIRST_COMPUTER/);

  // A synced value USER.md refuses is logged and leaves the block alone; sync itself never throws.
  const logged: string[] = [];
  assert.equal(
    syncOwnerInstructions(memory, '<!-- pugport:agent-notes:start -->', (line) => logged.push(line)),
    false,
  );
  assert.equal(logged.length, 1);
  assert.equal(await ownerBlock(), '');
  assert.equal(syncOwnerInstructions(memory, ''), false, 'an unchanged value writes nothing');
});

test('main.ts creates personal memory before account sync and syncs its applied settings into USER.md', () => {
  const source = readFileSync(join(import.meta.dirname, '..', 'src', 'server', 'main.ts'), 'utf8');
  const created = source.indexOf('const personalMemory = new PersonalMemoryService(');
  assert.ok(created > 0 && created < source.indexOf('const account = new AccountService('));
  const applied = source.slice(source.indexOf('  applied: (settings) => {'));
  assert.ok(
    applied.indexOf('replaceSyncedSettings(controller.settings, settings);') <
      applied.indexOf('syncOwnerInstructions(personalMemory, controller.settings.globalInstructions);'),
  );
  assert.ok(applied.indexOf('syncOwnerInstructions(') < applied.indexOf('controller.broadcast();'));
});
