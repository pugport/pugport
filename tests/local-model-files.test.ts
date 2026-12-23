import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { Controller } from '../src/server/controller.ts';
import { freeModelsJson } from '../src/server/free-sources.ts';
import { apiTarget } from '../src/server/api-providers.ts';
import { installedLocalModels, localModelLimit } from '../src/server/platform/local-model-files.ts';
import { apiPreset } from '../src/shared/api-providers.ts';
import { homePugs } from '../src/ui/PugHome.tsx';
import { findModelPrompt, modelSizes } from '../src/ui/ComposerWays.tsx';
import type { RuntimeTarget } from '../src/shared/types.ts';
import { fakeHost } from './helpers/fake-host.ts';
import { removeTreeOptions } from './helpers/temp-dir.ts';

/* Which models this Mac has is read from their folders: finding out, and choosing one, starts no server. */

const gb = 1024 ** 3;

/** A Mac whose home is a temporary folder with oMLX installed; every program it is asked to run is recorded. */
function macHome(t: TestContext, memoryGb = 96) {
  const home = mkdtempSync(join(tmpdir(), 'pugport-local-files-'));
  // Whatever holds a file in there is closed before the folder goes.
  const closing: (() => Promise<unknown>)[] = [];
  t.after(async () => {
    for (const close of closing) await close();
    rmSync(home, removeTreeOptions);
  });
  const ran: string[] = [];
  // Reported, never written: NTFS gives a file its full size on disk, and a CI machine has no room for a model.
  // Looked up with one kind of slash: on Windows this file joins with \\ and the pretend Mac asks with /.
  const sizes = new Map<string, number>();
  const key = (path: fs.PathLike) => String(path).replaceAll('\\', '/');
  const write = (path: string, value: unknown = {}, bytes?: number) => {
    const file = join(home, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value), { mode: 0o755 });
    if (bytes) sizes.set(key(file), bytes);
  };
  write('.omlx/bin/omlx', '#!/bin/sh\n');
  const model = (id: string, size: number, config: object = {}, extra: Record<string, string> = {}) => {
    write(`.omlx/models/${id}/config.json`, { architectures: ['SyntheticForCausalLM'], ...config });
    write(`.omlx/models/${id}/model.safetensors`, '', size * gb);
    for (const [name, value] of Object.entries(extra)) write(`.omlx/models/${id}/${name}`, value);
  };
  const host = fakeHost('darwin', {
    fs,
    home,
    env: { HOMEBREW_PREFIX: '' },
    totalmem: () => memoryGb * gb,
    run: async (file, args) => {
      ran.push([file, ...args].join(' '));
      return { stdout: '', stderr: '' };
    },
  });
  // Homebrew's own folders on the test machine must not decide what is installed.
  const own = {
    ...host,
    fs: {
      ...fs,
      existsSync: (path: fs.PathLike) => String(path).startsWith(home) && fs.existsSync(path),
      statSync: ((path: fs.PathLike, options?: fs.StatSyncOptions) => {
        const stat = fs.statSync(path, options);
        const size = sizes.get(key(path));
        return stat && size ? Object.assign(stat, { size }) : stat;
      }) as typeof fs.statSync,
    },
  };
  return { home, closing, host: own as typeof host, ran, write, model };
}

test('chat models are listed from disk; helpers, adapters and unfinished downloads are not', (t) => {
  const mac = macHome(t);
  mac.model('plain-8b', 5);
  mac.model('publisher/vision-30b', 17, { vision_config: {} }, { 'chat_template.jinja': '{{ reasoning_effort }}' });
  mac.model('some-embedding-4b', 2);
  mac.model('classifier', 1, { architectures: ['SyntheticForSequenceClassification'] });
  mac.model(
    'half',
    5,
    {},
    {
      'model.safetensors.index.json': JSON.stringify({
        weight_map: { a: 'model.safetensors', b: 'missing.safetensors' },
      }),
    },
  );
  mac.model('adapter', 1, {}, { 'adapter_config.json': '{}' });
  mac.write('.omlx/model_settings.json', { models: { 'vision-30b': { is_default: true }, gone: { is_pinned: true } } });
  const found = installedLocalModels(mac.host).sort((a, b) => a.id.localeCompare(b.id));
  assert.deepEqual(
    found.map(({ id, bytes, images, preferred, effort }) => [id, bytes / gb, images, preferred, effort]),
    [
      ['plain-8b', 5, false, false, false],
      ['vision-30b', 17, true, true, true],
    ],
  );
  assert.deepEqual(installedLocalModels(fakeHost('win32')), []);
  assert.deepEqual(installedLocalModels(fakeHost('linux')), []);

  // A template without an off switch is told how much to think; the others keep their switch.
  const target = apiTarget(mac.home, mac.home, apiPreset('omlx')!, 'api-omlx', 'oMLX');
  const json = freeModelsJson(
    target,
    [
      { id: 'vision-30b', name: 'vision-30b' },
      { id: 'plain-8b', name: 'plain-8b' },
    ],
    mac.host,
  ) as { providers: Record<string, { models: { compat?: { thinkingFormat?: string } }[] }> };
  assert.deepEqual(
    json.providers['pugport-omlx']!.models.map((item) => item.compat?.thinkingFormat),
    ['chat-template', 'qwen-chat-template'],
  );
});

test('Local redaction and the model picker choose from disk and start nothing', async (t) => {
  const mac = macHome(t, 32);
  mac.model('fits-8b', 5);
  mac.model('fits-20b', 12);
  mac.model('too-large', 40);
  const controller = new Controller(mac.home, join(mac.home, 'data'), {
    host: mac.host,
    freeProbe: async () => ({ models: [], error: 'runtime-network-error' }),
    readAccountIdentity: () => undefined,
  });
  clearInterval(controller.timer);
  mac.closing.push(() => controller.close());
  controller.targets = [
    {
      id: 'claude-native',
      provider: 'claude',
      label: 'Claude',
      command: 'unused',
      environment: 'native',
      enabled: true,
    },
  ] as RuntimeTarget[];
  controller.snapshots = [
    { id: 'api-omlx', provider: 'pi', status: 'missing', models: [], quota: { status: 'unknown', windows: [] } },
    {
      id: 'claude-native',
      provider: 'claude',
      status: 'ready',
      models: [{ id: 'm', label: 'm', efforts: [] }],
      quota: { status: 'unknown', windows: [] },
    },
  ] as never;
  t.mock.method(controller, 'refresh', async () => {});
  const pair = await controller.readyHybridRoute();
  assert.deepEqual(pair, {
    cloud: { runtimeId: 'claude-native' },
    local: { runtimeId: 'api-omlx', model: 'pugport-omlx/fits-20b' },
  });
  assert.equal(controller.targets.find((target) => target.id === 'api-omlx')?.enabled, true);
  const other = { runtimeId: 'api-omlx', model: 'pugport-omlx/fits-8b' };
  assert.deepEqual((await controller.readyHybridRoute({ ...pair, local: other })).local, other, 'a saved one is kept');
  assert.deepEqual(await controller.useInstalledModel(other), other);
  await assert.rejects(controller.useInstalledModel({ ...other, model: 'pugport-omlx/too-large' }), /太大/);
  await assert.rejects(controller.useInstalledModel({ ...other, model: 'pugport-omlx/gone' }), /找不到/);
  // The window names the models on the card while its server is off.
  const card = controller.state().runtimes.find((runtime) => runtime.id === 'api-omlx');
  assert.deepEqual(
    card?.models.map((model) => model.label),
    ['fits-20b', 'fits-8b', 'too-large'],
  );
  assert.deepEqual(mac.ran, []);

  for (const id of ['fits-8b', 'fits-20b']) rmSync(join(mac.home, '.omlx/models', id), removeTreeOptions);
  await assert.rejects(controller.readyHybridRoute(), /都太大/);
  rmSync(join(mac.home, '.omlx/models/too-large'), removeTreeOptions);
  await assert.rejects(controller.readyHybridRoute(), /还没有本机模型/);
  assert.deepEqual(mac.ran, []);
});

test('a stopped local server is not put on hold: the message after choosing its model starts it right away', async (t) => {
  const mac = macHome(t);
  mac.model('plain-8b', 5);
  const controller = new Controller(mac.home, join(mac.home, 'data'), {
    host: mac.host,
    freeProbe: async () => ({ models: [], error: 'runtime-network-error' }),
    readAccountIdentity: () => undefined,
  });
  clearInterval(controller.timer);
  mac.closing.push(() => controller.close());
  controller.targets = [
    { ...apiTarget(mac.home, join(mac.home, 'data'), apiPreset('omlx')!, 'api-omlx', 'oMLX'), enabled: true },
  ];
  await controller.refresh({ runtimeIds: ['api-omlx'] });
  const card = controller.state().runtimes.find((runtime) => runtime.id === 'api-omlx');
  assert.equal(card?.status, 'missing');
  assert.equal(card?.availability, undefined);
  assert.deepEqual(mac.ran, []);
});

test('the suggested sizes follow this Mac’s memory, and the request names them', () => {
  const sizes = (memory: number) => modelSizes(localModelLimit(memory * gb)).map((size) => size.gb);
  assert.deepEqual(sizes(96), [16, 33, 56]);
  assert.deepEqual(sizes(16), [2, 5, 9]);
  const prompt = findModelPrompt({ memoryGb: 16, sizeGb: 5, use: '写代码' });
  assert.match(prompt, /16 GB/);
  assert.match(prompt, /不要超过 5 GB/);
  assert.match(prompt, /我同意了再动手/);
});

test('a local card is on the home row while its server is off', () => {
  const card = { id: 'api-omlx', provider: 'pi', gateway: 'api', apiProvider: 'omlx', label: 'oMLX', enabled: true };
  const off = { id: 'api-omlx', provider: 'pi', status: 'missing', local: true, quota: { windows: [] } };
  const row = (models: unknown[]) =>
    homePugs({ targets: [card], runtimes: [{ ...off, models }], runs: [] } as never).map((pug) => pug.target.id);
  assert.deepEqual(row([{ id: 'pugport-omlx/m' }]), ['api-omlx']);
  assert.deepEqual(row([]), []);
});
