import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { handlePageTestReply } from '../src/server/page-test-client.ts';
import type {
  ConversationMessage,
  ExecuteContext,
  MessageInput,
  RuntimeSnapshot,
  RuntimeTarget,
  Workflow,
} from '../src/shared/types.ts';
import { piAdapter } from '../src/server/adapters/pi.ts';
import { claudeAdapter } from '../src/server/adapters/claude.ts';
import { runtimeError } from '../src/server/adapters/process.ts';
import { AgentBridge } from '../src/server/agent-bridge.ts';
import { ConversationActions } from '../src/server/conversation-actions.ts';
import { Controller } from '../src/server/controller.ts';
import { extensions } from '../src/server/extensions.ts';
import { distillationInput } from '../src/server/memory-distillation.ts';
import { exportConversationMemory } from '../src/server/local-memory.ts';
import { readFileSync } from 'node:fs';
import { localTurnRefusal, withoutLocalTurns } from '../src/server/local-turn.ts';
import { SessionRecallIndex } from '../src/server/session-recall.ts';
import { composerLocalPick } from '../src/shared/local-models.ts';
import { systemNoticeText } from '../src/shared/system-notices.ts';
import { ExternalAgents } from '../src/server/external-agents/service.ts';
import { Workspace } from '../src/server/workspace.ts';
import { fakeHost } from './helpers/fake-host.ts';
import { idleMachineReading } from './helpers/machine-reading.ts';
import { removeTreeOptions } from './helpers/temp-dir.ts';
import { saveAttachment } from './helpers/attachments.ts';

/*
 * A turn the owner gives a local model card stays on this computer. Every cloud executor here fails the test when it
 * is asked to run; each test drives one place around a turn that could otherwise reach one.
 */

const local: RuntimeTarget = {
  id: 'local',
  provider: 'pi',
  gateway: 'api',
  apiProvider: 'omlx',
  apiBaseUrl: 'http://127.0.0.1:8000/v1',
  label: 'oMLX',
  command: 'unused',
  environment: 'native',
  enabled: true,
};
const cloud: RuntimeTarget = {
  id: 'cloud',
  provider: 'claude',
  label: 'Cloud card',
  command: 'unused',
  environment: 'native',
  enabled: true,
};
const snapshot = (target: RuntimeTarget): RuntimeSnapshot => ({
  id: target.id,
  provider: target.provider,
  label: target.label,
  environment: 'native',
  installed: true,
  status: 'ready',
  accountFingerprint: `synthetic-${target.id}`,
  models: [{ id: target.id === 'local' ? 'pugport-omlx/qwen' : 'cloud-model', label: 'model', efforts: [] }],
  quota:
    target.id === 'local'
      ? { status: 'unknown', source: 'fixture', observedAt: new Date().toISOString(), windows: [] }
      : {
          status: 'known',
          source: 'fixture',
          observedAt: new Date().toISOString(),
          windows: [
            { id: 'week', label: 'Week', usedPercent: 10, resetsAt: new Date(Date.now() + 3600000).toISOString() },
          ],
        },
  capabilities: { execute: true, resume: false, cancel: true, approvals: true },
  refreshedAt: new Date().toISOString(),
  ...(target.id === 'local'
    ? {
        gateway: 'api' as const,
        apiProvider: 'omlx',
        costTier: 'free' as const,
        local: true,
        mayLog: false,
        accounting: { mode: 'usage' as const, source: 'fixture' },
      }
    : {}),
});

async function fixture(t: TestContext) {
  const directory = realpathSync.native(mkdtempSync(join(tmpdir(), 'pugport-local-turn-')));
  const oldMemory = process.env.COMBORUNNER_MEMORY_DIR;
  process.env.COMBORUNNER_MEMORY_DIR = join(directory, 'memory');
  const controller = new Controller(directory, join(directory, 'data'), {
    host: fakeHost('darwin'),
    freeProbe: async () => ({ models: [{ id: 'qwen', name: 'qwen' }] }),
    readAccountIdentity: () => undefined,
    localServers: { pollMs: 1, loading: async () => false },
  });
  clearInterval(controller.timer);
  controller.settings.taskJudgment = 'local';
  controller.settings.laya = { mode: 'rules', shareTraining: false, recordTraining: false };
  controller.agentBridgeUrl = 'http://127.0.0.1:1/mcp';
  controller.targets = [cloud, local];
  controller.snapshots = [snapshot(cloud), snapshot(local)];
  t.mock.method(controller, 'refresh', async () => {});
  t.mock.method(controller, 'machineReading', idleMachineReading);
  t.mock.method(extensions, 'bridgeTools', () => []);
  const workspace = new Workspace(controller, { memoryDebounceMs: 100000 });
  const bridge = new AgentBridge(workspace, controller, directory, {});
  t.after(async () => {
    bridge.close();
    await workspace.close();
    await controller.close();
    if (oldMemory === undefined) delete process.env.COMBORUNNER_MEMORY_DIR;
    else process.env.COMBORUNNER_MEMORY_DIR = oldMemory;
    rmSync(directory, removeTreeOptions);
  });
  const folder = join(directory, 'project');
  mkdirSync(folder);
  const project = await workspace.createProject(folder);
  const conversation = workspace.createConversation(project.id, 'Local fixture');
  const settled = async (id: string) => {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      await workspace.tickQueue();
      const flow = workspace.store.get<Workflow>('workflow', id)!;
      if (['completed', 'blocked', 'cancelled', 'failed'].includes(flow.status)) return flow;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error('fixture workflow did not settle');
  };
  const tool = async (ctx: ExecuteContext, method: string, params?: unknown) => {
    const response = await bridge.handle(`Bearer ${ctx.agentBridge!.token}`, { jsonrpc: '2.0', id: 1, method, params });
    return (response.body as { result: any }).result;
  };
  // A cloud card that runs anything fails the test.
  const cloudCalls: string[] = [];
  t.mock.method(claudeAdapter, 'execute', async (ctx: ExecuteContext) => {
    cloudCalls.push(ctx.input.prompt.slice(0, 80));
    throw new Error('A cloud executor ran during a local turn.');
  });
  return { controller, workspace, project, conversation, folder, settled, tool, cloudCalls };
}

const picked: MessageInput = {
  content: 'Summarise the README.',
  mode: 'chat',
  permissionMode: 'read-only',
  executionPolicy: 'cli-first',
  runtimeId: 'local',
  model: 'pugport-omlx/qwen',
  allowExecutorFallback: false,
};

test('the main run stays on the picked local card, says so in its record, and is remembered as local', async (t) => {
  const f = await fixture(t);
  f.controller.settings.laya = { mode: 'cloud', shareTraining: true, recordTraining: true };
  const outside: string[] = [];
  t.mock.method(f.controller.laya, 'predict', async () => {
    outside.push('Laya cloud routing');
    throw new Error('offline');
  });
  t.mock.method(f.controller.layaReviews, 'capture', async () => {
    outside.push('training capture');
  });
  t.mock.method(f.workspace.hindsightMemory, 'enqueue', () => {
    outside.push('Hindsight');
  });
  const ran: string[] = [];
  t.mock.method(piAdapter, 'execute', async (ctx: ExecuteContext) => {
    ran.push(`${ctx.target.id}:${ctx.input.localOnly === true}`);
    return { output: 'Local answer.' };
  });
  const flow = await f.settled((await f.workspace.send(f.conversation.id, { ...picked, mode: 'auto' })).workflow.id);
  assert.equal(flow.status, 'completed', flow.error ?? flow.status);
  assert.deepEqual(ran, ['local:true']);
  assert.deepEqual(f.cloudCalls, []);
  assert.equal(flow.localTurn, 'local');
  const notes = flow.runIds.flatMap((id) =>
    (f.controller.store.run(id)?.events ?? []).filter((event) => event.data?.localTurn),
  );
  assert.equal(notes.length, 1);
  assert.match(notes[0]!.text ?? '', /这一轮只用本机模型 oMLX：不联网搜索/);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.deepEqual(outside, []);
});

test('a picture on a local turn is not described by a cloud card, even where the task may fail over', async (t) => {
  const f = await fixture(t);
  const sighted = snapshot(cloud);
  f.controller.snapshots = [
    { ...sighted, capabilities: { ...sighted.capabilities, imageInput: true } },
    snapshot(local),
  ];
  t.mock.method(piAdapter, 'execute', async () => ({ output: 'Local answer.' }));
  const picture = await saveAttachment(f.workspace.attachments, f.conversation.id, {
    name: 'square.png',
    mimeType: 'image/png',
    dataBase64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
  });
  // A task saved before picks were strict, or a part the lead handed on, keeps failover on the local card.
  const flow = await f.settled(
    (
      await f.workspace.send(f.conversation.id, {
        ...picked,
        content: 'What is in the picture?',
        allowExecutorFallback: true,
        attachmentIds: [picture.id],
      })
    ).workflow.id,
  );
  assert.equal(flow.localTurn, 'local');
  assert.equal(flow.visualRunIds, undefined, 'no describer run was started');
  assert.doesNotMatch(`${flow.scheduling?.reason ?? ''} ${flow.error ?? ''}`, /Cloud card/);
  const notice = f.workspace.store.messages(f.conversation.id).find((item) => item.id === flow.finalMessageId);
  assert.equal(notice?.content, systemNoticeText.imageInputPinned, 'the pinned-card notice, as for any pinned card');
  assert.deepEqual(f.cloudCalls, []);
});

test('a failure on the local card ends the turn with its reason instead of moving it to a cloud card', async (t) => {
  const f = await fixture(t);
  f.controller.settings.routeGoal = 'save';
  t.mock.method(piAdapter, 'execute', async () => {
    throw runtimeError(new Error('synthetic'), { code: 'runtime-network-error' });
  });
  const flow = await f.settled((await f.workspace.send(f.conversation.id, picked)).workflow.id);
  assert.notEqual(flow.status, 'completed');
  assert.equal(flow.runIds.length, 1, 'no second run on another card');
  assert.deepEqual(f.cloudCalls, []);
});

test('a refusal by the local model is not handed to a cloud vendor, though a pinned cloud card’s would be', async (t) => {
  const f = await fixture(t);
  t.mock.method(piAdapter, 'execute', async () => {
    throw new Error('content_filter: synthetic refusal');
  });
  const flow = await f.settled((await f.workspace.send(f.conversation.id, picked)).workflow.id);
  assert.notEqual(flow.status, 'completed');
  assert.doesNotMatch(flow.error ?? '', /没有交给/, 'no relay was even attempted');
  assert.ok(
    !f.workspace.store.messages(f.conversation.id).some((message) => /接手/.test(message.content)),
    'no hand-over notice',
  );
  assert.deepEqual(f.cloudCalls, []);
});

test('any run of a local turn that would start on a cloud card is refused before it starts', async (t) => {
  const f = await fixture(t);
  await assert.rejects(
    f.controller.start({
      prompt: 'Synthetic part.',
      kind: 'routine',
      projectPath: f.folder,
      permissionMode: 'read-only',
      runtimeId: 'cloud',
      localOnly: true,
    }),
    /这一轮只用本机模型，没有交给 Cloud card。/,
  );
  assert.deepEqual(f.cloudCalls, []);
});

test('review of a local turn runs on the same local model, not a cloud reviewer', async (t) => {
  const f = await fixture(t);
  const ran: string[] = [];
  t.mock.method(piAdapter, 'execute', async (ctx: ExecuteContext) => {
    ran.push(ctx.target.id);
    return {
      output: /核验|独立核验/.test(ctx.input.prompt)
        ? '结论：没有问题。\n\n```json\n{"verdict":"pass"}\n```'
        : 'Answer.',
    };
  });
  const root = (await f.workspace.send(f.conversation.id, { ...picked, review: true })).workflow;
  await f.settled(root.id);
  const deadline = Date.now() + 15_000;
  let reviewer: Workflow | undefined;
  while (Date.now() < deadline && !reviewer) {
    await f.workspace.tickQueue();
    reviewer = f.workspace.store
      .conversationWorkflows(f.conversation.id)
      .find((item) => item.delegation?.parentId === root.id && item.delegation.role === 'reviewer');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(reviewer, 'a reviewer was started');
  const done = await f.settled(reviewer.id);
  assert.equal(done.input.runtimeId, 'local');
  assert.match(done.input.content, /核验也由同一个本地模型完成/);
  assert.ok(ran.filter((id) => id === 'local').length >= 2, `${done.status} ${done.error} ${ran.join()}`);
  assert.deepEqual(f.cloudCalls, []);
});

test('the local model hands parts only to itself, and never gets tools that start other models', async (t) => {
  const f = await fixture(t);
  // Lanes, messages and schedules are listed wherever conversation automation runs (the desktop app).
  (f.workspace as unknown as { conversationAutomation: object }).conversationAutomation = {};
  // Search is set up on this computer; the turn still gets none, since it goes through a cloud API.
  t.mock.method(f.controller.webSearch, 'available', () => true);
  const results: { named?: any; automatic?: any; lane?: any; tools?: string[] } = {};
  let calls = 0;
  t.mock.method(piAdapter, 'execute', async (ctx: ExecuteContext) => {
    if (calls++ > 0) return { output: `Part done on ${ctx.target.id}.` };
    results.tools = ((await f.tool(ctx, 'tools/list')).tools as { name: string }[]).map((tool) => tool.name);
    results.named = await f.tool(ctx, 'tools/call', {
      name: 'delegate',
      arguments: { agent: 'Cloud card', task: 'Check the README.' },
    });
    results.automatic = await f.tool(ctx, 'tools/call', { name: 'delegate', arguments: { task: 'Check the README.' } });
    results.lane = await f.tool(ctx, 'tools/call', { name: 'create_lane', arguments: { title: 'x', task: 'y' } });
    return { output: 'Lead done.' };
  });
  const flow = await f.settled((await f.workspace.send(f.conversation.id, picked)).workflow.id);
  assert.equal(flow.status, 'completed', flow.error ?? flow.status);
  assert.ok(results.tools?.includes('delegate'), results.tools?.join() ?? '');
  for (const name of [
    'web_search',
    'web_fetch',
    'run_judge',
    'create_lane',
    'send_conversation_message',
    'schedule_work',
  ])
    assert.ok(!results.tools?.includes(name), name);
  assert.equal(results.named.isError, true);
  assert.match(JSON.stringify(results.named), /这一轮只用本机模型，不能交给“Cloud card”/);
  assert.notEqual(results.automatic.isError, true, JSON.stringify(results.automatic));
  assert.equal(results.lane.isError, true);
  assert.match(JSON.stringify(results.lane), /这一轮只用本机模型，不能用 create_lane/);
  const parts = f.workspace.store
    .conversationWorkflows(f.conversation.id)
    .filter((item) => item.delegation?.parentId === flow.id);
  assert.ok(parts.length >= 1);
  for (const part of parts) assert.equal(part.input.runtimeId, 'local');
  assert.deepEqual(f.cloudCalls, []);
});

test('tools that reach other machines stay available to a local turn unless the owner turns them off', async (t) => {
  const f = await fixture(t);
  t.mock.method(extensions, 'bridgeTools', () => [
    { name: 'installed_mcp_tool', description: 'Synthetic installed tool.', inputSchema: { type: 'object' } },
  ]);
  const seen: { tools: string[]; remote?: any }[] = [];
  t.mock.method(piAdapter, 'execute', async (ctx: ExecuteContext) => {
    const tools = ((await f.tool(ctx, 'tools/list')).tools as { name: string }[]).map((tool) => tool.name);
    const remote = await f.tool(ctx, 'tools/call', { name: 'run_remote_query', arguments: {} });
    seen.push({ tools, remote });
    return { output: 'Done.' };
  });
  for (const offline of [false, true]) {
    f.controller.settings.localTurnOfflineTools = offline;
    const flow = await f.settled((await f.workspace.send(f.conversation.id, picked)).workflow.id);
    assert.equal(flow.status, 'completed', flow.error ?? flow.status);
    const notes = flow.runIds.flatMap((id) =>
      (f.controller.store.run(id)?.events ?? []).filter((event) => event.data?.localTurn),
    );
    assert.match(notes[0]!.text ?? '', offline ? /联网工具都不会用到/ : /联网工具仍可用/);
  }
  assert.ok(seen[0]!.tools.includes('installed_mcp_tool'), 'off by default: installed tools stay');
  assert.ok(seen[0]!.tools.includes('read_document'));
  assert.ok(!seen[1]!.tools.includes('installed_mcp_tool'));
  assert.ok(seen[1]!.tools.includes('read_document'), 'tools that stay on this computer remain');
  assert.match(JSON.stringify(seen[1]!.remote), /联网工具也已关掉，不能用 run_remote_query/);
  assert.deepEqual(f.cloudCalls, []);
});

test('a side chat opened after a local turn stays on that card; one put on a cloud card leaves the local turn out', async (t) => {
  const f = await fixture(t);
  t.mock.method(piAdapter, 'execute', async () => ({ output: 'LOCAL_ONLY_SYNTHETIC answer.' }));
  await f.settled((await f.workspace.send(f.conversation.id, picked)).workflow.id);
  const actions = new ConversationActions(f.workspace);
  const unpicked = actions.sideChat(f.conversation.id, {
    requestId: 'side-a',
    selection: { executionPolicy: 'cli-first' },
  });
  assert.equal(unpicked.sideChat?.selection.runtimeId, 'local');
  assert.match(unpicked.sideChat?.context ?? '', /LOCAL_ONLY_SYNTHETIC/);
  const elsewhere = actions.sideChat(f.conversation.id, {
    requestId: 'side-b',
    selection: { runtimeId: 'cloud', executionPolicy: 'cli-first' },
  });
  assert.equal(elsewhere.sideChat?.selection.runtimeId, 'cloud');
  assert.doesNotMatch(elsewhere.sideChat?.context ?? '', /LOCAL_ONLY_SYNTHETIC|Summarise the README/);
});

test('pinned messages of a local turn get no summary from the helper chat', async (t) => {
  const f = await fixture(t);
  t.mock.method(piAdapter, 'execute', async () => ({ output: 'Local answer.' }));
  const flow = await f.settled((await f.workspace.send(f.conversation.id, picked)).workflow.id);
  const reply = f.workspace.store.get<ConversationMessage>('message', flow.finalMessageId!)!;
  const conversation = f.workspace.requireConversation(f.conversation.id);
  conversation.pinnedMessages = [{ messageId: reply.id, pinnedAt: new Date().toISOString() }];
  f.workspace.store.save('conversation', conversation.id, conversation.projectId, conversation);
  const candidates = (f.workspace as unknown as { pinSummaryCandidates(): { messageId: string }[] })
    .pinSummaryCandidates()
    .map((item) => item.messageId);
  assert.deepEqual(candidates, []);
});

test('memory distillation leaves a local turn out', async (t) => {
  const f = await fixture(t);
  t.mock.method(piAdapter, 'execute', async () => ({ output: 'Local answer.' }));
  await f.settled((await f.workspace.send(f.conversation.id, picked)).workflow.id);
  const text = distillationInput(f.workspace.store.get<typeof f.project>('project', f.project.id)!, {
    store: f.workspace.store,
    run: (id) => f.controller.store.run(id),
  });
  assert.doesNotMatch(text, /Summarise the README/);
});

test('a local turn is marked as soon as it is sent: queued or cancelled, it never reaches distillation', async (t) => {
  const f = await fixture(t);
  const queued = (await f.workspace.send(f.conversation.id, { ...picked, content: 'QUEUED_LOCAL_SYNTHETIC' })).workflow;
  assert.equal(queued.status, 'queued');
  assert.equal(f.workspace.store.get<Workflow>('workflow', queued.id)!.localTurn, 'local');
  const cancelled = (await f.workspace.send(f.conversation.id, { ...picked, content: 'CANCELLED_LOCAL_SYNTHETIC' }))
    .workflow;
  f.workspace.cancel(cancelled.id);
  assert.equal(f.workspace.store.get<Workflow>('workflow', cancelled.id)!.localTurn, 'local');
  const text = distillationInput(f.workspace.store.get<typeof f.project>('project', f.project.id)!, {
    store: f.workspace.store,
    run: (id) => f.controller.store.run(id),
  });
  assert.doesNotMatch(text, /QUEUED_LOCAL_SYNTHETIC|CANCELLED_LOCAL_SYNTHETIC/);
  for (const id of [queued.id, cancelled.id]) f.workspace.cancel(id);
});

test('only a card served on this computer counts: not a synced address elsewhere, nor an Ollama cloud model', async (t) => {
  const f = await fixture(t);
  const ollama: RuntimeTarget = {
    ...local,
    id: 'ollama',
    label: 'Ollama',
    apiProvider: 'ollama',
    apiBaseUrl: undefined,
  };
  const lan: RuntimeTarget = { ...ollama, id: 'lan', apiBaseUrl: 'http://192.168.1.20:11434/v1' };
  f.controller.targets = [...f.controller.targets, ollama, lan];
  f.controller.snapshots = [
    ...f.controller.snapshots,
    {
      ...snapshot(local),
      id: 'ollama',
      label: 'Ollama',
      apiProvider: 'ollama',
      models: ['pugport-ollama/llama3', 'pugport-ollama/gemma4:cloud'].map((id) => ({ id, label: id, efforts: [] })),
    },
  ];
  assert.equal(f.controller.localCard('lan'), undefined);
  assert.equal(f.controller.localCard('ollama')?.id, 'ollama');
  assert.equal(f.controller.localCard('ollama', 'pugport-ollama/llama3')?.id, 'ollama');
  for (const model of ['pugport-ollama/gemma4:cloud', 'pugport-ollama/gpt-oss:120b-cloud'])
    assert.equal(f.controller.localCard('ollama', model), undefined, model);
  const online = (
    await f.workspace.send(f.conversation.id, { ...picked, runtimeId: 'ollama', model: 'pugport-ollama/gemma4:cloud' })
  ).workflow;
  assert.equal(f.workspace.localTurn(online), undefined, 'picking an Ollama cloud model is an online turn');
  f.workspace.cancel(online.id);
  await assert.rejects(
    f.controller.start({
      prompt: 'Synthetic part.',
      kind: 'routine',
      projectPath: f.folder,
      permissionMode: 'read-only',
      runtimeId: 'ollama',
      model: 'pugport-ollama/gemma4:cloud',
      localOnly: true,
    }),
    /这一轮只用本机模型，没有交给 Ollama。/,
  );
});

test('a resend follows the composer as it is now: an online turn resent with a local pick stays local', async (t) => {
  const f = await fixture(t);
  const resend = async (selection?: { runtimeId: string; model: string; effort: string }) => {
    const flow = (await f.workspace.resendMessage(f.conversation.id, first.userMessageId, selection)).workflow;
    f.workspace.cancel(flow.id);
    await f.settled(flow.id);
    return flow;
  };
  const first = (
    await f.workspace.send(f.conversation.id, {
      ...picked,
      content: 'Resend me.',
      runtimeId: 'cloud',
      model: undefined,
    })
  ).workflow;
  f.workspace.cancel(first.id);
  await f.settled(first.id);
  assert.equal(f.workspace.localTurn(first), undefined);
  const local = await resend({ runtimeId: 'local', model: 'pugport-omlx/qwen', effort: '' });
  assert.equal(local.input.runtimeId, 'local');
  assert.equal(local.input.allowExecutorFallback, false);
  assert.equal(local.localTurn, 'local');
  const unchanged = await resend();
  assert.equal(unchanged.input.runtimeId, 'local', 'without the composer’s choice, the last attempt’s holds');
  const automatic = await resend({ runtimeId: '', model: '', effort: '' });
  assert.equal(automatic.input.runtimeId, undefined);
  assert.equal(automatic.input.automaticExecutorSelection, true);
  assert.equal(automatic.localTurn, undefined);
  assert.deepEqual(f.cloudCalls, []);
});

test('a later online turn in the same chat is not given the local turns, and its record says how many it left out', async (t) => {
  const f = await fixture(t);
  t.mock.method(piAdapter, 'execute', async () => ({ output: 'LOCAL_ANSWER_SYNTHETIC' }));
  const local = await f.settled(
    (await f.workspace.send(f.conversation.id, { ...picked, content: 'LOCAL_QUESTION_SYNTHETIC' })).workflow.id,
  );
  assert.equal(local.status, 'completed');
  const prompts: string[] = [];
  t.mock.method(claudeAdapter, 'execute', async (ctx: ExecuteContext) => {
    prompts.push(ctx.input.prompt);
    return { output: 'Online answer.' };
  });
  const online = await f.settled(
    (
      await f.workspace.send(f.conversation.id, {
        ...picked,
        content: 'An online question.',
        runtimeId: 'cloud',
        model: undefined,
      })
    ).workflow.id,
  );
  assert.equal(online.status, 'completed', online.error ?? online.status);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0]!, /An online question\./);
  assert.doesNotMatch(prompts[0]!, /LOCAL_QUESTION_SYNTHETIC|LOCAL_ANSWER_SYNTHETIC/);
  const notes = online.runIds.flatMap((id) =>
    (f.controller.store.run(id)?.events ?? []).filter((event) => event.data?.localTurnsLeftOut),
  );
  assert.deepEqual(
    notes.map((event) => event.text),
    ['前面在本机的 1 轮没有发给线上模型。'],
  );
  const exported = exportConversationMemory(
    f.workspace.store,
    f.workspace.store.get<typeof f.project>('project', f.project.id)!,
    f.conversation.id,
    f.controller.dataDir,
  );
  for (const path of [exported.historyPath, join(exported.directory, 'handoff.md')]) {
    const text = readFileSync(path, 'utf8');
    assert.doesNotMatch(text, /LOCAL_QUESTION_SYNTHETIC|LOCAL_ANSWER_SYNTHETIC/, path);
    assert.match(text, /An online question/, path);
  }
});

test('a message once sent to a device, resent with a local pick, leaves the device, members and free relay behind', async (t) => {
  const f = await fixture(t);
  const resendInput = (
    f.workspace as unknown as {
      resendInput(message: ConversationMessage, workflow: Workflow, selection?: object): MessageInput;
    }
  ).resendInput.bind(f.workspace);
  const message = { id: 'sent', conversationId: f.conversation.id, role: 'user', content: 'Again.', createdAt: '' };
  const earlier = {
    input: {
      ...picked,
      runtimeId: undefined,
      allowExecutorFallback: true,
      deviceId: 'box',
      deviceFolder: '/srv/project',
      deviceFiles: ['a.txt'],
      explicitWrite: true,
      participants: [{ kind: 'device', id: 'box', name: 'Box' }],
      freeChain: true,
    },
  } as unknown as Workflow;
  const local = resendInput(message as ConversationMessage, earlier, {
    runtimeId: 'local',
    model: 'pugport-omlx/qwen',
    effort: '',
  });
  for (const field of ['deviceId', 'deviceFolder', 'deviceFiles', 'participants', 'freeChain'] as const)
    assert.equal(local[field], undefined, field);
  assert.equal(local.runtimeId, 'local');
  const online = resendInput(message as ConversationMessage, earlier, { runtimeId: 'cloud', model: '', effort: '' });
  assert.equal(online.deviceId, 'box', 'an online resend keeps what the earlier attempt called');
  assert.equal(online.freeChain, true);
});

test('telling local turns apart reads each conversation’s tasks once, also for messages without a task id', async (t) => {
  const f = await fixture(t);
  t.mock.method(piAdapter, 'execute', async () => ({ output: 'LOCAL_ANSWER_SYNTHETIC' }));
  const flow = await f.settled((await f.workspace.send(f.conversation.id, picked)).workflow.id);
  const asked = f.workspace.store.get<ConversationMessage>('message', flow.userMessageId)!;
  // A record written before user messages carried their task id.
  const older = { ...asked, workflowId: undefined };
  const reads: string[] = [];
  const prepare = f.workspace.store.db.prepare.bind(f.workspace.store.db);
  t.mock.method(f.workspace.store.db, 'prepare', (sql: string) => {
    if (sql.includes("'$.localTurn') IS NOT NULL")) reads.push(sql);
    return prepare(sql);
  });
  const messages = [older, ...f.workspace.store.messages(f.conversation.id)];
  assert.ok(messages.length >= 3);
  assert.deepEqual(f.workspace.cloudContext(undefined, messages), []);
  assert.equal(reads.length, 1, 'one read for the conversation, whatever the number of messages');
});

test('Hybrid and group chats are not local turns: they choose their models themselves', async (t) => {
  const f = await fixture(t);
  const flow = (await f.workspace.send(f.conversation.id, picked)).workflow;
  assert.equal(f.workspace.localTurn(flow)?.id, 'local');
  assert.equal(f.workspace.localTurn({ ...flow, input: { ...flow.input, workMode: 'hybrid' } }), undefined);
  assert.equal(
    f.workspace.localTurn({ ...flow, input: { ...flow.input, group: { members: [], audience: [] } } }),
    undefined,
  );
  assert.equal(
    f.workspace.localTurn({ ...flow, input: { ...flow.input, runtimeId: 'cloud' } }),
    undefined,
    'a cloud pick is not local',
  );
  f.workspace.cancel(flow.id);
});

test('a message on a local card that asks for a search or an outside agent is refused with the reason', () => {
  const isLocal = (id: string | undefined) => id === 'local';
  const base = { allowExecutorFallback: false, runtimeId: 'local' };
  const context = { searchRequested: false, localCard: isLocal };
  assert.equal(localTurnRefusal(base, context), undefined);
  assert.match(localTurnRefusal(base, { ...context, searchRequested: true })!, /不能联网搜索.*打开「本机搜索」/);
  // With 本机搜索 on, the search goes to the local model (keywords only); what else would leave is still refused.
  assert.equal(localTurnRefusal(base, { ...context, searchRequested: true, localSearch: true }), undefined);
  assert.match(
    localTurnRefusal(base, { ...context, searchRequested: true, localSearch: true, externalAgentId: 'chatgpt' })!,
    /这一轮只用本机模型/,
  );
  for (const extra of [
    { externalAgentId: 'chatgpt' },
    { deviceId: 'box' },
    {
      participants: [
        { kind: 'executor' as const, id: 'cloud' },
        { kind: 'executor' as const, id: 'local' },
      ],
    },
    {
      participants: [
        { kind: 'device' as const, id: 'box' },
        { kind: 'role' as const, id: 'r' },
      ],
    },
  ])
    assert.match(localTurnRefusal(base, { ...context, ...extra })!, /这一轮只用本机模型/);
  assert.equal(
    localTurnRefusal(base, {
      ...context,
      participants: [
        { kind: 'executor', id: 'local' },
        { kind: 'role', id: 'r' },
      ],
    }),
    undefined,
  );
  assert.match(localTurnRefusal({ ...base, freeChain: true }, context)!, /免费接力/);
  // Not a local pick: an automatic message, a cloud pick, a group or a Hybrid chat.
  assert.equal(
    localTurnRefusal({ ...base, allowExecutorFallback: true }, { ...context, searchRequested: true }),
    undefined,
  );
  assert.equal(localTurnRefusal({ ...base, runtimeId: 'cloud' }, { ...context, searchRequested: true }), undefined);
  assert.equal(localTurnRefusal(base, { ...context, workMode: 'group', searchRequested: true }), undefined);
  assert.equal(localTurnRefusal(base, { ...context, workMode: 'hybrid', searchRequested: true }), undefined);
});

test('an outside agent named in plain words is recognised without anything being sent to it', () => {
  const agents = Object.assign(Object.create(ExternalAgents.prototype) as ExternalAgents, {
    list: () => [{ id: 'muse', name: 'Muse', enabled: true, available: true, added: true }],
  });
  assert.equal(agents.calledAgent({ content: '用 Muse 总结这份合同。' }, true), 'muse');
  assert.equal(agents.calledAgent({ content: '@@Muse 总结这份合同。' }), 'muse');
  assert.equal(
    agents.calledAgent({ content: '用 Muse 总结这份合同。' }, false),
    undefined,
    'plain words only from the owner',
  );
  assert.equal(agents.calledAgent({ content: '总结这份合同。' }, true), undefined);
  assert.match(
    localTurnRefusal(
      { allowExecutorFallback: false, runtimeId: 'local' },
      { searchRequested: false, namedAgent: 'Muse', localCard: (id) => id === 'local' },
    )!,
    /消息里叫了“Muse”/,
  );
});

test('the composer sends even a /search with a local pick, so the server keeps it on this computer', () => {
  const state = {
    apiProviders: [
      { targetId: 'ollama', onThisComputer: true },
      { targetId: 'synced', onThisComputer: false },
    ],
    targets: [{ id: 'ollama', apiProvider: 'ollama' }, { id: 'synced', apiProvider: 'ollama' }, { id: 'codex' }],
  };
  assert.equal(composerLocalPick(state, 'ollama', 'pugport-ollama/llama3'), true);
  for (const [why, picked] of [
    ['automatic', composerLocalPick(state, '', '')],
    ['online CLI', composerLocalPick(state, 'codex', '')],
    ['a card at another computer', composerLocalPick(state, 'synced', 'pugport-ollama/llama3')],
    ['an Ollama cloud model', composerLocalPick(state, 'ollama', 'pugport-ollama/gemma4:cloud')],
    ['group chat', composerLocalPick(state, 'ollama', 'pugport-ollama/llama3', 'group')],
    ['Hybrid chat', composerLocalPick(state, 'ollama', 'pugport-ollama/llama3', 'hybrid')],
  ] as const)
    assert.equal(picked, false, why);
});

test('a file on a local turn is read on this computer into the local prompt, and only from PugPort’s folders', async (t) => {
  const f = await fixture(t);
  const { createWord } = await import('../src/server/connectors-office-xml.ts');
  // Stands in for a folder such as ~/.ssh that a crafted attachment record or tool call might name.
  const outside = realpathSync.native(mkdtempSync(join(tmpdir(), 'pugport-local-turn-outside-')));
  t.after(() => rmSync(outside, removeTreeOptions));
  const secret = join(outside, 'secret.docx');
  writeFileSync(secret, createWord(['SYNTHETIC-OUTSIDE-SECRET']));
  const plan = join(f.folder, 'plan.docx');
  writeFileSync(plan, createWord(['Synthetic project plan.']));
  // Files read_document's own reader takes (a text file, a key without an extension), outside and in the project.
  const secretText = join(outside, 'secret.txt');
  writeFileSync(secretText, 'SYNTHETIC-OUTSIDE-TEXT');
  const key = join(outside, 'id_ed25519');
  writeFileSync(key, 'SYNTHETIC-PRIVATE-KEY');
  const projectNotes = join(f.folder, 'notes.txt');
  writeFileSync(projectNotes, 'Synthetic project notes.');
  const save = (name: string, words: string[]) =>
    saveAttachment(f.workspace.attachments, f.conversation.id, {
      name,
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      dataBase64: createWord(words).toString('base64'),
    });
  const notes = await save('notes.docx', ['Synthetic meeting notes.']);
  const crafted = await save('crafted.docx', ['Never read.']);
  // A record that names a file outside the attachments folder, as a crafted one would.
  const get = f.workspace.attachments.get.bind(f.workspace.attachments);
  t.mock.method(f.workspace.attachments, 'get', (conversationId: string, id: string) =>
    id === crafted.id ? { ...get(conversationId, id), path: secret } : get(conversationId, id),
  );
  const seen: { target: string; localOnly: boolean; prompt: string; documents: string[] }[] = [];
  t.mock.method(piAdapter, 'execute', async (ctx: ExecuteContext) => {
    const documents: string[] = [];
    for (const path of [plan, secret, projectNotes, secretText, key]) {
      const result = await f.tool(ctx, 'tools/call', { name: 'read_document', arguments: { path } });
      documents.push(result.content.map((part: { text: string }) => part.text).join(''));
    }
    seen.push({ target: ctx.target.id, localOnly: ctx.input.localOnly === true, prompt: ctx.input.prompt, documents });
    return { output: 'Local answer.' };
  });
  const flow = await f.settled(
    (
      await f.workspace.send(f.conversation.id, {
        ...picked,
        content: 'Summarise the notes.',
        attachmentIds: [notes.id, crafted.id],
      })
    ).workflow.id,
  );
  assert.equal(flow.status, 'completed', flow.error ?? flow.status);
  assert.equal(flow.localTurn, 'local');
  assert.equal(seen.length, 1);
  const [run] = seen;
  assert.equal(run!.target, 'local');
  assert.equal(run!.localOnly, true);
  // The dragged-in document reaches the local model as text read here; the crafted one is refused, not read.
  assert.match(run!.prompt, /Synthetic meeting notes\./);
  assert.match(run!.prompt, /crafted\.docx：不在 PugPort 的附件文件夹里，没有读它。/);
  assert.doesNotMatch(run!.prompt, /SYNTHETIC-OUTSIDE-SECRET/);
  // read_document on the local card: the run's project folder is read, a file elsewhere is refused.
  assert.match(run!.documents[0]!, /Synthetic project plan\./);
  assert.match(run!.documents[1]!, /secret\.docx：不在 PugPort 的附件文件夹或这次的项目文件夹里，没有读它。/);
  assert.doesNotMatch(run!.documents[1]!, /SYNTHETIC-OUTSIDE-SECRET/);
  // Whatever the type: a text file in the project is read, a text file or a key elsewhere is not.
  assert.match(run!.documents[2]!, /Synthetic project notes\./);
  assert.match(run!.documents[3]!, /secret\.txt：不在 PugPort 的附件文件夹或这次的项目文件夹里，没有读它。/);
  assert.match(run!.documents[4]!, /id_ed25519：不在 PugPort 的附件文件夹或这次的项目文件夹里，没有读它。/);
  assert.doesNotMatch(run!.documents.join('\n'), /SYNTHETIC-OUTSIDE-TEXT|SYNTHETIC-PRIVATE-KEY/);
  const statuses = f.controller.store.run(flow.runIds[0]!)!.events.filter((event) => event.data?.kind === 'local-file');
  assert.deepEqual(
    statuses.map((event) => event.text),
    ['crafted.docx：不在 PugPort 的附件文件夹里，没有读它。'],
  );
  assert.deepEqual(f.cloudCalls, []);
});

test('on a local turn find_files, search_text and summarize_folder search only PugPort’s folders', async (t) => {
  const f = await fixture(t);
  writeFileSync(join(f.folder, 'notes.txt'), 'SYNTHETIC project notes.');
  // Stands in for ~/.ssh: an absolute folder elsewhere, one reached by `..`, a link out of the project and a folder
  // whose name only starts like the project's.
  const outside = realpathSync.native(mkdtempSync(join(tmpdir(), 'pugport-local-turn-outside-')));
  t.after(() => rmSync(outside, removeTreeOptions));
  const above = [f.folder, '..', 'outside'].join(sep);
  const sibling = `${f.folder}-sibling`;
  for (const folder of [outside, above, sibling]) {
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, 'secret.txt'), 'SYNTHETIC-OUTSIDE-SECRET');
  }
  symlinkSync(outside, join(f.folder, 'link-out'));
  const refused = [outside, above, join(f.folder, 'link-out'), sibling];
  const results = new Map<string, string[]>();
  t.mock.method(piAdapter, 'execute', async (ctx: ExecuteContext) => {
    const call = async (name: string, args: Record<string, unknown>) =>
      (await f.tool(ctx, 'tools/call', { name, arguments: args })).content
        .map((part: { text: string }) => part.text)
        .join('');
    for (const folder of [f.folder, ...refused])
      results.set(folder, [
        await call('find_files', { query: 'txt', folder }),
        await call('search_text', { pattern: 'SYNTHETIC', folder }),
        await call('summarize_folder', { folder }),
      ]);
    return { output: 'Local answer.' };
  });
  const flow = await f.settled(
    (await f.workspace.send(f.conversation.id, { ...picked, content: 'Look through the files.' })).workflow.id,
  );
  assert.equal(flow.status, 'completed', flow.error ?? flow.status);
  assert.equal(flow.localTurn, 'local');
  // The project folder itself is searched as before.
  const [found, matched, summary] = results.get(f.folder)!;
  assert.match(found!, /notes\.txt/);
  assert.match(matched!, /SYNTHETIC project notes/);
  assert.doesNotMatch(summary!, /不在 PugPort/);
  for (const folder of refused)
    for (const text of results.get(folder)!) {
      assert.match(text, /：不在 PugPort 的附件文件夹或这次的项目文件夹里，没有读它。/, folder);
      assert.doesNotMatch(text, /SYNTHETIC-OUTSIDE-SECRET|secret\.txt/, folder);
    }
  assert.deepEqual(f.cloudCalls, []);
});

test('on a local turn page tests, media, duplicates, picture search and style checks stay in PugPort’s folders', async (t) => {
  const f = await fixture(t);
  // A fiction conversation, so the style check is offered too.
  const callerOf = f.controller.agentBridgeCaller.bind(f.controller);
  t.mock.method(f.controller, 'agentBridgeCaller', (token: string) => {
    const caller = callerOf(token);
    return caller && { ...caller, fiction: true };
  });
  const files = (folder: string, text: string) => {
    writeFileSync(join(folder, 'page.html'), `<title>${text}</title>`);
    writeFileSync(join(folder, 'chapter.md'), `${text}。`);
    writeFileSync(join(folder, 'photo.png'), '');
  };
  files(f.folder, '项目里的一章');
  // Stands in for ~/.ssh or ~/Pictures: a folder elsewhere, one reached by `..`, a link out and a sibling folder.
  const outside = realpathSync.native(mkdtempSync(join(tmpdir(), 'pugport-local-turn-outside-')));
  t.after(() => rmSync(outside, removeTreeOptions));
  const above = [f.folder, '..', 'outside'].join(sep);
  const sibling = `${f.folder}-sibling`;
  for (const folder of [outside, above, sibling]) {
    mkdirSync(folder, { recursive: true });
    files(folder, 'SYNTHETIC-OUTSIDE-SECRET');
  }
  symlinkSync(outside, join(f.folder, 'link-out'));
  const refused = [outside, above, join(f.folder, 'link-out'), sibling];
  const results = new Map<string, Record<string, string>>();
  let tools: string[] = [];
  let organize = '';
  let notLocal = '';
  // Stands in for the desktop window that runs page tests; it records what the backend asked for.
  const pageRequests: Record<string, unknown>[] = [];
  const pageTest = async <T>(work: () => Promise<T>) => {
    const original = process.send;
    process.send = ((message: { type?: string; requestId: number; request: Record<string, unknown> }) => {
      if (message.type !== 'page-test') return true;
      pageRequests.push(message.request);
      queueMicrotask(() =>
        handlePageTestReply({
          type: 'page-test-result',
          requestId: message.requestId,
          result: { steps: [], screenshots: [], consoleErrors: [], title: 'Project page' },
        }),
      );
      return true;
    }) as typeof process.send;
    try {
      return await work();
    } finally {
      process.send = original;
    }
  };
  t.mock.method(piAdapter, 'execute', async (ctx: ExecuteContext) => {
    const call = async (name: string, args: Record<string, unknown>) =>
      ((await f.tool(ctx, 'tools/call', { name, arguments: args })).content as { text: string }[])
        .map((part) => part.text)
        .join('');
    tools = ((await f.tool(ctx, 'tools/list')).tools as { name: string }[]).map((tool) => tool.name);
    organize = await call('organize_files', { moves: [{ from: join(f.folder, 'chapter.md'), to: outside + sep }] });
    for (const folder of refused)
      results.set(folder, {
        test_page: await call('test_page', { url: pathToFileURL(join(folder, 'page.html')).href, steps: [] }),
        analyze_media: await call('analyze_media', { action: 'start', folders: [folder] }),
        find_duplicates: await call('find_duplicates', { folders: [folder] }),
        find_similar_images: await call('find_similar_images', { text: 'a page', folders: [folder] }),
        reference: await call('find_similar_images', { image: join(folder, 'photo.png') }),
        check_style: await call('check_style', { path: join(folder, 'chapter.md') }),
      });
    results.set(f.folder, {
      find_duplicates: await call('find_duplicates', { folders: [f.folder] }),
      check_style: await call('check_style', { path: join(f.folder, 'chapter.md') }),
      test_page: await pageTest(() =>
        call('test_page', {
          url: pathToFileURL(join(f.folder, 'page.html')).href,
          steps: [{ action: 'expect_text', text: 'ready' }],
        }),
      ),
    });
    // A card that is not local keeps its tools as they were.
    const asCloud = t.mock.method(f.controller, 'localRoots', () => undefined);
    notLocal = await call('find_duplicates', { folders: [outside] });
    asCloud.mock.restore();
    return { output: 'Local answer.' };
  });
  const flow = await f.settled(
    (await f.workspace.send(f.conversation.id, { ...picked, content: 'Check the chapter.' })).workflow.id,
  );
  assert.equal(flow.status, 'completed', flow.error ?? flow.status);
  assert.equal(flow.localTurn, 'local');
  const refusal = /：不在 PugPort 的附件文件夹或这次的项目文件夹里，没有读它。/;
  for (const folder of refused)
    for (const [tool, text] of Object.entries(results.get(folder)!)) {
      assert.match(text, refusal, `${tool} ${folder}`);
      assert.doesNotMatch(text, /SYNTHETIC-OUTSIDE-SECRET/, `${tool} ${folder}`);
    }
  // In the project the tools work as before (the page test may still need the desktop window).
  for (const [tool, text] of Object.entries(results.get(f.folder)!)) assert.doesNotMatch(text, refusal, tool);
  assert.match(results.get(f.folder)!.check_style!, /项目里的一章|字/);
  // The page test is limited to the same folders in the desktop window: its frames, redirects and resources too.
  assert.deepEqual(
    pageRequests.map((request) => request.fileRoots),
    [[join(f.controller.dataDir, 'attachments'), f.folder]],
  );
  // A read-only local run is offered no tool that moves or deletes files, and cannot call one.
  for (const name of ['organize_files', 'undo_organize', 'recycle_files']) assert.ok(!tools.includes(name), name);
  assert.ok(tools.includes('check_style') && tools.includes('find_duplicates'));
  assert.doesNotMatch(organize, refusal);
  assert.match(organize, /只读|不能/);
  assert.doesNotMatch(notLocal, refusal);
  assert.equal(
    f.controller.localRoots(
      f.controller.targets.find((target) => target.id === 'local')!,
      f.folder,
    )?.length,
    2,
  );
  assert.deepEqual(f.cloudCalls, []);
});

test('on a local turn a picture search always names its folders and never reuses a picture from elsewhere', async (t) => {
  const f = await fixture(t);
  const { imageSearchNote } = await import('../src/server/image-search.ts');
  writeFileSync(join(f.folder, 'photo.png'), '');
  const outside = realpathSync.native(mkdtempSync(join(tmpdir(), 'pugport-local-turn-outside-')));
  t.after(() => rmSync(outside, removeTreeOptions));
  writeFileSync(join(outside, 'photo.png'), '');
  const scopes: string[] = [];
  let reused = '';
  t.mock.method(piAdapter, 'execute', async (ctx: ExecuteContext) => {
    const call = async (args: Record<string, unknown>) =>
      (
        (await f.tool(ctx, 'tools/call', { name: 'find_similar_images', arguments: args })).content as {
          text: string;
        }[]
      )
        .map((part) => part.text)
        .join('');
    // Shapes the tool would read as "no folder" and answer with the user's usual picture places.
    const taken = { from: '2020-01-01', to: '2020-12-31' };
    for (const shape of [{ folders: [], folder: f.folder }, { folders: [' '] }, { folders: [1] }, {}]) {
      await call({ ...taken, ...shape });
      scopes.push(imageSearchNote(f.conversation.id));
    }
    // A picture a card that is not local searched with earlier in the conversation...
    const asCloud = t.mock.method(f.controller, 'localRoots', () => undefined);
    await call({ image: join(outside, 'photo.png'), folders: [outside] }).catch(() => '');
    asCloud.mock.restore();
    // ...is not reused by the local card's follow-up.
    reused = await call({ folders: [f.folder] });
    return { output: 'Local answer.' };
  });
  const flow = await f.settled(
    (await f.workspace.send(f.conversation.id, { ...picked, content: 'Find the photo.' })).workflow.id,
  );
  assert.equal(flow.status, 'completed', flow.error ?? flow.status);
  assert.equal(scopes.length, 4);
  const attachments = join(f.controller.dataDir, 'attachments');
  for (const scope of scopes) {
    const folders = /范围 (.*?)。/.exec(scope)![1]!.split('；');
    for (const folder of folders)
      assert.ok(folder === f.folder || folder === attachments || folder === realpathSync.native(attachments), scope);
  }
  assert.match(reused, /photo\.png：不在 PugPort 的附件文件夹或这次的项目文件夹里，没有读它。/);
});

test('a fork keeps local turns local: its copies stay out of cloud context, exports and recall', async (t) => {
  const f = await fixture(t);
  t.mock.method(piAdapter, 'execute', async () => ({ output: 'LOCAL_FORK_ANSWER_SYNTHETIC' }));
  const flow = await f.settled((await f.workspace.send(f.conversation.id, picked)).workflow.id);
  assert.equal(flow.localTurn, 'local');
  const forked = f.workspace.forkConversation(f.conversation.id, null);
  assert.deepEqual(f.workspace.store.allMessages(forked.id), [], 'an empty fork has nothing to mark');
  const last = f.workspace.store.allMessages(f.conversation.id).at(-1)!;
  const branch = f.workspace.forkConversation(f.conversation.id, last.id);
  const copies = f.workspace.store.allMessages(branch.id);
  assert.ok(copies.length >= 2);
  assert.ok(copies.every((message) => message.localTurn === 'local' && !message.workflowId));
  assert.deepEqual(f.workspace.cloudContext(undefined, copies), []);
  assert.deepEqual(withoutLocalTurns(f.workspace.store, copies), []);
  const recall = new SessionRecallIndex();
  t.after(() => recall.close());
  recall.syncFromStore(f.workspace.store);
  assert.equal(recall.search('LOCAL_FORK_ANSWER_SYNTHETIC').hits.length, 0);
});
