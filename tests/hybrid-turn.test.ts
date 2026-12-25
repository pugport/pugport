import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { existsSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, sep } from 'node:path';
import { AgentBridge } from '../src/server/agent-bridge.ts';
import { claudeAdapter } from '../src/server/adapters/claude.ts';
import { codexAdapter } from '../src/server/adapters/codex.ts';
import { piAdapter, piToolArguments } from '../src/server/adapters/pi.ts';
import { Controller } from '../src/server/controller.ts';
import { ConversationActions } from '../src/server/conversation-actions.ts';
import { extensions } from '../src/server/extensions.ts';
import { Workspace } from '../src/server/workspace.ts';
import { hybridCloudTools, type HybridRoute } from '../src/shared/hybrid.ts';
import type {
  Conversation,
  ConversationMessage,
  ExecuteContext,
  MessageInput,
  RunEvent,
  RuntimeSnapshot,
  RuntimeTarget,
  Workflow,
} from '../src/shared/types.ts';
import { fakeHost } from './helpers/fake-host.ts';
import { idleMachineReading } from './helpers/machine-reading.ts';
import { removeTreeOptions } from './helpers/temp-dir.ts';

// Synthetic people and numbers; nothing here belongs to anyone.
const person = 'Wilhelmina Okafor-Lindqvist';
const colleague = 'Bartholomew Nkemelu';
const email = 'wilhelmina@fixture-mail.example';
const phone = '415-555-0142';
const cardNumber = '4242 4242 4242 4242';
const raw = [person, colleague, email, phone, cardNumber];
const placeholder = /\[\[[A-Z]+_\d+\]\]/g;
const route: HybridRoute = {
  cloud: { runtimeId: 'cloud', model: 'cloud-model' },
  local: { runtimeId: 'local', model: 'pugport-omlx/synthetic-local' },
};
const message: MessageInput = {
  content: `Summarise the notes about ${colleague} and reach me at ${phone}.`,
  mode: 'chat',
  permissionMode: 'read-only',
  executionPolicy: 'cli-first',
  autoEscalate: true,
};

type FixtureOptions = {
  /** The names the fake local model recognises. */
  names?: string[];
  /** Replaces the fake local model's answer to the classifier (a failure, a slow model). */
  classifier?: (text: string, signal?: AbortSignal) => Promise<Response>;
  controller?: ConstructorParameters<typeof Controller>[2];
};

function fixture(t: TestContext, platform: 'darwin' | 'win32' | 'linux' = 'darwin', options: FixtureOptions = {}) {
  const directory = realpathSync.native(mkdtempSync(join(tmpdir(), 'pugport-hybrid-turn-')));
  const oldMemory = process.env.COMBORUNNER_MEMORY_DIR;
  process.env.COMBORUNNER_MEMORY_DIR = join(directory, 'memory');
  const controller = new Controller(directory, join(directory, 'data'), {
    host: fakeHost(platform),
    readAccountIdentity: () => undefined,
    ...options.controller,
  });
  clearInterval(controller.timer);
  controller.settings.taskJudgment = 'local';
  controller.settings.laya = { mode: 'rules', shareTraining: false, recordTraining: false };
  controller.agentBridgeUrl = 'http://127.0.0.1:1/mcp';
  const targets: RuntimeTarget[] = [
    { id: 'cloud', provider: 'claude', label: 'Cloud card', command: 'unused', environment: 'native', enabled: true },
    { id: 'other', provider: 'codex', label: 'Other card', command: 'unused', environment: 'native', enabled: true },
    {
      id: 'local',
      provider: 'pi',
      gateway: 'api',
      apiProvider: 'omlx',
      apiBaseUrl: 'http://127.0.0.1:8000/v1',
      label: 'Local card',
      command: 'unused',
      environment: 'native',
      enabled: true,
    },
  ];
  controller.targets = targets;
  const snapshot = (target: RuntimeTarget, model: string): RuntimeSnapshot => ({
    id: target.id,
    provider: target.provider,
    label: target.label,
    environment: 'native',
    installed: true,
    status: 'ready',
    authMode: 'chatgpt',
    accountFingerprint: `synthetic-${target.id}`,
    models: [{ id: model, label: model, efforts: [] }],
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
  controller.snapshots = [
    snapshot(targets[0]!, 'cloud-model'),
    snapshot(targets[1]!, 'other-model'),
    snapshot(targets[2]!, 'pugport-omlx/synthetic-local'),
  ];
  t.mock.method(controller, 'refresh', async () => {});
  t.mock.method(controller, 'machineReading', idleMachineReading);
  t.mock.method(extensions, 'bridgeTools', () => []);
  // The local classifier's only request: it "recognises" the synthetic names, as a model on this computer would.
  const classified: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: unknown, init?: { body?: unknown; signal?: AbortSignal }) => {
    // Whether oMLX is still loading its model, asked before a turn starts on the card.
    if (String(url) === 'http://127.0.0.1:8000/health') return Response.json({ status: 'healthy' });
    assert.match(String(url), /^http:\/\/127\.0\.0\.1:8000\/v1\/chat\/completions$/, 'only the local card is asked');
    const text = String(JSON.parse(String(init?.body)).messages.at(-1).content);
    classified.push(text);
    if (options.classifier) return options.classifier(text, init?.signal);
    const items = (options.names ?? [person, colleague])
      .filter((name) => text.includes(name))
      .map((name) => ({ category: 'person-name', text: name }));
    return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ items }) } }] }), {
      headers: { 'content-type': 'application/json' },
    });
  });
  const workspace = new Workspace(controller, { memoryDebounceMs: 100000 });
  const bridge = new AgentBridge(workspace, controller, directory, {});
  const others: string[] = [];
  t.mock.method(codexAdapter, 'execute', async (ctx: ExecuteContext) => {
    others.push(ctx.target.id);
    return { output: 'Ordinary reply.' };
  });
  t.after(async () => {
    bridge.close();
    await workspace.close();
    await controller.close();
    if (oldMemory === undefined) delete process.env.COMBORUNNER_MEMORY_DIR;
    else process.env.COMBORUNNER_MEMORY_DIR = oldMemory;
    assert.ok(
      directory.startsWith(realpathSync.native(tmpdir()) + sep) &&
        basename(directory).startsWith('pugport-hybrid-turn-'),
    );
    rmSync(directory, removeTreeOptions);
  });
  const tool = async (ctx: ExecuteContext, method: string, params?: unknown) => {
    const response = await bridge.handle(`Bearer ${ctx.agentBridge!.token}`, { jsonrpc: '2.0', id: 1, method, params });
    return (response.body as { result: any }).result;
  };
  const settled = async (id: string) => {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      await workspace.tickQueue();
      const flow = workspace.store.get<Workflow>('workflow', id)!;
      if (['completed', 'blocked', 'cancelled', 'failed'].includes(flow.status)) return flow;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const stuck = workspace.store
      .conversationWorkflows(workspace.store.get<Workflow>('workflow', id)!.conversationId)
      .map(
        (flow) =>
          `${flow.delegation ? 'local' : 'cloud'}:${flow.status}:${flow.phase ?? ''}:${JSON.stringify(flow.scheduling ?? flow.error ?? '')}`,
      );
    throw new Error(`Synthetic Hybrid turn did not settle: ${stuck.join(' | ')}`);
  };
  const chat = async (incognito = false) => {
    const folder = join(directory, 'project');
    if (!existsSync(folder)) {
      rmSync(folder, { force: true });
      const { mkdirSync } = await import('node:fs');
      mkdirSync(folder);
      writeFileSync(join(folder, 'notes.md'), `Client ${person}, ${email}, card ${cardNumber}.`);
    }
    const project = await workspace.createProject(folder);
    return { project, conversation: workspace.createConversation(project.id, 'Hybrid fixture', incognito), folder };
  };
  return { controller, workspace, bridge, directory, tool, settled, chat, others, classified };
}

const text = (result: { content: { text: string }[] }) => result.content.map((item) => item.text).join('\n');
const done = (flow: Workflow) => flow.error ?? flow.status;
const noRaw = (value: unknown, where: string) => {
  const serialized = JSON.stringify(value);
  for (const secret of raw) assert.ok(!serialized.includes(secret), `${where} carries ${secret}`);
};

test('a Hybrid turn: the cloud side sees masked text and no files, the local side works in the project, the user reads real values', async (t) => {
  const f = fixture(t);
  const { conversation, folder } = await f.chat();
  const actions = new ConversationActions(f.workspace);
  assert.throws(() => actions.setWorkMode(conversation.id, 'hybrid'), /先为本地脱敏选好云端模型和本机模型/);
  assert.throws(
    () => actions.setHybridRoute(conversation.id, { cloud: { runtimeId: 'other' }, local: route.local }),
    /会自己读本机文件/,
  );
  assert.throws(
    () => actions.setHybridRoute(conversation.id, { cloud: route.cloud, local: { runtimeId: 'cloud' } }),
    /不是本机模型/,
  );
  actions.setHybridRoute(conversation.id, route);
  actions.setWorkMode(conversation.id, 'hybrid');

  const cloud: {
    ctx?: ExecuteContext;
    listed?: string[];
    refused: Record<string, string>;
    answer?: string;
    steered?: string;
  } = { refused: {} };
  const local: { ctx?: ExecuteContext }[] = [];
  const cloudAdapter = t.mock.method(claudeAdapter, 'execute', async (ctx: ExecuteContext) => {
    cloud.ctx = { ...ctx, input: { ...ctx.input } };
    cloud.listed = ((await f.tool(ctx, 'tools/list')).tools as { name: string }[]).map((item) => item.name);
    // Every other PugPort tool is refused by name, known or not.
    for (const name of [
      'read_document',
      'find_files',
      'search_text',
      'git',
      'delegate',
      'call_tool',
      'recycle_files',
      'invented_tool',
    ])
      cloud.refused[name] = text(
        await f.tool(ctx, 'tools/call', { name, arguments: { path: join(folder, 'notes.md'), task: 'x', name: 'y' } }),
      );
    let steerText = '';
    ctx.registerSteer?.(async (prompt) => {
      steerText = prompt;
    });
    await f.controller.steer(f.controller.activeRunFor(ctx.input.workflowId!)!, `Also bill card ${cardNumber}.`);
    cloud.steered = steerText;
    const token = ctx.input.prompt.match(placeholder)!.find((item) => item.startsWith('[[PERSON'))!;
    const asked = await f.tool(ctx, 'tools/call', {
      name: 'ask_local',
      arguments: { task: `Read notes.md and report what it says about ${token}.` },
    });
    cloud.answer = text(asked);
    assert.notEqual(asked.isError, true, cloud.answer);
    await f.tool(ctx, 'tools/call', {
      name: 'ask_user',
      arguments: { question: `Send the summary to ${token}?`, options: ['Yes', 'No'] },
    });
    const reply = `Here is what the notes say about ${token}: ${cloud.answer.match(placeholder)!.join(' ')}`;
    // Streamed in pieces that split a token.
    for (let index = 0; index < reply.length; index += 7)
      ctx.emit({ at: new Date().toISOString(), type: 'text', text: reply.slice(index, index + 7) });
    return { output: reply };
  });
  t.mock.method(piAdapter, 'execute', async (ctx: ExecuteContext) => {
    local.push({ ctx });
    return { output: `notes.md: client ${person}, ${email}, card ${cardNumber}; colleague ${colleague}.` };
  });

  const sent = await f.workspace.send(conversation.id, { ...message, runtimeId: 'other', model: 'other-model' });
  assert.equal(sent.workflow.input.runtimeId, 'cloud', 'the pair wins over a card named on the message');
  assert.equal(sent.workflow.input.allowExecutorFallback, false);
  const flow = await f.settled(sent.workflow.id);
  assert.equal(flow.status, 'completed', done(flow));
  assert.deepEqual(f.others, [], 'no other executor ran');

  // Cloud side: its own card, an empty folder, no attachments, masked prompt, allow-listed tools.
  const sentToCloud = cloud.ctx!.input;
  assert.equal(cloud.ctx!.target.id, 'cloud');
  assert.equal(sentToCloud.hybrid?.role, 'cloud');
  assert.equal(
    sentToCloud.projectPath,
    join(realpathSync.native(f.controller.dataDir), 'hybrid-scratch', conversation.id),
  );
  assert.deepEqual(readdirSync(sentToCloud.projectPath), []);
  assert.equal(sentToCloud.permissionMode, 'read-only');
  assert.equal(sentToCloud.attachments, undefined);
  noRaw(sentToCloud, 'the cloud run input');
  assert.match(sentToCloud.prompt, /<pugport-mode kind="hybrid">/);
  assert.match(sentToCloud.prompt, /\[\[PERSON_\d+\]\]/);
  assert.match(sentToCloud.prompt, /\[\[PHONE_\d+\]\]/);
  assert.ok(
    f.classified.some((item) => item.includes(colleague)),
    'the local model read the user message first',
  );
  assert.ok(cloud.listed!.includes('ask_local') && cloud.listed!.includes('ask_user'));
  for (const name of cloud.listed!) assert.ok((hybridCloudTools as readonly string[]).includes(name), name);
  for (const [name, refusal] of Object.entries(cloud.refused)) assert.match(refusal, /本地脱敏下云端模型不能用/, name);
  for (const name of cloud.ctx!.agentBridge!.extraTools ?? [])
    assert.ok((hybridCloudTools as readonly string[]).includes(name), name);
  assert.ok(!cloud.steered!.includes(cardNumber) && /\[\[CARD_\d+\]\]/.test(cloud.steered!), cloud.steered ?? '');

  // Local side: the chat's local card, in the project, with the real name in its task.
  assert.equal(local.length, 1);
  const child = local[0]!.ctx!;
  assert.equal(child.target.id, 'local');
  assert.deepEqual(
    [child.input.hybrid?.role, child.input.hybrid?.runtimeId, child.input.runtimeId, child.input.allowExecutorFallback],
    ['local', 'local', 'local', false],
  );
  assert.equal(child.input.projectPath, folder);
  assert.equal(child.input.permissionMode, 'read-only');
  assert.match(child.input.prompt, new RegExp(`report what it says about ${colleague}`));
  assert.ok(!child.input.prompt.match(placeholder), 'placeholders are put back before the local model reads the task');
  for (const name of child.agentBridge?.extraTools ?? []) assert.ok(!['web_search', 'web_fetch'].includes(name));

  // The answer the cloud got back is masked; the answer the user reads is not.
  noRaw(cloud.answer, 'the ask_local result');
  assert.match(cloud.answer!, /\[\[PERSON_\d+\]\].*\[\[EMAIL_\d+\]\].*\[\[CARD_\d+\]\]/s);
  const final = f.workspace.store.get<ConversationMessage>('message', flow.finalMessageId!)!;
  assert.ok(final.content.includes(colleague) && final.content.includes(person) && final.content.includes(cardNumber));
  assert.equal(final.content.match(placeholder), null);

  // The cloud run's record: what was sent, counts of what was hidden, never the values.
  const run = f.controller.run(flow.runIds[0]!)!;
  assert.equal(run.hybrid?.role, 'cloud');
  noRaw(run.prompt, 'the recorded prompt');
  const gates = run.events.filter((event: RunEvent) => event.data?.kind === 'privacy-gate');
  assert.ok(gates.length >= 2);
  assert.match(gates[0]!.text!, /^隐私关卡：遮住 .*电话号码 ×1.*人名 ×1/);
  noRaw(
    run.events.filter((event: RunEvent) => event.type !== 'text'),
    'the cloud run events',
  );
  assert.ok(run.hybridGate!.findings.some((finding) => finding.category === 'payment-card' && finding.count >= 1));
  assert.equal(run.hybridGate!.classifier, 'ok');
  assert.equal(
    f.controller.run(f.workspace.store.get<Workflow>('workflow', child.input.workflowId!)!.runIds[0]!)!.hybrid?.role,
    'local',
  );

  // What the user is asked reads with the real name; the chat is kept out of memory.
  assert.equal(
    f.workspace.store.get<Workflow>('workflow', flow.id)!.userQuestion?.text,
    `Send the summary to ${colleague}?`,
  );
  assert.equal(f.workspace.store.get<Conversation>('conversation', conversation.id)!.memory, 'off');
  await assert.rejects(f.workspace.setConversationMemory(conversation.id, false), /本地脱敏的对话不记入记忆/);
  assert.throws(() => actions.sideChat(conversation.id, {} as never), /本地脱敏的对话不能创建侧聊/);

  // The next turn carries the earlier answer, which the user read with real values: it is masked again, and the
  // local model has read what the cloud side never saw as written.
  let second = '';
  cloudAdapter.mock.mockImplementation(async (ctx: ExecuteContext) => {
    second = ctx.input.prompt;
    return { output: 'Noted.' };
  });
  const next = await f.settled(
    (await f.workspace.send(conversation.id, { ...message, content: 'Thanks.' })).workflow.id,
  );
  assert.equal(next.status, 'completed', done(next));
  noRaw(second, 'the second cloud prompt');
  assert.match(second, /Here is what the notes say about \[\[PERSON_\d+\]\]/, 'the history is there, masked');
  assert.ok(
    f.classified.some((item) => item.includes('Here is what the notes say about')),
    'the answer was read locally',
  );
  assert.ok(
    f.classified.some((item) => item.includes('notes.md: client')),
    "so was the local model's own answer",
  );
  assert.deepEqual(f.others, []);

  // The vault is a file of its own on this computer.
  const vault = join(f.controller.dataDir, 'hybrid-vaults', `${conversation.id}.json`);
  assert.ok(existsSync(vault));
  if (process.platform !== 'win32') assert.equal(statSync(vault).mode & 0o777, 0o600);
  const records = f.workspace.store.db
    .prepare(
      "SELECT COUNT(*) AS count FROM workspace_records WHERE value LIKE '%[[PERSON_%' AND kind NOT IN ('message','workflow')",
    )
    .get() as { count: number };
  assert.equal(records.count, 0, 'no placeholder table in the synced records');
});

/** A chat on the Hybrid pair, with the cloud side's run input captured. */
async function hybridChat(t: TestContext, f: ReturnType<typeof fixture>) {
  const { conversation } = await f.chat();
  const actions = new ConversationActions(f.workspace);
  actions.setHybridRoute(conversation.id, route);
  actions.setWorkMode(conversation.id, 'hybrid');
  const prompts: string[] = [];
  t.mock.method(claudeAdapter, 'execute', async (ctx: ExecuteContext) => {
    prompts.push(ctx.input.prompt);
    return { output: 'Done.' };
  });
  return { conversation, actions, prompts };
}

test('short names the local model recognised are masked in everything the cloud side is sent', async (t) => {
  const names = ['Amy', 'Bob Lee', 'Tom', 'Li', 'Wu', '张伟', 'Margaret', 'Min'];
  const f = fixture(t, 'darwin', { names });
  const { conversation, prompts } = await hybridChat(t, f);
  const content =
    'Email Amy, Margaret and Bob Lee about the layoff of Tom; also ask Li, Wu, Min and 张伟. Tomorrow, on Linux. ' +
    'Logs: Amy_test, user_Li. Signed: MARGARET, cc margaret and bob lee; Math.min(a) and MIN stay; li and LI are not Li.';
  const flow = await f.settled((await f.workspace.send(conversation.id, { ...message, content })).workflow.id);
  assert.equal(flow.status, 'completed', done(flow));
  const [sent] = prompts;
  assert.ok(sent, 'the cloud side ran');
  for (const name of names)
    assert.ok(!new RegExp(`(?<![A-Za-z0-9_])${name}(?![A-Za-z0-9_])`).test(sent), `${name} reached the cloud`);
  assert.match(sent, /Tomorrow, on Linux\./, 'whole words only: "Tom" in "Tomorrow" and "Li" in "Linux" stay');
  assert.match(sent, /Logs: Amy_test, user_Li\./, '"_" joins a word: identifiers are not names');
  for (const form of ['MARGARET', 'margaret', 'bob lee'])
    assert.ok(!new RegExp(`(?<![A-Za-z0-9_])${form}(?![A-Za-z0-9_])`).test(sent), `${form} reached the cloud`);
  assert.match(
    sent,
    /; Math\.min\(a\) and MIN stay; li and LI are not \[\[PERSON_\d+\]\]\./,
    'a short name only as written and in Title-case',
  );
  assert.equal(
    f.controller.hybridSession({ conversationId: conversation.id }).vault.unmask(sent).includes(content),
    true,
  );
});

test('a stricter privacy setting applies to the turns the local model already read', async (t) => {
  const f = fixture(t);
  const { conversation, prompts } = await hybridChat(t, f);
  f.controller.settings.privacyPolicy = { 'person-name': 'allow' };
  const first = await f.settled((await f.workspace.send(conversation.id, message)).workflow.id);
  assert.equal(first.status, 'completed', done(first));
  assert.ok(prompts[0]!.includes(colleague), 'names allowed: sent as written');
  f.controller.settings.privacyPolicy = { 'person-name': 'mask' };
  const second = await f.settled(
    (await f.workspace.send(conversation.id, { ...message, content: 'And what did they decide?' })).workflow.id,
  );
  assert.equal(second.status, 'completed', done(second));
  assert.ok(prompts[1], 'the second turn ran');
  assert.ok(!prompts[1]!.includes(colleague), 'the earlier turn is read again under the stricter setting');
  assert.match(prompts[1]!, /\[\[PERSON_\d+\]\]/);
});

/** The fake local model's answer naming `names` where they occur in `text`. */
const named = (text: string, names: string[]) =>
  Response.json({
    choices: [
      {
        message: {
          content: JSON.stringify({
            items: names.filter((name) => text.includes(name)).map((name) => ({ category: 'person-name', text: name })),
          }),
        },
      },
    ],
  });
const busy = () => new Response('loading', { status: 503 });

test('an answer from before the switch, asked again of a stronger model, is read by the local model first', async (t) => {
  const f = fixture(t);
  const { conversation } = await f.chat();
  t.mock.method(codexAdapter, 'execute', async () => ({ output: `The client is ${person}, with ${colleague}.` }));
  const first = await f.workspace.send(conversation.id, { ...message, content: 'Who is it?', runtimeId: 'other' });
  await f.settled(first.workflow.id);
  const actions = new ConversationActions(f.workspace);
  actions.setHybridRoute(conversation.id, route);
  actions.setWorkMode(conversation.id, 'hybrid');
  const sent: string[] = [];
  t.mock.method(claudeAdapter, 'execute', async (ctx: ExecuteContext) => {
    sent.push(ctx.input.prompt);
    return { output: 'ok' };
  });
  const redo = await f.workspace.resendMessage(conversation.id, first.message.id, undefined, true);
  await f.settled(redo.workflow.id);
  assert.match(sent.at(-1)!, /The client is \[\[PERSON_1\]\], with \[\[PERSON_2\]\]/);
  noRaw(sent, 'the redo');
});

test('text the local model cannot read stops the turn instead of going out unread; sending again continues', async (t) => {
  let down = true;
  const f = fixture(t, 'darwin', { classifier: async (text) => (down ? busy() : named(text, [person, colleague])) });
  const { conversation, prompts } = await hybridChat(t, f);
  const stopped = await f.settled((await f.workspace.send(conversation.id, message)).workflow.id);
  assert.notEqual(stopped.status, 'completed');
  assert.equal(prompts.length, 0, 'nothing reached the cloud side');
  assert.deepEqual(f.others, [], 'and nothing went to another card');
  const run = f.controller.run(stopped.runIds.at(-1)!)!;
  assert.equal(run.errorCode, 'hybrid-privacy-unchecked');
  assert.equal(run.route.runtimeId, 'cloud');

  down = false;
  const again = await f.settled((await f.workspace.send(conversation.id, message)).workflow.id);
  assert.equal(again.status, 'completed', done(again));
  assert.equal(prompts.length, 1);
  assert.ok(!prompts[0]!.includes(colleague) && !prompts[0]!.includes(phone), prompts[0]);
});

test('the first request after the local model sat idle gets time to load it; one right after does not', async (t) => {
  // Ollama and LM Studio load a model on its first request, and any of them may unload an idle one.
  const clock = { now: 1_000_000 };
  let loaded = false;
  const f = fixture(t, 'darwin', {
    controller: { hybridReadMs: () => 500, localServers: { timeoutMs: 10_000, now: () => clock.now } },
    classifier: async (text, signal) => {
      if (!loaded) {
        await sleep(1500, undefined, { signal });
        loaded = true;
      }
      return named(text, [person, colleague]);
    },
  });
  const { conversation, prompts } = await hybridChat(t, f);
  const first = await f.settled((await f.workspace.send(conversation.id, message)).workflow.id);
  assert.equal(first.status, 'completed', done(first));
  assert.ok(!prompts[0]!.includes(colleague), prompts[0]);

  // It answered a moment ago: a request this slow now is a stuck model, and stops the turn as before.
  loaded = false;
  const ask = { ...message, content: `What did ${colleague} decide?` };
  const stuck = await f.settled((await f.workspace.send(conversation.id, ask)).workflow.id);
  assert.notEqual(stuck.status, 'completed');
  assert.equal(f.controller.run(stuck.runIds.at(-1)!)!.errorCode, 'hybrid-privacy-unchecked');
  assert.equal(prompts.length, 1);

  // Five quiet minutes later the model may have been unloaded: loading it again is waited for.
  clock.now += 5 * 60_000;
  const later = await f.settled((await f.workspace.send(conversation.id, ask)).workflow.id);
  assert.equal(later.status, 'completed', done(later));
  assert.equal(prompts.length, 2);
  assert.ok(!prompts[1]!.includes(colleague), prompts[1]);
});

test('a local answer that cannot be checked is held back whole; asking again with its id sends it once checked', async (t) => {
  let unreadable = true;
  const f = fixture(t, 'darwin', {
    classifier: async (text) =>
      unreadable && text.includes('Local findings') ? busy() : named(text, [person, colleague]),
  });
  const { conversation } = await f.chat();
  const actions = new ConversationActions(f.workspace);
  actions.setHybridRoute(conversation.id, route);
  actions.setWorkMode(conversation.id, 'hybrid');
  const answers: string[] = [];
  t.mock.method(claudeAdapter, 'execute', async (ctx: ExecuteContext) => {
    const first = text(await f.tool(ctx, 'tools/call', { name: 'ask_local', arguments: { task: 'Read notes.md.' } }));
    answers.push(first);
    unreadable = false;
    const id = /task_id: ([\w-]+)/.exec(first)?.[1];
    answers.push(text(await f.tool(ctx, 'tools/call', { name: 'ask_local', arguments: { task_id: id } })));
    return { output: 'Done.' };
  });
  let localRuns = 0;
  t.mock.method(piAdapter, 'execute', async () => {
    localRuns++;
    return { output: `Local findings: client ${person}, card ${cardNumber}.` };
  });
  const flow = await f.settled((await f.workspace.send(conversation.id, message)).workflow.id);
  assert.equal(flow.status, 'completed', done(flow));
  const [held, sent] = answers;
  assert.match(held!, /could not be checked .* so none of it was sent/);
  assert.ok(!held!.includes('Local findings') && !held!.includes(cardNumber), held);
  assert.match(sent!, /Local findings: client \[\[PERSON_\d+\]\], card \[\[CARD_\d+\]\]\./);
  assert.ok(!sent!.includes(person), sent);
  assert.equal(localRuns, 1, 'the second call checks the same answer again; the local model does not redo the work');
});

test('mid-turn words and messages the local model cannot read are not delivered to the cloud side', async (t) => {
  const f = fixture(t, 'darwin', {
    classifier: async (text) => (text.includes('Ingrid') ? busy() : named(text, [person, colleague])),
  });
  const { conversation } = await f.chat();
  const actions = new ConversationActions(f.workspace);
  actions.setHybridRoute(conversation.id, route);
  actions.setWorkMode(conversation.id, 'hybrid');
  const seen: { steered: string[]; delivered?: boolean; reply?: string; later?: string; requeued?: string[] } = {
    steered: [],
  };
  t.mock.method(claudeAdapter, 'execute', async (ctx: ExecuteContext) => {
    ctx.registerSteer?.(async (prompt) => {
      seen.steered.push(prompt);
    });
    seen.delivered = await f.controller.steer(
      f.controller.activeRunFor(ctx.input.workflowId!)!,
      'Also copy Ingrid Moreau-Achebe.',
    );
    f.workspace.queueNotice(ctx.input.workflowId!, 'Ingrid Moreau-Achebe joined the thread.');
    const plan = async () =>
      text(
        await f.tool(ctx, 'tools/call', {
          name: 'set_plan',
          arguments: { items: [{ id: '1', title: 'Summarise the notes', kind: 'read' }] },
        }),
      );
    seen.reply = await plan();
    // Still unreadable at the next tool result, with one more: they wait on, and it is not said again this turn.
    f.workspace.queueNotice(ctx.input.workflowId!, 'Ingrid Moreau-Achebe left a comment.');
    seen.later = await plan();
    seen.requeued = f.workspace.takeNotices(ctx.input.workflowId!);
    return { output: 'Done.' };
  });
  const flow = await f.settled((await f.workspace.send(conversation.id, message)).workflow.id);
  assert.equal(flow.status, 'completed', done(flow));
  assert.equal(seen.delivered, false, 'not delivered: it waits for the next turn, which reads it first');
  assert.deepEqual(seen.steered, []);
  assert.ok(!seen.reply!.includes('Ingrid'), seen.reply ?? '');
  assert.equal(seen.reply!.match(/held back because the local model could not check it/g)?.length, 1);
  assert.ok(!seen.later!.includes('Ingrid') && !seen.later!.includes('held back'), seen.later ?? '');
  assert.deepEqual(
    seen.requeued,
    ['Ingrid Moreau-Achebe joined the thread.', 'Ingrid Moreau-Achebe left a comment.'],
    'kept for a later tool result',
  );
});

test('long earlier turns and attachment names are read by the local model before the cloud side gets them', async (t) => {
  const reviewer = 'Ingrid Moreau-Achebe';
  const f = fixture(t, 'darwin', { names: [person, colleague, reviewer] });
  const { conversation, actions, prompts } = await hybridChat(t, f);
  actions.setWorkMode(conversation.id, null);
  // A long message from before Hybrid was on: the local model never read it as the user's own words. Longer than
  // the classifier takes in one go, so it is read in parts.
  const long = `Notes for ${person}: ${'nothing else of note. '.repeat(8000)}`;
  assert.ok(long.length > 170_000);
  const before = await f.settled(
    (await f.workspace.send(conversation.id, { ...message, content: long, runtimeId: 'other' })).workflow.id,
  );
  assert.equal(before.status, 'completed', done(before));
  actions.setWorkMode(conversation.id, 'hybrid');
  const { saveAttachment } = await import('./helpers/attachments.ts');
  const file = await saveAttachment(f.workspace.attachments, conversation.id, {
    name: `${reviewer} review.txt`,
    mimeType: 'text/plain',
    dataBase64: Buffer.from('synthetic').toString('base64'),
  });
  const flow = await f.settled(
    (await f.workspace.send(conversation.id, { ...message, content: 'Go on.', attachmentIds: [file.id] })).workflow.id,
  );
  assert.equal(flow.status, 'completed', done(flow));
  const [sent] = prompts;
  assert.ok(sent, 'the cloud side ran');
  assert.match(sent, /review\.txt/, 'the attachment is named');
  assert.ok(!sent.includes(reviewer), 'the name in the attachment name is masked');
  assert.ok(!sent.includes(person), 'the name in the long earlier turn is masked');
});

test('in Hybrid a picture stays on this computer: the cloud side gets only its path, the local model looks at it', async (t) => {
  const f = fixture(t);
  // A cloud card that cannot see pictures would, outside Hybrid, have another executor describe them; a local card
  // whose model reads them may look at the file itself.
  const [cloudCard, , localCard] = f.controller.snapshots;
  cloudCard!.capabilities.imageInput = false;
  localCard!.capabilities.imageInput = true;
  localCard!.models = localCard!.models.map((model) => ({ ...model, imageInput: true }));
  const { conversation } = await f.chat();
  const actions = new ConversationActions(f.workspace);
  actions.setHybridRoute(conversation.id, route);
  actions.setWorkMode(conversation.id, 'hybrid');
  const { saveAttachment } = await import('./helpers/attachments.ts');
  const pixels = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const picture = await saveAttachment(f.workspace.attachments, conversation.id, {
    name: 'receipt.png',
    mimeType: 'image/png',
    dataBase64: pixels,
  });
  const { path } = f.workspace.attachments.get(conversation.id, picture.id);
  // The cloud side is told where the picture is, as a JSON string: the path itself, or, when the path names the user
  // (/Users/…, C:\Users\…), a [[PATH_…]] token this computer turns back into the path. It copies that, as told.
  const told = (prompt: string) => /Path on the computer: ("(?:[^"\\]|\\.)*")/.exec(prompt)?.[1];
  const cloud: ExecuteContext[] = [];
  t.mock.method(claudeAdapter, 'execute', async (ctx: ExecuteContext) => {
    cloud.push(ctx);
    const asked = await f.tool(ctx, 'tools/call', {
      name: 'ask_local',
      arguments: {
        task: `Look at the picture at ${JSON.parse(told(ctx.input.prompt) ?? '""')} and say what it shows.`,
      },
    });
    return { output: text(asked) };
  });
  const local: ExecuteContext[] = [];
  t.mock.method(piAdapter, 'execute', async (ctx: ExecuteContext) => {
    local.push(ctx);
    return { output: 'A receipt for two coffees.' };
  });
  const flow = await f.settled(
    (await f.workspace.send(conversation.id, { ...message, content: 'What is on it?', attachmentIds: [picture.id] }))
      .workflow.id,
  );
  assert.equal(flow.status, 'completed', done(flow));
  assert.equal(cloud.length, 1, 'the cloud card ran once, as the planner');
  assert.deepEqual(f.others, [], 'no other executor ran');
  assert.equal(flow.visualRunIds, undefined, 'nobody described the picture');
  const sent = cloud[0]!.input;
  assert.equal(sent.attachments, undefined, 'no pixels for the cloud side');
  const where = told(sent.prompt);
  assert.ok(where, 'the cloud side is told where the picture is');
  const vault = f.controller.hybridSession({ conversationId: conversation.id }).vault;
  assert.equal(JSON.parse(vault.unmask(where)), path, 'what it is told leads back to the picture on this computer');
  assert.ok(!JSON.stringify(sent).includes(pixels));
  assert.equal(local.length, 1);
  const child = local[0]!;
  assert.equal(child.target.id, 'local');
  // The local model gets the real path back, as the prompt quoted it (escaped where JSON escapes it, on Windows).
  assert.ok(
    child.input.prompt.includes(path) || child.input.prompt.includes(JSON.stringify(path).slice(1, -1)),
    child.input.prompt,
  );
  // With its read tool the local model opens the file; Pi sends it the pixels when its catalog reads images.
  assert.equal(child.input.permissionMode, 'read-only');
  assert.notEqual(child.input.textOnly, true);
  assert.notEqual(child.input.untrustedContent, true);
});

test('in Hybrid a document stays on this computer: the cloud side gets its path, the local model reads it here', async (t) => {
  const f = fixture(t);
  const { conversation } = await f.chat();
  const actions = new ConversationActions(f.workspace);
  actions.setHybridRoute(conversation.id, route);
  actions.setWorkMode(conversation.id, 'hybrid');
  const { saveAttachment } = await import('./helpers/attachments.ts');
  const { createWord } = await import('../src/server/connectors-office-xml.ts');
  const body = `Contract with ${colleague}, fee 1200 a month.`;
  const file = await saveAttachment(f.workspace.attachments, conversation.id, {
    name: 'contract.docx',
    mimeType: 'application/octet-stream',
    dataBase64: createWord([body]).toString('base64'),
  });
  const { path } = f.workspace.attachments.get(conversation.id, file.id);
  // What the cloud side is told: the path, or a [[PATH_…]] token where the path names the user (see the picture test).
  const told = (prompt: string) => /Path on the computer: ("(?:[^"\\]|\\.)*")/.exec(prompt)?.[1];
  const cloud: ExecuteContext[] = [];
  let answer = '';
  t.mock.method(claudeAdapter, 'execute', async (ctx: ExecuteContext) => {
    cloud.push(ctx);
    answer = text(
      await f.tool(ctx, 'tools/call', {
        name: 'ask_local',
        arguments: { task: `Read the document at ${JSON.parse(told(ctx.input.prompt) ?? '""')} and summarise it.` },
      }),
    );
    return { output: answer };
  });
  const read: string[] = [];
  t.mock.method(piAdapter, 'execute', async (ctx: ExecuteContext) => {
    // No MarkItDown component here: the local card reads Word with PugPort's built-in reader.
    read.push(text(await f.tool(ctx, 'tools/call', { name: 'read_document', arguments: { path } })));
    return { output: `The document says: ${read[0]}` };
  });
  const flow = await f.settled(
    (await f.workspace.send(conversation.id, { ...message, content: 'What does it say?', attachmentIds: [file.id] }))
      .workflow.id,
  );
  assert.equal(flow.status, 'completed', done(flow));
  assert.equal(cloud.length, 1);
  assert.deepEqual(f.others, []);
  const sent = cloud[0]!.input;
  assert.equal(sent.attachments, undefined);
  const where = told(sent.prompt);
  assert.ok(where, 'the cloud side is told where the document is');
  const vault = f.controller.hybridSession({ conversationId: conversation.id }).vault;
  assert.equal(JSON.parse(vault.unmask(where)), path, 'what it is told leads back to the document on this computer');
  assert.ok(!JSON.stringify(sent).includes('fee 1200'), 'the document text is not sent to the cloud side');
  assert.deepEqual(read, [body], 'the local model read the document on this computer');
  assert.match(answer, /fee 1200 a month/);
  assert.ok(!answer.includes(colleague), 'what the local model found passes the privacy gate first');
});

test('after a switch to Hybrid, a task from another mode takes no more words and is not continued', async (t) => {
  const f = fixture(t);
  const { conversation } = await f.chat();
  const actions = new ConversationActions(f.workspace);
  actions.setHybridRoute(conversation.id, route);
  const steered: string[] = [];
  let release!: () => void;
  const running = new Promise<void>((resolve) => (release = resolve));
  let started!: () => void;
  const begun = new Promise<void>((resolve) => (started = resolve));
  t.mock.method(codexAdapter, 'execute', async (ctx: ExecuteContext) => {
    f.others.push(ctx.target.id);
    ctx.registerSteer?.(async (prompt) => {
      steered.push(prompt);
    });
    started();
    await running;
    return { output: 'Ordinary reply.' };
  });
  t.mock.method(claudeAdapter, 'execute', async () => ({ output: 'Done.' }));
  const normal = await f.workspace.send(conversation.id, { ...message, runtimeId: 'other' });
  // Ends early, rather than waiting forever, if the ordinary task never reaches its executor.
  await Promise.race([begun, f.settled(normal.workflow.id)]);
  assert.deepEqual(f.others, ['other'], 'the ordinary task is running');
  actions.setWorkMode(conversation.id, 'hybrid');
  let typed;
  try {
    typed = await f.workspace.send(conversation.id, { ...message, content: `Also tell ${colleague}.` });
    assert.notEqual(typed.workflow.id, normal.workflow.id, 'a task of its own, not words for the running one');
    assert.deepEqual(steered, []);
  } finally {
    // A failed check must not leave the running task waiting forever.
    release();
  }
  const first = await f.settled(normal.workflow.id);
  assert.equal(first.status, 'completed', done(first));
  const next = await f.settled(typed.workflow.id);
  assert.equal(next.status, 'completed', done(next));
  assert.equal(next.input.workMode, 'hybrid');

  // A navigator task, then Hybrid: continuing it would run it outside the gate.
  actions.setWorkMode(conversation.id, 'navigator');
  t.mock.method(codexAdapter, 'execute', async () => {
    throw new Error('runtime-network-error');
  });
  const failed = await f.settled(
    (await f.workspace.send(conversation.id, { ...message, runtimeId: 'other' })).workflow.id,
  );
  assert.equal(failed.input.workMode, 'navigator');
  actions.setWorkMode(conversation.id, 'hybrid');
  await assert.rejects(f.workspace.send(conversation.id, message, failed.id), /已切到本地脱敏/);

  // A Normal task too: what it carried over was never read by the local model. Pinned, so it fails rather than
  // moving to another card, and is what a typed "继续" would pick up.
  actions.setWorkMode(conversation.id, null);
  const plain = await f.settled(
    (await f.workspace.send(conversation.id, { ...message, runtimeId: 'other', allowExecutorFallback: false })).workflow
      .id,
  );
  assert.equal(plain.input.workMode, undefined);
  assert.ok(['failed', 'blocked', 'interrupted'].includes(plain.status), plain.status);
  actions.setWorkMode(conversation.id, 'hybrid');
  await assert.rejects(f.workspace.send(conversation.id, message, plain.id), /已切到本地脱敏/);
  // Typing "继续" there starts a new Hybrid task instead of an error.
  const typedContinue = await f.workspace.send(conversation.id, { ...message, content: '继续' });
  assert.notEqual(typedContinue.workflow.id, plain.id);
  const resumed = await f.settled(typedContinue.workflow.id);
  assert.equal(resumed.status, 'completed', done(resumed));
  assert.equal(resumed.input.workMode, 'hybrid');
  assert.equal(resumed.parentWorkflowId, undefined, 'a task of its own, not a continuation of the Normal one');
});

test('sub-task reports collected after the cloud side ends its turn are read by the local model first', async (t) => {
  const reviewer = 'Ingrid Moreau-Achebe';
  const f = fixture(t, 'darwin', { names: [person, colleague, reviewer] });
  const { conversation } = await f.chat();
  const actions = new ConversationActions(f.workspace);
  actions.setHybridRoute(conversation.id, route);
  actions.setWorkMode(conversation.id, 'hybrid');
  const prompts: string[] = [];
  t.mock.method(claudeAdapter, 'execute', async (ctx: ExecuteContext) => {
    prompts.push(ctx.input.prompt);
    // The first time, a local sub-task is started and the turn ends before its report is in.
    if (prompts.length === 1)
      await f.workspace.delegateToAgent(
        ctx.input.workflowId!,
        { label: 'Local card', provider: 'pi', runtimeId: 'local' },
        'Read notes.md and say who reviewed it.',
        { write: false, caller: 'Cloud card', hybridLocal: true },
      );
    return { output: 'Waiting for the local model.' };
  });
  t.mock.method(piAdapter, 'execute', async () => ({ output: `notes.md was reviewed by ${reviewer}.` }));
  const flow = await f.settled((await f.workspace.send(conversation.id, message)).workflow.id);
  assert.equal(flow.status, 'completed', done(flow));
  assert.ok(prompts.length >= 2, 'the cloud side was given the collected report');
  const collected = prompts.at(-1)!;
  assert.match(collected, /reviewed by \[\[PERSON_\d+\]\]/);
  assert.ok(!collected.includes(reviewer), collected.slice(-600));
});

test('when the local model cannot run, ask_local is an error and nothing else takes the work', async (t) => {
  const f = fixture(t);
  const { conversation } = await f.chat();
  const actions = new ConversationActions(f.workspace);
  actions.setHybridRoute(conversation.id, route);
  actions.setWorkMode(conversation.id, 'hybrid');
  const results: { isError?: boolean; content: { text: string }[] }[] = [];
  let cloudRuns = 0;
  t.mock.method(claudeAdapter, 'execute', async (ctx: ExecuteContext) => {
    cloudRuns++;
    // The local model fails once it is asked.
    results.push(await f.tool(ctx, 'tools/call', { name: 'ask_local', arguments: { task: 'Read notes.md.' } }));
    // Then its card is turned off.
    f.controller.targets.find((target) => target.id === 'local')!.enabled = false;
    results.push(await f.tool(ctx, 'tools/call', { name: 'ask_local', arguments: { task: 'Read notes.md again.' } }));
    results.push(
      await f.tool(ctx, 'tools/call', { name: 'ask_local', arguments: { task: 'Change notes.md.', write: true } }),
    );
    return { output: 'The local model is unavailable, so I could not read the file.' };
  });
  let localRuns = 0;
  t.mock.method(piAdapter, 'execute', async () => {
    localRuns++;
    throw new Error('connect ECONNREFUSED 127.0.0.1:8000');
  });
  const sent = await f.workspace.send(conversation.id, message);
  const flow = await f.settled(sent.workflow.id);
  assert.equal(flow.status, 'completed', done(flow));
  assert.ok(localRuns >= 1);
  assert.equal(cloudRuns, 1);
  assert.deepEqual(f.others, []);
  for (const result of results.slice(0, 2)) {
    assert.equal(result.isError, true);
    assert.match(text(result), /local model is unavailable/);
    assert.match(text(result), /not sent to any other model/);
  }
  assert.match(text(results[2]!), /只读/, 'a read-only chat gives the local model no write access');
  const run = f.controller.run(flow.runIds[0]!)!;
  assert.ok(run.events.some((event: RunEvent) => event.data?.kind === 'hybrid-local-unavailable'));
  const children = f.workspace.store
    .conversationWorkflows(conversation.id)
    .filter((workflow) => workflow.delegation?.hybridLocal);
  assert.ok(children.length >= 1);
  for (const child of children)
    for (const id of child.runIds) assert.equal(f.controller.run(id)!.route.runtimeId, 'local');
});

test('when the cloud card cannot run, the turn stops instead of moving to another executor', async (t) => {
  const f = fixture(t);
  const { conversation } = await f.chat();
  const actions = new ConversationActions(f.workspace);
  actions.setHybridRoute(conversation.id, route);
  actions.setWorkMode(conversation.id, 'hybrid');
  let cloudRuns = 0;
  t.mock.method(claudeAdapter, 'execute', async () => {
    cloudRuns++;
    throw new Error('quota-or-rate-limit');
  });
  const failed = await f.settled((await f.workspace.send(conversation.id, message)).workflow.id);
  assert.notEqual(failed.status, 'completed');
  assert.deepEqual(f.others, [], 'a failed cloud side is not relayed');
  for (const id of failed.runIds) assert.equal(f.controller.run(id)!.route.runtimeId, 'cloud');
  assert.ok(cloudRuns >= 1);

  f.controller.targets.find((target) => target.id === 'cloud')!.enabled = false;
  await assert.rejects(f.workspace.send(conversation.id, message), /本地脱敏的云端模型不能用：这张卡已停用/);
  assert.deepEqual(f.others, []);
  // A run that did not come through the Hybrid plan is refused for a Hybrid task.
  f.controller.targets.find((target) => target.id === 'cloud')!.enabled = true;
  await assert.rejects(
    f.controller.start({
      prompt: `Describe ${person}`,
      projectPath: f.directory,
      kind: 'general',
      runtimeId: 'other',
      workflowId: failed.id,
      stepId: 'side-door',
    }),
    /没有按本地脱敏的模型安排/,
  );
  await assert.rejects(
    f.controller.start({
      prompt: 'Synthetic',
      projectPath: f.directory,
      kind: 'general',
      runtimeId: 'other',
      hybrid: { role: 'cloud', runtimeId: 'cloud', conversationId: conversation.id },
    }),
    /任务没有改交给别的执行器|本地脱敏/,
  );
});

test('an incognito Hybrid chat keeps its vault in memory only', async (t) => {
  const f = fixture(t);
  const { conversation } = await f.chat(true);
  const actions = new ConversationActions(f.workspace);
  actions.setHybridRoute(conversation.id, route);
  actions.setWorkMode(conversation.id, 'hybrid');
  let prompt = '';
  t.mock.method(claudeAdapter, 'execute', async (ctx: ExecuteContext) => {
    prompt = ctx.input.prompt;
    return { output: `Noted ${prompt.match(/\[\[PERSON_\d+\]\]/)![0]}.` };
  });
  const flow = await f.settled((await f.workspace.send(conversation.id, message)).workflow.id);
  assert.equal(flow.status, 'completed', done(flow));
  noRaw(prompt, 'the incognito cloud prompt');
  assert.ok(f.workspace.store.get<ConversationMessage>('message', flow.finalMessageId!)!.content.includes(colleague));
  assert.equal(existsSync(join(f.controller.dataDir, 'hybrid-vaults', `${conversation.id}.json`)), false);
});

test('values the policy leaves to the user go to the cloud only on a yes', async (t) => {
  const f = fixture(t);
  f.controller.settings.privacyPolicy = { email: 'ask' };
  const { conversation } = await f.chat();
  const actions = new ConversationActions(f.workspace);
  actions.setHybridRoute(conversation.id, route);
  actions.setWorkMode(conversation.id, 'hybrid');
  const answers = [false, true];
  const asked: string[] = [];
  t.mock.method(f.controller, 'approve', async (_run: unknown, tool: string, description: string) => {
    asked.push(`${tool}\n${description}`);
    return answers.shift() ?? false;
  });
  const seen: string[] = [];
  t.mock.method(claudeAdapter, 'execute', async (ctx: ExecuteContext) => {
    for (const task of ['Read notes.md.', 'Read notes.md once more.'])
      seen.push(text(await f.tool(ctx, 'tools/call', { name: 'ask_local', arguments: { task } })));
    return { output: 'Done.' };
  });
  // A value masked once stays masked in this chat, so the second answer is about another address.
  const other = 'second.contact@fixture-mail.example';
  const found = [email, other];
  t.mock.method(piAdapter, 'execute', async () => ({ output: `Contact: ${found.shift()}, card ${cardNumber}.` }));
  const flow = await f.settled((await f.workspace.send(conversation.id, message)).workflow.id);
  assert.equal(flow.status, 'completed', done(flow));
  assert.equal(asked.length, 2);
  assert.match(asked[0]!, /隐私关卡 · 发给云端模型/);
  assert.ok(!asked[0]!.includes(email), 'the question shows a shortened value');
  assert.ok(!seen[0]!.includes(email) && /\[\[EMAIL_\d+\]\]/.test(seen[0]!), 'no: masked');
  assert.ok(seen[1]!.includes(other), 'yes: sent as written');
  for (const result of seen) assert.ok(!result.includes(cardNumber), 'card numbers are masked whatever the answer');
});

for (const platform of ['win32', 'linux'] as const)
  test(`${platform}: Hybrid is not offered, a chat marked Hybrid does not run, and ordinary chats run as before`, async (t) => {
    const f = fixture(t, platform);
    const state = f.controller.state();
    assert.equal(state.app.hybridMode, undefined);
    assert.equal(state.hybridCards, undefined);
    const { conversation, project } = await f.chat();
    const actions = new ConversationActions(f.workspace);
    assert.throws(() => actions.setHybridRoute(conversation.id, route), /本地脱敏只在 macOS 上可用/);
    assert.throws(() => actions.setWorkMode(conversation.id, 'hybrid'), /本地脱敏只在 macOS 上可用/);
    assert.equal(f.workspace.store.get<Conversation>('conversation', conversation.id)!.workMode, undefined);

    // An ordinary chat is untouched: routed as usual, in the project folder, with the prompt as written.
    let ordinary: ExecuteContext | undefined;
    t.mock.method(codexAdapter, 'execute', async (ctx: ExecuteContext) => {
      ordinary = ctx;
      return { output: `Ordinary reply about ${colleague}.` };
    });
    t.mock.method(claudeAdapter, 'execute', async (ctx: ExecuteContext) => {
      ordinary = ctx;
      return { output: `Ordinary reply about ${colleague}.` };
    });
    const flow = await f.settled((await f.workspace.send(conversation.id, message)).workflow.id);
    assert.equal(flow.status, 'completed', done(flow));
    assert.equal(ordinary!.input.hybrid, undefined);
    assert.equal(ordinary!.input.projectPath, project.path);
    assert.ok(ordinary!.input.prompt.includes(colleague) && ordinary!.input.prompt.includes(phone));
    assert.equal(f.controller.run(flow.runIds[0]!)!.hybrid, undefined);
    assert.equal(f.classified.length, 0);
    assert.equal(existsSync(join(f.controller.dataDir, 'hybrid-vaults')), false);

    // A chat that arrived from a Mac already in Hybrid stops with an explanation; it never runs unprotected.
    const synced = f.workspace.createConversation(project.id, 'Synced from a Mac');
    f.workspace.store.save('conversation', synced.id, project.id, {
      ...synced,
      workMode: 'hybrid',
      hybridRoute: route,
    });
    ordinary = undefined;
    await assert.rejects(f.workspace.send(synced.id, message), /本地脱敏只在 macOS 上可用/);
    assert.equal(ordinary, undefined);
    actions.setWorkMode(synced.id, null);
    assert.equal((await f.settled((await f.workspace.send(synced.id, message)).workflow.id)).status, 'completed');
  });

test('a writable Hybrid chat lets the local model edit files but never run commands', async (t) => {
  const f = fixture(t);
  const { conversation } = await f.chat();
  const actions = new ConversationActions(f.workspace);
  actions.setHybridRoute(conversation.id, route);
  actions.setWorkMode(conversation.id, 'hybrid');
  let asked: { isError?: boolean; content: { text: string }[] } | undefined;
  t.mock.method(claudeAdapter, 'execute', async (ctx: ExecuteContext) => {
    asked = await f.tool(ctx, 'tools/call', {
      name: 'ask_local',
      arguments: { task: 'Fix the typo in notes.md.', write: true },
    });
    return { output: 'Done.' };
  });
  const local: ExecuteContext[] = [];
  t.mock.method(piAdapter, 'execute', async (ctx: ExecuteContext) => {
    local.push(ctx);
    return { output: 'Fixed the typo in notes.md.' };
  });
  const flow = await f.settled(
    (await f.workspace.send(conversation.id, { ...message, mode: 'build', permissionMode: 'workspace-write' })).workflow
      .id,
  );
  assert.equal(flow.status, 'completed', done(flow));
  assert.notEqual(asked?.isError, true, asked ? text(asked) : 'ask_local was not called');
  assert.equal(local.length, 1);
  assert.equal(local[0]!.input.permissionMode, 'workspace-write');
  assert.equal(local[0]!.input.prohibitCommands, true);
  const tools = piToolArguments({
    toolless: false,
    hybridCloud: false,
    writable: true,
    factCheck: false,
    prohibitCommands: local[0]!.input.prohibitCommands === true,
    hostTools: [],
  });
  const list = tools[tools.indexOf('--tools') + 1]!.split(',');
  assert.ok(list.includes('edit') && list.includes('write'));
  assert.ok(!list.includes('bash') && !list.includes('powershell'));
});
