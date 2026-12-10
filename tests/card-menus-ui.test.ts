import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { DeviceView, DevicesView } from '../src/shared/devices.ts';
import type { RemoteServersView } from '../src/shared/remote-servers.ts';
import { removeTreeOptions } from './helpers/temp-dir.ts';
import { findNode, nextTurn, text, uiBundle, uiHarness, type UiNode } from './helpers/ui-harness.ts';

// In-memory rendering with synthetic devices, servers and fake APIs only; nothing is sent over the network.
const now = Date.parse('2026-11-20T12:00:00Z');
const online: DeviceView = {
  id: '0f8fad5b-d9cb-469f-a165-70867728950e',
  name: 'Fixture desk',
  address: '100.64.0.10',
  pairedAt: '2026-10-11T08:00:00Z',
  online: true,
  checkedAt: '2026-11-20T11:59:00Z',
  platform: 'linux',
  executors: [],
};
const offline: DeviceView = {
  ...online,
  id: '7c9e6679-7425-40de-944b-e07fc1f90ae7',
  name: 'Fixture laptop',
  online: false,
};
const node: DeviceView = {
  ...online,
  id: 'node-box',
  name: 'Fixture node',
  tunnel: { ssh: 'fixture-box', remotePort: 4318 },
};
const plain = (value: unknown) => JSON.parse(JSON.stringify(value));

let dir: string;
let code: string;
before(async () => {
  // One bundle, so the confirmation queue the cards ask through is the one this test answers.
  dir = mkdtempSync(join(tmpdir(), 'card-menus-'));
  const src = (file: string) => JSON.stringify(resolve('src/ui', file));
  const entry = join(dir, 'fixture.ts');
  writeFileSync(
    entry,
    [
      `export { DeviceUsage, DeviceUsageCards, DeviceQuotaCard } from ${src('DeviceUsage.tsx')};`,
      `export { RemoteServers, RemoteServerCards, RemoteServerCard, RemoteServerDialog } from ${src('RemoteServers.tsx')};`,
      `export { CardMenu } from ${src('controls/CardMenu.tsx')};`,
      `export { EvenCards } from ${src('QuotaZoom.tsx')};`,
      `export { confirmationStore } from ${src('confirm-dialog.ts')};`,
    ].join('\n'),
  );
  code = await uiBundle(entry);
});
after(() => rmSync(dir, removeTreeOptions));

const windowWith = (desktop?: Record<string, unknown>) => ({
  addEventListener() {},
  removeEventListener() {},
  matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  innerWidth: 1280,
  innerHeight: 800,
  ...(desktop ? { comboRunnerDesktop: { pickDirectory: async () => null, ...desktop } } : {}),
});
const named = (name: string) => (item: UiNode) => typeof item.type === 'function' && item.type.name === name;
const menuOf = (tree: unknown) => findNode(tree, named('CardMenu'));
const ids = (menu: UiNode | undefined): string[] =>
  plain((menu?.props.items ?? []).map((item: any) => (item === 'separator' ? '|' : item.id)));
const item = (menu: UiNode | undefined, id: string) => menu!.props.items.find((entry: any) => entry?.id === id);
const event = (target?: unknown) => {
  const value = {
    target,
    stopped: false,
    prevented: false,
    stopPropagation() {
      value.stopped = true;
    },
    preventDefault() {
      value.prevented = true;
    },
  };
  return value;
};
/** Renders a function element from a shallow tree in its own harness, so hooks never share slots. */
const expand = (element: UiNode, globals: Record<string, unknown> = {}) => {
  const h = uiHarness(code, globals);
  return { h, tree: h.render(element.type.name, element.props) };
};

test('device card ⋯ menu appears only with actions, in the grid and the zoom, and says why sending is off', () => {
  const globals = { window: windowWith({ pickFiles: async () => [] }) };
  const card = (props: Record<string, unknown>) => uiHarness(code, globals).render('DeviceQuotaCard', props);
  const actions = { onSendFiles() {}, onRemove() {}, onDisconnect() {} };
  for (const compact of [true, false]) {
    // Without callbacks there is nothing to offer, so the menu renders nothing.
    const bare = menuOf(card({ device: online, now, compact }))!;
    assert.deepEqual(plain(bare.props.items), []);
    assert.equal(uiHarness(code, globals).render('CardMenu', bare.props), null);

    const menu = menuOf(card({ device: online, now, compact, ...actions }))!;
    assert.equal(menu.props.label, '更多操作：Fixture desk');
    // 断开 belongs to server nodes only.
    assert.deepEqual(ids(menu), ['send-files', '|', 'remove']);
    assert.equal(item(menu, 'send-files').label, '发送文件…');
    assert.equal(item(menu, 'send-files').disabled, false);
    assert.equal(item(menu, 'remove').label, '移除设备…');
    assert.equal(item(menu, 'remove').danger, true);
    assert.ok(uiHarness(code, globals).render('CardMenu', menu.props));

    const away = menuOf(card({ device: offline, now, compact, ...actions }))!;
    assert.equal(item(away, 'send-files').disabled, true);
    assert.equal(item(away, 'send-files').title, '设备不在线，无法发送文件。');
    assert.equal(item(away, 'remove').disabled, false);

    const tunnel = menuOf(card({ device: node, now, compact, ...actions }))!;
    assert.deepEqual(ids(tunnel), ['send-files', 'disconnect', '|', 'remove']);
    assert.equal(item(tunnel, 'disconnect').label, '断开');

    const busy = menuOf(card({ device: node, now, compact, ...actions, busy: true }))!;
    assert.ok(
      busy.props.items
        .filter((entry: any) => entry !== '|' && entry !== 'separator')
        .every((entry: any) => entry.disabled),
    );
  }
  // Outside the desktop app there is no native picker to send with.
  const web = uiHarness(code).render('DeviceQuotaCard', { device: online, now, compact: true, ...actions });
  assert.equal(item(menuOf(web), 'send-files').disabled, true);
  assert.equal(item(menuOf(web), 'send-files').title, '请在桌面应用中选择要发送的文件。');
});

/** Renders DeviceUsage with a fake API and returns helpers to reach its cards and the shared confirmation queue. */
async function deviceUsage(options: {
  devices: DeviceView[];
  picked?: string[];
  failFiles?: boolean;
  servers?: RemoteServersView;
}) {
  const calls: Array<{ path: string; body?: any; method?: string }> = [];
  const notices: any[] = [];
  let devices = options.devices;
  const h = uiHarness(code, {
    Error,
    window: windowWith({ pickFiles: async () => options.picked ?? [] }),
  });
  const props = {
    now,
    notify: (notice: unknown) => notices.push(notice),
    api: async (path: string, body?: any, method?: string) => {
      calls.push({ path, body: body === undefined ? undefined : structuredClone(body), method });
      if (path.endsWith('/files')) {
        if (options.failFiles) throw new Error('Synthetic transfer failed');
        return { files: [{ path: '/home/test/Downloads/PugPort/notes.txt' }] };
      }
      if (path === '/api/remote-servers') return options.servers;
      if (path === '/api/remote-servers/disconnect') {
        devices = devices.filter((device) => !device.tunnel);
        return { devices, slackHost: null };
      }
      if (method === 'DELETE') {
        devices = devices.filter((device) => !path.endsWith(encodeURIComponent(device.id)));
        return { devices, slackHost: null } satisfies DevicesView;
      }
      return { devices, slackHost: null } satisfies DevicesView;
    },
  };
  const render = () => h.render('DeviceUsage', props);
  render();
  await nextTurn();
  await nextTurn();
  calls.length = 0;
  const cards = () => findNode(render(), named('DeviceUsageCards'))!;
  return { h, render, cards, calls, notices, store: h.exports.confirmationStore };
}

test('the grid and the zoom pass the same actions; sending uses the native picker and only what was picked', async () => {
  const usage = await deviceUsage({ devices: [online, offline], picked: ['C:/synthetic/notes.txt'] });
  const cards = usage.cards();
  for (const key of ['onSendFiles', 'onRemove', 'onDisconnect']) assert.equal(typeof cards.props[key], 'function');
  // The grid hands its actions to each compact card.
  const grid = findNode(cards.type(cards.props), named('EvenCards'))!;
  for (const child of grid.props.children) {
    assert.equal(child.props.compact, true);
    assert.equal(child.props.onSendFiles, cards.props.onSendFiles);
    assert.equal(child.props.onRemove, cards.props.onRemove);
  }
  cards.props.onOpen(online.id, { width: 1, height: 1 });
  const zoomed = usage.render();
  const zoom = findNode(zoomed, named('QuotaZoom'))!;
  const latest = findNode(zoomed, named('DeviceUsageCards'))!;
  assert.equal(zoom.props.children.props.compact, undefined);
  assert.equal(zoom.props.children.props.device.id, online.id);
  assert.equal(zoom.props.children.props.onRemove, latest.props.onRemove);
  assert.equal(zoom.props.children.props.onSendFiles, latest.props.onSendFiles);
  assert.equal(zoom.props.children.props.onDisconnect, latest.props.onDisconnect);

  cards.props.onSendFiles(online);
  await nextTurn();
  await nextTurn();
  assert.deepEqual(plain(usage.calls), [
    { path: `/api/devices/${online.id}/files`, body: { paths: ['C:/synthetic/notes.txt'] } },
  ]);
  assert.deepEqual(plain(usage.notices), [
    {
      tone: 'success',
      message: '已保存到「{0}」：{1}',
      names: ['Fixture desk', '/home/test/Downloads/PugPort/notes.txt'],
    },
  ]);
  usage.h.unmount();

  // Cancelling the picker sends nothing; a failed transfer is reported.
  const cancelled = await deviceUsage({ devices: [online], picked: [] });
  cancelled.cards().props.onSendFiles(online);
  await nextTurn();
  await nextTurn();
  assert.deepEqual(plain(cancelled.calls), []);
  assert.deepEqual(plain(cancelled.notices), []);
  cancelled.h.unmount();
  const failed = await deviceUsage({ devices: [online], picked: ['C:/synthetic/a.txt'], failFiles: true });
  failed.cards().props.onSendFiles(online);
  await nextTurn();
  await nextTurn();
  assert.deepEqual(plain(failed.notices), [{ tone: 'error', message: 'Synthetic transfer failed' }]);
  failed.h.unmount();
});

test('移除设备… asks with the Devices confirmation; cancel does nothing, confirm deletes, reloads and closes the zoom', async () => {
  const usage = await deviceUsage({ devices: [online, offline] });
  usage.cards().props.onOpen(offline.id, { width: 1, height: 1 });
  assert.ok(findNode(usage.render(), named('QuotaZoom')));

  usage.cards().props.onRemove(offline);
  await nextTurn();
  let question = usage.store.snapshot();
  assert.deepEqual(plain(question.options), {
    title: '移除设备「{0}」？',
    names: ['Fixture laptop'],
    summary: '它会忘掉这台电脑，再用时需要重新配对。',
    action: '移除设备',
    tone: 'danger',
  });
  usage.store.resolve(question.id, false);
  await nextTurn();
  await nextTurn();
  assert.deepEqual(plain(usage.calls), []);
  assert.deepEqual(plain(usage.notices), []);
  assert.ok(findNode(usage.render(), named('QuotaZoom')));

  usage.cards().props.onRemove(offline);
  await nextTurn();
  question = usage.store.snapshot();
  usage.store.resolve(question.id, true);
  for (let turn = 0; turn < 4; turn++) await nextTurn();
  assert.deepEqual(
    usage.calls.map((call) => `${call.method} ${call.path}`),
    [`DELETE /api/devices/${offline.id}`, 'GET /api/devices?refresh=1'],
  );
  assert.deepEqual(plain(usage.notices), [{ tone: 'success', message: '已移除「{0}」。', names: ['Fixture laptop'] }]);
  assert.equal(findNode(usage.render(), named('QuotaZoom')), undefined);
  assert.deepEqual(
    usage.cards().props.devices.map((device: DeviceView) => device.id),
    [online.id],
  );
  usage.h.unmount();
});

test('断开 on a server node confirms, disconnects its listed entry without purging and reloads', async () => {
  const usage = await deviceUsage({
    devices: [online, node],
    servers: { servers: [{ name: 'Listed box', ssh: 'fixture-box' }], file: 'synthetic.json' },
  });
  const revision = () => findNode(usage.render(), named('RemoteServers'))!.props.refreshRevision;
  const before = revision();
  usage.cards().props.onDisconnect(node);
  await nextTurn();
  const question = usage.store.snapshot();
  assert.equal(question.options.title, '断开服务器？');
  assert.equal(question.options.action, '断开');
  usage.store.resolve(question.id, false);
  await nextTurn();
  assert.deepEqual(plain(usage.calls), []);

  usage.cards().props.onDisconnect(node);
  await nextTurn();
  usage.store.resolve(usage.store.snapshot().id, true);
  for (let turn = 0; turn < 5; turn++) await nextTurn();
  assert.deepEqual(plain(usage.calls), [
    { path: '/api/remote-servers', method: 'GET' },
    { path: '/api/remote-servers/disconnect', body: { name: 'Listed box', purge: false }, method: 'POST' },
    { path: '/api/devices?refresh=1', method: 'GET' },
  ]);
  // The server list below refreshes too.
  assert.equal(revision(), before + 1);
  usage.h.unmount();
});

test('the ⋯ trigger and its items stop the click before the card grid can open the card', () => {
  const selected: string[] = [];
  const opened: string[] = [];
  const h = uiHarness(code);
  const props = {
    label: '更多操作：Fixture desk',
    items: [
      { id: 'send-files', label: '发送文件…', onSelect: () => selected.push('send-files') },
      'separator',
      { id: 'remove', label: '移除设备…', danger: true, onSelect: () => selected.push('remove') },
    ],
  };
  const grid = uiHarness(code).render('EvenCards', { onOpen: (id: string) => opened.push(id), children: [] });
  // A click outside any control in a card opens it; the fixture card proves the grid would react.
  const card = { dataset: { runtimeId: online.id }, focus() {}, getBoundingClientRect: () => ({}) };
  const target = (control: boolean) => ({
    closest: (selector: string) => (selector.includes('button') ? (control ? {} : null) : card),
  });
  /** React bubbling from the clicked element up through the menu root to the grid, stopped like the DOM would be. */
  const bubble = (handlers: Array<((event: any) => void) | undefined>, control: boolean) => {
    const click = event(target(control));
    for (const handler of [...handlers, grid.props.onClick]) {
      handler?.(click);
      if (click.stopped) break;
    }
    return click;
  };
  assert.equal(bubble([], false).stopped, false);
  assert.deepEqual(opened, [online.id]);
  opened.length = 0;

  let tree = h.render('CardMenu', props);
  const root = tree as UiNode;
  const trigger = () => findNode(h.render('CardMenu', props), (entry) => entry.props['aria-haspopup'] === 'menu')!;
  assert.equal(trigger().props['aria-label'], '更多操作：Fixture desk');
  assert.equal(trigger().props['aria-expanded'], false);
  // Even a press that is not a control (the icon inside the trigger) stops at the menu root.
  for (const name of ['onClick', 'onMouseDown', 'onPointerDown']) {
    const pressed = bubble([root.props[name]], false);
    assert.equal(pressed.stopped, true, name);
  }
  bubble([trigger().props.onClick, root.props.onClick], false);
  tree = h.render('CardMenu', props);
  assert.equal(trigger().props['aria-expanded'], true);
  const menu = findNode(tree, (entry) => entry.props.role === 'menu')!;
  assert.equal(menu.props['aria-label'], '更多操作：Fixture desk');
  assert.equal(findNode(tree, (entry) => entry.props.role === 'separator')?.type, 'hr');
  const remove = findNode(tree, (entry) => entry.props['data-id'] === 'remove')!;
  assert.equal(remove.props.className, 'danger');
  assert.equal(text(remove), '移除设备…');
  const click = bubble([remove.props.onClick, menu.props.onClick, (tree as UiNode).props.onClick], false);
  assert.equal(click.stopped, true);
  assert.deepEqual(selected, ['remove']);
  // Choosing an item closes the menu.
  assert.equal(trigger().props['aria-expanded'], false);
  assert.deepEqual(opened, []);
  h.unmount();
});

test('a disabled item explains itself and cannot be chosen', () => {
  const selected: string[] = [];
  const h = uiHarness(code);
  const props = {
    label: '更多操作',
    items: [
      {
        id: 'send-files',
        label: '发送文件…',
        disabled: true,
        title: '设备不在线，无法发送文件。',
        onSelect: () => selected.push('send-files'),
      },
    ],
  };
  findNode(h.render('CardMenu', props), (entry) => entry.props['aria-haspopup'] === 'menu')!.props.onClick();
  const button = findNode(h.render('CardMenu', props), (entry) => entry.props['data-id'] === 'send-files')!;
  assert.equal(button.props.disabled, true);
  assert.equal(button.props.title, '设备不在线，无法发送文件。');
  button.props.onClick();
  button.props.onKeyDown({ key: 'Enter', preventDefault() {} });
  assert.deepEqual(selected, []);
  h.unmount();
});

const listed = { name: 'Fixture VPS', ssh: 'fixture-box', provider: 'Example', region: 'eu', note: 'old note' };
const gcpServer = {
  name: 'test-vm',
  ssh: 'test-vm-ssh',
  gcp: { project: 'example-project-123', zone: 'us-east1-b', instance: 'test-vm' },
};
const instaboxMachine = {
  source: 'instabox' as const,
  machineId: 'ibx-1',
  name: 'Instabox one',
  ssh: 'ibx-ssh',
  state: 'running',
  checkedAt: '2026-11-20T11:58:00Z',
};

test('manual SSH and GCP cards offer 编辑…, 断开 only once enrolled, and 移除服务器…', () => {
  const globals = { window: windowWith({ pickFiles: async () => [] }) };
  const edited: string[] = [];
  const removed: any[] = [];
  const disconnected: string[] = [];
  const handlers = {
    api: async () => ({}),
    notify() {},
    now,
    onEdit: (server: any) => edited.push(server.name),
    onRemoveServer: (server: any, device: any) => removed.push([server.name, device?.id]),
    onDisconnect: (server: any) => disconnected.push(server.ssh),
  };
  for (const server of [listed, gcpServer]) {
    const enrolledDevice = { ...node, tunnel: { ssh: server.ssh, remotePort: 4318 } };
    const fresh = menuOf(uiHarness(code, globals).render('RemoteServerCard', { ...handlers, server }))!;
    assert.equal(fresh.props.label, `更多操作：${server.name}`);
    assert.deepEqual(ids(fresh), ['edit', '|', 'remove']);
    assert.equal(item(fresh, 'edit').label, '编辑…');
    assert.equal(item(fresh, 'remove').label, '移除服务器…');
    assert.equal(item(fresh, 'remove').danger, true);

    const enrolled = menuOf(
      uiHarness(code, globals).render('RemoteServerCard', { ...handlers, server, device: enrolledDevice }),
    )!;
    assert.deepEqual(ids(enrolled), ['edit', 'disconnect', '|', 'remove']);
    item(enrolled, 'edit').onSelect();
    item(enrolled, 'disconnect').onSelect();
    item(enrolled, 'remove').onSelect();
    assert.equal(edited.at(-1), server.name);
    assert.equal(disconnected.at(-1), server.ssh);
    assert.deepEqual(removed.at(-1), [server.name, enrolledDevice.id]);

    const leaving = menuOf(
      uiHarness(code, globals).render('RemoteServerCard', {
        ...handlers,
        server,
        device: enrolledDevice,
        disconnecting: true,
      }),
    )!;
    assert.equal(item(leaving, 'disconnect').disabled, true);
    assert.equal(item(leaving, 'remove').disabled, true);
  }
  // Without the list actions a card has no menu.
  assert.deepEqual(
    ids(
      menuOf(
        uiHarness(code, globals).render('RemoteServerCard', { api: handlers.api, notify() {}, now, server: listed }),
      ),
    ),
    [],
  );
});

test('instabox cards show ⋯ only when enrolled, never 编辑… or 移除服务器…; Lima cards have no menu', () => {
  const globals = { window: windowWith({ pickFiles: async () => [] }) };
  const view: RemoteServersView = {
    servers: [listed],
    file: 'synthetic.json',
    instabox: { machines: [instaboxMachine], checkedAt: instaboxMachine.checkedAt },
    lima: { machines: [{ name: 'default', status: 'Running', cpus: 4 }], checkedAt: instaboxMachine.checkedAt },
  } as RemoteServersView;
  const enrolledNode = { ...node, id: 'ibx-node', tunnel: { ssh: 'ibx-ssh', remotePort: 4318 } };
  const machineDisconnects: string[] = [];
  const cards = uiHarness(code, globals).render('RemoteServerCards', {
    api: async () => ({}),
    notify() {},
    view,
    now,
    devices: [enrolledNode],
    onOpen() {},
    onEdit() {},
    onRemoveServer() {},
    onAdd() {},
    onMachineDisconnect: (machine: any) => machineDisconnects.push(machine.machineId),
  });
  assert.ok(findNode(cards, (entry) => entry.type === 'button' && text(entry).includes('添加服务器')));
  const children = findNode(cards, named('EvenCards'))!.props.children;
  const [manual, box, lima] = children;
  assert.equal(typeof manual.props.onEdit, 'function');
  assert.equal(typeof manual.props.onRemoveServer, 'function');
  assert.equal(box.props.machine.machineId, 'ibx-1');
  assert.equal(box.props.onEdit, undefined);
  assert.equal(box.props.onRemoveServer, undefined);

  const enrolledMenu = menuOf(expand(box, globals).tree)!;
  assert.deepEqual(ids(enrolledMenu), ['send-files', 'disconnect']);
  assert.equal(item(enrolledMenu, 'send-files').disabled, false);
  item(enrolledMenu, 'disconnect').onSelect();
  assert.deepEqual(machineDisconnects, ['ibx-1']);
  const paused = menuOf(
    expand({ ...box, props: { ...box.props, machine: { ...instaboxMachine, state: 'paused' } } }, globals).tree,
  )!;
  assert.equal(item(paused, 'send-files').disabled, true);
  assert.equal(item(paused, 'send-files').title, '设备不在线，无法发送文件。');

  const notEnrolled = menuOf(expand({ ...box, props: { ...box.props, device: undefined } }, globals).tree)!;
  assert.deepEqual(plain(notEnrolled.props.items), []);
  assert.equal(uiHarness(code, globals).render('CardMenu', notEnrolled.props), null);

  assert.equal(lima.type.name, 'LimaCard');
  const limaTree = lima.type(lima.props);
  assert.equal(menuOf(limaTree), undefined);
  assert.equal(
    findNode(limaTree, (entry) => entry.props?.['aria-haspopup'] === 'menu'),
    undefined,
  );
});

/** RemoteServers with a scripted API; failures are keyed by "METHOD path". */
async function remoteServers(
  options: {
    devices?: DeviceView[];
    enrollments?: any[];
    fail?: Record<string, string | { message: string; errorAt?: string }>;
    unpairResult?: DevicesView & { note?: string };
    disconnectResult?: DevicesView & { note?: string };
  } = {},
) {
  const calls: Array<{ path: string; body?: any; method?: string }> = [];
  const notices: any[] = [];
  let reloads = 0;
  let view: RemoteServersView = { servers: [listed, gcpServer], file: 'synthetic.json' };
  const h = uiHarness(code, { Error, window: windowWith({ pickFiles: async () => [] }) });
  const props = {
    now,
    devices: options.devices ?? [],
    onOpen() {},
    notify: (notice: unknown) => notices.push(notice),
    reload: async () => {
      reloads++;
    },
    api: async (path: string, body?: any, method?: string) => {
      if (path === '/api/remote-servers/enrollments') return { enrollments: options.enrollments ?? [] };
      if (method !== 'GET') calls.push({ path, body: body === undefined ? undefined : structuredClone(body), method });
      const failure = options.fail?.[`${method} ${path}`];
      if (failure) {
        if (typeof failure === 'string') throw new Error(failure);
        throw Object.assign(new Error(failure.message), failure.errorAt ? { errorAt: failure.errorAt } : {});
      }
      if (method === 'DELETE' && path.startsWith('/api/devices/')) {
        return options.unpairResult ?? { devices: [], slackHost: null };
      }
      if (method === 'DELETE') {
        const name = decodeURIComponent(path.split('/').pop()!);
        view = { ...view, servers: view.servers.filter((server) => server.name !== name) };
      }
      if (method === 'PATCH') {
        const name = decodeURIComponent(path.split('/').pop()!);
        view = {
          ...view,
          servers: view.servers.map((server) => (server.name === name ? { ...server, ...body } : server)),
        };
      }
      if (method === 'POST' && path === '/api/remote-servers/entries')
        view = { ...view, servers: [...view.servers, body] };
      if (path === '/api/remote-servers/disconnect')
        return options.disconnectResult ?? { devices: [], slackHost: null };
      return view;
    },
  };
  const render = () => h.render('RemoteServers', props);
  render();
  await nextTurn();
  await nextTurn();
  const cards = () => findNode(render(), named('RemoteServerCards'))!;
  const confirm = () => findNode(render(), named('ConfirmDialog'));
  const dialog = () => findNode(render(), named('RemoteServerDialog'));
  const settle = async () => {
    for (let turn = 0; turn < 6; turn++) await nextTurn();
  };
  return { h, calls, notices, cards, confirm, dialog, settle, reloads: () => reloads, view: () => view };
}

test('removing a listed server that is not enrolled only takes it off the list', async () => {
  const servers = await remoteServers();
  servers.cards().props.onRemoveServer(listed, undefined);
  const question = servers.confirm()!;
  assert.deepEqual(plain(question.props.options), {
    title: '移除服务器「{0}」？',
    names: ['Fixture VPS'],
    summary: '只从列表移除，不动服务器上的任何东西。',
    action: '移除服务器',
    tone: 'danger',
  });
  question.props.onAnswer(false);
  await servers.settle();
  assert.equal(servers.confirm(), undefined);
  assert.deepEqual(plain(servers.calls), []);

  servers.cards().props.onRemoveServer(listed, undefined);
  servers.confirm()!.props.onAnswer(true);
  await servers.settle();
  assert.deepEqual(plain(servers.calls), [{ path: '/api/remote-servers/entries/Fixture%20VPS', method: 'DELETE' }]);
  assert.deepEqual(plain(servers.notices), [
    { tone: 'success', message: '已从列表移除「{0}」。', names: ['Fixture VPS'] },
  ]);
  assert.deepEqual(
    servers.cards().props.view.servers.map((server: any) => server.name),
    ['test-vm'],
  );
  assert.equal(servers.reloads(), 0);
  servers.h.unmount();
});

test('removing an enrolled non-GCP server uses local unpair (never uninstall), while GCP uses local-only disconnect', async () => {
  const enrolled = { ...node, tunnel: { ssh: listed.ssh, remotePort: 4318 } };
  const servers = await remoteServers({ devices: [enrolled] });
  servers.cards().props.onRemoveServer(listed, enrolled);
  const question = servers.confirm()!;
  assert.equal(question.props.options.summary, '只从列表移除，不会卸载服务器上的 PugPort；会先断开本机与它的配对。');
  question.props.onAnswer(true);
  await servers.settle();
  assert.deepEqual(plain(servers.calls), [
    { path: `/api/devices/${enrolled.id}`, method: 'DELETE' },
    { path: '/api/remote-servers/entries/Fixture%20VPS', method: 'DELETE' },
  ]);
  assert.equal(servers.reloads(), 1);
  assert.deepEqual(plain(servers.notices), [
    { tone: 'success', message: '已从列表移除「{0}」。', names: ['Fixture VPS'] },
  ]);
  assert.equal(servers.cards().props.disconnecting, false);
  servers.h.unmount();

  // GCP watched VMs use /disconnect (forgetWatched is local-only) and surface its returned note.
  const gcpDevice = { ...node, id: 'gcp-node', tunnel: { ssh: gcpServer.ssh, remotePort: 4318 } };
  const gcpFlow = await remoteServers({
    devices: [gcpDevice],
    disconnectResult: { devices: [], slackHost: null, note: '已在这台电脑上断开。' },
  });
  gcpFlow.cards().props.onRemoveServer(gcpServer, gcpDevice);
  gcpFlow.confirm()!.props.onAnswer(true);
  await gcpFlow.settle();
  assert.deepEqual(plain(gcpFlow.calls), [
    { path: '/api/remote-servers/disconnect', body: { name: 'test-vm', purge: false }, method: 'POST' },
    { path: '/api/remote-servers/entries/test-vm', method: 'DELETE' },
  ]);
  assert.deepEqual(plain(gcpFlow.notices), [{ tone: 'info', message: '已在这台电脑上断开。' }]);
  gcpFlow.h.unmount();
});

test('removing an enrolled server aborts on unreleased Slack host and surfaces offline unpair notes', async () => {
  const enrolled = { ...node, tunnel: { ssh: listed.ssh, remotePort: 4318 } };
  // Slack host release refused: device stays in result.devices, so entry deletion must abort.
  const slackBlocked = await remoteServers({
    devices: [enrolled],
    unpairResult: {
      devices: [enrolled],
      slackHost: enrolled.id,
      note: 'The previous Slack host has not confirmed release.',
    },
  });
  slackBlocked.cards().props.onRemoveServer(listed, enrolled);
  slackBlocked.confirm()!.props.onAnswer(true);
  await slackBlocked.settle();
  assert.deepEqual(
    slackBlocked.calls.map((call) => `${call.method} ${call.path}`),
    [`DELETE /api/devices/${enrolled.id}`],
  );
  assert.deepEqual(plain(slackBlocked.notices), [
    { tone: 'error', message: 'The previous Slack host has not confirmed release.' },
  ]);
  assert.deepEqual(
    slackBlocked.cards().props.view.servers.map((server: any) => server.name),
    ['Fixture VPS', 'test-vm'],
  );
  slackBlocked.h.unmount();

  // Offline device removed locally with note: entry deletion proceeds and surfaces the unpair note.
  const offlineUnpair = await remoteServers({
    devices: [enrolled],
    unpairResult: {
      devices: [],
      slackHost: null,
      note: '设备「Fixture node」现在连不上，只在本机移除了。',
    },
  });
  offlineUnpair.cards().props.onRemoveServer(listed, enrolled);
  offlineUnpair.confirm()!.props.onAnswer(true);
  await offlineUnpair.settle();
  assert.deepEqual(
    offlineUnpair.calls.map((call) => `${call.method} ${call.path}`),
    [`DELETE /api/devices/${enrolled.id}`, 'DELETE /api/remote-servers/entries/Fixture%20VPS'],
  );
  assert.deepEqual(plain(offlineUnpair.notices), [
    { tone: 'info', message: '设备「Fixture node」现在连不上，只在本机移除了。' },
  ]);
  offlineUnpair.h.unmount();
});

test('a failed local unpair keeps the entry; a failed delete after unpairing formats with names', async () => {
  const enrolled = { ...node, tunnel: { ssh: listed.ssh, remotePort: 4318 } };
  const blocked = await remoteServers({
    devices: [enrolled],
    fail: { [`DELETE /api/devices/${enrolled.id}`]: 'Synthetic unpair failure' },
  });
  blocked.cards().props.onRemoveServer(listed, enrolled);
  blocked.confirm()!.props.onAnswer(true);
  await blocked.settle();
  assert.deepEqual(
    blocked.calls.map((call) => `${call.method} ${call.path}`),
    [`DELETE /api/devices/${enrolled.id}`],
  );
  assert.deepEqual(plain(blocked.notices), [{ tone: 'error', message: 'Synthetic unpair failure' }]);
  assert.deepEqual(
    blocked.cards().props.view.servers.map((server: any) => server.name),
    ['Fixture VPS', 'test-vm'],
  );
  assert.equal(blocked.cards().props.disconnecting, false);
  blocked.h.unmount();

  const partial = await remoteServers({
    devices: [enrolled],
    fail: { 'DELETE /api/remote-servers/entries/Fixture%20VPS': 'Synthetic list write failure' },
  });
  partial.cards().props.onRemoveServer(listed, enrolled);
  partial.confirm()!.props.onAnswer(true);
  await partial.settle();
  assert.deepEqual(
    partial.calls.map((call) => `${call.method} ${call.path}`),
    [`DELETE /api/devices/${enrolled.id}`, 'DELETE /api/remote-servers/entries/Fixture%20VPS'],
  );
  assert.deepEqual(plain(partial.notices), [
    {
      tone: 'error',
      message: '已在本机断开，但未能从列表移除：{0}',
      names: ['Synthetic list write failure'],
    },
  ]);
  // The node list is refreshed so the card no longer claims to be connected.
  assert.equal(partial.reloads(), 1);
  assert.deepEqual(
    partial.cards().props.view.servers.map((server: any) => server.name),
    ['Fixture VPS', 'test-vm'],
  );
  partial.h.unmount();

  // Without a disconnect, a failed delete is reported as it is.
  const plainFailure = await remoteServers({
    fail: { 'DELETE /api/remote-servers/entries/Fixture%20VPS': 'Synthetic list write failure' },
  });
  plainFailure.cards().props.onRemoveServer(listed, undefined);
  plainFailure.confirm()!.props.onAnswer(true);
  await plainFailure.settle();
  assert.deepEqual(plain(plainFailure.notices), [{ tone: 'error', message: 'Synthetic list write failure' }]);
  plainFailure.h.unmount();
});

/** Drives a RemoteServerDialog element in its own harness. */
function dialogDriver(element: UiNode) {
  const h = uiHarness(code, { Error });
  const render = () => h.render('RemoteServerDialog', element.props);
  const input = (name: string) => findNode(render(), (entry) => entry.type === 'input' && entry.props.name === name)!;
  return {
    h,
    render,
    input,
    type(name: string, value: string) {
      input(name).props.onChange({ currentTarget: { value } });
    },
    async submit() {
      const form = findNode(render(), (entry) => entry.type === 'form')!;
      let prevented = false;
      form.props.onSubmit({
        preventDefault: () => {
          prevented = true;
        },
      });
      for (let turn = 0; turn < 4; turn++) await nextTurn();
      return prevented;
    },
  };
}

test('编辑… patches only changed fields, clears optional ones with null and keeps the form on error', async () => {
  const servers = await remoteServers({ fail: {} });
  servers.cards().props.onEdit(listed);
  const element = servers.dialog()!;
  assert.equal(element.props.initial.name, 'Fixture VPS');
  const form = dialogDriver(element);
  assert.match(text(form.render()), /编辑服务器/);
  assert.equal(form.input('name').props.value, 'Fixture VPS');
  assert.equal(form.input('region').props.value, 'eu');

  // An unchanged form closes without writing.
  let closed = 0;
  const unchanged = dialogDriver({ ...element, props: { ...element.props, onClose: () => closed++ } });
  await unchanged.submit();
  assert.equal(closed, 1);
  assert.deepEqual(plain(servers.calls), []);
  unchanged.h.unmount();

  form.type('region', '   ');
  form.type('spec', ' 4 vCPU ');
  form.type('note', '');
  assert.equal(await form.submit(), true);
  assert.deepEqual(plain(servers.calls), [
    {
      path: '/api/remote-servers/entries/Fixture%20VPS',
      body: { region: null, spec: '4 vCPU', note: null },
      method: 'PATCH',
    },
  ]);
  await servers.settle();
  assert.equal(servers.dialog(), undefined);
  assert.deepEqual(plain(servers.notices), [{ tone: 'success', message: '服务器信息已保存。' }]);
  const saved = servers.cards().props.view.servers.find((server: any) => server.name === 'Fixture VPS');
  assert.equal(saved.spec, '4 vCPU');
  form.h.unmount();
  servers.h.unmount();

  // A rejected write keeps every typed value and shows why.
  const failing = await remoteServers({
    fail: { 'PATCH /api/remote-servers/entries/Fixture%20VPS': 'Synthetic entry conflict' },
  });
  failing.cards().props.onEdit(listed);
  const retry = dialogDriver(failing.dialog()!);
  retry.type('name', 'Renamed VPS');
  retry.type('provider', '');
  await retry.submit();
  assert.deepEqual(plain(failing.calls), [
    {
      path: '/api/remote-servers/entries/Fixture%20VPS',
      body: { name: 'Renamed VPS', provider: null },
      method: 'PATCH',
    },
  ]);
  const after = retry.render();
  assert.equal(findNode(after, (entry) => entry.props.role === 'alert')?.props.children, 'Synthetic entry conflict');
  assert.equal(retry.input('name').props.value, 'Renamed VPS');
  assert.equal(retry.input('provider').props.value, '');
  assert.equal(retry.input('region').props.value, 'eu');
  assert.equal(retry.input('name').props.disabled, false);
  assert.ok(failing.dialog());
  assert.deepEqual(plain(failing.notices), []);
  retry.h.unmount();
  failing.h.unmount();
});

test('添加服务器 posts only filled fields and checks the name and date first', async () => {
  const servers = await remoteServers();
  servers.cards().props.onAdd();
  const form = dialogDriver(servers.dialog()!);
  assert.equal(servers.dialog()!.props.initial, undefined);
  assert.match(text(form.render()), /添加服务器/);
  const submitButton = () => findNode(form.render(), (entry) => entry.props.type === 'submit')!;
  assert.equal(submitButton().props.disabled, true);

  form.type('name', '   ');
  await form.submit();
  assert.equal(findNode(form.render(), (entry) => entry.props.role === 'alert')?.props.children, '请填写名称。');
  form.type('name', '..');
  await form.submit();
  assert.equal(
    findNode(form.render(), (entry) => entry.props.role === 'alert')?.props.children,
    '名称不能是 . 或 ..。',
  );
  form.type('name', ' New box ');
  form.type('ssh', '-oProxyCommand=bad');
  await form.submit();
  assert.match(String(findNode(form.render(), (entry) => entry.props.role === 'alert')?.props.children), /SSH 别名/);
  form.type('ssh', 'new-box');
  form.type('expiresOn', '2026/12/31');
  await form.submit();
  assert.equal(
    findNode(form.render(), (entry) => entry.props.role === 'alert')?.props.children,
    '到期日要写成 YYYY-MM-DD。',
  );
  assert.deepEqual(plain(servers.calls), []);

  form.type('expiresOn', '2026-12-31');
  assert.equal(submitButton().props.disabled, false);
  assert.equal(form.input('ssh').props.maxLength, 63);
  assert.equal(form.input('note').props.maxLength, 300);
  await form.submit();
  assert.deepEqual(plain(servers.calls), [
    {
      path: '/api/remote-servers/entries',
      body: { name: 'New box', ssh: 'new-box', expiresOn: '2026-12-31', enrollmentDisabled: true },
      method: 'POST',
    },
  ]);
  await servers.settle();
  assert.equal(servers.dialog(), undefined);
  assert.deepEqual(plain(servers.notices), [{ tone: 'success', message: '已添加服务器。' }]);
  assert.ok(servers.cards().props.view.servers.some((server: any) => server.name === 'New box'));
  form.h.unmount();
  servers.h.unmount();
});

test('active enrollment disables removal, paired/enrolling servers lock name & ssh, and prototype retry keys are ignored', async () => {
  const globals = { window: windowWith({ pickFiles: async () => [] }) };
  const activeJob = { id: 'job-1', server: listed.name, stage: 'service', status: 'running', log: '' };
  const enrollingCard = menuOf(
    uiHarness(code, globals).render('RemoteServerCard', {
      api: async () => ({}),
      notify() {},
      now,
      server: listed,
      enrollment: activeJob,
      onEdit() {},
      onRemoveServer() {},
    }),
  )!;
  assert.equal(item(enrollingCard, 'remove').disabled, true);
  assert.match(item(enrollingCard, 'remove').title, /正在接入/);

  // Paired or enrolling server locks name and ssh in RemoteServerDialog while allowing metadata edits.
  const enrolled = { ...node, tunnel: { ssh: listed.ssh, remotePort: 4318 } };
  const locked = await remoteServers({ devices: [enrolled] });
  locked.cards().props.onEdit(listed);
  const dialog = locked.dialog()!;
  assert.equal(dialog.props.identityLocked, true);
  const driver = dialogDriver(dialog);
  assert.equal(driver.input('name').props.disabled, true);
  assert.equal(driver.input('ssh').props.disabled, true);
  assert.equal(driver.input('note').props.disabled, false);
  driver.type('name', 'Should Be Ignored');
  driver.type('ssh', 'other-ssh');
  driver.type('note', 'updated note');
  await driver.submit();
  assert.deepEqual(plain(locked.calls), [
    { path: '/api/remote-servers/entries/Fixture%20VPS', body: { note: 'updated note' }, method: 'PATCH' },
  ]);
  driver.h.unmount();
  locked.h.unmount();

  // Adding ssh to an SSH-less entry sets enrollmentDisabled: true to avoid silent auto-enrollment.
  const noSsh = { name: 'Manual Box', provider: 'Cloud' };
  const sshlessCalls: any[] = [];
  const sshless = dialogDriver({
    type: () => null,
    props: {
      initial: noSsh,
      api: async (path: string, body: any, method: string) => {
        sshlessCalls.push({ path, body, method });
        return { servers: [{ ...noSsh, ...body }], file: 'synthetic.json' };
      },
      onSaved() {},
      onClose() {},
    },
  });
  sshless.type('ssh', 'manual-ssh');
  await sshless.submit();
  assert.deepEqual(plain(sshlessCalls), [
    {
      path: '/api/remote-servers/entries/Manual%20Box',
      body: { ssh: 'manual-ssh', enrollmentDisabled: true },
      method: 'PATCH',
    },
  ]);
  sshless.h.unmount();

  // errorAt highlights the rejected field name in the dialog alert.
  const fieldErr = await remoteServers({
    fail: { 'PATCH /api/remote-servers/entries/Fixture%20VPS': { message: '服务器信息无效。', errorAt: 'ssh' } },
  });
  fieldErr.cards().props.onEdit(listed);
  const fieldDriver = dialogDriver(fieldErr.dialog()!);
  fieldDriver.type('ssh', 'other-host');
  await fieldDriver.submit();
  assert.equal(fieldErr.calls.at(-1)?.body?.enrollmentDisabled, true);
  assert.match(
    text(findNode(fieldDriver.render(), (entry) => entry.props.role === 'alert')),
    /SSH 别名：服务器信息无效。/,
  );
  fieldDriver.h.unmount();
  fieldErr.h.unmount();

  // Prototype property names like "constructor" must not read Object.prototype as a retry record.
  const protoCards = uiHarness(code, globals).render('RemoteServerCards', {
    api: async () => ({}),
    notify() {},
    view: { servers: [{ name: 'constructor', ssh: 'ctor-ssh' }], file: 'synthetic.json' },
    now,
    retry: {},
    onOpen() {},
  });
  const protoChild = findNode(protoCards, named('EvenCards'))!.props.children[0];
  assert.equal(protoChild.props.retry, undefined);

  // onMachineDisconnect surfaces returned notes cleanly.
  const machineFlow = await remoteServers({
    disconnectResult: { devices: [], slackHost: null, note: '已断开 instabox。' },
  });
  machineFlow.cards().props.onMachineDisconnect(instaboxMachine);
  await machineFlow.settle();
  assert.deepEqual(plain(machineFlow.notices), [{ tone: 'info', message: '已断开 instabox。' }]);
  machineFlow.h.unmount();
});
