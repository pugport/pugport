import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AppUpdateNotice } from '../src/ui/AppUpdateNotice.tsx';
import { findNode, nextTurn, text, uiBundle, uiHarness } from './helpers/ui-harness.ts';

const render = (update?: { version: string; url: string; mac?: true }) =>
  renderToStaticMarkup(createElement(AppUpdateNotice, { update }));

test('source link, ready restart, waiting, settings and dismissal use the same quiet notice', async () => {
  let listener: ((update: unknown) => void) | undefined;
  let restarts = 0;
  const storage = new Map<string, string>();
  const harness = uiHarness(await uiBundle('src/ui/AppUpdateNotice.tsx'), {
    window: {
      comboRunnerDesktop: {
        pickDirectory: async () => null,
        onAppUpdate: (next: typeof listener) => {
          listener = next;
          return () => {
            listener = undefined;
          };
        },
        restartToUpdate: async () => {
          restarts++;
        },
      },
    },
    localStorage: {
      getItem: (key: string) => storage.get(key),
      setItem: (key: string, value: string) => storage.set(key, value),
    },
  });
  const source = { version: '0.0.35', url: 'https://example.test/release' };
  let tree = harness.render('AppUpdateNotice', { update: source });
  assert.equal(findNode(tree, (n) => n.type === 'a')?.props.href, source.url);
  listener?.({ version: '0.0.36', status: 'ready' });
  tree = harness.render('AppUpdateNotice');
  assert.match(text(tree), /PugPort 0.0.36 已准备好/);
  findNode(tree, (n) => n.props.className === 'app-update-action')!.props.onClick();
  assert.equal(restarts, 1);
  listener?.({ version: '0.0.36', status: 'waiting' });
  tree = harness.render('AppUpdateNotice');
  assert.match(text(tree), /任务结束后更新到 PugPort 0.0.36/);
  assert.equal(
    findNode(tree, (n) => n.props.className === 'app-update-action'),
    undefined,
  );
  assert.equal(harness.render('AppUpdateNotice', { enabled: false }), null);
  tree = harness.render('AppUpdateNotice');
  findNode(tree, (n) => n.props.className === 'icon-button')!.props.onClick();
  assert.equal(harness.render('AppUpdateNotice'), null);
  assert.equal(storage.get('pugport-dismissed-app-update'), '0.0.36');
  listener?.({ version: '0.0.37', status: 'ready' });
  assert.match(text(harness.render('AppUpdateNotice')), /0.0.37/);
  harness.unmount();
  assert.equal(listener, undefined);
});

test('the release notice without a Mac feed keeps its original markup', () => {
  const html = render({ version: '0.0.35', url: 'https://github.com/pugport/pugport/releases/tag/v0.0.35' });
  assert.match(
    html,
    /^<div class="ui-update-notice app-update-notice" role="status"><span>PugPort 0\.0\.35 已可用<\/span><span aria-hidden="true"> · <\/span><a href="https:\/\/github\.com\/pugport\/pugport\/releases\/tag\/v0\.0\.35" target="_blank" rel="noreferrer">更新说明<\/a><button type="button" class="icon-button" aria-label="关闭更新提醒"><svg[^]*<\/svg><\/button><\/div>$/,
  );
  assert.equal(render(undefined), '');
});

test('a Mac update without the desktop updater offers only the download link', () => {
  const html = render({
    version: '0.0.35',
    url: 'https://download.pugport.com/mac/arm64/PugPort-0.0.35-mac-arm64.zip',
    mac: true,
  });
  assert.match(html, /PugPort 0\.0\.35 已可用/);
  assert.match(
    html,
    /href="https:\/\/download\.pugport\.com\/mac\/arm64\/PugPort-0\.0\.35-mac-arm64\.zip"[^>]*>下载新版本</,
  );
  assert.doesNotMatch(html, /升级|重启/);
});

test('a Mac feed entry keeps the one-click notice when the Windows updater channel answers nothing', async () => {
  const harness = uiHarness(await uiBundle('src/ui/AppUpdateNotice.tsx'), {
    window: {
      comboRunnerDesktop: {
        pickDirectory: async () => null,
        // On a Mac the Windows channel is registered but has no updater behind it.
        onAppUpdate: (listener: (update: unknown) => void) => {
          listener(undefined);
          return () => {};
        },
        appUpdate: {
          status: async () => ({ installable: true, phase: 'idle' }),
          download: async () => ({ installable: true, phase: 'downloading' }),
          install: async () => true,
          onStatus: () => () => {},
        },
      },
    },
    localStorage: { getItem: () => null, setItem: () => {} },
  });
  const update = {
    version: '0.0.40',
    url: 'https://download.pugport.com/mac/arm64/PugPort-0.0.40-mac-arm64.zip',
    mac: true,
  };
  harness.render('AppUpdateNotice', { update });
  await new Promise((done) => setTimeout(done, 0));
  const tree = harness.render('AppUpdateNotice', { update });
  assert.match(text(tree), /PugPort 0.0.40 已可用/);
  assert.equal(
    findNode(tree, (n) => n.props.className === 'app-update-action'),
    undefined,
  );
  assert.ok(findNode(tree, (n) => n.type === 'button' && text(n) === '升级'));
  harness.unmount();
});

const notes = (version: string) => `https://github.com/pugport/pugport/releases/tag/v${version}`;
function macDesktop(initial: { installable: boolean; phase: string; version?: string; error?: string }) {
  const fake = {
    actions: [] as string[],
    push: (_status: unknown) => {},
    bridge: {
      pickDirectory: async () => null,
      onAppUpdate: (listener: (update: unknown) => void) => {
        listener(undefined);
        return () => {};
      },
      appUpdate: {
        status: async () => initial,
        download: async () => {
          fake.actions.push('download');
          return initial;
        },
        install: async () => {
          fake.actions.push('install');
          return true;
        },
        onStatus: (listener: (status: unknown) => void) => {
          fake.push = listener;
          return () => {};
        },
      },
    },
  };
  return fake;
}

test('the Mac notice links the release notes while an update waits or is ready', async () => {
  const mac = macDesktop({ installable: true, phase: 'idle' });
  const harness = uiHarness(await uiBundle('src/ui/AppUpdateNotice.tsx'), {
    window: { comboRunnerDesktop: mac.bridge },
    localStorage: { getItem: () => null, setItem: () => {} },
  });
  const update = { version: '0.0.41', url: 'https://download.pugport.com/mac/arm64/x.zip', mac: true as const };
  harness.render('AppUpdateNotice', { update });
  await nextTurn();
  const link = () => findNode(harness.render('AppUpdateNotice', { update }), (n) => n.type === 'a');
  assert.equal(link()?.props.href, notes('0.0.41'));
  assert.equal(text(link()), '更新说明');
  mac.push({ installable: true, phase: 'ready', version: '0.0.41' });
  assert.equal(link()?.props.href, notes('0.0.41'));
  harness.unmount();
  const html = render(update);
  assert.match(html, new RegExp(`href="${notes('0.0.41')}"[^>]*>更新说明<`));
});

test('the sidebar button appears only with an update and runs the Mac one-click flow', async () => {
  const mac = macDesktop({ installable: true, phase: 'idle' });
  const harness = uiHarness(await uiBundle('src/ui/AppUpdateNotice.tsx'), {
    window: { comboRunnerDesktop: mac.bridge },
  });
  assert.equal(harness.render('AppUpdatePill', {}), null);
  const update = { version: '0.0.41', url: 'https://download.pugport.com/mac/arm64/x.zip', mac: true as const };
  harness.render('AppUpdatePill', { update });
  await nextTurn();
  let tree = harness.render('AppUpdatePill', { update });
  assert.equal(tree.type, 'button');
  assert.equal(tree.props.title, 'PugPort 0.0.41 已可用');
  assert.equal(text(tree), '更新');
  tree.props.onClick();
  assert.deepEqual(mac.actions, ['download']);
  mac.push({ installable: true, phase: 'downloading', version: '0.0.41', received: 50, total: 100 });
  tree = harness.render('AppUpdatePill', { update });
  assert.equal(text(tree), '正在下载 50%');
  assert.equal(tree.props.disabled, true);
  mac.push({ installable: true, phase: 'ready', version: '0.0.41' });
  tree = harness.render('AppUpdatePill', { update });
  assert.equal(text(tree), '重启并升级');
  tree.props.onClick();
  assert.deepEqual(mac.actions, ['download', 'install']);
  mac.push({ installable: true, phase: 'error', error: 'not-newer' });
  assert.equal(harness.render('AppUpdatePill', { update }), null);
  harness.unmount();
});

test('settings check on demand with automatic checks off and show each result inline', async () => {
  const requests: unknown[] = [];
  const switches: boolean[] = [];
  let answer: unknown = { status: 'latest' };
  const harness = uiHarness(await uiBundle('src/ui/AppUpdateNotice.tsx'));
  const props = {
    api: async (...args: unknown[]) => {
      requests.push(args);
      return answer;
    },
    enabled: false,
    version: '0.0.40',
    pending: false,
    onEnabled: (value: boolean) => switches.push(value),
  };
  let tree = harness.render('AppUpdateSettings', props);
  const status = () => findNode(tree.props.description, (n) => n.props?.role === 'status');
  assert.match(text(tree), /自动检查更新当前版本 0\.0\.40。开启后每 6 小时检查一次新版本。/);
  assert.match(
    text(harness.render('AppUpdateSettings', { ...props, hourly: true })),
    /当前版本 0\.0\.40。开启后每小时检查一次新版本，每次打开应用时也会检查。/,
  );
  assert.equal(status(), undefined);
  const check = () => findNode(tree, (n) => n.type === 'button' && n.props.className === 'button secondary')!;
  assert.equal(text(check()), '检查更新');
  check().props.onClick();
  tree = harness.render('AppUpdateSettings', props);
  assert.equal(text(check()), '正在检查…');
  assert.equal(check().props.disabled, true);
  await nextTurn();
  tree = harness.render('AppUpdateSettings', props);
  assert.equal(JSON.stringify(requests), JSON.stringify([['/api/app-update/check', {}, 'POST']]));
  assert.equal(text(status()), '当前已是最新版本。');
  assert.equal(check().props.disabled, false);
  answer = Promise.reject(new Error('offline'));
  check().props.onClick();
  await nextTurn();
  tree = harness.render('AppUpdateSettings', props);
  assert.equal(text(status()), '检查更新失败，请稍后重试。');
  assert.match(status()!.props.className, /\bdanger\b/);
  answer = { status: 'available', version: '0.0.41' };
  check().props.onClick();
  await nextTurn();
  const update = { version: '0.0.41', url: notes('0.0.41') };
  tree = harness.render('AppUpdateSettings', { ...props, update });
  assert.match(text(status()), /PugPort 0\.0\.41 已可用更新说明/);
  assert.doesNotMatch(status()!.props.className, /\bdanger\b/);
  assert.equal(findNode(status(), (n) => n.type === 'a')?.props.href, notes('0.0.41'));
  const download = findNode(tree, (n) => n.type === 'a' && n.props.className === 'button secondary')!;
  assert.equal(text(download), '下载新版本');
  findNode(tree, (n) => n.type === 'input' && n.props['aria-label'] === '自动检查更新')!.props.onChange({
    target: { checked: true },
  });
  assert.deepEqual(switches, [true]);
  harness.unmount();
});

test('Windows: the menu check asks the native updater, reveals a closed notice and the button restarts', async () => {
  const calls: unknown[] = [];
  const notices: unknown[] = [];
  let current: unknown;
  let listener: (update: unknown) => void = () => {};
  const native = (update: unknown) => listener((current = update));
  let request: () => void = () => {};
  let answer: unknown = { status: 'latest' };
  const storage = new Map([['pugport-dismissed-app-update', '0.0.41']]);
  const harness = uiHarness(await uiBundle('src/ui/AppUpdateNotice.tsx'), {
    window: {
      comboRunnerDesktop: {
        pickDirectory: async () => null,
        // Like the preload: a new subscriber first hears the update the main process holds.
        onAppUpdate: (next: typeof listener) => {
          listener = next;
          next(current);
          return () => {};
        },
        restartToUpdate: async () => {
          calls.push('restart');
        },
        checkForUpdates: async () => {
          calls.push('native check');
          return answer;
        },
        onCheckForUpdates: (listener: typeof request) => {
          request = listener;
          return () => {};
        },
      },
    },
    localStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: () => {} },
  });
  const api = async () => {
    calls.push('backend check');
    return { status: 'error' };
  };
  // Automatic checks are off: an update the native updater holds stays hidden until the user checks.
  native({ version: '0.0.41', url: notes('0.0.41'), status: 'ready' });
  assert.equal(harness.render('AppUpdatePill', { enabled: false }), null);
  harness.remount();
  harness.exports.MenuHost = (props: { api: unknown; notify: unknown }) => {
    harness.exports.useUpdateCheckRequests(props.api, props.notify);
    return null;
  };
  harness.render('MenuHost', { api, notify: (notice: unknown) => notices.push(notice) });
  request();
  await nextTurn();
  assert.equal(JSON.stringify(notices), JSON.stringify([{ tone: 'success', message: '当前已是最新版本。' }]));
  answer = { status: 'available', version: '0.0.41' };
  request();
  await nextTurn();
  assert.deepEqual(calls, ['native check', 'native check']);
  assert.equal(notices.length, 1);
  harness.remount();
  const tree = harness.render('AppUpdateNotice', { enabled: false });
  assert.match(text(tree), /PugPort 0\.0\.41 已准备好/, 'the menu brings the closed notice back');
  harness.remount();
  const pill = harness.render('AppUpdatePill', { enabled: false });
  assert.equal(text(pill), '重启更新');
  pill.props.onClick();
  assert.equal(calls.at(-1), 'restart');
  native({ version: '0.0.42', url: notes('0.0.42') });
  const downloading = harness.render('AppUpdatePill', { enabled: false });
  assert.equal(text(downloading), '正在下载…');
  assert.equal(downloading.props.disabled, true);
  harness.unmount();
});

test('a Mac failure shows even for a closed version, closes with its own button, and a new attempt shows again', async () => {
  const mac = macDesktop({ installable: true, phase: 'idle' });
  const storage = new Map<string, string>([['pugport-dismissed-app-update', '0.0.41']]);
  const harness = uiHarness(await uiBundle('src/ui/AppUpdateNotice.tsx'), {
    window: { comboRunnerDesktop: mac.bridge },
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
    },
  });
  const update = { version: '0.0.41', url: 'https://download.pugport.com/mac/arm64/x.zip', mac: true as const };
  harness.render('AppUpdateNotice', { update });
  await nextTurn();
  assert.equal(harness.render('AppUpdateNotice', { update }), null, 'closed earlier');
  // Started again from the sidebar: the download, then its failure, show.
  mac.push({ installable: true, phase: 'downloading', version: '0.0.41', received: 1, total: 2 });
  assert.match(text(harness.render('AppUpdateNotice', { update })), /正在下载 PugPort 0.0.41/);
  mac.push({ installable: true, phase: 'error', version: '0.0.41', error: 'space' });
  let tree = harness.render('AppUpdateNotice', { update });
  assert.match(text(tree), /升级失败：磁盘空间不足，请清理后重试。/);
  assert.ok(findNode(tree, (n) => n.type === 'button' && text(n) === '重试'));
  findNode(tree, (n) => n.props.className === 'icon-button')!.props.onClick();
  assert.equal(harness.render('AppUpdateNotice', { update }), null, 'the close button closes a failure');
  mac.push({ installable: true, phase: 'downloading', version: '0.0.41', received: 1, total: 2 });
  assert.ok(harness.render('AppUpdateNotice', { update }));
  mac.push({ installable: true, phase: 'error', version: '0.0.41', error: 'network' });
  tree = harness.render('AppUpdateNotice', { update });
  assert.match(text(tree), /无法连接更新服务器/, 'the next failure shows again');
  harness.unmount();
});

test('a failed install offers the download link and a retry, and a newer release one-click again', async () => {
  const mac = macDesktop({ installable: true, phase: 'error', version: '0.0.41', error: 'install' });
  const harness = uiHarness(await uiBundle('src/ui/AppUpdateNotice.tsx'), {
    window: { comboRunnerDesktop: mac.bridge },
    localStorage: { getItem: () => null, setItem: () => {} },
  });
  const failed = { version: '0.0.41', url: 'https://download.pugport.com/mac/arm64/a.zip', mac: true as const };
  harness.render('AppUpdateNotice', { update: failed });
  await nextTurn();
  let tree = harness.render('AppUpdateNotice', { update: failed });
  assert.match(text(tree), /升级失败：无法替换当前应用，请手动下载。/);
  assert.equal(findNode(tree, (n) => n.type === 'a' && text(n) === '下载新版本')?.props.href, failed.url);
  assert.equal(
    findNode(tree, (n) => n.type === 'button' && text(n) === '升级'),
    undefined,
  );
  // The user may try once more; that is the only way the same version is fetched again.
  findNode(tree, (n) => n.type === 'button' && text(n) === '重试')!.props.onClick();
  assert.deepEqual(mac.actions, ['download']);
  mac.actions.length = 0;
  let pill = harness.render('AppUpdatePill', { update: failed });
  assert.equal(pill.type, 'a');
  assert.equal(pill.props.href, failed.url);
  const newer = { version: '0.0.42', url: 'https://download.pugport.com/mac/arm64/b.zip', mac: true as const };
  tree = harness.render('AppUpdateNotice', { update: newer });
  assert.match(text(tree), /PugPort 0.0.42 已可用/);
  findNode(tree, (n) => n.type === 'button' && text(n) === '升级')!.props.onClick();
  assert.deepEqual(mac.actions, ['download']);
  pill = harness.render('AppUpdatePill', { update: newer });
  assert.equal(pill.type, 'button');
  harness.unmount();
  // Where the app cannot be replaced in place at all, only the link is offered.
  const fixed = macDesktop({ installable: false, phase: 'error', error: 'install' });
  const other = uiHarness(await uiBundle('src/ui/AppUpdateNotice.tsx'), {
    window: { comboRunnerDesktop: fixed.bridge },
    localStorage: { getItem: () => null, setItem: () => {} },
  });
  other.render('AppUpdateNotice', { update: failed });
  await nextTurn();
  assert.equal(
    findNode(other.render('AppUpdateNotice', { update: failed }), (n) => n.type === 'button' && text(n) === '重试'),
    undefined,
  );
  other.unmount();
});
