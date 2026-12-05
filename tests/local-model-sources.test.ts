import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apiPreset, freePresets, isLoopbackUrl } from '../src/shared/api-providers.ts';
import type { AppState, RuntimeTarget } from '../src/shared/types.ts';
import { apiTarget } from '../src/server/api-providers.ts';
import type { probeFreeSource } from '../src/server/free-sources.ts';
import { createPiAdapter } from '../src/server/adapters/pi.ts';
import { Controller } from '../src/server/controller.ts';
import { Store } from '../src/server/store.ts';
import {
  freeSourceLocal,
  localModelSources,
  offeredFreePresets,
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
  for (const url of ['http://localhost:1234/v1', 'http://[::1]:8080/v1'])
    assert.equal(freeSourceLocal(card('custom', url, true), mac), true, url);
  assert.equal(freeSourceLocal(hostedCustom, mac), false);
  assert.equal(targetMayLog(hostedCustom, mac), true);
  assert.equal(targetMayLog(card('custom', 'https://models.example.invalid/v1', false), mac), false);
  for (const host of others) {
    assert.equal(freeSourceLocal(loopbackCustom, host), false);
    assert.equal(targetMayLog(loopbackCustom, host), true);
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

test('Pi discovery reports local and may-log per system', async () => {
  for (const [host, local] of [
    [mac, true],
    [fakeHost('win32'), false],
    [fakeHost('linux'), false],
  ] as const) {
    const snapshot = await createPiAdapter({
      host,
      key: () => undefined,
      probe: async () => ({ models: [{ id: 'served', name: 'served' }] }),
    }).discover({ ...loopbackCustom, enabled: false });
    assert.equal(snapshot.local, local);
    assert.equal(snapshot.mayLog, !local);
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
    const { controller } = controllerFixture(t, host, async (target) => {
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
