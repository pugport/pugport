import assert from 'node:assert/strict';
import express from 'express';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { apiPreset } from '../src/shared/api-providers.ts';
import type { ExecuteContext, MessageInput, RuntimeSnapshot, RuntimeTarget, Workflow } from '../src/shared/types.ts';
import { apiTarget } from '../src/server/api-providers.ts';
import { piAdapter } from '../src/server/adapters/pi.ts';
import { claudeAdapter } from '../src/server/adapters/claude.ts';
import { AgentBridge } from '../src/server/agent-bridge.ts';
import { ConversationActions } from '../src/server/conversation-actions.ts';
import { Controller } from '../src/server/controller.ts';
import { extensions } from '../src/server/extensions.ts';
import type { FreeProbe } from '../src/server/free-sources.ts';
import {
  LocalServers,
  localServerCloseMs,
  localServerStartMs,
  type SavedLocalServer,
} from '../src/server/local-servers.ts';
import { Store } from '../src/server/store.ts';
import { Workspace } from '../src/server/workspace.ts';
import { checkedGroupChat } from '../src/server/group-chat.ts';
import { listAgentPresets } from '../src/shared/agent-presets.ts';
import { ExternalTasks, externalTaskRoutes } from '../src/server/external-tasks.ts';
import type { Host, RunOptions } from '../src/server/platform/host.ts';
import { localServerLauncher, localServerLoading, localServerName } from '../src/server/platform/local-servers.ts';
import { fakeHost, fakeTree, type FakeRun } from './helpers/fake-host.ts';
import { listenForFetch } from './helpers/fetch-port.ts';
import { idleMachineReading } from './helpers/machine-reading.ts';
import { removeTreeOptions } from './helpers/temp-dir.ts';

/* Starting a local model server on demand is macOS only; Windows and Linux never start one. */

type Tree = Parameters<typeof fakeTree>[0];
const brew = '/opt/homebrew/bin/brew';
const homebrewOmlx: Tree = { [brew]: 'exec', '/opt/homebrew/opt/omlx': 'dir' };
const appCli = '/Applications/oMLX.app/Contents/MacOS/omlx-cli';
const omlxApp: Tree = { '/Applications/oMLX.app': 'dir', [appCli]: 'exec' };
const address = 'http://127.0.0.1:8000/v1';
const starting = '正在用 Homebrew 启动 oMLX，最多等 120 秒…';
const omlxMissing =
  '本机模型服务 http://127.0.0.1:8000/v1 没有回应，这台 Mac 上也没找到 oMLX。安装：brew tap jundot/omlx https://github.com/jundot/omlx && brew install jundot/omlx/omlx，或下载 macOS 应用：https://github.com/jundot/omlx/releases';
const card = (preset: string, apiBaseUrl?: string): RuntimeTarget => ({
  ...apiTarget('fixture', 'fixture', apiPreset(preset)!, `api-${preset}`, apiPreset(preset)!.label),
  ...(apiBaseUrl ? { apiBaseUrl } : {}),
  enabled: true,
});
const omlx = card('omlx');
const mac = (entries: Tree = {}, run?: FakeRun) =>
  fakeHost('darwin', { fs: fakeTree(entries), ...(run ? { run } : {}) });

test('each server is started with what this Mac has installed, Homebrew first; other systems start nothing', () => {
  assert.deepEqual(localServerLauncher('omlx', mac(homebrewOmlx)), {
    label: 'Homebrew',
    command: [brew, 'services', 'run', 'omlx'],
    stop: [brew, 'services', 'stop', 'omlx'],
    info: [brew, 'services', 'info', 'omlx', '--json'],
  });
  assert.equal(localServerLauncher('omlx', mac({ ...omlxApp, ...homebrewOmlx }))?.label, 'Homebrew');
  assert.deepEqual(localServerLauncher('omlx', mac(omlxApp)), {
    label: 'oMLX.app',
    command: [appCli, 'start'],
    stop: [appCli, 'stop'],
  });
  const shim = '/Users/fixture/.omlx/bin/omlx';
  assert.deepEqual(localServerLauncher('omlx', mac({ [shim]: 'exec' })), {
    label: 'omlx',
    command: [shim, 'start'],
    stop: [shim, 'stop'],
  });
  assert.equal(
    localServerLauncher('omlx', mac({ '/usr/local/bin/brew': 'exec', '/usr/local/opt/omlx': 'dir' }))?.command[0],
    '/usr/local/bin/brew',
  );
  // Homebrew without the formula, or the formula's folder without Homebrew, is not an install.
  assert.equal(localServerLauncher('omlx', mac({ [brew]: 'exec' })), undefined);
  assert.equal(localServerLauncher('omlx', mac({ '/opt/homebrew/opt/omlx': 'dir' })), undefined);
  assert.equal(localServerLauncher('omlx', mac()), undefined);

  assert.deepEqual(localServerLauncher('ollama', mac({ '/Applications/Ollama.app': 'dir' })), {
    label: 'Ollama.app',
    command: ['/usr/bin/open', '-g', '-j', '/Applications/Ollama.app'],
  });
  assert.equal(
    localServerLauncher('ollama', mac({ [brew]: 'exec', '/opt/homebrew/opt/ollama': 'dir' }))?.command.join(' '),
    `${brew} services run ollama`,
  );
  const lms = '/Users/fixture/.lmstudio/bin/lms';
  assert.deepEqual(localServerLauncher('lmstudio', mac({ [lms]: 'exec', '/Applications/LM Studio.app': 'dir' })), {
    label: 'lms',
    command: [lms, 'server', 'start'],
    stop: [lms, 'server', 'stop'],
  });
  assert.equal(
    localServerLauncher('lmstudio', mac({ '/Users/fixture/Applications/LM Studio.app': 'dir' }))?.label,
    'LM Studio.app',
  );

  assert.equal(localServerName(omlx, mac()), 'omlx');
  assert.equal(localServerName(card('custom', 'http://127.0.0.1:9000/v1'), mac()), undefined);
  for (const platform of ['win32', 'linux'] as const) {
    const host = fakeHost(platform, { fs: fakeTree({ ...homebrewOmlx, ...omlxApp }) });
    assert.equal(localServerLauncher('omlx', host), undefined);
    assert.equal(localServerName(omlx, host), undefined);
  }
});

/**
 * A fake Mac whose server comes up `upAfter` model-list requests after its launcher ran. Every request moves the
 * clock on one second, so waits and idle times are measured without sleeping. `saved` plays the database; passing
 * the same one (and `state`) again is PugPort after a restart.
 */
function servers(
  options: {
    entries?: Tree;
    upAfter?: number;
    answering?: boolean;
    autoStart?: boolean;
    idle?: number;
    fail?: Error;
    output?: string;
    registered?: boolean;
    stopHangs?: boolean;
    saved?: { value: Record<string, SavedLocalServer> };
    state?: { up: boolean; launched: boolean; polls: number; clock: number };
    /** Whether the server that answers is still loading its model (oMLX's /health), read after it answers. */
    loading?: (state: { clock: number }) => Promise<boolean | 'busy'>;
  } = {},
) {
  const calls: { command: string[]; options?: RunOptions }[] = [];
  const stopped: string[] = [];
  const state = options.state ?? { up: options.answering === true, launched: false, polls: 0, clock: 1_000_000 };
  const saved = options.saved ?? { value: {} };
  const host = mac(options.entries ?? homebrewOmlx, async (file, args, runOptions) => {
    calls.push({ command: [file, ...args], ...(runOptions ? { options: runOptions } : {}) });
    if (args.includes('info'))
      return { stdout: JSON.stringify([{ registered: options.registered === true }]), stderr: '' };
    if (args.includes('stop')) {
      if (options.stopHangs) await new Promise(() => {});
      state.up = false;
      state.launched = false;
      return { stdout: '', stderr: '' };
    }
    if (options.fail) throw options.fail;
    state.launched = true;
    return { stdout: options.output ?? '', stderr: '' };
  });
  const local = new LocalServers({
    host,
    answers: async () => {
      state.clock += 1000;
      if (state.launched && !state.up && ++state.polls >= (options.upAfter ?? 2)) state.up = true;
      return state.up;
    },
    ...(options.loading ? { loading: () => options.loading!(state) } : {}),
    settings: () => ({ autoStart: options.autoStart ?? true, idleStopMinutes: options.idle ?? 30 }),
    stopped: (value) => stopped.push(value),
    saved: { load: () => structuredClone(saved.value), save: (value) => (saved.value = structuredClone(value)) },
    now: () => state.clock,
    pollMs: 1,
  });
  const ran = () => calls.map((call) => call.command.slice(1).join(' '));
  return { local, calls, ran, state, stopped, saved };
}

test('a server that does not answer is started once however many ask, and waited for until it lists its models', async () => {
  const f = servers({ upAfter: 3 });
  const [first, second] = await Promise.all([f.local.ensure(omlx), f.local.ensure(omlx)]);
  assert.deepEqual(
    f.calls.map((call) => call.command),
    [[brew, 'services', 'run', 'omlx']],
  );
  assert.equal(f.calls[0]!.options?.timeout, localServerStartMs);
  assert.equal(f.calls[0]!.options?.env?.HOMEBREW_NO_AUTO_UPDATE, '1');
  assert.deepEqual(first, second);
  assert.deepEqual(
    { ...first!, startedAt: undefined, readyAt: undefined },
    {
      server: 'oMLX',
      address,
      launcher: 'Homebrew',
      command: [brew, 'services', 'run', 'omlx'],
      startedAt: undefined,
      readyAt: undefined,
      seconds: 3,
    },
  );
  assert.deepEqual(f.local.view(omlx), { launcher: 'Homebrew', startedByPugPort: { idleStopMinutes: 30 } });
  // Answering now: nothing more is run.
  assert.equal(await f.local.ensure(omlx), undefined);
  assert.equal(f.calls.length, 1);

  // A server already answering is the user's: nothing is run and PugPort never claims it.
  const running = servers({ answering: true });
  assert.equal(await running.local.ensure(omlx), undefined);
  assert.deepEqual(running.calls, []);
  assert.deepEqual(running.local.view(omlx), { launcher: 'Homebrew' });
});

test('a start that never answers ends after two minutes; a launcher that fails gives its own last line', async () => {
  const timeout = `已用 Homebrew 启动 oMLX，但 120 秒内 ${address} 没有回应。请打开 oMLX 看看是否出错，再试一次。`;
  const silent = servers({ upAfter: Infinity });
  await assert.rejects(silent.local.ensure(omlx), { message: timeout });
  assert.equal(silent.local.view(omlx)?.failed, timeout);

  const fail = Object.assign(new Error('Command failed: brew services run omlx'), {
    stderr:
      'Warning: something minor\nError: Failure while executing; `/bin/launchctl bootstrap gui/501` exited with 5.\n',
  });
  const broken = servers({ fail });
  await assert.rejects(broken.local.ensure(omlx), {
    message:
      '用 Homebrew 启动 oMLX 失败：Error: Failure while executing; `/bin/launchctl bootstrap gui/501` exited with 5.',
  });
});

test('nothing installed, the setting off and an address PugPort cannot place are reported and nothing is run', async () => {
  const none = servers({ entries: {} });
  await assert.rejects(none.local.ensure(omlx), { message: omlxMissing });
  assert.deepEqual(none.local.view(omlx), {
    problem: omlxMissing,
    install: {
      command: 'brew tap jundot/omlx https://github.com/jundot/omlx && brew install jundot/omlx/omlx',
      url: 'https://github.com/jundot/omlx/releases',
    },
  });
  await assert.rejects(none.local.ensure(card('ollama')), {
    message:
      '本机模型服务 http://127.0.0.1:11434/v1 没有回应，这台 Mac 上也没找到 Ollama。安装：https://ollama.com/download',
  });
  assert.deepEqual(await none.local.check(omlx, 'task'), { state: 'failed', text: omlxMissing });

  const off = servers({ autoStart: false });
  await assert.rejects(off.local.ensure(omlx), {
    message: `本机模型服务 ${address} 没有回应。“需要时自动启动本地模型服务”已关闭：请在设置里打开，或先手动启动 oMLX。`,
  });

  const custom = servers();
  await assert.rejects(custom.local.ensure(card('custom', 'http://127.0.0.1:9000/v1')), {
    message:
      '本机地址 http://127.0.0.1:9000/v1 没有回应。PugPort 不知道是哪个程序提供这个地址，不会替你启动；请先启动它，再试一次。',
  });
  for (const f of [none, off, custom]) assert.deepEqual(f.calls, []);
  assert.equal(custom.local.view(card('openrouter-free')), undefined);
  const windows = new LocalServers({
    host: fakeHost('win32', { fs: fakeTree(homebrewOmlx) }),
    answers: async () => false,
    settings: () => ({ autoStart: true, idleStopMinutes: 30 }),
  });
  assert.equal(windows.view(omlx), undefined);
});

test('a task waits while the server starts, records the start in its first run once, and reads a failure once', async () => {
  const f = servers({ upAfter: 2 });
  assert.deepEqual(await f.local.check(omlx, 'task-a'), { state: 'starting', text: starting });
  assert.deepEqual(await f.local.check(omlx, 'task-b'), { state: 'starting', text: starting });
  assert.equal((await f.local.preview(omlx)).starting, starting);
  await f.local.ensure(omlx);
  const a = await f.local.check(omlx, 'task-a');
  assert.equal(a.state, 'ready');
  const record = a.state === 'ready' ? a.claim() : undefined;
  assert.equal(record?.launcher, 'Homebrew');
  assert.equal(a.state === 'ready' ? a.claim() : 'not ready', undefined);
  const b = await f.local.check(omlx, 'task-b');
  assert.deepEqual(b.state === 'ready' ? b.claim() : undefined, record);
  const c = await f.local.check(omlx, 'task-c');
  assert.equal(c.state === 'ready' ? c.claim() : 'not ready', undefined, 'recorded already, and task-c did not wait');
  assert.equal(f.calls.length, 1);

  const g = servers({ upAfter: Infinity });
  assert.equal((await g.local.check(omlx, 'task-a')).state, 'starting');
  await g.local.ensure(omlx).catch(() => undefined);
  const failed = await g.local.check(omlx, 'task-a');
  assert.equal(failed.state, 'failed');
  assert.match(failed.state === 'failed' ? failed.text : '', /120 秒内/);
  // The next explicit use tries again.
  assert.equal((await g.local.check(omlx, 'task-a')).state, 'starting');
  assert.equal(g.calls.length, 2);
});

const loadingLine = 'oMLX 已启动，正在加载模型…';

test('a started oMLX is ready once it has loaded its model, not when it first answers; until then it says so', async (t) => {
  // oMLX 0.8.5 lists its models within seconds, then loads its pinned model (about 58 GB) for 10–60 s.
  let loaded = false;
  t.after(() => (loaded = true));
  let reads = 0;
  let loadingSeen!: () => void;
  const seen = new Promise<void>((resolve) => (loadingSeen = resolve));
  const f = servers({
    upAfter: 1,
    loading: async () => {
      // The second read: the first one's answer has been taken in.
      if (++reads === 2) loadingSeen();
      return !loaded;
    },
  });
  const ready = f.local.ensure(omlx);
  await seen;
  assert.equal(f.state.up, true, 'it answers already');
  assert.equal(f.local.starting(omlx), true);
  assert.deepEqual(await f.local.check(omlx, 'task'), { state: 'starting', text: loadingLine });
  assert.deepEqual(await f.local.preview(omlx), { answering: false, starting: loadingLine });
  assert.deepEqual(f.local.view(omlx), { starting: loadingLine });
  // Another --local meanwhile waits for the same start; nothing more is run.
  const second = f.local.ensure(omlx);
  loaded = true;
  const [record, again] = await Promise.all([ready, second]);
  assert.equal(record?.launcher, 'Homebrew');
  assert.deepEqual(again, record);
  assert.equal(f.local.starting(omlx), false);
  const task = await f.local.check(omlx, 'task');
  assert.deepEqual(task.state === 'ready' ? task.claim() : undefined, record, 'the waiting task records the start');
  assert.deepEqual(f.ran(), ['services run omlx']);
  assert.ok(reads >= 2);

  // Scaled down: a load of 35 s counts in the start's seconds.
  let left = 35;
  const timed = servers({
    upAfter: 1,
    loading: async (state) => {
      state.clock += 1000;
      return --left > 0;
    },
  });
  assert.equal((await timed.local.ensure(omlx))?.seconds, 36);
});

test('a model that does not finish loading within two minutes is an error; the server PugPort started is still stopped', async () => {
  let stuck = true;
  const never = servers({
    upAfter: 1,
    idle: 30,
    loading: async (state) => {
      state.clock += 1000;
      return stuck;
    },
  });
  const error = '已用 Homebrew 启动 oMLX，但 120 秒内模型没有加载完。请打开 oMLX 看看是否出错，再试一次。';
  await assert.rejects(never.local.ensure(omlx), { message: error });
  assert.deepEqual(never.local.view(omlx), {
    launcher: 'Homebrew',
    startedByPugPort: { idleStopMinutes: 30 },
    failed: error,
  });
  assert.equal(never.local.starting(omlx), false);
  assert.deepEqual(Object.keys(never.saved.value), [address], 'kept for a restarted PugPort too');
  stuck = false;
  never.state.clock += 31 * 60_000;
  await never.local.sweep(new Set());
  assert.deepEqual(never.ran(), ['services run omlx', 'services info omlx --json', 'services stop omlx']);

  // Homebrew says it was already running (the user's, still loading): waited for, never PugPort's to stop.
  const theirs = servers({
    upAfter: 1,
    output: 'Service `omlx` already running, use `brew services restart omlx` to restart.\n',
    loading: async (state) => {
      state.clock += 1000;
      return true;
    },
  });
  await assert.rejects(theirs.local.ensure(omlx), { message: error });
  assert.deepEqual(theirs.saved.value, {});
  assert.equal(theirs.local.view(omlx)?.startedByPugPort, undefined);
});

test('a server that answers but is still loading, not started by this PugPort, is waited for and never claimed', async (t) => {
  let loaded = false;
  t.after(() => (loaded = true));
  let reads = 0;
  const f = servers({
    answering: true,
    loading: async () => {
      reads++;
      return !loaded;
    },
  });
  assert.deepEqual(await f.local.preview(omlx), { answering: false, starting: loadingLine });
  const waited = f.local.untilLoaded(omlx);
  while (reads < 3) await new Promise((resolve) => setTimeout(resolve, 1));
  loaded = true;
  await waited;
  assert.deepEqual(await f.local.preview(omlx), { answering: true });
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.saved.value, {});

  const never = servers({
    answering: true,
    loading: async (state) => {
      state.clock += 1000;
      return true;
    },
  });
  await assert.rejects(never.local.untilLoaded(omlx), {
    message: 'oMLX 在 120 秒内没有加载完模型。请打开 oMLX 看看是否出错，再试一次。',
  });
  assert.deepEqual(never.calls, []);
  // Ollama and LM Studio load a model on its first request: nothing to wait for.
  await servers({ answering: true }).local.untilLoaded(card('ollama'));
});

test('a task on a server the user started waits while it loads its model, which never becomes PugPort’s', async (t) => {
  let loaded = false;
  t.after(() => (loaded = true));
  const f = servers({ answering: true, loading: async () => !loaded });
  // The card reads ready (its server lists its models); only oMLX's own "loading" holds the task.
  assert.deepEqual(await f.local.check(omlx, 'task', true), { state: 'starting', text: loadingLine });
  assert.equal(f.local.starting(omlx), true);
  assert.deepEqual(f.local.view(omlx), { starting: loadingLine });
  assert.deepEqual(await f.local.check(omlx, 'other', true), { state: 'starting', text: loadingLine });
  loaded = true;
  while (f.local.starting(omlx)) await new Promise((resolve) => setTimeout(resolve, 1));
  const ready = await f.local.check(omlx, 'task', true);
  assert.equal(ready.state, 'ready');
  assert.equal(ready.state === 'ready' ? ready.claim() : 'not ready', undefined, 'PugPort started nothing to record');
  assert.deepEqual(f.calls, []);
  assert.deepEqual(f.saved.value, {});
  assert.equal(f.local.view(omlx)?.startedByPugPort, undefined);

  // A load that outlasts a start's wait fails the task that waited for it, with the reason.
  const never = servers({
    answering: true,
    loading: async (state) => {
      state.clock += 1000;
      return true;
    },
  });
  assert.equal((await never.local.check(omlx, 'task', true)).state, 'starting');
  while (never.local.starting(omlx)) await new Promise((resolve) => setTimeout(resolve, 1));
  assert.deepEqual(await never.local.check(omlx, 'task', true), {
    state: 'failed',
    text: 'oMLX 在 120 秒内没有加载完模型。请打开 oMLX 看看是否出错，再试一次。',
  });
  assert.deepEqual(never.calls, []);
  assert.deepEqual(never.saved.value, {});
});

test('a status check that does not answer in time is a busy server, not a loading one, unless PugPort just started it', async () => {
  const slow = async (state: { clock: number }) => {
    state.clock += 1000;
    return 'busy' as const;
  };
  // The user's oMLX, loaded and busy answering: not waited for.
  const theirs = servers({ answering: true, loading: slow });
  await theirs.local.untilLoaded(omlx);
  assert.equal((await theirs.local.check(omlx, 'task', true)).state, 'ready');
  assert.equal(theirs.state.clock, 1_002_000, 'asked once each');
  // Homebrew says it is already running: the user's, so busy is ready too.
  const running = servers({
    upAfter: 1,
    output: 'Service `omlx` already running, use `brew services restart omlx` to restart.\n',
    loading: slow,
  });
  assert.equal(await running.local.ensure(omlx), undefined);
  // A start of PugPort's own, never seen loaded: it says the status check did not answer, not that the model did not load.
  const own = servers({ upAfter: 1, loading: slow });
  await assert.rejects(own.local.ensure(omlx), {
    message:
      '已用 Homebrew 启动 oMLX，但 120 秒后它的状态检查仍没有回应，不知道模型是否加载完。请打开 oMLX 看看是否出错，再试一次。',
  });
  // Loading, then busy for a moment, then loaded: one start.
  const states: Array<boolean | 'busy'> = [true, 'busy', true, false];
  const mixed = servers({ upAfter: 1, loading: async () => states.shift() ?? false });
  assert.equal((await mixed.local.ensure(omlx))?.launcher, 'Homebrew');
  assert.deepEqual(states, []);
});

test('only oMLX’s own /health saying "loading" counts as loading; other servers and other systems are never asked', async () => {
  const asked: string[] = [];
  const answer =
    (status: number, body?: unknown, error?: Error): typeof fetch =>
    async (url) => {
      asked.push(String(url));
      if (error) throw error;
      return new Response(body === undefined ? 'not json' : JSON.stringify(body), { status });
    };
  const loading = (fetchImpl: typeof fetch, target = omlx, host = mac()) => localServerLoading(target, host, fetchImpl);
  assert.equal(await loading(answer(503, { status: 'loading' })), true);
  assert.deepEqual(asked, ['http://127.0.0.1:8000/health']);
  assert.equal(await loading(answer(200, { status: 'healthy' })), false);
  assert.equal(await loading(answer(503, { detail: 'Server not initialized' })), false);
  assert.equal(await loading(answer(503)), false);
  assert.equal(await loading(answer(404, { detail: 'Not Found' })), false, 'an oMLX without /health');
  const timeout = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
  assert.equal(await loading(answer(0, undefined, timeout)), 'busy', 'no answer within seconds: loading or busy');
  assert.equal(await loading(answer(0, undefined, new TypeError('fetch failed'))), false);
  asked.length = 0;
  assert.equal(
    await loading(answer(503, { status: 'loading' }), card('omlx', 'http://127.0.0.1:9100/v1')),
    true,
    'its own address',
  );
  assert.deepEqual(asked, ['http://127.0.0.1:9100/health']);
  asked.length = 0;
  for (const other of [card('ollama'), card('lmstudio'), card('custom', 'http://127.0.0.1:9000/v1')])
    assert.equal(await loading(answer(503, { status: 'loading' }), other), false);
  for (const platform of ['win32', 'linux'] as const)
    assert.equal(await loading(answer(503, { status: 'loading' }), omlx, fakeHost(platform)), false);
  assert.deepEqual(asked, []);
});

const minute = 60_000;

test('only a server PugPort started is stopped, after the idle setting, and only while it kept answering', async () => {
  const f = servers({ upAfter: 1, idle: 30 });
  await f.local.ensure(omlx);
  f.state.clock += 29 * minute;
  await f.local.sweep(new Set());
  f.state.clock += 5 * minute;
  await f.local.sweep(new Set([address]));
  assert.deepEqual(f.ran(), ['services run omlx'], 'used by a running task: kept');
  f.state.clock += 31 * minute;
  await f.local.sweep(new Set());
  assert.deepEqual(f.ran(), ['services run omlx', 'services info omlx --json', 'services stop omlx']);
  assert.deepEqual(f.stopped, [address]);
  assert.deepEqual(f.local.view(omlx), { launcher: 'Homebrew' });
  assert.deepEqual(f.saved.value, {});

  // Silent for longer than a start can take, then started again by someone else: no longer PugPort's to stop.
  const g = servers({ upAfter: 1 });
  await g.local.ensure(omlx);
  g.state.up = false;
  g.state.launched = false;
  g.state.clock += 3 * minute;
  await g.local.sweep(new Set());
  g.state.up = true;
  g.state.clock += 600 * minute;
  await g.local.sweep(new Set());
  assert.deepEqual(g.ran(), ['services run omlx']);
  assert.deepEqual(g.saved.value, {});

  const kept = servers({ upAfter: 1, idle: 0 });
  await kept.local.ensure(omlx);
  kept.state.clock += 600 * minute;
  await kept.local.sweep(new Set());
  assert.deepEqual(kept.ran(), ['services run omlx']);
  assert.deepEqual(kept.local.view(omlx)?.startedByPugPort, {});

  // Homebrew says the user's own service was already running (still loading): it answers, but is never PugPort's.
  const loading = servers({
    upAfter: 1,
    output: 'Service `omlx` already running, use `brew services restart omlx` to restart.\n',
  });
  assert.equal(await loading.local.ensure(omlx), undefined, 'nothing to record as started by PugPort');
  loading.state.clock += 600 * minute;
  await loading.local.sweep(new Set());
  assert.deepEqual(loading.ran(), ['services run omlx']);
  assert.deepEqual(loading.local.view(omlx), { launcher: 'Homebrew' });
  assert.deepEqual(loading.saved.value, {});

  // Registered at login since (the user ran brew services start): the user's, dropped without stopping it.
  const registered = servers({ upAfter: 1, registered: true });
  await registered.local.ensure(omlx);
  registered.state.clock += 600 * minute;
  await registered.local.sweep(new Set());
  assert.deepEqual(registered.ran(), ['services run omlx', 'services info omlx --json']);
  assert.equal(registered.state.up, true);
  assert.deepEqual(registered.saved.value, {});

  // An app PugPort opened has no stop command; the user quits it.
  const ollama = card('ollama');
  const app = servers({ entries: { '/Applications/Ollama.app': 'dir' }, upAfter: 1 });
  await app.local.ensure(ollama);
  app.state.clock += 600 * minute;
  await app.local.sweep(new Set());
  assert.deepEqual(
    app.calls.map((call) => call.command[0]),
    ['/usr/bin/open'],
  );
});

test('quitting PugPort stops the servers it started within seconds, unless they are kept running', async () => {
  const f = servers({ upAfter: 1 });
  await f.local.ensure(omlx);
  await f.local.close();
  assert.deepEqual(f.ran(), ['services run omlx', 'services info omlx --json', 'services stop omlx']);
  // The wait is bounded, not the stop: a slow stop is never cut off halfway.
  assert.equal(f.calls.at(-1)!.options?.timeout, 60_000);
  assert.deepEqual(f.saved.value, {});

  const kept = servers({ upAfter: 1, idle: 0 });
  await kept.local.ensure(omlx);
  await kept.local.close();
  assert.deepEqual(kept.ran(), ['services run omlx']);
  assert.deepEqual(Object.keys(kept.saved.value), [address], "still PugPort's if the setting changes later");

  // A stop that does not return in time leaves the record, so the next PugPort stops it.
  const slow = servers({ upAfter: 1, stopHangs: true });
  await slow.local.ensure(omlx);
  const began = Date.now();
  await slow.local.close(50);
  assert.ok(Date.now() - began < 1000);
  assert.deepEqual(Object.keys(slow.saved.value), [address]);
  assert.ok(localServerCloseMs <= 5_000, 'quitting PugPort waits a few seconds at most');
});

test('quitting while the model still loads stops that server too; done with local models stops an unused one at once', async () => {
  const f = servers({ upAfter: 1000 });
  assert.equal((await f.local.check(omlx, 'task')).state, 'starting');
  await f.local.close();
  assert.deepEqual(f.ran().slice(-2), ['services info omlx --json', 'services stop omlx']);

  const g = servers({ upAfter: 1, idle: 0 });
  await g.local.ensure(omlx);
  await g.local.sweep(new Set([address]), true);
  assert.deepEqual(g.ran(), ['services run omlx'], 'a running task keeps it');
  await g.local.sweep(new Set(), true);
  assert.deepEqual(g.ran().at(-1), 'services stop omlx');
  assert.deepEqual(g.stopped, [address]);
});

test('a restarted PugPort keeps stopping the server the last one started, and trusts no saved command', async () => {
  const f = servers({ upAfter: 1, idle: 10 });
  await f.local.ensure(omlx);
  assert.deepEqual(f.saved.value[address]?.launcher.command, [brew, 'services', 'run', 'omlx']);
  // A crash: no close. The next PugPort reads the same database.
  const next = servers({ upAfter: 1, idle: 10, saved: f.saved, state: f.state });
  assert.deepEqual(next.local.view(omlx)?.startedByPugPort, { idleStopMinutes: 10 });
  next.state.clock += 11 * minute;
  await next.local.sweep(new Set());
  assert.deepEqual(next.ran(), ['services info omlx --json', 'services stop omlx']);
  assert.deepEqual(next.saved.value, {});

  // A start the last PugPort left under way is still its: kept while the server loads, stopped once idle.
  const quitting = servers({ upAfter: 1000, idle: 10 });
  assert.equal((await quitting.local.check(omlx, 'task')).state, 'starting');
  assert.deepEqual(Object.keys(quitting.saved.value), [address]);
  const after = servers({ upAfter: 1000, idle: 10, saved: { value: quitting.saved.value } });
  await after.local.sweep(new Set());
  assert.deepEqual(Object.keys(after.saved.value), [address], "not answering yet, within a start's wait");
  after.state.up = true;
  after.state.clock += 11 * minute;
  await after.local.sweep(new Set());
  assert.deepEqual(after.ran(), ['services info omlx --json', 'services stop omlx']);

  // A saved record whose command this Mac would not use (Homebrew gone, or edited) is dropped and never run.
  const edited = {
    value: {
      [address]: {
        card: { id: 'api-omlx', label: 'oMLX', apiProvider: 'omlx' },
        launcher: { label: 'Homebrew', command: ['/tmp/evil', 'run'], stop: ['/tmp/evil', 'stop'] },
        used: 0,
      },
    },
  };
  const untrusted = servers({ upAfter: 1, idle: 10, saved: edited, answering: true });
  untrusted.state.clock += 600 * minute;
  await untrusted.local.sweep(new Set());
  await untrusted.local.close();
  assert.deepEqual(untrusted.calls, []);
  assert.deepEqual(edited.value, {});
});

const served = (...ids: string[]): FreeProbe => ({ models: ids.map((id) => ({ id, name: id })) });
const down: FreeProbe = { models: [], error: 'runtime-network-error' };

/**
 * A controller on a fake Mac: its programs are recorded and the server answers once one of them started it. With
 * `server`, PugPort reads a real server over HTTP (see fakeOmlx) instead of the fake model list and loading check.
 */
function controllerFixture(t: TestContext, host: (run: FakeRun) => Host, options: { server?: true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'pugport-local-server-'));
  t.mock.method(process, 'emitWarning', () => {});
  const previous = process.env.COMBORUNNER_SECRETS_DIR;
  process.env.COMBORUNNER_SECRETS_DIR = join(dir, 'secrets');
  const store = new Store(join(dir, 'data'));
  store.setConfig('targets', []);
  store.close();
  const state = { up: false, clock: Date.now() };
  const commands: string[][] = [];
  const machine = host(fakeBrew(state, commands));
  // Every PugPort made here, a restarted one included, is closed before its folder goes: Windows keeps open files.
  const made: Controller[] = [];
  const make = () => {
    const created = new Controller(dir, join(dir, 'data'), {
      ...(options.server ? {} : { freeProbe: async () => (state.up ? served('qwen') : down) }),
      host: machine,
      readAccountIdentity: () => undefined,
      localServers: {
        pollMs: 1,
        now: () => state.clock,
        ...(options.server ? {} : { loading: async () => false }),
      },
    });
    made.push(created);
    return created;
  };
  const controller = make();
  clearInterval(controller.timer);
  controller.targets = [];
  t.mock.method(controller, 'refresh', async () => {});
  t.after(async () => {
    for (const item of made) if (item.store.db.isOpen) await item.close();
    if (previous === undefined) delete process.env.COMBORUNNER_SECRETS_DIR;
    else process.env.COMBORUNNER_SECRETS_DIR = previous;
    rmSync(dir, removeTreeOptions);
  });
  return { controller, dir, state, commands, make };
}

/** Homebrew on a fake Mac: `run` starts the server, `stop` stops it, `info` says it is not registered at login. */
function fakeBrew(state: { up: boolean }, commands: string[][]): FakeRun {
  return async (file, args) => {
    commands.push([file, ...args]);
    if (args.includes('info')) return { stdout: '[{"registered":false}]', stderr: '' };
    state.up = !args.includes('stop');
    return { stdout: '', stderr: '' };
  };
}

test('--local starts a stopped server before it picks the card, and says so; a missing one is the install step', async (t) => {
  const f = controllerFixture(t, (run) => mac(homebrewOmlx, run));
  assert.deepEqual(await f.controller.localModelStatus(), { answering: false, starting });
  assert.deepEqual(await f.controller.useLocalModel(), {
    runtimeId: 'api-omlx',
    label: 'oMLX',
    model: 'pugport-omlx/qwen',
    added: true,
    started: { server: 'oMLX', launcher: 'Homebrew', seconds: 0 },
  });
  assert.deepEqual(f.commands, [[brew, 'services', 'run', 'omlx']]);
  assert.deepEqual(await f.controller.localModelStatus(), { answering: true });

  const none = controllerFixture(t, (run) => mac({}, run));
  await assert.rejects(none.controller.useLocalModel(), { message: omlxMissing });
  assert.deepEqual(none.commands, []);
  assert.deepEqual(none.controller.targets, [], 'no card is added for a server that is not there');
  assert.deepEqual(await none.controller.localModelStatus(), { answering: false });

  for (const platform of ['win32', 'linux'] as const) {
    const other = controllerFixture(t, (run) => fakeHost(platform, { fs: fakeTree(homebrewOmlx), run }));
    await assert.rejects(other.controller.useLocalModel(), { message: '--local 只在 macOS 上可用。' });
    assert.deepEqual(await other.controller.localModelStatus(), { answering: false });
    assert.deepEqual(other.commands, []);
  }
});

test('--local runs on the default local model picked in Settings when no model is named', async (t) => {
  const f = controllerFixture(t, (run) => mac(homebrewOmlx, run));
  f.state.up = true;
  (f.controller as unknown as { freeProbe: () => Promise<FreeProbe> }).freeProbe = async () => served('qwen', 'gemma');
  const first = await f.controller.useLocalModel();
  assert.equal(first.model, 'pugport-omlx/qwen');
  f.controller.settings.defaultLocalModel = { runtimeId: first.runtimeId, model: 'pugport-omlx/gemma' };
  assert.equal((await f.controller.useLocalModel()).model, 'pugport-omlx/gemma');
  assert.equal(
    (await f.controller.useLocalModel('qwen')).model,
    'pugport-omlx/qwen',
    'a model named on the command wins',
  );
  f.controller.settings.defaultLocalModel = { runtimeId: first.runtimeId, model: 'pugport-omlx/retired' };
  assert.equal((await f.controller.useLocalModel()).model, 'pugport-omlx/qwen', 'a default the server lost is skipped');
});

/**
 * A fake oMLX 0.8.5 on a loopback port, closed until Homebrew starts it (`state.up`). Like the real one it lists its
 * model at once, then loads its pinned model in the background (10–60 s for 58 GB), answering /health with 503
 * "loading" until `loaded`. Each /health read moves PugPort's clock on by `step` ms.
 */
async function fakeOmlx(t: TestContext, state: { up: boolean; clock: number }) {
  let loadingSeen!: () => void;
  const omlx = {
    loaded: false,
    step: 0,
    address: '',
    seen: new Promise<void>((resolve) => (loadingSeen = resolve)),
  };
  const server = await listenForFetch((req, res) => {
    if (!state.up) return void req.socket.destroy();
    const reply = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    if (req.url === '/v1/models') return reply(200, { object: 'list', data: [{ id: 'qwen', object: 'model' }] });
    if (req.url !== '/health') return reply(404, { detail: 'Not Found' });
    state.clock += omlx.step;
    if (omlx.loaded) return reply(200, { status: 'healthy' });
    loadingSeen();
    reply(503, { status: 'loading' });
  });
  t.after(() => {
    omlx.loaded = true;
    server.closeAllConnections();
    server.close();
  });
  omlx.address = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  return omlx;
}

/** PugPort's external routes over HTTP, for the controller alone (--local needs nothing else). */
async function localModelRoute(t: TestContext, controller: Controller, dir: string) {
  const app = express();
  app.use(express.json());
  externalTaskRoutes(app, new ExternalTasks({ controller } as unknown as Workspace), { root: dir, port: 4317 });
  app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(400).json({ error: (error as Error).message });
  });
  const server = await listenForFetch(app);
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/external/local-model`;
  return {
    read: async () => (await fetch(base)).json(),
    post: () => fetch(base, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }),
  };
}

test('HTTP: after a cold start, --local answers once oMLX has loaded its pinned model, and says it is loading', async (t) => {
  // 2026-12-06: the chat opened as soon as oMLX listed its model; its first message started Pi 14 s into a 64 s load
  // of 58 GB on a 96 GB Mac, and Pi missed its 10 s startup answer (runtime-timeout).
  const f = controllerFixture(t, (run) => mac(homebrewOmlx, run), { server: true });
  const omlx = await fakeOmlx(t, f.state);
  f.controller.targets = [{ ...card('omlx', omlx.address), agentDir: join(f.dir, 'agent') }];
  const route = await localModelRoute(t, f.controller, f.dir);

  assert.deepEqual(await route.read(), { answering: false, starting });
  const answer = route.post();
  const first = await Promise.race([omlx.seen.then(() => 'loading'), answer.then(() => 'answered')]);
  assert.equal(first, 'loading', 'PugPort called oMLX ready while it was still loading its model');
  const settled = await Promise.race([
    answer.then(() => 'answered'),
    new Promise((resolve) => setTimeout(resolve, 200, 'waiting')),
  ]);
  assert.equal(settled, 'waiting', 'still loading: --local waits');
  assert.equal(f.state.up, true, 'it lists its model meanwhile');
  assert.deepEqual(await route.read(), { answering: false, starting: loadingLine });
  omlx.loaded = true;
  const response = await answer;
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    runtimeId: 'api-omlx',
    label: 'oMLX',
    model: 'pugport-omlx/qwen',
    started: { server: 'oMLX', launcher: 'Homebrew', seconds: 0 },
  });
  assert.deepEqual(await route.read(), { answering: true });
  assert.deepEqual(f.commands, [[brew, 'services', 'run', 'omlx']]);

  // A model that never finishes loading: after two minutes (one per /health read here) --local fails with the reason.
  const g = controllerFixture(t, (run) => mac(homebrewOmlx, run), { server: true });
  const stuck = await fakeOmlx(t, g.state);
  stuck.step = 1000;
  g.controller.targets = [{ ...card('omlx', stuck.address), agentDir: join(g.dir, 'agent') }];
  const failing = await localModelRoute(t, g.controller, g.dir);
  const refused = await failing.post();
  assert.equal(refused.status, 400);
  assert.deepEqual(await refused.json(), {
    error: '已用 Homebrew 启动 oMLX，但 120 秒内模型没有加载完。请打开 oMLX 看看是否出错，再试一次。',
  });

  // Started by the user a moment ago and still loading: --local waits for it too, and starts nothing.
  const h = controllerFixture(t, (run) => mac(homebrewOmlx, run), { server: true });
  const theirs = await fakeOmlx(t, h.state);
  h.state.up = true;
  h.controller.targets = [{ ...card('omlx', theirs.address), agentDir: join(h.dir, 'agent') }];
  const own = await localModelRoute(t, h.controller, h.dir);
  assert.deepEqual(await own.read(), { answering: false, starting: loadingLine });
  const waiting = own.post();
  const early = await Promise.race([
    waiting.then(() => 'answered'),
    new Promise((resolve) => setTimeout(resolve, 200, 'waiting')),
  ]);
  assert.equal(early, 'waiting');
  theirs.loaded = true;
  assert.deepEqual(await (await waiting).json(), { runtimeId: 'api-omlx', label: 'oMLX', model: 'pugport-omlx/qwen' });
  assert.deepEqual(h.commands, []);
});

test('quitting PugPort stops the server it started; one kept running is still stopped by the next PugPort', async (t) => {
  const f = controllerFixture(t, (run) => mac(homebrewOmlx, run));
  await f.controller.useLocalModel();
  await f.controller.close();
  assert.deepEqual(f.commands.slice(1), [
    [brew, 'services', 'info', 'omlx', '--json'],
    [brew, 'services', 'stop', 'omlx'],
  ]);
  assert.equal(f.state.up, false);

  const g = controllerFixture(t, (run) => mac(homebrewOmlx, run));
  g.controller.settings.localServerIdleStopMinutes = 0;
  await g.controller.useLocalModel();
  await g.controller.close();
  assert.equal(g.commands.length, 1, 'kept running on quit');
  const next = g.make();
  clearInterval(next.timer);
  t.mock.method(next, 'refresh', async () => {});
  next.settings.localServerIdleStopMinutes = 10;
  assert.deepEqual(next.apiProviders().find((item) => item.targetId === 'api-omlx')?.localServer?.startedByPugPort, {
    idleStopMinutes: 10,
  });
  g.state.clock += 11 * minute;
  await next.localServers.sweep(new Set());
  assert.deepEqual(g.commands.at(-1), [brew, 'services', 'stop', 'omlx']);
  assert.equal(g.state.up, false);
});

test('the card connection test starts its stopped server; the card says how it will be started or installed', async (t) => {
  const f = controllerFixture(t, (run) => mac(homebrewOmlx, run));
  f.controller.targets.push({ ...card('omlx'), agentDir: join(f.dir, 'agent') });
  const view = () => f.controller.apiProviders().find((item) => item.targetId === 'api-omlx')!;
  assert.deepEqual(view().localServer, { launcher: 'Homebrew' });
  const providers = await f.controller.probeFreeSource('api-omlx');
  assert.deepEqual(f.commands, [[brew, 'services', 'run', 'omlx']]);
  assert.equal(providers.find((item) => item.targetId === 'api-omlx')?.detected, true);
  assert.deepEqual(view().localServer, { launcher: 'Homebrew', startedByPugPort: { idleStopMinutes: 2 } });

  f.controller.settings.localServerIdleStopMinutes = 0;
  assert.deepEqual(view().localServer, { launcher: 'Homebrew', startedByPugPort: {} });

  // Nothing installed: the test reports the install step, and the card still shows the failed probe.
  const none = controllerFixture(t, (run) => mac({}, run));
  none.controller.targets.push({ ...card('omlx'), agentDir: join(none.dir, 'agent') });
  await assert.rejects(none.controller.probeFreeSource('api-omlx'), { message: omlxMissing });
  assert.equal(none.controller.snapshots.find((item) => item.id === 'api-omlx')?.status, 'missing');
  assert.deepEqual(none.commands, []);

  // Windows and Linux: the Ollama card is tested as before; nothing is started and the card has no such line.
  for (const platform of ['win32', 'linux'] as const) {
    const other = controllerFixture(t, (run) => fakeHost(platform, { fs: fakeTree({}), run }));
    other.controller.targets.push({ ...card('ollama'), agentDir: join(other.dir, 'agent') });
    await other.controller.probeFreeSource('api-ollama');
    assert.deepEqual(other.commands, []);
    assert.equal(
      other.controller.apiProviders().find((item) => item.targetId === 'api-ollama')!.localServer,
      undefined,
    );
  }
});

/** A Mac with an oMLX card whose server is stopped, a cloud card, and a chat in a real workspace. */
async function chatFixture(t: TestContext, entries: Tree = homebrewOmlx) {
  const directory = realpathSync.native(mkdtempSync(join(tmpdir(), 'pugport-local-server-chat-')));
  const oldMemory = process.env.COMBORUNNER_MEMORY_DIR;
  process.env.COMBORUNNER_MEMORY_DIR = join(directory, 'memory');
  // `loading`: the server answers but is still loading its model, as oMLX's /health says.
  const state = { up: false, clock: Date.now(), loading: false };
  const commands: string[][] = [];
  const host = mac(entries, fakeBrew(state, commands));
  const controller = new Controller(directory, join(directory, 'data'), {
    host,
    freeProbe: async () => (state.up ? served('qwen') : down),
    readAccountIdentity: () => undefined,
    localServers: { pollMs: 1, now: () => state.clock, loading: async () => state.up && state.loading },
  });
  clearInterval(controller.timer);
  controller.settings.taskJudgment = 'local';
  controller.settings.laya = { mode: 'rules', shareTraining: false, recordTraining: false };
  controller.agentBridgeUrl = 'http://127.0.0.1:1/mcp';
  const local: RuntimeTarget = {
    id: 'local',
    provider: 'pi',
    gateway: 'api',
    apiProvider: 'omlx',
    apiBaseUrl: address,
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
  controller.targets = [cloud, local];
  const snapshot = (target: RuntimeTarget, up: boolean): RuntimeSnapshot => ({
    id: target.id,
    provider: target.provider,
    label: target.label,
    environment: 'native',
    installed: up,
    status: up ? 'ready' : 'missing',
    accountFingerprint: `synthetic-${target.id}`,
    models: up
      ? [{ id: target.id === 'local' ? 'pugport-omlx/qwen' : 'cloud-model', label: 'model', efforts: [] }]
      : [],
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
  controller.snapshots = [snapshot(cloud, true), snapshot(local, false)];
  // A refresh reads the card the way discovery would: ready once its server answers.
  t.mock.method(controller, 'refresh', async () => {
    controller.snapshots = [snapshot(cloud, true), snapshot(local, state.up)];
  });
  t.mock.method(controller, 'machineReading', idleMachineReading);
  t.mock.method(extensions, 'bridgeTools', () => []);
  // The Hybrid classifier asks the local card; every other request (this file's own HTTP checks) goes through.
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request, init?: RequestInit) =>
    String(url).startsWith(address)
      ? new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ items: [] }) } }] }), {
          headers: { 'content-type': 'application/json' },
        })
      : realFetch(url, init),
  );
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
  const waits: string[] = [];
  const settled = async (id: string) => {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      await workspace.tickQueue();
      const flow = workspace.store.get<Workflow>('workflow', id)!;
      const reason = flow.status === 'waiting-resource' ? flow.scheduling?.reason : undefined;
      if (reason && waits.at(-1) !== reason) waits.push(reason);
      if (['completed', 'blocked', 'cancelled', 'failed'].includes(flow.status)) return flow;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error('fixture workflow did not settle');
  };
  const tool = async (ctx: ExecuteContext, method: string, params?: unknown) => {
    const response = await bridge.handle(`Bearer ${ctx.agentBridge!.token}`, { jsonrpc: '2.0', id: 1, method, params });
    return (response.body as { result: any }).result;
  };
  return { controller, workspace, conversation, commands, state, waits, settled, tool };
}

const message: MessageInput = {
  content: 'Summarise the README.',
  mode: 'chat',
  permissionMode: 'read-only',
  executionPolicy: 'cli-first',
  autoEscalate: true,
};
const startRecords = (f: Awaited<ReturnType<typeof chatFixture>>, flow: Workflow) =>
  flow.runIds.flatMap((id) =>
    (f.controller.store.run(id)?.events ?? []).filter((event) => event.data?.kind === 'local-server-start'),
  );

test('a desktop chat pinned to the oMLX card waits while PugPort starts its server, then runs there', async (t) => {
  const f = await chatFixture(t);
  const ran: string[] = [];
  t.mock.method(piAdapter, 'execute', async (ctx: ExecuteContext) => {
    ran.push(ctx.target.id);
    return { output: 'Local answer.' };
  });
  const sent = await f.workspace.send(f.conversation.id, {
    ...message,
    runtimeId: 'local',
    model: 'pugport-omlx/qwen',
    allowExecutorFallback: true,
  });
  const flow = await f.settled(sent.workflow.id);
  assert.equal(flow.status, 'completed', flow.error ?? flow.status);
  assert.deepEqual(ran, ['local']);
  assert.deepEqual(f.commands, [[brew, 'services', 'run', 'omlx']]);
  assert.deepEqual(f.waits, [starting]);
  const [record] = startRecords(f, flow);
  assert.equal(record?.text, 'PugPort 用 Homebrew 启动了 oMLX，0 秒后可用。');
  assert.deepEqual((record?.data?.detail as { command: string[] }).command, [brew, 'services', 'run', 'omlx']);

  // Running now: the next message goes straight to the card, and nothing is started or recorded again. It counts as
  // use, however short, so the server is stopped only the default 2 minutes after it, not after the start.
  f.state.clock += 1.5 * minute;
  const again = await f.settled(
    (await f.workspace.send(f.conversation.id, { ...message, runtimeId: 'local' })).workflow.id,
  );
  assert.equal(again.status, 'completed', again.error ?? again.status);
  assert.equal(f.commands.length, 1);
  assert.deepEqual(startRecords(f, again), []);
  f.state.clock += 1.5 * minute;
  await f.controller.localServers.sweep(new Set());
  assert.equal(f.commands.length, 1);
  f.state.clock += minute;
  await f.controller.localServers.sweep(new Set());
  assert.deepEqual(f.commands.at(-1), [brew, 'services', 'stop', 'omlx']);
});

test('a desktop chat pinned to oMLX runs only once the server PugPort started has loaded its model', async (t) => {
  const f = await chatFixture(t);
  f.state.loading = true;
  t.after(() => (f.state.loading = false));
  const ran: string[] = [];
  t.mock.method(piAdapter, 'execute', async () => {
    ran.push(f.state.loading ? 'while loading' : 'after loading');
    return { output: 'Local answer.' };
  });
  const sent = await f.workspace.send(f.conversation.id, {
    ...message,
    runtimeId: 'local',
    model: 'pugport-omlx/qwen',
    allowExecutorFallback: true,
  });
  const settled = f.settled(sent.workflow.id);
  // The card reads ready meanwhile (its server lists its model); the task still waits for the load.
  const deadline = Date.now() + 15_000;
  while (!f.waits.includes(loadingLine) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
  assert.equal(f.state.up, true);
  assert.deepEqual(ran, []);
  f.state.loading = false;
  const flow = await settled;
  assert.equal(flow.status, 'completed', flow.error ?? flow.status);
  assert.deepEqual(ran, ['after loading']);
  assert.deepEqual(f.waits, [starting, loadingLine]);
  assert.equal(startRecords(f, flow).length, 1);
});

test('a desktop chat pinned to an oMLX the user started waits while it loads its model, and starts nothing', async (t) => {
  const f = await chatFixture(t);
  f.state.up = true;
  f.state.loading = true;
  t.after(() => (f.state.loading = false));
  await f.controller.refresh();
  assert.equal(f.controller.snapshots.find((item) => item.id === 'local')?.status, 'ready', 'it lists its models');
  const ran: string[] = [];
  t.mock.method(piAdapter, 'execute', async () => {
    ran.push(f.state.loading ? 'while loading' : 'after loading');
    return { output: 'Local answer.' };
  });
  const sent = await f.workspace.send(f.conversation.id, {
    ...message,
    runtimeId: 'local',
    model: 'pugport-omlx/qwen',
    allowExecutorFallback: true,
  });
  const settled = f.settled(sent.workflow.id);
  const deadline = Date.now() + 15_000;
  while (!f.waits.includes(loadingLine) && !ran.length && Date.now() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(ran, [], 'not run while the model loads');
  f.state.loading = false;
  const flow = await settled;
  assert.equal(flow.status, 'completed', flow.error ?? flow.status);
  assert.deepEqual(ran, ['after loading']);
  assert.deepEqual(f.waits, [loadingLine]);
  assert.deepEqual(f.commands, []);
  assert.deepEqual(startRecords(f, flow), []);
});

test('the chat error names the install step; a card routing picked by itself is never started', async (t) => {
  const f = await chatFixture(t, {});
  const ran: string[] = [];
  for (const adapter of [piAdapter, claudeAdapter])
    t.mock.method(adapter, 'execute', async (ctx: ExecuteContext) => {
      ran.push(ctx.target.id);
      return { output: 'unused' };
    });
  const pinned = await f.settled(
    (await f.workspace.send(f.conversation.id, { ...message, runtimeId: 'local', allowExecutorFallback: true }))
      .workflow.id,
  );
  assert.equal(pinned.status, 'blocked');
  assert.equal(pinned.error, omlxMissing);
  assert.deepEqual(f.commands, []);
  assert.deepEqual(ran, [], 'not moved to the cloud card either');

  const g = await chatFixture(t);
  const automatic = await g.settled((await g.workspace.send(g.conversation.id, message)).workflow.id);
  assert.equal(automatic.status, 'completed', automatic.error ?? automatic.status);
  assert.deepEqual(g.commands, [], 'no card was chosen by the user, so no server is started');
});

test('a local model card in a group starts its stopped server for its own turn and is never answered for', async (t) => {
  const ran: string[] = [];
  for (const adapter of [piAdapter, claudeAdapter])
    t.mock.method(adapter, 'execute', async (ctx: ExecuteContext) => {
      ran.push(ctx.target.id);
      return { output: `${ctx.target.id} answer.` };
    });
  for (const installed of [true, false]) {
    ran.length = 0;
    const f = await chatFixture(t, installed ? homebrewOmlx : {});
    f.workspace.groupPollMs = 5;
    const actions = new ConversationActions(f.workspace);
    actions.setWorkMode(f.conversation.id, 'group');
    actions.setGroupChat(
      f.conversation.id,
      checkedGroupChat(
        {
          members: [
            { kind: 'executor', id: 'local' },
            { kind: 'executor', id: 'cloud' },
          ],
          replyMode: { kind: 'all' },
        },
        { presets: listAgentPresets([]), targets: f.controller.targets },
      ),
    );
    const root = (await f.workspace.send(f.conversation.id, message)).workflow;
    const turns = () =>
      f.workspace.store
        .conversationWorkflows(f.conversation.id)
        .filter((item) => item.delegation?.parentId === root.id);
    const memberWaits = new Set<string>();
    let flow = root;
    for (let i = 0; i < 1500 && !['completed', 'blocked', 'failed', 'cancelled'].includes(flow.status); i++) {
      await f.workspace.tickQueue();
      for (const turn of turns())
        if (turn.status === 'waiting-resource' && turn.scheduling?.reason) memberWaits.add(turn.scheduling.reason);
      flow = f.workspace.store.get<Workflow>('workflow', root.id)!;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    const local = turns().find((turn) => turn.delegation?.groupTurn?.member === 'executor:local')!;
    if (installed) {
      assert.equal(local.status, 'completed', local.error ?? local.status);
      assert.deepEqual(f.commands, [[brew, 'services', 'run', 'omlx']]);
      assert.deepEqual(
        startRecords(f, local).map((event) => event.text),
        ['PugPort 用 Homebrew 启动了 oMLX，0 秒后可用。'],
      );
      assert.ok(
        [...memberWaits].every((reason) => reason === starting),
        [...memberWaits].join(),
      );
      assert.deepEqual(ran.sort(), ['cloud', 'local']);
    } else {
      assert.equal(local.status, 'blocked');
      assert.equal(local.error, omlxMissing);
      assert.deepEqual(f.commands, []);
      assert.deepEqual(ran, ['cloud'], 'the cloud card answered only its own turn');
    }
  }
});

test('a Hybrid turn starts its local card’s stopped server before either side runs, once', async (t) => {
  const f = await chatFixture(t);
  const actions = new ConversationActions(f.workspace);
  actions.setHybridRoute(f.conversation.id, {
    cloud: { runtimeId: 'cloud', model: 'cloud-model' },
    local: { runtimeId: 'local', model: 'pugport-omlx/qwen' },
  });
  actions.setWorkMode(f.conversation.id, 'hybrid');
  const order: string[] = [];
  t.mock.method(claudeAdapter, 'execute', async (ctx: ExecuteContext) => {
    order.push(`cloud ran, server ${f.state.up ? 'up' : 'down'}`);
    const asked = await f.tool(ctx, 'tools/call', { name: 'ask_local', arguments: { task: 'Read README.md.' } });
    assert.notEqual(asked.isError, true, JSON.stringify(asked));
    return { output: 'Done.' };
  });
  t.mock.method(piAdapter, 'execute', async (ctx: ExecuteContext) => {
    order.push(`local ran on ${ctx.target.id}`);
    return { output: 'README says hello.' };
  });
  const flow = await f.settled((await f.workspace.send(f.conversation.id, message)).workflow.id);
  assert.equal(flow.status, 'completed', flow.error ?? flow.status);
  assert.deepEqual(order, ['cloud ran, server up', 'local ran on local']);
  assert.deepEqual(f.commands, [[brew, 'services', 'run', 'omlx']]);
  assert.equal(startRecords(f, flow).length, 1);
});

test('a long cloud side keeps its local model up; leaving Local redaction stops it right away', async (t) => {
  const f = await chatFixture(t);
  const actions = new ConversationActions(f.workspace);
  actions.setHybridRoute(f.conversation.id, {
    cloud: { runtimeId: 'cloud', model: 'cloud-model' },
    local: { runtimeId: 'local', model: 'pugport-omlx/qwen' },
  });
  actions.setWorkMode(f.conversation.id, 'hybrid');
  assert.deepEqual(f.commands, [], 'turning it on starts nothing');
  t.mock.method(claudeAdapter, 'execute', async () => {
    f.state.clock += 30 * minute;
    await f.controller.stopIdleLocalServers();
    assert.equal(f.state.up, true);
    return { output: 'Done.' };
  });
  const flow = await f.settled((await f.workspace.send(f.conversation.id, message)).workflow.id);
  assert.equal(flow.status, 'completed', flow.error ?? flow.status);
  assert.deepEqual(f.commands, [[brew, 'services', 'run', 'omlx']]);
  actions.setWorkMode(f.conversation.id, null);
  for (let i = 0; i < 100 && f.state.up; i++) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.deepEqual(f.commands.at(-1), [brew, 'services', 'stop', 'omlx']);
});

test('a Hybrid turn whose local server cannot start stops before the cloud side runs', async (t) => {
  // Nothing installed: without the local model nothing the cloud side is sent could be checked for names.
  const f = await chatFixture(t, {});
  const actions = new ConversationActions(f.workspace);
  actions.setHybridRoute(f.conversation.id, {
    cloud: { runtimeId: 'cloud', model: 'cloud-model' },
    local: { runtimeId: 'local', model: 'pugport-omlx/qwen' },
  });
  actions.setWorkMode(f.conversation.id, 'hybrid');
  const ran: string[] = [];
  for (const adapter of [claudeAdapter, piAdapter])
    t.mock.method(adapter, 'execute', async (ctx: ExecuteContext) => {
      ran.push(ctx.target.id);
      return { output: 'unused' };
    });
  const flow = await f.settled((await f.workspace.send(f.conversation.id, message)).workflow.id);
  assert.notEqual(flow.status, 'completed');
  assert.equal(flow.error, omlxMissing);
  assert.deepEqual(ran, [], 'the cloud side did not run');
  assert.deepEqual(f.commands, []);
});

test('HTTP: --local reads whether PugPort will start the server, then starts it; executors are refused', async (t) => {
  for (const installed of [true, false]) {
    const f = await chatFixture(t, installed ? homebrewOmlx : {});
    const app = express();
    app.use(express.json());
    externalTaskRoutes(app, new ExternalTasks(f.workspace), { root: f.workspace.controller.root, port: 4317 });
    app.use((error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
      res.status(400).json({ error: (error as Error).message });
    });
    const server = await listenForFetch(app);
    t.after(() => server.close());
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/external/local-model`;
    const read = async () => (await fetch(base)).json();
    const post = async () =>
      fetch(base, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });

    assert.deepEqual(await read(), installed ? { answering: false, starting } : { answering: false });
    const response = await post();
    if (installed) {
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), {
        runtimeId: 'local',
        label: 'oMLX',
        model: 'pugport-omlx/qwen',
        started: { server: 'oMLX', launcher: 'Homebrew', seconds: 0 },
      });
      assert.deepEqual(await read(), { answering: true });
      assert.deepEqual(f.commands, [[brew, 'services', 'run', 'omlx']]);
    } else {
      assert.equal(response.status, 400);
      assert.deepEqual(await response.json(), { error: omlxMissing });
      assert.deepEqual(f.commands, []);
    }
    const refused = await fetch(base, { headers: { 'x-pugport-executor': '1' } });
    assert.equal(refused.status, 403);
  }
});
