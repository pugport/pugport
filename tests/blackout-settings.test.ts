import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findNode, nextTurn, uiBundle, uiHarness } from './helpers/ui-harness.ts';
import { existsSync, readFileSync } from 'node:fs';

test('the blackout row reads the saved shortcut, keep it after a conflict and toggle from the button', async () => {
  let shortcut = 'Ctrl+Alt+N',
    toggles = 0;
  const writes: string[] = [];
  const harness = uiHarness(await uiBundle('src/ui/AppSettings.tsx'), {
    window: {
      comboRunnerDesktop: {
        pickDirectory: async () => null,
        blackout: async () => {
          toggles++;
        },
        blackoutShortcut: async (value?: string) => {
          if (value !== undefined) writes.push(value);
          const registered = value !== 'Ctrl+Alt+C';
          if (value && registered) shortcut = value;
          return { shortcut, registered };
        },
      },
    },
  });
  const appProps = {
    state: { app: { version: '0.0.34', commit: 'dev' }, runtimes: [] },
    updateCheck: true,
    updatePending: false,
    onUpdateCheck() {},
    api: async () => ({ paths: { dataDir: 'fixture/data', memoryDir: 'fixture/memory' }, tools: {} }),
    notify() {},
  };
  // Blackout moved to Advanced → 云端与系统; the general app section no longer offers it.
  const appTree = harness.render('AppSection', appProps);
  assert.equal(
    findNode(appTree, (node) => node.props.id === 'blackout-shortcut' || node.props.title === '黑屏'),
    undefined,
  );
  assert.equal(
    findNode(appTree, (node) => typeof node.type === 'function' && node.type.name === 'BlackoutSettingsRow'),
    undefined,
  );
  harness.remount();
  const props = { notify() {} };
  let tree = harness.render('BlackoutSettingsRow', props);
  await nextTurn();
  tree = harness.render('BlackoutSettingsRow', props);
  const field = () => findNode(tree, (node) => node.props.id === 'blackout-shortcut')!;
  assert.equal(field().props.value, shortcut);
  field().props.onChange({ target: { value: 'Ctrl+Alt+C' } });
  tree = harness.render('BlackoutSettingsRow', props);
  field().props.onBlur();
  await nextTurn();
  tree = harness.render('BlackoutSettingsRow', props);
  assert.equal(field().props.value, 'Ctrl+Alt+N');
  field().props.onChange({ target: { value: 'Ctrl+Alt+X' } });
  tree = harness.render('BlackoutSettingsRow', props);
  let prevented = false;
  field().props.onKeyDown({
    key: 'Enter',
    preventDefault: () => {
      prevented = true;
    },
  });
  field().props.onBlur();
  await nextTurn();
  tree = harness.render('BlackoutSettingsRow', props);
  assert.equal(prevented, true);
  assert.equal(field().props.value, 'Ctrl+Alt+X');
  assert.deepEqual(writes, ['Ctrl+Alt+C', 'Ctrl+Alt+X']);
  findNode(tree, (node) => node.type === 'button' && node.props.children === '立即黑屏')!.props.onClick();
  await nextTurn();
  assert.equal(toggles, 1);
  harness.unmount();
});

test('blackout lives only in Advanced, inside 云端与系统, and needs the desktop bridge', async () => {
  const props: any = {
    state: { app: { version: 'test', platform: 'win32' }, targets: [], runtimes: [], runs: [], settings: {} },
    api: async () => ({}),
    reload: async () => {},
    notify() {},
  };
  const isBlackout = (node: any) => typeof node.type === 'function' && node.type.name === 'BlackoutSettingsRow';
  const app = uiHarness(await uiBundle('src/ui/App.tsx'));
  for (const category of ['general', 'devices', 'personal', 'routing', 'permissions']) {
    app.remount();
    assert.equal(findNode(app.render('SettingsPage', { ...props, category }), isBlackout), undefined, category);
  }
  app.remount();
  const advanced = app.render('SettingsPage', { ...props, category: 'advanced' });
  const group = findNode(
    advanced,
    (node) =>
      node.type === 'details' &&
      node.props.className === 'settings-advanced-group' &&
      !!findNode(node.props.children, (child) => child.type === 'summary' && child.props.children === '云端与系统'),
  );
  assert.ok(group);
  assert.ok(findNode(group.props.children, isBlackout));
  app.unmount();

  const bare = uiHarness(await uiBundle('src/ui/AppSettings.tsx'));
  assert.equal(bare.render('BlackoutSettingsRow', { notify() {} }), null);
  bare.unmount();
});

test('blackout and shell have no monitor power commands or wiring', () => {
  for (const file of ['blackout.ts', 'shell.ts']) {
    const source = readFileSync(new URL('../src/electron/' + file, import.meta.url), 'utf8');
    assert.doesNotMatch(source, /monitorPower|monitor-power|monitorOff|monitorOn|scheduleOff|SC_MONITORPOWER|0xf170/);
  }
  assert.equal(existsSync(new URL('../src/electron/monitor-power.ts', import.meta.url)), false);
});
