import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apiLimitDefaults, apiPreset, freePresets, isLoopbackUrl } from '../src/shared/api-providers.ts';
import type { AppState, RuntimeTarget } from '../src/shared/types.ts';
import { apiTarget } from '../src/server/api-providers.ts';
import { freeModelsJson, probeFreeSource, type FreeModel, type FreeProbe } from '../src/server/free-sources.ts';
import { createPiAdapter } from '../src/server/adapters/pi.ts';
import { Controller } from '../src/server/controller.ts';
import { Store } from '../src/server/store.ts';
import {
  freeSourceLocal,
  localModelCard,
  localModelEntry,
  localModelSources,
  offeredFreePresets,
  preferredLocalCard,
  targetMayLog,
} from '../src/server/platform/local-models.ts';
import type { Host } from '../src/server/platform/host.ts';
import { fakeHost } from './helpers/fake-host.ts';
import { removeTreeOptions } from './helpers/temp-dir.ts';
import { findNode, nextTurn, uiBundle, uiHarness, type UiNode } from './helpers/ui-harness.ts';

/* Local model servers are first-class sources on macOS only; Windows and Linux keep the earlier behaviour. */

const mac = fakeHost('darwin');
const others = [fakeHost('win32'), fakeHost('linux')];
const card = (preset: string, apiBaseUrl?: string, apiMayLog?: boolean): RuntimeTarget => ({
  ...apiTarget('fixture', 'fixture', apiPreset(preset)!, `api-${preset}`, preset),
  ...(apiBaseUrl ? { apiBaseUrl } : {}),
  ...(apiMayLog !== undefined ? { apiMayLog } : {}),
});
const loopbackCustom = card('custom', 'http://127.0.0.1:8080/v1', true);
const hostedCustom = card('custom', 'https://models.example.invalid/v1', true);
const todaysPresets = ['ollama', 'lmstudio', 'openrouter-free', 'gemini-free', 'groq-free', 'github-models', 'custom'];

test('loopback addresses are localhost, 127.0.0.0/8 and [::1] after URL normalization', () => {
  for (const url of [
    'http://127.0.0.1:8000/v1',
    'http://localhost:1234/v1',
    'http://LOCALHOST/v1',
    'http://[::1]:8080/v1',
    'http://[0:0:0:0:0:0:0:1]/v1',
    'http://127.1:9000/v1',
    'https://127.8.9.10/v1',
  ])
    assert.equal(isLoopbackUrl(url), true, url);
  for (const url of [
    'https://models.example.invalid/v1',
    'http://127.example.invalid/v1',
    'http://localhost.example.invalid/v1',
    'http://10.0.0.2:8000/v1',
    'http://[::ffff:10.0.0.2]/v1',
    'not a url',
    '',
    undefined,
  ])
    assert.equal(isLoopbackUrl(url), false, String(url));
});

test('macOS offers and treats local model sources; Windows and Linux keep the earlier list', () => {
  assert.equal(localModelSources(mac), true);
  assert.deepEqual(
    offeredFreePresets(mac).map((preset) => preset.id),
    ['ollama', 'lmstudio', 'omlx', ...todaysPresets.slice(2)],
  );
  const omlx = apiPreset('omlx')!;
  assert.equal(omlx.local, true);
  assert.equal(omlx.mayLog, false);
  assert.equal(omlx.keyless, true);
  assert.equal(omlx.endpoint?.baseUrl, 'http://127.0.0.1:8000/v1');
  assert.equal(omlx.endpoint?.discovery, 'openai-models');
  for (const host of others) {
    assert.equal(localModelSources(host), false);
    assert.deepEqual(
      offeredFreePresets(host).map((preset) => preset.id),
      todaysPresets,
    );
  }
  // A card synced from a Mac still resolves everywhere.
  assert.ok(freePresets.some((preset) => preset.id === 'omlx'));
});

test('a loopback custom address is local and never logged on macOS only', () => {
  assert.equal(freeSourceLocal(loopbackCustom, mac), true);
  assert.equal(targetMayLog(loopbackCustom, mac), false);
  assert.equal(localModelCard(loopbackCustom, mac), true);
  for (const url of ['http://localhost:1234/v1', 'http://[::1]:8080/v1'])
    assert.equal(freeSourceLocal(card('custom', url, true), mac), true, url);
  assert.equal(freeSourceLocal(hostedCustom, mac), false);
  assert.equal(targetMayLog(hostedCustom, mac), true);
  assert.equal(targetMayLog(card('custom', 'https://models.example.invalid/v1', false), mac), false);
  for (const host of others) {
    assert.equal(freeSourceLocal(loopbackCustom, host), false);
    assert.equal(targetMayLog(loopbackCustom, host), true);
    assert.equal(localModelCard(loopbackCustom, host), false);
    assert.equal(targetMayLog(card('custom', 'http://127.0.0.1:8080/v1', false), host), false);
  }
  for (const host of [mac, ...others]) {
    for (const preset of ['ollama', 'lmstudio', 'omlx']) {
      assert.equal(freeSourceLocal(card(preset), host), true);
      assert.equal(targetMayLog(card(preset), host), false);
    }
    assert.equal(freeSourceLocal(card('groq-free'), host), false);
    assert.equal(targetMayLog(card('groq-free'), host), true);
    assert.equal(freeSourceLocal({ apiProvider: 'deepseek' }, host), false);
  }
});

function recordingFetch(routes: Record<string, () => Response | Promise<Response>>) {
  const urls: string[] = [];
  const fetchImpl = (async (url) => {
    urls.push(String(url));
    const route = routes[String(url)];
    return route ? route() : new Response('{}', { status: 404 });
  }) as typeof fetch;
  return { urls, fetchImpl };
}
const json = (body: unknown) => () => new Response(JSON.stringify(body));
const omlxRoutes = {
  'http://127.0.0.1:8000/v1/models': json({
    data: [
      { id: 'synthetic-reasoner', max_model_len: 262144 },
      { id: 'synthetic-small', max_model_len: 65536 },
      { id: 'synthetic-bare' },
    ],
  }),
  'http://127.0.0.1:8000/v1/models/status': json({
    models: [
      { id: 'synthetic-reasoner', max_context_window: 1048576, max_tokens: 393216 },
      { id: 'synthetic-small', max_context_window: -1, max_tokens: '8192' },
      { id: 'not-listed', max_context_window: 4096, max_tokens: 1024 },
    ],
  }),
};

test('the model oMLX pins, else one it has loaded, is listed first', async () => {
  const list = async (status: object[]) => {
    const { fetchImpl } = recordingFetch({
      ...omlxRoutes,
      'http://127.0.0.1:8000/v1/models/status': json({ models: status }),
    });
    return (await probeFreeSource(card('omlx'), undefined, fetchImpl, mac)).models.map((model) => model.id);
  };
  assert.deepEqual(
    await list([
      { id: 'synthetic-reasoner', loaded: true },
      { id: 'synthetic-bare', pinned: true },
    ]),
    ['synthetic-bare', 'synthetic-reasoner', 'synthetic-small'],
  );
  assert.deepEqual(await list([{ id: 'synthetic-small', is_loading: true }]), [
    'synthetic-small',
    'synthetic-reasoner',
    'synthetic-bare',
  ]);
});

test('on macOS a local OpenAI-style probe reads limits from /models/status, then /models', async () => {
  const { urls, fetchImpl } = recordingFetch(omlxRoutes);
  const result = await probeFreeSource(card('omlx'), undefined, fetchImpl, mac);
  assert.deepEqual(urls, ['http://127.0.0.1:8000/v1/models', 'http://127.0.0.1:8000/v1/models/status']);
  assert.deepEqual(result.models, [
    { id: 'synthetic-reasoner', name: 'synthetic-reasoner', contextWindow: 1048576, maxTokens: 393216 },
    { id: 'synthetic-small', name: 'synthetic-small', contextWindow: 65536 },
    { id: 'synthetic-bare', name: 'synthetic-bare' },
  ]);

  const custom = recordingFetch({
    'http://127.0.0.1:8080/v1/models': json({ data: [{ id: 'served', max_model_len: 131072 }] }),
  });
  const served = await probeFreeSource(loopbackCustom, undefined, custom.fetchImpl, mac);
  assert.deepEqual(custom.urls, ['http://127.0.0.1:8080/v1/models', 'http://127.0.0.1:8080/v1/models/status']);
  assert.deepEqual(served.models, [{ id: 'served', name: 'served', contextWindow: 131072 }]);

  const statusCalls: string[] = [];
  const broken = await probeFreeSource(
    card('omlx'),
    undefined,
    (async (url) => {
      if (String(url).endsWith('/status')) {
        statusCalls.push(String(url));
        throw new Error('synthetic status failure');
      }
      return new Response(JSON.stringify({ data: [{ id: 'still-listed', max_model_len: 32768.5 }] }));
    }) as typeof fetch,
    mac,
  );
  assert.equal(statusCalls.length, 1);
  assert.deepEqual(broken, { models: [{ id: 'still-listed', name: 'still-listed' }] });
});

test('hosted sources and every other system make the same single request as before', async () => {
  const hosted = recordingFetch({
    'https://models.example.invalid/v1/models': json({ data: [{ id: 'hosted', max_model_len: 131072 }] }),
  });
  assert.deepEqual((await probeFreeSource(hostedCustom, undefined, hosted.fetchImpl, mac)).models, [
    { id: 'hosted', name: 'hosted' },
  ]);
  assert.deepEqual(hosted.urls, ['https://models.example.invalid/v1/models']);
  const ollama = recordingFetch({ 'http://127.0.0.1:11434/api/tags': json({ models: [{ name: 'tagged' }] }) });
  assert.deepEqual((await probeFreeSource(card('ollama'), undefined, ollama.fetchImpl, mac)).models, [
    { id: 'tagged', name: 'tagged' },
  ]);
  // Ollama's list says nothing about images, so on macOS each model is asked once (see local-vision.test.ts).
  assert.deepEqual(ollama.urls, ['http://127.0.0.1:11434/api/tags', 'http://127.0.0.1:11434/api/show']);
  for (const host of others) {
    for (const target of [card('omlx'), card('lmstudio', 'http://127.0.0.1:8000/v1'), loopbackCustom]) {
      const { urls, fetchImpl } = recordingFetch({
        [`${target.apiBaseUrl}/models`]: omlxRoutes['http://127.0.0.1:8000/v1/models'],
      });
      const result = await probeFreeSource(target, undefined, fetchImpl, host);
      assert.deepEqual(urls, [`${target.apiBaseUrl}/models`]);
      assert.deepEqual(
        result.models,
        ['synthetic-reasoner', 'synthetic-small', 'synthetic-bare'].map((id) => ({ id, name: id })),
      );
    }
  }
});

const entryOf = (target: RuntimeTarget, model: FreeModel, host: Host) =>
  Object.values(freeModelsJson(target, [model], host).providers)[0]!.models[0]!;
const before = {
  id: 'model',
  name: 'model',
  reasoning: false,
  input: ['text'],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: apiLimitDefaults.contextWindow,
  maxTokens: apiLimitDefaults.maxTokens,
};
const thinking = { thinkingFormat: 'qwen-chat-template', supportsReasoningEffort: false };

test('models.json takes the reported limits and the thinking switch for local models on macOS', () => {
  const reported = { id: 'model', name: 'model', contextWindow: 1048576, maxTokens: 393216 };
  assert.deepEqual(entryOf(card('omlx'), reported, mac), {
    ...before,
    reasoning: true,
    contextWindow: 1048576,
    maxTokens: 393216,
    compat: { ...thinking, maxTokensField: 'max_tokens' },
  });
  assert.deepEqual(entryOf(loopbackCustom, { id: 'model', name: 'model', contextWindow: 131072 }, mac), {
    ...before,
    reasoning: true,
    contextWindow: 131072,
    compat: thinking,
  });
  assert.deepEqual(entryOf(card('omlx'), { id: 'model', name: 'model' }, mac), {
    ...before,
    reasoning: true,
    compat: thinking,
  });
  // Ollama and LM Studio do not read the chat-template switch; their models keep reasoning off.
  assert.deepEqual(entryOf(card('ollama'), { id: 'model', name: 'model' }, mac), before);
  assert.deepEqual(entryOf(card('lmstudio'), { id: 'model', name: 'model', contextWindow: 65536 }, mac), {
    ...before,
    contextWindow: 65536,
  });
  assert.deepEqual(entryOf(hostedCustom, reported, mac), before);
  for (const host of others)
    for (const target of [card('omlx'), loopbackCustom, card('ollama'), card('lmstudio')])
      assert.deepEqual(entryOf(target, reported, host), before);
});

test('reported limits are clamped to the allowed range and the output limit never exceeds the context', () => {
  const omlx = card('omlx');
  const limits = (contextWindow?: number, maxTokens?: number) => {
    const entry = localModelEntry(omlx, { contextWindow, maxTokens }, mac)!;
    return [entry.contextWindow, entry.maxTokens];
  };
  assert.deepEqual(limits(4_000_000, 3_000_000), [2_097_152, 2_097_152]);
  assert.deepEqual(limits(512), [1024, 1024]);
  assert.deepEqual(limits(65536, 131072), [65536, 65536]);
  assert.deepEqual(limits(undefined, 100), [apiLimitDefaults.contextWindow, 1024]);
  assert.deepEqual(limits(undefined, 65536), [apiLimitDefaults.contextWindow, apiLimitDefaults.contextWindow]);
  assert.deepEqual(limits(8192), [8192, apiLimitDefaults.maxTokens]);
  for (const host of others) assert.equal(localModelEntry(omlx, { contextWindow: 65536 }, host), undefined);
});

test('Pi discovery reports local and may-log per system and probes with that system', async () => {
  const seen: (Host | undefined)[] = [];
  for (const [host, local] of [
    [mac, true],
    [fakeHost('win32'), false],
    [fakeHost('linux'), false],
  ] as const) {
    const snapshot = await createPiAdapter({
      host,
      key: () => undefined,
      probe: async (_target, _key, _fetch, probeHost) => {
        seen.push(probeHost);
        return { models: [{ id: 'served', name: 'served' }] };
      },
    }).discover({ ...loopbackCustom, enabled: false });
    assert.equal(snapshot.local, local);
    assert.equal(snapshot.mayLog, !local);
    assert.equal(seen.at(-1), host);
    const omlx = await createPiAdapter({
      host,
      key: () => undefined,
      probe: async () => ({ models: [] }),
    }).discover({ ...card('omlx'), enabled: false });
    assert.equal(omlx.local, true);
    assert.equal(omlx.mayLog, false);
  }
});

function controllerFixture(t: TestContext, host: Host, probe: typeof probeFreeSource) {
  const dir = mkdtempSync(join(tmpdir(), 'pugport-local-models-'));
  t.mock.method(process, 'emitWarning', () => {});
  const previous = process.env.COMBORUNNER_SECRETS_DIR;
  process.env.COMBORUNNER_SECRETS_DIR = join(dir, 'secrets');
  const store = new Store(join(dir, 'data'));
  store.setConfig('targets', []);
  store.close();
  const controller = new Controller(dir, join(dir, 'data'), {
    freeProbe: probe,
    host,
    readAccountIdentity: () => undefined,
  });
  clearInterval(controller.timer);
  controller.targets = [];
  t.after(async () => {
    if (controller.store.db.isOpen) await controller.close();
    if (previous === undefined) delete process.env.COMBORUNNER_SECRETS_DIR;
    else process.env.COMBORUNNER_SECRETS_DIR = previous;
    rmSync(dir, removeTreeOptions);
  });
  return { controller, dir };
}

test('only macOS detects oMLX, offers it and reports the capability to the interface', async (t) => {
  for (const host of [mac, ...others]) {
    const probed: string[] = [];
    let answering = true;
    const { controller } = controllerFixture(t, host, async (target, _key, _fetch, probeHost) => {
      assert.equal(probeHost, host);
      probed.push(target.apiProvider!);
      // An enabled card that answers would start Pi; only the disabled detected card may answer.
      return answering && target.apiProvider === 'omlx'
        ? { models: [{ id: 'served', name: 'served' }] }
        : { models: [], error: 'runtime-network-error' };
    });
    await controller.refresh();
    const isMac = host.platform === 'darwin';
    assert.deepEqual(probed.slice(0, isMac ? 3 : 2), isMac ? ['ollama', 'lmstudio', 'omlx'] : ['ollama', 'lmstudio']);
    assert.equal(probed.includes('omlx'), isMac);
    const detected = controller.targets.find((target) => target.apiProvider === 'omlx');
    assert.equal(detected?.enabled, isMac ? false : undefined);
    assert.equal(controller.state().app.localModelSources, isMac ? true : undefined);
    answering = false;
    if (isMac) {
      const view = controller.apiProviders().find((item) => item.preset === 'omlx')!;
      assert.equal(view.local, true);
      assert.equal(view.mayLog, false);
      assert.equal(view.baseUrl, 'http://127.0.0.1:8000/v1');
      await controller.removeApiProvider(detected!.id);
      await controller.addFreeSource('omlx');
      assert.equal(controller.targets.find((target) => target.apiProvider === 'omlx')?.enabled, true);
    } else await assert.rejects(controller.addFreeSource('omlx'), /未知免费来源/);
  }
});

test('an existing loopback custom card becomes local on macOS without re-adding; elsewhere it is unchanged', async (t) => {
  for (const host of [mac, ...others]) {
    const { controller, dir } = controllerFixture(t, host, async () => ({
      models: [],
      error: 'runtime-network-error',
    }));
    const stored = (url: string) => ({
      ...apiTarget(dir, join(dir, 'data'), apiPreset('custom')!, `api-custom-${controller.targets.length}`, 'x'),
      apiBaseUrl: url,
      apiMayLog: true,
    });
    controller.targets.push(stored('http://localhost:8080/v1'), stored('https://models.example.invalid/v1'));
    const [loopback, hosted] = controller.apiProviders();
    const isMac = host.platform === 'darwin';
    assert.equal(loopback!.local, isMac);
    assert.equal(loopback!.mayLog, !isMac);
    assert.equal(hosted!.local, false);
    assert.equal(hosted!.mayLog, true);
    // The stored choice is untouched, so a synced copy keeps it on another system.
    assert.equal(controller.targets[0]!.apiMayLog, true);
  }
});

test('--local picks oMLX, then the other local presets, then a loopback address; a card that is on first', () => {
  const as = (target: RuntimeTarget, id: string, enabled = true) => ({ ...target, id, enabled });
  const omlxOff = as(card('omlx'), 'api-omlx', false);
  const omlxOn = as(card('omlx'), 'api-omlx-2');
  const ollama = as(card('ollama'), 'api-ollama');
  const lmstudioOff = as(card('lmstudio'), 'api-lmstudio', false);
  const loopback = as(loopbackCustom, 'api-custom');
  const hosted = as(hostedCustom, 'api-custom-2');
  const cloud = as(card('openrouter-free'), 'api-openrouter-free');
  const pick = (targets: RuntimeTarget[], host = mac) => preferredLocalCard(targets, host)?.id;
  assert.equal(pick([cloud, hosted, loopback, ollama, omlxOff, omlxOn]), 'api-omlx-2');
  assert.equal(pick([cloud, hosted, loopback, ollama, omlxOff]), 'api-omlx');
  assert.equal(pick([cloud, hosted, loopback, lmstudioOff, ollama]), 'api-ollama');
  assert.equal(pick([cloud, hosted, loopback, lmstudioOff]), 'api-lmstudio');
  assert.equal(pick([cloud, hosted, loopback]), 'api-custom');
  assert.equal(pick([cloud, hosted]), undefined);
  for (const host of others) assert.equal(pick([cloud, loopback, ollama, omlxOn], host), undefined);
});

const served = (...ids: string[]): FreeProbe => ({ models: ids.map((id) => ({ id, name: id })) });
const down: FreeProbe = { models: [], error: 'runtime-network-error' };
/** A controller whose local server answers with `answer()`; refreshes are recorded, never run (no Pi starts). */
function localFixture(t: TestContext, host: Host, answer: () => FreeProbe) {
  const probed: RuntimeTarget[] = [];
  const { controller, dir } = controllerFixture(t, host, async (target) => {
    probed.push(target);
    return answer();
  });
  const refreshed: unknown[] = [];
  t.mock.method(controller, 'refresh', async (options?: unknown) => {
    refreshed.push(options);
  });
  const add = (preset: string, enabled: boolean) => {
    const label = apiPreset(preset)!.label;
    controller.targets.push({
      ...apiTarget(dir, join(dir, 'data'), apiPreset(preset)!, `api-${preset}`, label),
      enabled,
    });
    return controller.targets.at(-1)!;
  };
  return { controller, probed, refreshed, add };
}

test('--local is macOS only: Windows and Linux refuse before probing or changing a card', async (t) => {
  for (const host of others) {
    const { controller, probed, add } = localFixture(t, host, () => served('qwen'));
    const ollama = add('ollama', false);
    await assert.rejects(controller.useLocalModel(), { message: '--local 只在 macOS 上可用。' });
    assert.deepEqual(probed, []);
    assert.deepEqual(controller.targets, [ollama]);
    assert.equal(ollama.enabled, false);
  }
});

test('--local adds the oMLX card the app would detect, only once its server answers', async (t) => {
  let answer = down;
  const { controller, probed, refreshed } = localFixture(t, mac, () => answer);
  // Nothing is installed on this fake Mac, so the reason is the install step (local-server-autostart.test.ts).
  await assert.rejects(controller.useLocalModel(), {
    message:
      '本机模型服务 http://127.0.0.1:8000/v1 没有回应，这台 Mac 上也没找到 oMLX。安装：brew tap jundot/omlx https://github.com/jundot/omlx && brew install jundot/omlx/omlx，或下载 macOS 应用：https://github.com/jundot/omlx/releases',
  });
  assert.deepEqual(controller.targets, []);
  assert.equal(probed[0]!.apiProvider, 'omlx');
  assert.equal(probed[0]!.apiBaseUrl, 'http://127.0.0.1:8000/v1');

  answer = served('qwen-a', 'qwen-b');
  assert.deepEqual(await controller.useLocalModel(), {
    runtimeId: 'api-omlx',
    label: 'oMLX',
    model: 'pugport-omlx/qwen-a',
    added: true,
  });
  assert.deepEqual(
    controller.targets.map(({ id, apiProvider, enabled }) => ({ id, apiProvider, enabled })),
    [{ id: 'api-omlx', apiProvider: 'omlx', enabled: true }],
  );
  // The new card has no snapshot yet: it is read before the task is routed to it.
  assert.ok(refreshed.some((options) => (options as { runtimeIds?: string[] })?.runtimeIds?.[0] === 'api-omlx'));
  assert.deepEqual(await controller.useLocalModel('qwen-b'), {
    runtimeId: 'api-omlx',
    label: 'oMLX',
    model: 'pugport-omlx/qwen-b',
  });
  assert.equal(controller.targets.length, 1);
});

test('--local turns a disabled oMLX card on, ahead of an enabled Ollama; a silent server changes nothing', async (t) => {
  let answer = down;
  const { controller, add } = localFixture(t, mac, () => answer);
  const cloud = add('openrouter-free', true);
  const ollama = add('ollama', true);
  const omlx = add('omlx', false);
  await assert.rejects(controller.useLocalModel(), /127\.0\.0\.1:8000.*没找到 oMLX/);
  assert.equal(omlx.enabled, false);

  answer = served('qwen');
  assert.deepEqual(await controller.useLocalModel(), {
    runtimeId: 'api-omlx',
    label: 'oMLX',
    model: 'pugport-omlx/qwen',
    enabled: true,
  });
  assert.equal(omlx.enabled, true);
  assert.equal(ollama.enabled, true);
  assert.equal(cloud.enabled, true);
  assert.equal(controller.targets.length, 3);

  // Without oMLX the other local card is used; its own name is the one to start.
  controller.targets = [cloud, ollama];
  answer = down;
  await assert.rejects(controller.useLocalModel(), {
    message:
      '本机模型服务 http://127.0.0.1:11434/v1 没有回应，这台 Mac 上也没找到 Ollama。安装：https://ollama.com/download',
  });
});

test('Local redaction pairs by itself: Claude before a metered key, the local card turned on, a saved pair kept', async (t) => {
  let answer = down;
  const { controller, add } = localFixture(t, mac, () => answer);
  const target = (id: string, provider: RuntimeTarget['provider'], extra: Partial<RuntimeTarget> = {}) => {
    controller.targets.push({
      id,
      provider,
      label: id,
      command: 'unused',
      environment: 'native',
      enabled: true,
      ...extra,
    });
    controller.snapshots.push({
      id,
      provider,
      label: id,
      status: 'ready',
      models: [{ id: 'm', label: 'm', efforts: [] }],
      quota: { status: 'unknown', windows: [] },
    } as never);
  };
  await assert.rejects(controller.readyHybridRoute(), /云端一方需要 Claude 或付费 API/);
  target('api-paid', 'pi', { gateway: 'api', apiProvider: 'openai' });
  target('claude-native', 'claude');
  target('codex-native', 'codex');
  // No local server installed or answering: nothing is changed, the reason says what to install.
  await assert.rejects(controller.readyHybridRoute(), /没找到 oMLX/);
  const omlx = add('omlx', false);
  answer = served('qwen-a', 'qwen-b');
  assert.deepEqual(await controller.readyHybridRoute(), {
    cloud: { runtimeId: 'claude-native' },
    local: { runtimeId: 'api-omlx', model: 'pugport-omlx/qwen-a' },
  });
  assert.equal(omlx.enabled, true);
  const saved = {
    cloud: { runtimeId: 'api-paid', model: 'm' },
    local: { runtimeId: 'api-omlx', model: 'pugport-omlx/qwen-b' },
  };
  assert.deepEqual(await controller.readyHybridRoute(saved), saved);
  // A saved model the server no longer has gives way to one it does; a saved card that is gone, to a usable one.
  answer = served('qwen-a');
  assert.deepEqual(await controller.readyHybridRoute({ ...saved, cloud: { runtimeId: 'gone' } }), {
    cloud: { runtimeId: 'claude-native' },
    local: { runtimeId: 'api-omlx', model: 'pugport-omlx/qwen-a' },
  });
});

test('Local redaction never takes a model Ollama sends to ollama.com as the local one', async (t) => {
  const { controller, add } = localFixture(t, mac, () => served('gpt-oss:120b-cloud', 'gemma4:12b'));
  add('ollama', true);
  assert.match((await controller.useLocalModel()).model, /gemma4:12b$/);
  assert.deepEqual(
    controller.hybridRouteCheck({ cloud: { runtimeId: 'x' }, local: { runtimeId: 'api-ollama', model: 'a:cloud' } })
      .local,
    'not-local',
  );
});

test('--local model: --model with or without the provider prefix, else the first the server reports', async (t) => {
  let answer = served('mlx-community/qwen-a', 'qwen-b');
  const { controller, refreshed, add } = localFixture(t, mac, () => answer);
  add('omlx', true);
  assert.equal((await controller.useLocalModel()).model, 'pugport-omlx/mlx-community/qwen-a');
  assert.equal((await controller.useLocalModel('qwen-b')).model, 'pugport-omlx/qwen-b');
  assert.equal((await controller.useLocalModel('pugport-omlx/qwen-b')).model, 'pugport-omlx/qwen-b');
  await assert.rejects(controller.useLocalModel('gpt-5'), {
    message: '本机模型服务上没有模型 gpt-5。可用：mlx-community/qwen-a、qwen-b',
  });
  // A card whose snapshot already offers the model is not read again.
  controller.snapshots = [
    {
      id: 'api-omlx',
      provider: 'pi',
      label: 'oMLX',
      environment: 'native',
      installed: true,
      status: 'ready',
      models: [{ id: 'pugport-omlx/qwen-b', label: 'qwen-b', efforts: ['off'] }],
      quota: { status: 'unknown', source: 'fixture', observedAt: null, windows: [] },
      capabilities: { execute: true, resume: true, cancel: true, approvals: true },
      refreshedAt: new Date().toISOString(),
    },
  ];
  refreshed.length = 0;
  await controller.useLocalModel('qwen-b');
  assert.deepEqual(refreshed, []);
  answer = { models: [] };
  await assert.rejects(controller.useLocalModel(), { message: '本机模型服务 http://127.0.0.1:8000/v1 上还没有模型。' });
});

const bundle = uiBundle('src/ui/Executors.tsx');
test('the add form offers oMLX and drops the logging choice for a loopback address only with the capability', async () => {
  for (const localModelSources of [true, false]) {
    const harness = uiHarness(await bundle);
    const writes: any[] = [];
    const state = {
      settings: {},
      targets: [],
      runtimes: [],
      app: { platform: 'fixture', ...(localModelSources ? { localModelSources } : {}) },
    } as unknown as AppState;
    const p = {
      state,
      reload: async () => {},
      notify: () => {},
      initialKind: 'free',
      onClose: () => {},
      api: async (...args: any[]) => {
        writes.push(args);
        return {};
      },
    };
    const chip = (tree: unknown, label: string) =>
      findNode(tree, (n: UiNode) => n.props?.role === 'radio' && n.props.children === label);
    const checkbox = (tree: unknown) =>
      findNode(tree, (n: UiNode) => n.type === 'input' && n.props.type === 'checkbox');
    const address = (tree: unknown) =>
      findNode(tree, (n: UiNode) => n.type === 'input' && n.props.placeholder === 'https://example.com/v1')!;
    let tree = harness.render('AddDialog', p);
    assert.equal(!!chip(tree, 'oMLX'), localModelSources);
    chip(tree, '自定义地址')!.props.onClick();
    tree = harness.render('AddDialog', p);
    address(tree).props.onChange({ target: { value: 'http://127.0.0.1:8080/v1' } });
    tree = harness.render('AddDialog', p);
    assert.equal(!!checkbox(tree), !localModelSources);
    findNode(tree, (n: UiNode) => n.type === 'button' && n.props.className === 'button primary')!.props.onClick();
    await nextTurn();
    assert.equal(writes.at(-1)[1].mayLog, localModelSources ? undefined : true);
    address(tree).props.onChange({ target: { value: 'https://models.example.invalid/v1' } });
    tree = harness.render('AddDialog', p);
    assert.equal(checkbox(tree)?.props.checked, true);
    harness.unmount();
  }
});
