import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { AppState, RuntimeTarget } from '../src/shared/types.ts';
import { findNode, nextTurn, text, uiBundle, uiHarness } from './helpers/ui-harness.ts';

const bundle = uiBundle('src/ui/Executors.tsx');
const cursor: RuntimeTarget = {
  id: 'cursor-native',
  provider: 'cursor',
  label: 'Cursor',
  command: 'unused',
  environment: 'native',
  enabled: true,
};
const state = {
  app: { platform: 'darwin' },
  targets: [cursor, { ...cursor, id: 'cursor-second', label: 'Cursor 2' }],
  runtimes: [],
  settings: { cursorFallback: true },
} as unknown as AppState;

test('Cursor fallback serializes shared row writes and preserves a committed change when reload fails', async () => {
  const harness = uiHarness(await bundle);
  let finish!: () => void;
  const writes: unknown[] = [],
    notices: Array<{ message: string }> = [];
  const props = {
    state,
    api: async (path: string, body?: unknown, method?: string) => {
      if (path === '/api/accounts') return { accounts: [] };
      writes.push({ path, body: JSON.parse(JSON.stringify(body)), method });
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      return {};
    },
    reload: async () => {
      throw new Error('reload failed');
    },
    refresh: async () => {},
    refreshing: false,
    notify: (notice: { message: string }) => notices.push(notice),
  };
  let tree = harness.render('ExecutorsPage', props);
  const control = (id: string) => findNode(tree, (node) => node.props.target?.id === id)!.props.cursorFallback;
  const pending = control(cursor.id).change(false);
  await control('cursor-second').change(true);
  tree = harness.render('ExecutorsPage', props);
  assert.deepEqual(writes, [{ path: '/api/settings', body: { cursorFallback: false }, method: 'PATCH' }]);
  assert.equal(control(cursor.id).pending, true);
  assert.equal(control('cursor-second').enabled, false);
  finish();
  await pending;
  tree = harness.render('ExecutorsPage', props);
  assert.equal(control(cursor.id).pending, false);
  assert.equal(control(cursor.id).enabled, false);
  assert.equal(control('cursor-second').enabled, false);
  assert.match(notices.at(-1)!.message, /设置已保存，但刷新失败/);
  harness.unmount();
});

test('Cursor fallback rolls back a failed PATCH to the current local value, not stale saved props', async () => {
  const harness = uiHarness(await bundle);
  let failedWrite = false;
  const notices: Array<{ message: string }> = [];
  const props = {
    state,
    api: async (path: string) => {
      if (path === '/api/accounts') return { accounts: [] };
      if (failedWrite) throw new Error('save failed');
      return {};
    },
    reload: async () => {
      throw new Error('reload failed');
    },
    refresh: async () => {},
    refreshing: false,
    notify: (notice: { message: string }) => notices.push(notice),
  };
  let tree = harness.render('ExecutorsPage', props);
  const control = () => findNode(tree, (node) => node.props.target?.id === cursor.id)!.props.cursorFallback;
  await control().change(false);
  tree = harness.render('ExecutorsPage', props);
  assert.equal(control().enabled, false);
  failedWrite = true;
  await control().change(true);
  tree = harness.render('ExecutorsPage', props);
  assert.equal(control().enabled, false);
  assert.equal(control().pending, false);
  assert.match(notices.at(-1)!.message, /save failed/);
  assert.doesNotMatch(notices.at(-1)!.message, /设置已保存/);
  harness.unmount();
});

test('a late Cursor fallback response does not notify after the page unmounts', async () => {
  const harness = uiHarness(await bundle);
  let finish!: () => void;
  const notices: unknown[] = [];
  const props = {
    state,
    api: async (path: string) => {
      if (path === '/api/accounts') return { accounts: [] };
      await new Promise<void>((resolve) => {
        finish = resolve;
      });
      return {};
    },
    reload: async () => {},
    refresh: async () => {},
    refreshing: false,
    notify: (notice: unknown) => notices.push(notice),
  };
  const tree = harness.render('ExecutorsPage', props);
  const control = findNode(tree, (node) => node.props.target?.id === cursor.id)!.props.cursorFallback;
  const pending = control.change(false);
  harness.unmount();
  finish();
  await pending;
  assert.deepEqual(notices, []);
});

for (const ambiguous of [false, true]) {
  test(`native account creation ${ambiguous ? 'rejects ambiguous new IDs' : 'logs in the new ID despite duplicate names'}`, async () => {
    // Expose only this private component in the isolated test bundle; the production exports stay unchanged.
    const harness = uiHarness(`${await bundle}\nmodule.exports.AddDialog = AddDialog;`);
    const old = { runtimeId: 'old-codex', provider: 'codex', label: 'Work', managed: true };
    const created = { ...old, runtimeId: 'new-codex' };
    const returned = [
      old,
      { ...created, provider: 'grok', runtimeId: 'new-grok' },
      created,
      ...(ambiguous ? [{ ...created, runtimeId: 'another-codex' }] : []),
    ];
    const calls: string[] = [],
      notices: Array<{ message: string }> = [];
    let closed = false;
    const props = {
      state: { ...state, targets: [{ ...cursor, id: old.runtimeId, provider: 'codex' }] },
      accounts: { providers: [{ id: 'codex', supported: true }], accounts: [old] },
      api: async (path: string) => {
        calls.push(path);
        return { accounts: returned };
      },
      reload: async () => {},
      notify: (notice: { message: string }) => notices.push(notice),
      onClose() {
        closed = true;
      },
    };
    let tree = harness.render('AddDialog', props);
    findNode(tree, (node) => node.props.role === 'tab' && node.props.children === '订阅账号')!.props.onClick();
    tree = harness.render('AddDialog', props);
    findNode(tree, (node) => node.type === 'input' && node.props.maxLength === 60)!.props.onChange({
      target: { value: 'Work' },
    });
    tree = harness.render('AddDialog', props);
    findNode(tree, (node) => node.type === 'button' && node.props.className === 'button primary')!.props.onClick();
    await nextTurn();
    assert.equal(calls[0], '/api/accounts');
    assert.equal(calls.includes('/api/accounts/old-codex/login'), false);
    assert.equal(calls.includes('/api/accounts/new-grok/login'), false);
    if (ambiguous) {
      assert.equal(calls.length, 1);
      assert.equal(closed, false);
      assert.match(notices.at(-1)!.message, /无法唯一确认新账号/);
    } else {
      assert.deepEqual(calls, ['/api/accounts', '/api/accounts/new-codex/login']);
      assert.equal(closed, true);
    }
    harness.unmount();
  });
}
