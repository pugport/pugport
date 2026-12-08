import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import {
  AppUpdater,
  NATIVE_UPDATE_INTERVAL,
  NATIVE_UPDATE_RETRY,
  nativeUpdatesEnabled,
  WINDOWS_UPDATE_FEED,
} from '../src/electron/app-updater.ts';
import { DesktopQuitController } from '../src/electron/lifecycle.ts';
import { usesNativeWindowsUpdater } from '../src/server/app-update-check.ts';

test('native checks replace GitHub only in packaged Windows; smoke never starts the native updater', () => {
  assert.equal(nativeUpdatesEnabled(true, 'win32', false), true);
  for (const [packaged, platform, smoke] of [
    [false, 'win32', false],
    [true, 'darwin', false],
    [true, 'win32', true],
  ] as const)
    assert.equal(nativeUpdatesEnabled(packaged, platform, smoke), false);
  assert.equal(usesNativeWindowsUpdater({ COMBORUNNER_PACKAGED: '1' }, 'win32'), true);
  assert.equal(usesNativeWindowsUpdater({}, 'win32'), false);
  assert.equal(usesNativeWindowsUpdater({ COMBORUNNER_PACKAGED: '1' }, 'darwin'), false);
});

test('electron-updater exposes its lazy autoUpdater getter through the CommonJS default export', async () => {
  const imported = await import('electron-updater');
  const updaterModule = imported.default ?? imported;
  // Inspect the getter without creating Electron's updater or accessing a real profile.
  assert.equal(typeof Object.getOwnPropertyDescriptor(updaterModule, 'autoUpdater')?.get, 'function');
});

test('silent checks, once-only errors, task guard and deferred install', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const calls: unknown[] = [];
  let enabled = true,
    active = 1;
  const updater = Object.assign(new EventEmitter(), {
    autoDownload: false,
    autoInstallOnAppQuit: false,
    setFeedURL: (value: unknown) => calls.push(value),
    checkForUpdates: async () => {
      calls.push('check');
      return null;
    },
    quitAndInstall: (silent: boolean, reopen: boolean) => calls.push(['install', silent, reopen]),
  });
  const quit = new DesktopQuitController({
    inspect: async () => ({ active, queued: 0, waitingApproval: 0, scheduled: 0 }),
    confirm: async () => {
      throw Error('must not prompt');
    },
    stop: async () => {
      calls.push('stop');
    },
    exit: (install) => {
      assert.equal(quit.mayCloseWindows, true);
      install?.();
    },
    error: (error) => {
      throw error;
    },
  });
  const controller = new AppUpdater(updater, {
    enabled: async () => enabled,
    requestQuit: (install) => quit.request('scripted', install),
    changed: () => calls.push('changed'),
    error: () => calls.push('error'),
  });
  try {
    assert.deepEqual(calls[0], { provider: 'generic', url: WINDOWS_UPDATE_FEED });
    assert.equal(updater.autoDownload && updater.autoInstallOnAppQuit, true);
    t.mock.timers.tick(29_999);
    await Promise.resolve();
    assert.equal(calls.includes('check'), false);
    t.mock.timers.tick(1);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(calls.filter((x) => x === 'check').length, 1);
    enabled = false;
    await controller.check();
    assert.equal(calls.filter((x) => x === 'check').length, 1);
    enabled = true;
    t.mock.timers.tick(6 * 60 * 60_000);
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(calls.filter((x) => x === 'check').length, 2);
    updater.emit('error', Error('offline'));
    updater.emit('error', Error('offline'));
    assert.equal(calls.filter((x) => x === 'error').length, 1);
    updater.emit('update-downloaded', { version: '0.0.35' });
    assert.deepEqual(controller.update, {
      version: '0.0.35',
      url: 'https://github.com/pugport/pugport/releases/tag/v0.0.35',
      status: 'ready',
    });
    await controller.restart();
    assert.equal(controller.update?.status, 'waiting');
    assert.equal(calls.includes('stop'), false);
    active = 0;
    t.mock.timers.tick(1000);
    for (let i = 0; i < 15; i++) await Promise.resolve();
    assert.deepEqual(calls.slice(-2), ['stop', ['install', true, true]]);
  } finally {
    controller.close();
  }
});

test('a manual check asks electron-updater even with automatic checks off and reports what it found', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const calls: unknown[] = [];
  let answer: () => Promise<{ isUpdateAvailable?: boolean; updateInfo?: { version?: string } } | null>;
  const updater = Object.assign(new EventEmitter(), {
    autoDownload: false,
    autoInstallOnAppQuit: false,
    setFeedURL() {},
    checkForUpdates: () => {
      calls.push('check');
      return answer();
    },
    quitAndInstall: () => calls.push('install'),
  });
  const controller = new AppUpdater(updater, {
    enabled: async () => false,
    requestQuit: async (install) => {
      install();
      return true;
    },
    changed: () => calls.push('changed'),
    error: () => calls.push('error'),
  });
  try {
    await controller.check();
    assert.equal(calls.includes('check'), false, 'automatic checks stay off');
    answer = async () => ({ isUpdateAvailable: false, updateInfo: { version: '0.0.40' } });
    assert.deepEqual(await controller.checkNow(), { status: 'latest' });
    answer = async () => {
      throw Error('offline');
    };
    assert.deepEqual(await controller.checkNow(), { status: 'error' });
    assert.equal(calls.filter((x) => x === 'error').length, 1);
    answer = async () => null;
    assert.deepEqual(await controller.checkNow(), { status: 'error' }, 'an inactive updater is not "up to date"');
    answer = async () => {
      updater.emit('update-available', { version: '0.0.41' });
      return { isUpdateAvailable: true, updateInfo: { version: '0.0.41' } };
    };
    assert.deepEqual(await controller.checkNow(), { status: 'available', version: '0.0.41' });
    assert.equal(calls.filter((x) => x === 'check').length, 4);
    assert.equal(controller.update?.url, 'https://github.com/pugport/pugport/releases/tag/v0.0.41');
    assert.equal(controller.update?.status, undefined, 'shown while it downloads');
    await controller.restart();
    assert.equal(calls.includes('install'), false, 'nothing to install before the download finishes');
    assert.deepEqual(await controller.checkNow(), { status: 'available', version: '0.0.41' });
    assert.equal(calls.filter((x) => x === 'check').length, 5, 'while it downloads, a check asks again (and joins it)');
    updater.emit('update-downloaded', { version: '0.0.41' });
    assert.equal(controller.update?.status, 'ready');
    assert.deepEqual(await controller.checkNow(), { status: 'available', version: '0.0.41' });
    assert.equal(calls.filter((x) => x === 'check').length, 5, 'a downloaded update answers without asking again');
    await controller.restart();
    assert.equal(calls.at(-1), 'install', 'a hand-checked update installs with automatic checks off');
  } finally {
    controller.close();
  }
});

test('a failed download clears “downloading”, retries sooner, and a manual check starts it again', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const calls: unknown[] = [];
  const updater = Object.assign(new EventEmitter(), {
    autoDownload: false,
    autoInstallOnAppQuit: false,
    setFeedURL() {},
    // Like electron-updater: an available update starts its download in the background.
    checkForUpdates: async () => {
      calls.push('check');
      updater.emit('update-available', { version: '0.0.41' });
      return { isUpdateAvailable: true, updateInfo: { version: '0.0.41' } };
    },
    quitAndInstall: () => calls.push('install'),
  });
  const controller = new AppUpdater(updater, {
    enabled: async () => true,
    requestQuit: async () => true,
    changed: () => calls.push(['changed', controller.update?.status ?? controller.update?.version ?? 'none']),
    error: () => calls.push('error'),
  });
  const checks = () => calls.filter((x) => x === 'check').length;
  // Read through a function: an assertion on the field would narrow it for the rest of the test.
  const update = () => controller.update;
  const settle = async () => {
    for (let i = 0; i < 5; i++) await Promise.resolve();
  };
  try {
    t.mock.timers.tick(30_000);
    await settle();
    assert.equal(checks(), 1, 'the first check, 30 seconds after launch');
    assert.deepEqual(controller.update, {
      version: '0.0.41',
      url: 'https://github.com/pugport/pugport/releases/tag/v0.0.41',
    });
    // The download fails: nothing says it is still downloading.
    updater.emit('error', Error('net::ERR_CONNECTION_RESET'));
    assert.equal(update(), undefined);
    assert.deepEqual(calls.at(-2), ['changed', 'none']);
    assert.equal(calls.at(-1), 'error');
    // 检查更新 asks again and the download restarts.
    assert.deepEqual(await controller.checkNow(), { status: 'available', version: '0.0.41' });
    assert.equal(checks(), 2);
    assert.equal(update()?.version, '0.0.41');
    // Without anyone asking, a failure is retried after 5 minutes, then 10, then 20 …
    assert.equal(NATIVE_UPDATE_RETRY, 5 * 60_000);
    updater.emit('error', Error('offline'));
    updater.emit('error', Error('offline'));
    assert.equal(calls.filter((x) => x === 'error').length, 1, 'logged once');
    t.mock.timers.tick(NATIVE_UPDATE_RETRY - 1);
    await settle();
    assert.equal(checks(), 2);
    t.mock.timers.tick(1);
    await settle();
    assert.equal(checks(), 3, 'one retry for both events');
    updater.emit('error', Error('offline'));
    t.mock.timers.tick(2 * NATIVE_UPDATE_RETRY - 1);
    await settle();
    assert.equal(checks(), 3);
    t.mock.timers.tick(1);
    await settle();
    assert.equal(checks(), 4);
    // A finished download stays ready through later errors and needs no retry.
    updater.emit('update-downloaded', { version: '0.0.41' });
    updater.emit('error', Error('offline'));
    assert.equal(update()?.status, 'ready');
    const elapsed = 30_000 + NATIVE_UPDATE_RETRY + 2 * NATIVE_UPDATE_RETRY;
    t.mock.timers.tick(NATIVE_UPDATE_INTERVAL - elapsed - 1);
    await settle();
    assert.equal(checks(), 4, 'no retry for a downloaded update');
    t.mock.timers.tick(1);
    await settle();
    assert.equal(checks(), 5, 'only the regular 6-hour check');
  } finally {
    controller.close();
  }
});
