import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { launchTerminalSignIn, terminalSignInAvailable } from '../src/server/platform/cli-sign-in.ts';
import { currentHost } from '../src/server/platform/host.ts';
import { Controller } from '../src/server/controller.ts';
import { cursorAdapter } from '../src/server/adapters/cursor.ts';
import { antigravityAdapter } from '../src/server/adapters/antigravity.ts';
import { terminalCliSignIn } from '../src/shared/cli-sign-in.ts';
import type { AppState, RuntimeSnapshot, RuntimeTarget } from '../src/shared/types.ts';
import { QuotaCard } from '../src/ui/App.tsx';
import { findNode, nextTurn, text, uiBundle, uiHarness } from './helpers/ui-harness.ts';
import { removeTreeOptions } from './helpers/temp-dir.ts';

const posix = process.platform !== 'win32';

const local = (provider: 'cursor' | 'antigravity', command = 'unused'): RuntimeTarget => ({
  id: `${provider}-native`,
  provider,
  label: provider === 'cursor' ? 'Cursor · 本机' : 'Antigravity · 本机',
  command,
  environment: 'native',
  enabled: true,
  commandDiscovery: 'auto',
});

function snapshot(target: RuntimeTarget, status: RuntimeSnapshot['status']): RuntimeSnapshot {
  return {
    id: target.id,
    provider: target.provider,
    label: target.label,
    environment: 'native',
    installed: status !== 'missing',
    status,
    models: [],
    quota: { status: 'unknown', source: 'synthetic', observedAt: null, windows: [] },
    capabilities: { execute: status === 'ready', resume: true, cancel: true, approvals: false },
    refreshedAt: '2026-12-11T00:00:00Z',
  };
}

/** What must close before a temporary folder goes, by folder. */
const closeFirst = new Map<string, Array<() => unknown>>();

/**
 * A temporary folder removed after the test. `after` hooks run in the order they were added, and Windows cannot
 * remove a folder whose database a controller still holds open, so one hook closes first and removes last.
 */
function tempRoot(t: { after: (fn: () => unknown) => void }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pugport-cli-sign-in-')));
  closeFirst.set(root, []);
  t.after(async () => {
    for (const close of closeFirst.get(root) ?? []) await close();
    closeFirst.delete(root);
    rmSync(root, removeTreeOptions);
  });
  return root;
}

/** Closes `close` before the folder from `tempRoot` is removed. */
function closeBeforeRemoval(root: string, close: () => unknown) {
  closeFirst.get(root)?.push(close);
}

/** A synthetic CLI that records how it was started, standing in for cursor-agent or agy. */
function syntheticCli(root: string, name: string) {
  const command = join(root, name);
  writeFileSync(
    command,
    `#!${process.execPath}
require('node:fs').writeFileSync(${JSON.stringify(join(root, `${name}.observed.json`))}, JSON.stringify({
  args: process.argv.slice(2), nodeOptions: process.env.NODE_OPTIONS ?? null,
}));
`,
    { mode: 0o700 },
  );
  return command;
}

const host = (platform: NodeJS.Platform) => ({ ...currentHost(), platform });

test('only the default local Cursor and Antigravity cards sign in through Terminal, and only on macOS', () => {
  assert.equal(terminalSignInAvailable(host('darwin')), true);
  assert.equal(terminalSignInAvailable(host('win32')), false, 'Windows keeps its existing sign-in');
  assert.equal(terminalSignInAvailable(host('linux')), false);
  for (const provider of ['cursor', 'antigravity'] as const) {
    assert.equal(terminalCliSignIn(local(provider), true), true);
    assert.equal(terminalCliSignIn(local(provider), false), false);
    assert.equal(terminalCliSignIn({ ...local(provider), accountId: 'second' }, true), false);
    assert.equal(terminalCliSignIn({ ...local(provider), gateway: 'api' }, true), false);
    assert.equal(terminalCliSignIn({ ...local(provider), id: `${provider}-copy` }, true), false);
  }
  assert.equal(terminalCliSignIn({ ...local('cursor'), id: 'claude-native', provider: 'claude' }, true), false);
});

for (const [provider, name] of [
  ['cursor', 'cursor-agent'],
  ['antigravity', 'agy'],
] as const)
  test(`${provider}: the CLI's own login opens in Terminal, in its default profile`, { skip: !posix }, async (t) => {
    const root = tempRoot(t);
    const command = syntheticCli(root, name);
    let runner: ChildProcess | undefined;
    let script = '';
    const result = await launchTerminalSignIn(
      local(provider, command),
      join(root, 'data'),
      (file, args) => {
        assert.equal(file, '/usr/bin/open');
        assert.deepEqual(args.slice(0, 2), ['-a', 'Terminal']);
        script = args[2]!;
        assert.match(script, /\.command$/);
        // Terminal runs the file; here it runs directly with a NODE_OPTIONS the CLI must not inherit.
        runner = spawn(script, [], { env: { PATH: process.env.PATH, NODE_OPTIONS: '--no-warnings' }, stdio: 'ignore' });
        const opener = new EventEmitter() as ChildProcess;
        queueMicrotask(() => opener.emit('close', 0));
        return opener;
      },
      host('darwin'),
    );
    assert.deepEqual(result, { opened: true });
    await once(runner!, 'close');
    const observed = JSON.parse(readFileSync(join(root, `${name}.observed.json`), 'utf8'));
    assert.deepEqual(observed.args, ['login'], 'exactly the CLI login command, no PugPort flags or keys');
    assert.equal(observed.nodeOptions, null);
    assert.equal(existsSync(script), false, 'the launch file removes itself');
  });

test(
  'a CLI path containing = runs as that exact executable, never as an environment assignment',
  { skip: !posix },
  async (t) => {
    const root = tempRoot(t);
    const folder = join(root, 'dir=1');
    mkdirSync(folder);
    const command = syntheticCli(folder, 'agy');
    let runner: ChildProcess | undefined;
    let script = '';
    let content = '';
    await launchTerminalSignIn(
      local('antigravity', command),
      join(root, 'data'),
      (_file, args) => {
        script = args[2]!;
        content = readFileSync(script, 'utf8');
        runner = spawn(script, [], { env: { PATH: process.env.PATH, NODE_OPTIONS: '--no-warnings' }, stdio: 'ignore' });
        const opener = new EventEmitter() as ChildProcess;
        queueMicrotask(() => opener.emit('close', 0));
        return opener;
      },
      host('darwin'),
    );
    const [code] = await once(runner!, 'close');
    assert.equal(code, 0);
    assert.doesNotMatch(content, /\/usr\/bin\/env/, 'env would read dir=1/agy as a variable assignment');
    assert.match(content, /^unset NODE_OPTIONS BUN_OPTIONS ELECTRON_RUN_AS_NODE$/m);
    assert.ok(content.includes(`exec '${command}' 'login'`), content);
    const observed = JSON.parse(readFileSync(join(folder, 'agy.observed.json'), 'utf8'));
    assert.deepEqual(observed.args, ['login']);
    assert.equal(observed.nodeOptions, null);
  },
);

test(
  'Antigravity sign-in refuses a modified agy, and a Terminal that fails leaves no launch file',
  { skip: !posix },
  async (t) => {
    const root = tempRoot(t);
    const agy = syntheticCli(root, 'agy');
    const never = () => {
      throw new Error('Terminal must not open');
    };
    await assert.rejects(
      launchTerminalSignIn({ ...local('antigravity', agy), args: ['--remote-control'] }, root, never, host('darwin')),
      /antigravity-runtime-modified/,
    );
    await assert.rejects(
      launchTerminalSignIn(local('antigravity', syntheticCli(root, 'gemini')), root, never, host('darwin')),
      /antigravity-runtime-modified/,
    );
    await assert.rejects(
      launchTerminalSignIn(local('antigravity', agy), root, never, host('win32')),
      /不支持在终端里登录/,
    );
    await assert.rejects(
      launchTerminalSignIn(local('cursor', join(root, 'missing-cursor-agent')), root, never, host('darwin')),
      /没有找到命令行工具/,
    );
    const data = join(root, 'data');
    await assert.rejects(
      launchTerminalSignIn(
        local('antigravity', agy),
        data,
        () => {
          const opener = new EventEmitter() as ChildProcess;
          queueMicrotask(() => opener.emit('close', 1));
          return opener;
        },
        host('darwin'),
      ),
      /无法打开登录终端/,
    );
    assert.deepEqual(readdirSync(join(data, 'cli-sign-in')), []);
  },
);

for (const provider of ['cursor', 'antigravity'] as const)
  test(
    `macOS: signing in to the default ${provider} card opens Terminal and checks until signed in`,
    { skip: !posix },
    async (t) => {
      const root = tempRoot(t);
      const target = local(provider, join(root, provider === 'cursor' ? 'cursor-agent' : 'agy'));
      const launched: Array<{ id: string; dataDir: string }> = [];
      let signedIn = false;
      let checks = 0;
      const adapter = provider === 'cursor' ? cursorAdapter : antigravityAdapter;
      t.mock.method(adapter, 'discover', async (value: RuntimeTarget) => {
        checks++;
        return snapshot(value, signedIn ? 'ready' : 'auth-required');
      });
      const controller = new Controller(root, join(root, 'data'), {
        readAccountIdentity: () => undefined,
        host: host('darwin'),
        nativeLogin: {
          pending: () => false,
          terminalPollMs: 10,
          terminal: async (value, dataDir) => {
            launched.push({ id: value.id, dataDir });
            return { opened: true };
          },
        },
      });
      clearInterval(controller.timer);
      closeBeforeRemoval(root, () => controller.close());
      controller.targets = [target];
      controller.snapshots = [snapshot(target, 'auth-required')];
      assert.deepEqual(await controller.loginNativeAccount(target.id), { opened: true });
      assert.deepEqual(launched, [{ id: target.id, dataDir: join(root, 'data') }]);
      for (let i = 0; i < 200 && checks < 2; i++) await new Promise((resolve) => setTimeout(resolve, 5));
      assert.ok(checks >= 2, 'the card is checked again while the login window is open');
      signedIn = true;
      for (let i = 0; i < 200 && controller.snapshots.find((s) => s.id === target.id)?.status !== 'ready'; i++)
        await new Promise((resolve) => setTimeout(resolve, 5));
      assert.equal(controller.snapshots.find((s) => s.id === target.id)?.status, 'ready');
      await new Promise((resolve) => setTimeout(resolve, 30));
      const settled = checks;
      await new Promise((resolve) => setTimeout(resolve, 50));
      assert.equal(checks, settled, 'checking stops once the card is signed in');
    },
  );

/** A controller on a macOS host whose Terminal sign-in opens nothing; `discover` answers each check. */
function watchedController(
  t: { after: (fn: () => unknown) => void; mock: { method: (...args: any[]) => unknown } },
  root: string,
  discover: (value: RuntimeTarget) => Promise<RuntimeSnapshot>,
  now?: () => number,
) {
  const target = local('cursor', join(root, 'cursor-agent'));
  t.mock.method(cursorAdapter, 'discover', discover);
  const controller = new Controller(root, join(root, 'data'), {
    readAccountIdentity: () => undefined,
    host: host('darwin'),
    ...(now ? { now } : {}),
    nativeLogin: { pending: () => false, terminalPollMs: 10, terminal: async () => ({ opened: true as const }) },
  });
  clearInterval(controller.timer);
  closeBeforeRemoval(root, () => controller.close());
  controller.targets = [target];
  controller.snapshots = [snapshot(target, 'auth-required')];
  const watching = () =>
    (controller as unknown as { terminalLogins: Map<string, unknown> }).terminalLogins.has(target.id);
  return { controller, target, watching };
}
const until = async (check: () => boolean) => {
  for (let i = 0; i < 400 && !check(); i++) await new Promise((resolve) => setTimeout(resolve, 5));
};

test(
  'a passing error or unknown check keeps watching the Terminal sign-in until the card is ready',
  { skip: !posix },
  async (t) => {
    const root = tempRoot(t);
    const states: RuntimeSnapshot['status'][] = ['error', 'unknown', 'error', 'ready'];
    let checks = 0;
    const { controller, target, watching } = watchedController(t, root, async (value) =>
      snapshot(value, states[Math.min(checks++, states.length - 1)]!),
    );
    await controller.loginNativeAccount(target.id);
    assert.equal(watching(), true);
    await until(() => !watching());
    assert.equal(watching(), false);
    assert.ok(checks >= 4, `stopped after ${checks} checks, before the card was ready`);
  },
);

test('the five-minute limit ends the watch even while a check is stuck', { skip: !posix }, async (t) => {
  const root = tempRoot(t);
  let clock = Date.parse('2026-12-11T00:00:00Z');
  let checks = 0;
  const { controller, target, watching } = watchedController(
    t,
    root,
    async () => {
      checks++;
      return new Promise<RuntimeSnapshot>(() => {});
    },
    () => clock,
  );
  await controller.loginNativeAccount(target.id);
  await until(() => checks > 0);
  assert.equal(checks, 1);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(watching(), true, 'a stuck check alone does not end the watch');
  clock += 5 * 60_000 + 1;
  await until(() => !watching());
  assert.equal(watching(), false);
  assert.equal(checks, 1);
});

test('Windows keeps refusing a PugPort login for the default card', async (t) => {
  const root = tempRoot(t);
  const controller = new Controller(root, join(root, 'data'), {
    readAccountIdentity: () => undefined,
    host: host('win32'),
    nativeLogin: {
      pending: () => false,
      terminal: async () => {
        throw new Error('Terminal must not open on Windows');
      },
    },
  });
  clearInterval(controller.timer);
  closeBeforeRemoval(root, () => controller.close());
  controller.targets = [local('antigravity', join(root, 'agy'))];
  await assert.rejects(controller.loginNativeAccount('antigravity-native'), /未知独立账号/);
});

const appState = (platform: string, targets: RuntimeTarget[], runtimes: RuntimeSnapshot[], usage = false) =>
  ({
    app: {
      name: 'PugPort',
      version: 'test',
      platform,
      dataDir: 'fixture',
      ...(platform === 'darwin' ? { terminalSignIn: true } : {}),
    },
    targets,
    runtimes,
    runs: [],
    approvals: [],
    plugins: [],
    refreshing: false,
    settings: { maxQuotaAgeSeconds: 180, cursorUsageFromEditor: usage },
  }) as unknown as AppState;

const actionsBundle = uiBundle('src/ui/QuotaCardActions.tsx');

test('the Cursor quota card turns on usage reading itself, without sending the owner to another page', async () => {
  const harness = uiHarness(
    `${await actionsBundle}\nmodule.exports.CursorUsageToggle = CursorUsageToggle;\nmodule.exports.CliConnectionAction = CliConnectionAction;`,
  );
  const target = local('cursor');
  const calls: Array<{ path: string; body: unknown }> = [];
  const notices: string[] = [];
  const props = {
    state: appState('darwin', [target], [snapshot(target, 'ready')]),
    api: async (path: string, body: unknown) => {
      calls.push({ path, body });
      return {};
    },
    reload: async () => {},
    notify: (notice: { message: string }) => notices.push(notice.message),
  };
  const tree = harness.render('QuotaCardActions', { ...props, runtime: snapshot(target, 'ready') });
  assert.ok(findNode(tree, (node) => node.type?.name === 'CursorUsageToggle'));
  assert.equal(
    findNode(tree, (node) => node.type?.name === 'CliConnectionAction'),
    undefined,
    'ready: no sign-in',
  );
  const toggle = harness.render('CursorUsageToggle', props);
  assert.match(text(toggle), /自动读取用量和赠送额度/);
  const input = findNode(toggle, (node) => node.type === 'input')!;
  assert.equal(input.props.checked, false);
  input.props.onChange({ target: { checked: true } });
  await nextTurn();
  await nextTurn();
  assert.ok(calls.some((call) => JSON.stringify(call.body).includes('"cursorUsageFromEditor":true')));
  assert.ok(notices.some((message) => /已开启自动读取 Cursor 用量/.test(message)));
  harness.unmount();
});

test('signed-out Cursor and Antigravity quota cards sign in with one click on macOS', async () => {
  const harness = uiHarness(`${await actionsBundle}\nmodule.exports.CliConnectionAction = CliConnectionAction;`);
  for (const provider of ['cursor', 'antigravity'] as const) {
    const target = local(provider);
    const runtime = snapshot(target, 'auth-required');
    const calls: string[] = [];
    const notices: string[] = [];
    const props = {
      state: appState('darwin', [target], [runtime]),
      api: async (path: string) => {
        calls.push(path);
        return {};
      },
      reload: async () => {},
      notify: (notice: { message: string }) => notices.push(notice.message),
    };
    const tree = harness.render('QuotaCardActions', { ...props, runtime });
    const action = findNode(tree, (node) => node.type?.name === 'CliConnectionAction')!;
    assert.ok(action, `${provider}: the signed-out card offers sign-in`);
    const button = harness.render('CliConnectionAction', action.props);
    assert.equal(text(button), '登录');
    button.props.onClick();
    await nextTurn();
    await nextTurn();
    assert.deepEqual(calls, [`/api/accounts/${target.id}/login`], `${provider}: no second account, no detour`);
    assert.ok(notices.some((message) => /已在终端打开登录/.test(message)));
  }
  harness.unmount();
});

test('a card whose account is signing in or running waits instead of offering a second sign-in', async () => {
  const harness = uiHarness(`${await actionsBundle}\nmodule.exports.CliConnectionAction = CliConnectionAction;`);
  const target = local('cursor');
  const runtime = snapshot(target, 'auth-required');
  const props = {
    state: appState('darwin', [target], [runtime]),
    api: async () => ({}),
    reload: async () => {},
    notify() {},
  };
  for (const [account, disabled] of [
    [undefined, false],
    [{ runtimeId: target.id, inUse: false, loginPending: true }, true],
    [{ runtimeId: target.id, inUse: true }, true],
  ] as const) {
    const tree = harness.render('QuotaCardActions', { ...props, runtime, account });
    const action = findNode(tree, (node) => node.type?.name === 'CliConnectionAction')!;
    assert.equal(action.props.account, account);
    assert.equal(!!harness.render('CliConnectionAction', action.props).props.disabled, disabled);
  }
  harness.unmount();
});

test('Windows keeps its existing Cursor and Antigravity sign-in paths', async () => {
  const harness = uiHarness(`${await actionsBundle}\nmodule.exports.CliConnectionAction = CliConnectionAction;`);
  const agy = local('antigravity');
  const calls: string[] = [];
  const notices: string[] = [];
  const props = {
    state: appState('win32', [agy], []),
    target: agy,
    snapshot: snapshot(agy, 'auth-required'),
    api: async (path: string) => {
      calls.push(path);
      return { accounts: [] };
    },
    reload: async () => {},
    notify: (notice: { message: string }) => notices.push(notice.message),
  };
  harness.render('CliConnectionAction', props).props.onClick();
  await nextTurn();
  await nextTurn();
  assert.deepEqual(calls, ['/api/refresh']);
  assert.ok(notices.some((message) => /请在终端运行 agy/.test(message)));
  const cursor = local('cursor');
  calls.length = 0;
  harness
    .render('CliConnectionAction', { ...props, target: cursor, snapshot: snapshot(cursor, 'auth-required') })
    .props.onClick();
  await nextTurn();
  await nextTurn();
  assert.equal(calls[0], '/api/accounts', 'Windows still creates a separate Cursor account');
  harness.unmount();
});

test('the quota card renders its actions and no longer points to another page', () => {
  const target = local('cursor');
  const runtime = {
    ...snapshot(target, 'ready'),
    quota: {
      status: 'unknown' as const,
      source: 'synthetic',
      observedAt: null,
      windows: [],
      note: 'Cursor 没有公开的余额查询；开启“自动读取用量和赠送额度”后，这里会显示本账期用量和赠送额度。',
    },
  };
  const html = renderToStaticMarkup(
    createElement(QuotaCard, {
      runtime,
      now: Date.parse('2026-12-11T00:00:00Z'),
      maxAge: 180,
      actions: createElement('div', { className: 'quota-card-actions' }, 'inline-action'),
    }),
  );
  assert.match(html, /quota-card-actions">inline-action/);
  assert.doesNotMatch(html, /用量与连接/);
});
