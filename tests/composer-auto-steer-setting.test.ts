import assert from 'node:assert/strict';
import test from 'node:test';
import { findNode, nextTurn, uiBundle, uiHarness } from './helpers/ui-harness.ts';

test('auto-steer is checked by default and the settings switch persists an explicit off choice', async () => {
  const harness = uiHarness(await uiBundle('src/ui/App.tsx'));
  const writes: any[] = [];
  const props: any = {
    category: 'personal',
    state: { app: { version: 'test', platform: 'win32' }, targets: [], runtimes: [], runs: [], settings: {} },
    api: async (path: string, body: any, method: string) => {
      writes.push({ path, body: structuredClone(body), method });
    },
    reload: async () => {},
    notify() {},
  };
  for (const category of ['general', 'conversation', 'routing', 'advanced'])
    assert.equal(
      findNode(
        uiHarness(await uiBundle('src/ui/App.tsx')).render('SettingsPage', { ...props, category }),
        (node) => node.props['aria-label'] === '自动插话',
      ),
      undefined,
      category,
    );
  const checkbox = () =>
    findNode(harness.render('SettingsPage', props), (node) => node.props['aria-label'] === '自动插话')!;
  assert.equal(checkbox().props.checked, true);
  checkbox().props.onChange({ target: { checked: false } });
  await nextTurn();
  assert.equal(checkbox().props.checked, false);
  assert.deepEqual(writes, [{ path: '/api/settings', body: { steerOnSend: false }, method: 'PATCH' }]);
  harness.unmount();
  const reopened = uiHarness(await uiBundle('src/ui/App.tsx'));
  props.state.settings.steerOnSend = false;
  assert.equal(
    findNode(reopened.render('SettingsPage', props), (node) => node.props['aria-label'] === '自动插话')?.props.checked,
    false,
  );
  reopened.unmount();
});

test('send shortcut defaults to Enter in General and persists Ctrl+Enter immediately', async () => {
  const harness = uiHarness(await uiBundle('src/ui/App.tsx'));
  const writes: any[] = [];
  const props: any = {
    category: 'general',
    state: { app: { version: 'test', platform: 'win32' }, targets: [], runtimes: [], runs: [], settings: {} },
    api: async (path: string, body: any, method: string) => {
      writes.push({ path, body: structuredClone(body), method });
    },
    reload: async () => {},
    notify() {},
  };
  const control = () =>
    findNode(
      harness.render('SettingsPage', props),
      (node) =>
        typeof node.type === 'function' &&
        node.type.name === 'SegmentedControl' &&
        node.props.ariaLabel === '发送快捷键',
    )!;
  assert.equal(control().props.value, 'enter');
  assert.deepEqual(
    JSON.parse(JSON.stringify(control().props.options.map((option: any) => [option.value, option.label]))),
    [
      ['enter', 'Enter'],
      ['ctrl-enter', 'Ctrl+Enter'],
    ],
  );
  control().props.onChange('ctrl-enter');
  await nextTurn();
  assert.equal(control().props.value, 'ctrl-enter');
  assert.deepEqual(writes, [{ path: '/api/settings', body: { composerSendKey: 'ctrl-enter' }, method: 'PATCH' }]);
  props.state.app.platform = 'darwin';
  assert.equal(control().props.options.find((option: any) => option.value === 'ctrl-enter')?.label, 'Cmd+Enter');
  harness.unmount();

  // A saved choice is what the control shows in General.
  const reopened = uiHarness(await uiBundle('src/ui/App.tsx'));
  const saved = {
    ...props,
    category: 'general',
    state: { ...props.state, settings: { composerSendKey: 'ctrl-enter' } },
  };
  assert.equal(
    findNode(
      reopened.render('SettingsPage', saved),
      (node) =>
        typeof node.type === 'function' &&
        node.type.name === 'SegmentedControl' &&
        node.props.ariaLabel === '发送快捷键',
    )?.props.value,
    'ctrl-enter',
  );
  reopened.unmount();
  for (const category of ['personal', 'routing', 'permissions', 'advanced'])
    assert.equal(
      findNode(
        uiHarness(await uiBundle('src/ui/App.tsx')).render('SettingsPage', { ...props, category }),
        (node) => node.props.ariaLabel === '发送快捷键',
      ),
      undefined,
      category,
    );
});
