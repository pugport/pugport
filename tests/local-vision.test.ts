import '../src/server/platform/under-test.ts';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, sep } from 'node:path';
import sharp from 'sharp';
import { ModelConfig } from '../node_modules/@earendil-works/pi-coding-agent/dist/core/model-config.js';
import { composeModelProvider } from '../node_modules/@earendil-works/pi-coding-agent/dist/core/provider-composer.js';
import { normalizeContext } from '@earendil-works/pi-ai/utils/transcript';
import { apiPreset } from '../src/shared/api-providers.ts';
import { systemNoticeText } from '../src/shared/system-notices.ts';
import type { ExecuteContext, RuntimeSnapshot, RuntimeTarget, Workflow } from '../src/shared/types.ts';
import { accountSnapshot } from '../src/server/accounting.ts';
import { apiTarget } from '../src/server/api-providers.ts';
import { freeModelsJson, probeFreeSource, syncFreeSourceConfig, type FreeModel } from '../src/server/free-sources.ts';
import { createPiAdapter, piAdapter, piPromptImages } from '../src/server/adapters/pi.ts';
import { claudeAdapter } from '../src/server/adapters/claude.ts';
import { codexAdapter } from '../src/server/adapters/codex.ts';
import { Controller } from '../src/server/controller.ts';
import { Workspace } from '../src/server/workspace.ts';
import { testDirectory } from '../src/server/platform/under-test.ts';
import { fakeHost } from './helpers/fake-host.ts';
import { saveAttachment } from './helpers/attachments.ts';
import { idleMachineReading } from './helpers/machine-reading.ts';
import { removeTreeOptions } from './helpers/temp-dir.ts';
import { findNode, text as nodeText, uiBundle, uiHarness } from './helpers/ui-harness.ts';

/* A local model on macOS reads pictures only when its own server says so; nothing else changes on other systems. */

const mac = fakeHost('darwin');
const others = [fakeHost('win32'), fakeHost('linux')];
const card = (preset: string, root = 'fixture'): RuntimeTarget =>
  apiTarget(root, root, apiPreset(preset)!, `api-${preset}`, apiPreset(preset)!.label);
const png = (
  await sharp({ create: { width: 8, height: 8, channels: 3, background: '#2a7f62' } })
    .png()
    .toBuffer()
).toString('base64');

type Route = (init?: RequestInit) => Response | Promise<Response>;
function server(routes: Record<string, Route>) {
  const urls: string[] = [];
  const fetchImpl = (async (url, init) => {
    urls.push(String(url));
    const route = routes[String(url)];
    return route ? route(init) : new Response('{}', { status: 404 });
  }) as typeof fetch;
  return { urls, fetchImpl };
}
const json =
  (body: unknown): Route =>
  () =>
    Response.json(body);
const inputs = (target: RuntimeTarget, models: FreeModel[], host = mac) =>
  Object.values(freeModelsJson(target, models, host).providers)[0]!.models.map((model) => [model.id, model.input]);

const omlxServer = {
  'http://127.0.0.1:8000/v1/models': json({
    data: [
      { id: 'synthetic-vision', model_type: 'vlm', max_model_len: 262144 },
      { id: 'synthetic-text', model_type: 'llm' },
      { id: 'synthetic-unknown' },
    ],
  }),
  'http://127.0.0.1:8000/v1/models/status': json({ models: [] }),
};

test('oMLX: a model it lists as "vlm" takes pictures on macOS; its other models and other systems stay text-only', async () => {
  const { urls, fetchImpl } = server(omlxServer);
  const probe = await probeFreeSource(card('omlx'), undefined, fetchImpl, mac);
  assert.deepEqual(urls, ['http://127.0.0.1:8000/v1/models', 'http://127.0.0.1:8000/v1/models/status']);
  assert.deepEqual(probe.models, [
    { id: 'synthetic-vision', name: 'synthetic-vision', contextWindow: 262144, imageInput: true },
    { id: 'synthetic-text', name: 'synthetic-text' },
    { id: 'synthetic-unknown', name: 'synthetic-unknown' },
  ]);
  assert.deepEqual(inputs(card('omlx'), probe.models), [
    ['synthetic-vision', ['text', 'image']],
    ['synthetic-text', ['text']],
    ['synthetic-unknown', ['text']],
  ]);
  for (const host of others) {
    const elsewhere = server(omlxServer);
    const listed = await probeFreeSource(card('omlx'), undefined, elsewhere.fetchImpl, host);
    assert.ok(listed.models.every((model) => model.imageInput === undefined));
    // Even a model marked by hand stays text-only off macOS.
    assert.deepEqual(inputs(card('omlx'), [{ id: 'm', name: 'm', imageInput: true }], host), [['m', ['text']]]);
  }
});

test('oMLX on macOS: its embedding, reranker, speech and MarkItDown entries are not chat models', async () => {
  const kinds = ['embedding', 'reranker', 'audio_stt', 'audio_tts', 'audio_sts', 'decision', 'markitdown'];
  const listing = {
    'http://127.0.0.1:8000/v1/models': json({
      data: [
        { id: 'synthetic-chat', model_type: 'llm' },
        ...kinds.map((kind) => ({ id: `synthetic-${kind.replace('_', '-')}`, model_type: kind })),
      ],
    }),
    'http://127.0.0.1:8000/v1/models/status': json({ models: [] }),
  };
  const probe = await probeFreeSource(card('omlx'), undefined, server(listing).fetchImpl, mac);
  assert.deepEqual(
    probe.models.map((model) => model.id),
    ['synthetic-chat'],
  );
});

test('Ollama and LM Studio say per model whether it reads pictures; no answer means text-only', async () => {
  const shown: string[] = [];
  const ollama = server({
    'http://127.0.0.1:11434/api/tags': json({
      models: [{ name: 'synthetic-llava:7b' }, { name: 'synthetic-llama:8b' }, { name: 'synthetic-broken:1b' }],
    }),
    'http://127.0.0.1:11434/api/show': (init) => {
      assert.equal(init?.method, 'POST');
      const { model } = JSON.parse(String(init?.body));
      shown.push(model);
      if (model === 'synthetic-broken:1b') return new Response('{}', { status: 500 });
      return Response.json({
        capabilities: model === 'synthetic-llava:7b' ? ['completion', 'vision'] : ['completion', 'tools'],
      });
    },
  });
  assert.deepEqual((await probeFreeSource(card('ollama'), undefined, ollama.fetchImpl, mac)).models, [
    { id: 'synthetic-llava:7b', name: 'synthetic-llava:7b', imageInput: true },
    { id: 'synthetic-llama:8b', name: 'synthetic-llama:8b' },
    { id: 'synthetic-broken:1b', name: 'synthetic-broken:1b' },
  ]);
  assert.deepEqual(shown.sort(), ['synthetic-broken:1b', 'synthetic-llama:8b', 'synthetic-llava:7b']);

  const listing = json({ data: [{ id: 'synthetic-qwen-vl' }, { id: 'synthetic-llama' }] });
  const lmVision = (routes: Record<string, Route>) =>
    probeFreeSource(
      card('lmstudio'),
      undefined,
      server({ 'http://127.0.0.1:1234/v1/models': listing, ...routes }).fetchImpl,
      mac,
    ).then((probe) => probe.models.filter((model) => model.imageInput).map((model) => model.id));
  // The current REST API's capabilities.vision, then the older one's "vlm" type.
  assert.deepEqual(
    await lmVision({
      'http://127.0.0.1:1234/api/v1/models': json({
        models: [
          { type: 'llm', key: 'synthetic-qwen-vl', capabilities: { vision: true, trained_for_tool_use: true } },
          { type: 'llm', key: 'synthetic-llama', capabilities: { vision: false } },
        ],
      }),
    }),
    ['synthetic-qwen-vl'],
  );
  assert.deepEqual(
    await lmVision({
      'http://127.0.0.1:1234/api/v0/models': json({
        object: 'list',
        data: [
          { id: 'synthetic-qwen-vl', type: 'vlm' },
          { id: 'synthetic-llama', type: 'llm' },
        ],
      }),
    }),
    ['synthetic-qwen-vl'],
  );
  assert.deepEqual(await lmVision({}), []);

  for (const host of others) {
    const quiet = server({ 'http://127.0.0.1:11434/api/tags': json({ models: [{ name: 'synthetic-llava:7b' }] }) });
    const listed = await probeFreeSource(card('ollama'), undefined, quiet.fetchImpl, host);
    assert.deepEqual(quiet.urls, ['http://127.0.0.1:11434/api/tags'], 'no extra request off macOS');
    assert.deepEqual(listed.models, [{ id: 'synthetic-llava:7b', name: 'synthetic-llava:7b' }]);
  }
});

test('Ollama: each model is asked on its own short budget, a few at a time; one that hangs costs only itself', async () => {
  const names = Array.from({ length: 20 }, (_, index) => `synthetic-${index}:1b`);
  let open = 0;
  let most = 0;
  const fetchImpl = (async (url: unknown, init?: RequestInit) => {
    if (String(url).endsWith('/api/tags')) return Response.json({ models: names.map((name) => ({ name })) });
    const { model } = JSON.parse(String(init?.body));
    open++;
    most = Math.max(most, open);
    try {
      // synthetic-3 never answers: only its own deadline ends the wait.
      if (model === 'synthetic-3:1b')
        await new Promise((_, fail) => init?.signal?.addEventListener('abort', () => fail(init.signal!.reason)));
      await new Promise((done) => setTimeout(done, 5));
      return Response.json({ capabilities: Number(model.split(/[-:]/)[1]) % 5 === 0 ? ['vision'] : ['completion'] });
    } finally {
      open--;
    }
  }) as typeof fetch;
  const started = Date.now();
  const probe = await probeFreeSource(card('ollama'), undefined, fetchImpl, mac);
  assert.ok(Date.now() - started < 4000, 'one silent model does not hold up the rest');
  assert.ok(most <= 8, `at most 8 at a time, saw ${most}`);
  assert.deepEqual(
    probe.models.filter((model) => model.imageInput).map((model) => model.id),
    ['synthetic-0:1b', 'synthetic-5:1b', 'synthetic-10:1b', 'synthetic-15:1b'],
  );
});

test('Pi sends a picture to a local vision model as an image_url part, and none to a text model', async (t) => {
  const root = mkdtempSync(join(testDirectory(), 'local-vision-'));
  t.after(() => rmSync(root, removeTreeOptions));
  const target = card('omlx', root);
  syncFreeSourceConfig(
    target,
    [
      { id: 'synthetic-vision', name: 'synthetic-vision', imageInput: true },
      { id: 'synthetic-text', name: 'synthetic-text' },
    ],
    mac,
  );
  const config = await ModelConfig.load(join(target.agentDir!, 'models.json'));
  const provider = composeModelProvider(apiPreset('omlx')!.runtimeProvider, undefined, config, undefined);
  const auth = await provider.auth.apiKey!.resolve({
    ctx: { env: async () => undefined, fileExists: async () => false },
    signal: new AbortController().signal,
  });
  const send = async (id: string) => {
    let body: { messages: { role: string; content: unknown }[] } | undefined;
    const result = await provider
      .streamSimple(
        provider.getModels().find((model) => model.id === id)!,
        normalizeContext({
          messages: [
            {
              role: 'user',
              content: [
                { type: 'text', text: 'What is in the picture?' },
                { type: 'image', data: png, mimeType: 'image/png' },
              ],
              timestamp: 0,
            },
          ],
        }),
        {
          ...auth!.auth,
          maxRetries: 0,
          fetch: async (input, init) => {
            const request = new Request(input, init);
            assert.equal(request.url, 'http://127.0.0.1:8000/v1/chat/completions');
            body = (await request.json()) as typeof body;
            const chunk = (delta: object, finish: string | null) =>
              `data: ${JSON.stringify({ id: 'synthetic', object: 'chat.completion.chunk', created: 1, model: id, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
            return new Response(chunk({ role: 'assistant', content: 'A green square.' }, null) + chunk({}, 'stop'), {
              headers: { 'content-type': 'text/event-stream' },
            });
          },
        },
      )
      .result();
    assert.equal(result.stopReason, 'stop', result.errorMessage ?? 'stream failed');
    return body!;
  };
  const seen = await send('synthetic-vision');
  assert.deepEqual(seen.messages.at(-1), {
    role: 'user',
    content: [
      { type: 'text', text: 'What is in the picture?' },
      { type: 'image_url', image_url: { url: `data:image/png;base64,${png}` } },
    ],
  });
  const blind = JSON.stringify(await send('synthetic-text'));
  assert.ok(!blind.includes('image_url') && !blind.includes(png), 'a text model is sent no pixels');
});

function desktop(t: TestContext) {
  const directory = realpathSync.native(mkdtempSync(join(tmpdir(), 'pugport-local-vision-')));
  const controller = new Controller(directory, join(directory, 'data'), {
    host: mac,
    readAccountIdentity: () => undefined,
  });
  clearInterval(controller.timer);
  controller.settings.taskJudgment = 'local';
  t.mock.method(controller, 'refresh', async () => {});
  t.mock.method(controller, 'machineReading', idleMachineReading);
  // Only oMLX's health check may reach the network; it answers that the model is loaded.
  t.mock.method(globalThis, 'fetch', async (url: unknown) => {
    assert.equal(String(url), 'http://127.0.0.1:8000/health');
    return Response.json({ status: 'healthy' });
  });
  const workspace = new Workspace(controller, { autoTick: false, retryMs: 20 });
  // Executors that read pictures, which would describe them for a card that cannot: none of them may run.
  const describers: string[] = [];
  for (const adapter of [codexAdapter, claudeAdapter])
    t.mock.method(adapter, 'execute', async (ctx: ExecuteContext) => {
      describers.push(ctx.target.id);
      return { output: 'Must not run.' };
    });
  t.after(async () => {
    await workspace.close();
    await controller.close();
    assert.ok(
      basename(directory).startsWith('pugport-local-vision-') &&
        directory.startsWith(realpathSync.native(tmpdir()) + sep),
    );
    rmSync(directory, removeTreeOptions);
  });
  const settled = async (id: string) => {
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      await workspace.tickQueue();
      const flow = workspace.store.get<Workflow>('workflow', id)!;
      if (['completed', 'blocked', 'cancelled', 'failed'].includes(flow.status)) return flow;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const flow = workspace.store.get<Workflow>('workflow', id)!;
    throw new Error(
      `The synthetic task did not settle: ${flow.status} ${flow.phase ?? ''} ${JSON.stringify(flow.scheduling ?? flow.error ?? '')}`,
    );
  };
  return { controller, workspace, directory, describers, settled };
}

/** A card's snapshot as Pi discovery reports it from what the fake server listed, as the controller keeps it. */
async function discovered(target: RuntimeTarget, routes: Record<string, Route>): Promise<RuntimeSnapshot> {
  const { fetchImpl } = server(routes);
  const snapshot = await createPiAdapter({
    host: mac,
    key: () => undefined,
    probe: (probed, key, _fetch, host) => probeFreeSource(probed, key, fetchImpl, host),
  }).discover({ ...target, enabled: false });
  return accountSnapshot(snapshot, target);
}

test('a picture sent to a pinned local vision model reaches it; a pinned text-only local card stops, and nobody describes it', async (t) => {
  const f = desktop(t);
  const vision = { ...card('omlx', f.directory), id: 'local-vision', label: 'Local vision' };
  const text = { ...card('ollama', f.directory), id: 'local-text', label: 'Local text' };
  const cloud = (provider: 'claude' | 'codex'): RuntimeTarget => ({
    id: `cloud-${provider}`,
    provider,
    label: `Cloud ${provider}`,
    command: 'unused',
    environment: 'native',
    enabled: true,
  });
  f.controller.targets = [vision, text, cloud('claude'), cloud('codex')];
  const cloudSnapshot = (target: RuntimeTarget): RuntimeSnapshot => ({
    id: target.id,
    provider: target.provider,
    label: target.label,
    environment: 'native',
    installed: true,
    status: 'ready',
    models: [{ id: `${target.provider}-model`, label: 'Model', efforts: [] }],
    quota: { status: 'unknown', source: 'fixture', observedAt: new Date().toISOString(), windows: [] },
    capabilities: { execute: true, resume: false, cancel: true, approvals: true, imageInput: true },
    refreshedAt: new Date().toISOString(),
  });
  const ollamaText = {
    'http://127.0.0.1:11434/api/tags': json({ models: [{ name: 'synthetic-llama:8b' }] }),
    'http://127.0.0.1:11434/api/show': json({ capabilities: ['completion'] }),
  };
  f.controller.snapshots = [
    await discovered(vision, omlxServer),
    await discovered(text, ollamaText),
    cloudSnapshot(f.controller.targets[2]!),
    cloudSnapshot(f.controller.targets[3]!),
  ];
  const [seen, blind] = f.controller.snapshots;
  assert.equal(seen!.capabilities.imageInput, true);
  assert.deepEqual(
    seen!.models.map((model) => [model.id, model.imageInput]),
    [
      ['pugport-omlx/synthetic-vision', true],
      ['pugport-omlx/synthetic-text', false],
      ['pugport-omlx/synthetic-unknown', false],
    ],
  );
  assert.notEqual(blind!.capabilities.imageInput, true);

  const local: { target: string; images: unknown[] }[] = [];
  t.mock.method(piAdapter, 'execute', async (ctx: ExecuteContext) => {
    local.push({ target: ctx.target.id, images: (await piPromptImages(ctx)).images });
    return { output: 'A green square.' };
  });
  const project = await f.workspace.createProject(f.directory);
  const conversation = f.workspace.createConversation(project.id);
  const picture = await saveAttachment(f.workspace.attachments, conversation.id, {
    name: 'square.png',
    mimeType: 'image/png',
    dataBase64: png,
  });
  const ask = (runtimeId: string, model: string) =>
    f.workspace.send(conversation.id, {
      content: 'What is in the picture?',
      mode: 'chat',
      permissionMode: 'read-only',
      executionPolicy: 'cli-first',
      runtimeId,
      model,
      allowExecutorFallback: false,
      attachmentIds: [picture.id],
    });

  const read = await f.settled((await ask('local-vision', 'pugport-omlx/synthetic-vision')).workflow.id);
  assert.equal(read.status, 'completed', read.error ?? '');
  assert.deepEqual(local, [{ target: 'local-vision', images: [{ type: 'image', data: png, mimeType: 'image/png' }] }]);
  assert.equal(read.visualRunIds, undefined);

  // The vision card's own text model, pinned: the user's pick stands and the notice says so, naming the model.
  const textModel = await f.settled((await ask('local-vision', 'pugport-omlx/synthetic-text')).workflow.id);
  assert.equal(textModel.status, 'blocked');
  const pinnedModel = f.workspace
    .conversation(conversation.id)
    .messages.find((item) => item.id === textModel.finalMessageId);
  assert.equal(pinnedModel?.content, systemNoticeText.imageInputPinned);
  assert.match(
    pinnedModel?.systemNotice?.details ?? '',
    /模型 synthetic-text 不能读取图片。不会自动换成别的模型或执行器。/,
  );
  assert.equal(local.length, 1, 'the text model was not run');

  const stopped = await f.settled((await ask('local-text', 'pugport-ollama/synthetic-llama:8b')).workflow.id);
  assert.equal(stopped.status, 'blocked');
  const notice = f.workspace.conversation(conversation.id).messages.find((item) => item.id === stopped.finalMessageId);
  assert.equal(notice?.content, systemNoticeText.imageInputPinned);
  assert.equal(local.length, 1, 'the text-only card was not run');
  assert.equal(stopped.visualRunIds, undefined);
  assert.deepEqual(f.describers, [], 'no cloud executor described the picture');
});

test('the model picker marks a local model whose server says it reads images, and only on a local card', async () => {
  const vision = { ...card('omlx'), id: 'local-vision', label: 'Local vision' };
  const snapshot = await discovered(vision, omlxServer);
  const picker = uiHarness(await uiBundle('src/ui/Workspace.tsx'));
  const models = (runtime: RuntimeSnapshot) =>
    nodeText(
      findNode(
        picker.render('WorkspaceExecutionFields', {
          state: { targets: [vision], runtimes: [runtime] },
          policy: 'api-only',
          selection: vision.id,
          model: '',
          onSelection() {},
          onModel() {},
        }),
        (node) => node.props.ariaLabel === '任务模型',
      ),
    );
  const listed = models(snapshot);
  assert.match(listed, /synthetic-vision · 能看图/);
  assert.doesNotMatch(listed, /synthetic-text · 能看图|synthetic-unknown · 能看图/);
  // A cloud card's catalog may list image models too; the marker speaks only for a model on this computer.
  assert.doesNotMatch(models({ ...snapshot, local: false }), /能看图/);
});
