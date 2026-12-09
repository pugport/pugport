import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { AccountSettings, AccountWelcome, AccountSyncPill } from '../src/ui/AccountSettings.tsx';
import type { AccountView } from '../src/shared/account-ui.ts';
import type { AppState } from '../src/shared/types.ts';
import { findNode, nextTurn, text, uiBundle, uiHarness } from './helpers/ui-harness.ts';

const base: AccountView = {
  configured: true,
  auth: { phase: 'signed-out' },
  sync: 'off',
  setup: 'none',
  devices: [],
  missingProviders: [],
};
const signed: AccountView = { ...base, auth: { phase: 'signed-in', email: 'person@example.test' }, setup: 'ready' };
const state = { targets: [], runtimes: [], settings: {}, app: { platform: 'win32' } } as unknown as AppState;
const noop = () => {};
const noCall = async (): Promise<never> => {
  throw Error('Rendering must not perform a request');
};
const render = (view: AccountView) =>
  renderToStaticMarkup(
    createElement(AccountSettings, {
      view,
      action: noCall,
      busy: false,
      state,
      api: noCall,
      reload: noCall,
      notify: noop,
      onOpenAccounts: noop,
    }),
  );

test('Account settings renders auth states and disappears without configuration', () => {
  assert.equal(render({ ...base, configured: false }), '');
  assert.match(render(base), /使用 Google 继续/);
  assert.match(render({ ...base, auth: { phase: 'signing-in' } }), /等待浏览器完成登录/);
  assert.match(
    render({ ...base, auth: { phase: 'signed-out', error: 'SESSION_EXPIRED', memoryOnly: true } }),
    /重新登录/,
  );
  const html = render({
    ...signed,
    deviceName: 'Synthetic laptop',
    lastSyncedAt: '2026-10-29T12:00:00Z',
    devices: [{ id: 'd', name: 'Other laptop', platform: 'linux', cli_providers: ['codex'] }],
  });
  for (const text of ['person@example.test', 'Synthetic laptop', 'Other laptop', '退出登录', '删除云端数据'])
    assert.ok(html.includes(text));
});

test('Waiting and merge surfaces preserve explicit gates and show both sets of counts', () => {
  const waiting = render({ ...signed, setup: 'waiting-upgrade' });
  assert.match(waiting, /<h3>等待另一台电脑<\/h3>/);
  assert.match(waiting, /在上次同步过的电脑上打开 PugPort，它会自动升级/);
  assert.match(waiting, /account-sync-state wait">.*?等待另一台电脑<\/span>/s);
  // The escape hatch stays folded away behind <details>.
  assert.match(
    waiting,
    /<details><summary>那台电脑用不了了？<\/summary><p>删除云端数据并从这台电脑重新开始。本地数据保留。<\/p><button[^>]*>删除云端数据<\/button><\/details>/,
  );
  const upgrading = render({ ...signed, setup: 'upgrading' });
  assert.match(upgrading, /正在升级云端数据…/);
  assert.doesNotMatch(upgrading, /<details>/);
  assert.match(render({ ...signed, error: 'UPGRADE_FAILED' }), /云端数据升级没有完成，会自动重试。/);
  for (const html of [waiting, upgrading]) assert.doesNotMatch(html, /恢复码|recovery/i);
  const merge = render({
    ...signed,
    setup: 'merge',
    merge: {
      local: { chats: 11, folders: 12, projects: 13, memories: 14 },
      cloud: { chats: 21, folders: 22, projects: 23, memories: 24 },
      accountChange: true,
    },
  });
  for (const n of [11, 12, 13, 14, 21, 22, 23, 24]) assert.ok(merge.includes(`<td>${n}</td>`));
  assert.match(merge, /备份本地数据/);
  assert.match(merge, /另一个账号/);
});

test('Welcome dismisses after sign-in or Skip and status stays quiet when idle', () => {
  const welcome = (view: AccountView, dismissed = false) =>
    renderToStaticMarkup(createElement(AccountWelcome, { view, dismissed, onSkip: noop, onOpen: noop }));
  assert.match(welcome(base), /跳过/);
  assert.equal(welcome(base, true), '');
  assert.equal(welcome(signed), '');
  assert.equal(welcome({ ...base, configured: false }), '');
  for (const sync of ['idle', 'off', 'syncing', 'offline', 'error: AUTH_REQUIRED'] as const) {
    const html = renderToStaticMarkup(createElement(AccountSyncPill, { view: { ...signed, sync }, onOpen: noop }));
    assert.equal(!!html, !['idle', 'off'].includes(sync));
  }
});

test('New-machine checklist never offers retired CLI providers', () => {
  const html = render({ ...signed, missingProviders: ['codex', 'grok', 'gemini', 'agy'] });
  assert.match(html, /Codex/);
  assert.match(html, /Grok/);
  assert.doesNotMatch(html, /gemini|Gemini|agy/);
});

test('Account checklist says Sign in and device platforms use friendly names', () => {
  const html = render({
    ...signed,
    missingProviders: ['codex'],
    devices: ['win32', 'darwin', 'linux'].map((platform) => ({
      id: platform,
      name: 'Synthetic',
      platform,
      cli_providers: [],
    })),
  });
  assert.match(html, />登录<\/button>/);
  assert.doesNotMatch(html, />设置<\/button>/);
  for (const name of ['Windows', 'macOS', 'Linux']) assert.ok(html.includes(`>${name}</span>`));
});

test('Account secondary controls use theme surfaces and the settings group spacing', () => {
  const css = readFileSync('src/ui/AccountSettings.css', 'utf8');
  const controls = css.match(/\.account-settings \.button\.secondary[^}]+}/)?.[0] ?? '';
  assert.match(controls, /background: var\(--surface-1\)/);
  assert.match(controls, /color: var\(--text\)/);
  assert.match(css, /\.account-settings > \.settings-group\s*{[^}]*margin-bottom: 0/);
});

test('Sync status says why it stopped, and lists what the cloud is not taking with the chat it belongs to', () => {
  assert.match(render({ ...signed, sync: 'error: TIMEOUT' }), /网络太慢，正在分成更小的批次重试/);
  assert.match(render({ ...signed, sync: 'error: HTTP_503' }), /云端服务暂时不可用，会自动重试/);
  assert.match(render({ ...signed, sync: 'error: SOMETHING_NEW' }), /同步出错（SOMETHING_NEW）/);
  assert.doesNotMatch(render({ ...signed, sync: 'idle' }), /没有同步的内容/);
  const html = render({
    ...signed,
    sync: 'idle',
    held: [
      { code: 'RECORD_TOO_LARGE', kind: 'message', title: 'Synthetic long chat' },
      { code: 'SECRET_LIMIT', kind: 'api-provider' },
    ],
    cloudFull: 7,
  });
  assert.match(html, /没有同步的内容/);
  assert.match(html, /对话「Synthetic long chat」里的一条消息/);
  assert.match(html, /超过 512 KiB，云端放不下/);
  assert.match(html, /一张 API 卡片/);
  assert.match(html, /云端保存的密钥已达上限/);
  assert.match(html, /7 项改动等待上传/);
  const pill = (view: AccountView) => renderToStaticMarkup(createElement(AccountSyncPill, { view, onOpen: noop }));
  assert.match(pill({ ...signed, sync: 'idle', cloudFull: 3 }), /部分内容未同步/);
  assert.match(pill({ ...signed, sync: 'error: TIMEOUT' }), /网络太慢/);
});

test('An expired sign-in shows that sync stopped in the main window; signing out on purpose shows nothing', () => {
  const pill = (auth: AccountView['auth']) =>
    renderToStaticMarkup(createElement(AccountSyncPill, { view: { ...base, auth }, onOpen: noop }));
  assert.match(pill({ phase: 'signed-out', error: 'SESSION_EXPIRED' }), /同步已停：请重新登录/);
  assert.equal(pill({ phase: 'signed-out' }), '');
  assert.equal(pill({ phase: 'signed-out', error: 'AUTH_TIMEOUT' }), '');
});

test('A merge into another account lists what leaves this computer and offers to keep it', () => {
  const merge = (leaving?: { apiCards: number; servers: number; nodes: number }) =>
    render({
      ...signed,
      setup: 'merge',
      merge: {
        local: { chats: 1, folders: 0, projects: 0, memories: 0 },
        cloud: { chats: 0, folders: 0, projects: 0, memories: 0 },
        accountChange: true,
        leaving,
      },
    });
  const html = merge({ apiCards: 2, servers: 1, nodes: 0 });
  assert.match(html, /合并后会从这台电脑移除/);
  assert.match(html, /2 张 API 卡片和它们的密钥/);
  assert.match(html, /1 个远程服务器/);
  assert.doesNotMatch(html, /服务器节点/);
  assert.match(html, /<input type="checkbox" data-account-keep-items="true"\/>保留它们，并同步到当前账号/);
  assert.doesNotMatch(merge({ apiCards: 0, servers: 0, nodes: 0 }), /保留它们/);
});

test('Signing out clears this computer only with the tick and a confirmation that lists what goes', async () => {
  const h = uiHarness(await uiBundle('tests/helpers/account-settings-entry.ts'));
  const requests: unknown[] = [];
  let preview: Record<string, unknown> = { unuploaded: 0, files: 2, imported: 1, cloud: { confirmed: true } };
  const props = {
    view: signed,
    action: async (name: string, body?: unknown) => {
      if (name === 'clear-preview') return preview;
      requests.push(JSON.parse(JSON.stringify({ name, body: body ?? {} })));
      return {};
    },
    busy: false,
    state,
    api: noCall,
    reload: noCall,
    notify: noop,
    onOpenAccounts: noop,
  };
  let tree = h.render('AccountSettings', props);
  const tick = () => findNode(tree, (node) => node.type === 'input' && !!node.props['data-account-clear-local'])!;
  const button = () =>
    findNode(tree, (node) => node.type === 'button' && node.props['data-account-action'] === 'sign-out')!;
  const answer = async (yes: boolean) => {
    await nextTurn();
    const question = h.exports.confirmationStore.snapshot();
    h.exports.confirmationStore.resolve(question.id, yes);
    await nextTurn();
    return JSON.parse(JSON.stringify(question.options));
  };
  assert.equal(tick().props.checked, false);
  assert.match(text(tree), /隐私选项，默认关闭/);
  assert.match(
    text(tree),
    /项目、文件夹、项目记忆、个人指令、remote-servers\.json 里的服务器名和没有 Key 的卡片会保留/,
  );
  assert.match(text(tree), /「Slack 由哪台运行」「GitHub 维护由哪台运行」选的是被删除的节点时也会清空/);
  assert.match(text(tree), /退出登录不会撤销服务器上的隧道密钥/);
  button().props.onClick();
  await nextTurn();
  assert.deepEqual(requests.splice(0), [{ name: 'sign-out', body: {} }]);
  tick().props.onChange({ target: { checked: true } });
  tree = h.render('AccountSettings', props);
  assert.equal(text(button()), '退出并清除');
  // Cancelling the confirmation sends nothing. It says what never comes back, with counts.
  button().props.onClick();
  const first = await answer(false);
  assert.equal(first.title, '退出登录并清除本机账号数据？');
  assert.match(first.summary, /附件和生成的图片的文件、导入的历史不同步，删除后找不回/);
  assert.deepEqual(first.points, [
    '这个账号的对话和它们的附件（隐身对话不同步，会保留）',
    '带 Key 的 API 卡片和它们的 Key',
    '已登记的服务器节点：devices.json 里的令牌和访问凭据，以及 server-access 文件夹里的密钥文件（「Slack 由哪台运行」「GitHub 维护由哪台运行」选的是它们时也会清空）',
    '这个账号第一次同步前留下的本机备份',
    '其中 2 个附件和生成的图片会彻底删除',
    '其中 1 条导入的历史会彻底删除',
  ]);
  assert.deepEqual(requests, []);
  button().props.onClick();
  await answer(true);
  assert.deepEqual(requests.splice(0), [{ name: 'sign-out', body: { clearLocalData: true, confirmed: true } }]);
  // With changes the cloud does not have, a second, explicit confirmation names how many are lost.
  preview = { unuploaded: 3, files: 0, imported: 0, cloud: { confirmed: true } };
  button().props.onClick();
  await answer(true);
  const second = await answer(false);
  assert.equal(second.action, '仍然清除，3 条未上传的会丢失');
  assert.deepEqual(requests, []);
  button().props.onClick();
  await answer(true);
  await answer(true);
  assert.deepEqual(requests.splice(0), [
    { name: 'sign-out', body: { clearLocalData: true, confirmed: true, acceptUnuploaded: 3 } },
  ]);
  // When the cloud could not be confirmed online to hold this computer's data, the owner is told what would be lost
  // and chooses: clear anyway, or cancel (which sends nothing).
  preview = {
    unuploaded: 0,
    files: 0,
    imported: 0,
    cloud: { confirmed: false, reason: 'behind', missing: { chats: 2, apiCards: 1 } },
  };
  button().props.onClick();
  await answer(true);
  const cloud = await answer(false);
  assert.equal(cloud.title, '没能确认云端有这台电脑的数据');
  assert.match(cloud.summary, /云端比这台电脑少了下面这些/);
  assert.deepEqual(cloud.points, ['2 个对话', '1 张 API 卡片']);
  assert.equal(cloud.action, '仍然清除');
  assert.deepEqual(requests, []);
  // A cloud started over elsewhere: the way to keep this computer's data does not ask a signed-in owner to sign in.
  preview = { unuploaded: 0, files: 0, imported: 0, cloud: { confirmed: false, reason: 'reset' } };
  button().props.onClick();
  await answer(true);
  const reset = await answer(false);
  assert.match(reset.summary, /先取消，再重新打开 PugPort：它会询问是否把这台电脑的数据合并到现在的云端/);
  assert.doesNotMatch(reset.summary, /先登录/);
  preview = { unuploaded: 0, files: 0, imported: 0, cloud: { confirmed: false, reason: 'offline' } };
  button().props.onClick();
  await answer(true);
  const offline = await answer(true);
  assert.match(offline.summary, /现在连不上云端/);
  assert.deepEqual(requests, [
    { name: 'sign-out', body: { clearLocalData: true, confirmed: true, acceptUnconfirmed: true } },
  ]);
  h.unmount();
  // Only a computer that synced the account offers it.
  assert.doesNotMatch(render({ ...signed, setup: 'merge' }), /同时清除本机账号数据/);
});

test('After clearing, the signed-out page says what left this computer, what stayed and what failed', () => {
  const html = render({
    ...base,
    cleared: { chats: 4, chatsLeft: 1, apiCards: 2, nodes: 1, backups: 1, failed: ['backups'] },
  });
  assert.match(html, /已从这台电脑清除这个账号的 4 个对话、2 张 API 卡片、1 台服务器节点和 1 个同步前的备份/);
  assert.match(html, /还有 1 个对话没有删除/);
  assert.match(html, /这些没能清除：同步前的备份。下次启动时会自动再试/);
  assert.doesNotMatch(render(base), /已从这台电脑清除/);
  const notStarted = render({
    ...base,
    cleared: { chats: 0, chatsLeft: 0, apiCards: 0, nodes: 0, backups: 0, failed: ['sync'] },
  });
  assert.match(notStarted, /清除没有开始/);
  // Changes arrived while signing out: nothing was deleted, so they are not lost.
  const changes = render({
    ...base,
    cleared: { chats: 0, chatsLeft: 0, apiCards: 0, nodes: 0, backups: 0, failed: ['changes'] },
  });
  assert.match(changes, /清除没有开始：退出时又有改动没上传，为了不丢掉它们，什么都没有删除/);
  assert.doesNotMatch(changes, /同步记录/);
  assert.match(notStarted, /什么都没有删除/);
  assert.doesNotMatch(notStarted, /已从这台电脑清除/);
});

test('A clearing that did not finish stays on show in account settings until it does, with retry and keep', async () => {
  const pending = (extra = {}) => ({
    ...base,
    clearPending: {
      attempts: 2,
      failed: ['chats'],
      left: { chats: 3, apiCards: 1, nodes: 0, backups: 0 },
      ...extra,
    },
  });
  const html = render(pending());
  assert.match(html, /清除没有完成/);
  assert.match(html, /试了 2 次还没完成，下次启动时会自动再试/);
  assert.match(html, /还在这台电脑上：3 个对话、1 张 API 卡片/);
  assert.match(html, /上次没能清除：对话/);
  assert.match(html, /再试一次/);
  assert.match(html, /保留剩下的/);
  assert.match(render(pending({ stopped: 'retries', attempts: 5 })), /已经试了 5 次，暂时停止自动重试/);
  // When an account synced here since, what is left may be that account's: no retry is offered.
  const superseded = render(pending({ stopped: 'signed-in' }));
  assert.match(superseded, /之后又同步过账号/);
  assert.doesNotMatch(superseded, /再试一次/);
  // A sign-in waiting for it says why sync has not started.
  assert.match(
    render({ ...signed, setup: 'clearing', clearPending: pending().clearPending }),
    /同步要等清除完成，或你选择保留剩下的项目之后才开始/,
  );
  assert.doesNotMatch(render(base), /清除没有完成/);
  // The buttons ask first, then send the confirmed request.
  const h = uiHarness(await uiBundle('tests/helpers/account-settings-entry.ts'));
  const requests: unknown[] = [];
  const tree = h.render('AccountSettings', {
    view: pending(),
    action: async (name: string, body?: unknown) => {
      requests.push(JSON.parse(JSON.stringify({ name, body: body ?? {} })));
      return {};
    },
    busy: false,
    state,
    api: noCall,
    reload: noCall,
    notify: noop,
    onOpenAccounts: noop,
  });
  const answer = async (yes: boolean) => {
    await nextTurn();
    const question = h.exports.confirmationStore.snapshot();
    h.exports.confirmationStore.resolve(question.id, yes);
    await nextTurn();
    return JSON.parse(JSON.stringify(question.options));
  };
  // The notice's buttons call these (its markup is checked above).
  const notice = findNode(tree, (node) => typeof node.props?.onRetry === 'function')!;
  notice.props.onRetry();
  const retry = await answer(true);
  assert.match(retry.summary, /只删除这次清除开始时记下的项目/);
  notice.props.onKeep();
  await answer(true);
  assert.deepEqual(requests, [
    { name: 'clear-retry', body: { confirmed: true } },
    { name: 'clear-dismiss', body: { confirmed: true } },
  ]);
  h.unmount();
});
