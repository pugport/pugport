import assert from 'node:assert/strict';
import { before, describe, test } from 'node:test';
import { findNode, text, uiBundle, uiHarness, type UiNode } from './helpers/ui-harness.ts';
import { removeTreeOptions } from './helpers/temp-dir.ts';

let code: string;
before(async () => {
  code = await uiBundle('src/ui/controls/index.ts');
});

type Key = { key: string; altKey?: boolean };
function keyEvent({ key, altKey = false }: Key) {
  const event = {
    key,
    altKey,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    prevented: false,
    stopped: false,
    preventDefault() {
      event.prevented = true;
    },
    stopPropagation() {
      event.stopped = true;
    },
  };
  return event;
}
function pointerEvent() {
  const event = {
    prevented: false,
    stopped: false,
    preventDefault() {
      event.prevented = true;
    },
    stopPropagation() {
      event.stopped = true;
    },
  };
  return event;
}
const byRole = (role: string) => (node: UiNode) => node.props?.role === role;
const all = (tree: unknown, check: (node: UiNode) => boolean): UiNode[] => {
  const found: UiNode[] = [];
  const walk = (node: unknown) => {
    if (Array.isArray(node)) node.forEach(walk);
    else if (node && typeof node === 'object') {
      if (check(node as UiNode)) found.push(node as UiNode);
      walk((node as UiNode).props?.children);
    }
  };
  walk(tree);
  return found;
};

/** Renders one control with props that follow its onChange, like a controlled parent would. */
function controlled<P extends Record<string, unknown>>(name: string, props: P, changeKey = 'onChange') {
  const harness = uiHarness(code);
  const changes: unknown[] = [];
  let current: P = props;
  const view = {
    changes,
    tree: undefined as unknown,
    render(next: Partial<P> = {}) {
      current = { ...current, ...next };
      view.tree = harness.render(name, {
        ...current,
        [changeKey]: (value: unknown) => {
          changes.push(value);
          current = { ...current, value };
        },
      });
      return view.tree;
    },
    find: (check: (node: UiNode) => boolean) => findNode(view.tree, check),
    all: (check: (node: UiNode) => boolean) => all(view.tree, check),
  };
  view.render();
  return view;
}

describe('SegmentedControl', () => {
  const options = [
    { value: 'auto', label: '自动', description: '跟随系统' },
    { value: 'light', label: '浅色', disabled: true },
    { value: 'dark', label: '深色' },
  ];

  test('marks one radio checked and makes it the only tab stop', () => {
    const view = controlled('SegmentedControl', { value: 'dark', options, ariaLabel: '主题', busy: true });
    const group = view.find(byRole('radiogroup'))!;
    assert.equal(group.props['aria-label'], '主题');
    assert.equal(group.props['aria-busy'], true);
    const radios = view.all(byRole('radio'));
    assert.deepEqual(
      radios.map((radio) => [radio.props['aria-checked'], radio.props.tabIndex]),
      [
        [false, -1],
        [false, -1],
        [true, 0],
      ],
    );
    assert.equal(radios[1]!.props.disabled, true);
    assert.equal(radios[1]!.props['aria-disabled'], true);
  });

  test('falls back to the first enabled option as tab stop when no value matches or the selected option is disabled', () => {
    const view = controlled('SegmentedControl', {
      value: 'missing',
      options: [{ ...options[1]! }, options[0]!, options[2]!],
    });
    assert.deepEqual(
      view.all(byRole('radio')).map((radio) => radio.props.tabIndex),
      [-1, 0, -1],
    );
    const disabledSelected = controlled('SegmentedControl', {
      value: 'light',
      options,
    });
    assert.deepEqual(
      disabledSelected.all(byRole('radio')).map((radio) => radio.props.tabIndex),
      [0, -1, -1],
    );
  });

  test('arrow keys wrap, skip disabled options and select immediately', () => {
    const view = controlled('SegmentedControl', { value: 'auto', options });
    const press = (index: number, key: string) => {
      const event = keyEvent({ key });
      view.all(byRole('radio'))[index]!.props.onKeyDown(event);
      view.render();
      return event;
    };
    assert.equal(press(0, 'ArrowRight').prevented, true);
    assert.deepEqual(view.changes, ['dark']);
    press(2, 'ArrowRight');
    assert.deepEqual(view.changes, ['dark', 'auto']);
    press(0, 'ArrowLeft');
    assert.deepEqual(view.changes, ['dark', 'auto', 'dark']);
    press(2, 'ArrowUp');
    press(0, 'ArrowDown');
    press(2, 'Home');
    press(0, 'End');
    assert.deepEqual(view.changes, ['dark', 'auto', 'dark', 'auto', 'dark', 'auto', 'dark']);
    assert.equal(view.all(byRole('radio'))[2]!.props['aria-checked'], true);
  });

  test('click and Enter select, a disabled option or the current one does not', () => {
    const view = controlled('SegmentedControl', { value: 'auto', options, showDescription: true });
    assert.equal(text(view.find((node) => node.props?.className === 'segmented-control-hint')), '跟随系统');
    view.all(byRole('radio'))[0]!.props.onClick();
    view.all(byRole('radio'))[1]!.props.onClick();
    assert.deepEqual(view.changes, []);
    view.all(byRole('radio'))[2]!.props.onKeyDown(keyEvent({ key: 'Enter' }));
    assert.deepEqual(view.changes, ['dark']);
  });

  test('a disabled group ignores keys', () => {
    const view = controlled('SegmentedControl', { value: 'auto', options, disabled: true });
    view.all(byRole('radio'))[0]!.props.onKeyDown(keyEvent({ key: 'ArrowRight' }));
    assert.deepEqual(view.changes, []);
  });
});

describe('Select', () => {
  const options = [
    { value: 'a', label: 'Alpha' },
    { value: 'b', label: 'Bravo', disabled: true },
    { value: 'c', label: 'Charlie', translate: 'no' as const },
    { value: 'd', label: 'Delta' },
  ];
  const trigger = (view: ReturnType<typeof controlled>) => view.find(byRole('combobox'))!;
  const press = (view: ReturnType<typeof controlled>, key: string, altKey = false) => {
    const event = keyEvent({ key, altKey });
    trigger(view).props.onKeyDown(event);
    view.render();
    return event;
  };
  const active = (view: ReturnType<typeof controlled>) => trigger(view).props['aria-activedescendant'];

  test('the closed trigger is a select-only combobox showing the current label', () => {
    const view = controlled('Select', { value: 'c', options, ariaLabel: '模型', busy: true });
    const button = trigger(view);
    assert.equal(button.type, 'button');
    assert.equal(button.props.type, 'button');
    assert.equal(button.props['aria-haspopup'], 'listbox');
    assert.equal(button.props['aria-expanded'], false);
    assert.equal(button.props['aria-controls'], undefined);
    assert.equal(button.props['aria-activedescendant'], undefined);
    assert.equal(button.props['aria-label'], '模型');
    assert.equal(button.props['aria-busy'], true);
    assert.equal(button.props['data-value'], 'c');
    const label = view.find((node) => node.props?.className === 'ui-select-value')!;
    assert.equal(text(label), 'Charlie');
    assert.equal(label.props.translate, 'no');
    assert.equal(view.find(byRole('listbox')), undefined);
  });

  test('shows the placeholder when nothing matches', () => {
    const view = controlled('Select', { value: 'zzz', options, placeholder: '请选择' });
    assert.equal(text(view.find((node) => node.props?.className === 'ui-select-value')), '请选择');
  });

  test('click opens the listbox inline in the harness and highlights the current value', () => {
    const view = controlled('Select', { value: 'c', options, ariaLabel: '模型' });
    trigger(view).props.onClick();
    view.render();
    const listbox = view.find(byRole('listbox'))!;
    assert.equal(trigger(view).props['aria-expanded'], true);
    assert.equal(trigger(view).props['aria-controls'], listbox.props.id);
    assert.equal(listbox.props['aria-label'], '模型');
    const items = view.all(byRole('option'));
    assert.equal(items.length, 4);
    assert.equal(active(view), items[2]!.props.id);
    assert.equal(items[2]!.props['aria-selected'], true);
    assert.equal(items[2]!.props['data-active'], 'true');
    assert.equal(items[2]!.props.translate, undefined, 'translate="no" stays on the label span only');
    assert.equal(
      findNode(items[2], (node) => node.props?.className === 'ui-select-option-label')?.props.translate,
      'no',
    );
    assert.equal(items[1]!.props['aria-disabled'], true);
  });

  test('closes automatically when disabled becomes true while open and resolves dialog portal target', () => {
    const view = controlled('Select', { value: 'a', options, disabled: false });
    trigger(view).props.onClick();
    view.render();
    assert.equal(trigger(view).props['aria-expanded'], true);
    view.render({ disabled: true });
    assert.equal(trigger(view).props['aria-expanded'], false);

    const dialog = { tagName: 'DIALOG' };
    const body = { tagName: 'BODY' };
    const anchor = { closest: (sel: string) => (sel === 'dialog[open]' ? dialog : null) };
    const harness = uiHarness(code, { document: { body } });
    assert.equal(harness.exports.portalTarget(anchor), dialog);
    assert.equal(harness.exports.portalTarget({ closest: () => null }), body);
  });

  test('arrows move without wrapping or committing, skip disabled options, Enter commits', () => {
    const view = controlled('Select', { value: 'a', options });
    assert.equal(press(view, 'ArrowDown').prevented, true);
    const ids = view.all(byRole('option')).map((option) => option.props.id);
    assert.equal(active(view), ids[0]);
    press(view, 'ArrowDown');
    assert.equal(active(view), ids[2], 'skips the disabled Bravo');
    press(view, 'ArrowDown');
    press(view, 'ArrowDown');
    assert.equal(active(view), ids[3], 'does not wrap past the end');
    press(view, 'ArrowUp');
    press(view, 'ArrowUp');
    press(view, 'ArrowUp');
    assert.equal(active(view), ids[0], 'does not wrap past the start');
    press(view, 'End');
    assert.equal(active(view), ids[3]);
    press(view, 'Home');
    assert.equal(active(view), ids[0]);
    press(view, 'PageDown');
    assert.equal(active(view), ids[3]);
    press(view, 'PageUp');
    assert.equal(active(view), ids[0]);
    press(view, 'End');
    assert.deepEqual(view.changes, []);
    press(view, 'Enter');
    assert.deepEqual(view.changes, ['d']);
    assert.equal(trigger(view).props['aria-expanded'], false);
  });

  test('Enter, Space, Alt+ArrowUp and Tab commit; reopening at Home and End', () => {
    const view = controlled('Select', { value: 'a', options });
    press(view, 'Enter');
    assert.equal(trigger(view).props['aria-expanded'], true);
    press(view, 'ArrowDown');
    press(view, ' ');
    assert.deepEqual(view.changes, ['c']);
    press(view, 'End');
    assert.equal(trigger(view).props['aria-expanded'], true);
    press(view, 'ArrowUp', true);
    assert.deepEqual(view.changes, ['c', 'd']);
    press(view, 'Home');
    const tab = press(view, 'Tab');
    assert.equal(tab.prevented, false, 'Tab still moves focus');
    assert.deepEqual(view.changes, ['c', 'd', 'a']);
    assert.equal(trigger(view).props['aria-expanded'], false);
  });

  test('Escape closes without committing and keeps the parent sheet open', () => {
    const view = controlled('Select', { value: 'a', options });
    press(view, 'ArrowDown');
    press(view, 'ArrowDown');
    const escape = press(view, 'Escape');
    assert.equal(escape.stopped, true);
    assert.equal(escape.prevented, true);
    assert.equal(trigger(view).props['aria-expanded'], false);
    assert.deepEqual(view.changes, []);
    assert.equal(press(view, 'Escape').stopped, false, 'a closed select leaves Escape to its parent');
  });

  test('clicking an option commits it; a disabled option does nothing', () => {
    const view = controlled('Select', { value: 'a', options });
    trigger(view).props.onClick();
    view.render();
    const mousedown = pointerEvent();
    view.find(byRole('listbox'))!.props.onMouseDown(mousedown);
    assert.equal(mousedown.prevented, true, 'focus stays on the trigger');
    view.all(byRole('option'))[1]!.props.onClick();
    view.render();
    assert.deepEqual(view.changes, []);
    assert.equal(trigger(view).props['aria-expanded'], true);
    view.all(byRole('option'))[3]!.props.onClick();
    view.render();
    assert.deepEqual(view.changes, ['d']);
    assert.equal(view.find(byRole('listbox')), undefined);
  });

  test('blur closes without committing', () => {
    const view = controlled('Select', { value: 'a', options });
    press(view, 'End');
    trigger(view).props.onBlur();
    view.render();
    assert.equal(trigger(view).props['aria-expanded'], false);
    assert.deepEqual(view.changes, []);
  });

  test('typeahead on the closed trigger selects the matching enabled option', () => {
    const view = controlled('Select', { value: 'a', options });
    press(view, 'd');
    assert.deepEqual(view.changes, ['d']);
    assert.equal(trigger(view).props['aria-expanded'], false);
  });

  test('typeahead matches translated labels in English while keeping translate="no" literal', async () => {
    const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join, resolve } = await import('node:path');
    const dir = mkdtempSync(join(tmpdir(), 'select-i18n-'));
    try {
      const entry = join(dir, 'entry.ts');
      writeFileSync(
        entry,
        `export { Select, NumberField } from ${JSON.stringify(resolve('src/ui/controls/index.ts'))};\nexport { startInterfaceLanguage } from ${JSON.stringify(resolve('src/ui/i18n.ts'))};\n`,
      );
      const bundle = await uiBundle(entry);
      const fakeBody = { nodeType: 0 };
      const harness = uiHarness(bundle, {
        Node: { TEXT_NODE: 3, ELEMENT_NODE: 1 },
        NodeFilter: { SHOW_TEXT: 4, SHOW_ELEMENT: 1 },
        MutationObserver: class {
          observe() {}
          disconnect() {}
        },
        document: {
          documentElement: { lang: 'en' },
          body: fakeBody,
          title: '',
          createTreeWalker: () => ({ nextNode: () => null }),
        },
        localStorage: { getItem: (k: string) => (k === 'comborunner.locale' ? 'en' : null), setItem() {} },
      });
      await harness.exports.startInterfaceLanguage();
      const changes: string[] = [];
      const zhOptions = [
        { value: 'auto', label: '自动' },
        { value: 'literal', label: '设置', translate: 'no' as const },
        { value: 'save', label: '保存' },
      ];
      const tree = harness.render('Select', {
        value: 'auto',
        options: zhOptions,
        onChange: (v: string) => changes.push(v),
      });
      findNode(tree, byRole('combobox'))!.props.onKeyDown(keyEvent({ key: 's' }));
      assert.deepEqual(changes, ['save'], 'matches English "Save" for 保存 and skips translate="no" 设置');
      const numTree = harness.render('NumberField', {
        value: 5,
        min: 0,
        max: 10,
        unit: '次',
        onCommit() {},
      });
      assert.notEqual(
        findNode(numTree, byRole('spinbutton'))!.props['aria-valuetext'],
        '5 次',
        'translates NumberField unit in aria-valuetext',
      );
      harness.unmount();
    } finally {
      rmSync(dir, removeTreeOptions);
    }
  });

  test('an empty list shows one disabled placeholder option', () => {
    const view = controlled('Select', { value: '', options: [] });
    press(view, 'ArrowDown');
    const items = view.all(byRole('option'));
    assert.equal(items.length, 1);
    assert.equal(items[0]!.props['aria-disabled'], 'true');
    assert.equal(text(items[0]), '暂无可选项');
    assert.equal(active(view), undefined);
    press(view, 'Enter');
    assert.deepEqual(view.changes, []);
    const custom = controlled('Select', { value: '', options: [], emptyLabel: '没有设备' });
    custom.find(byRole('combobox'))!.props.onClick();
    custom.render();
    assert.equal(text(custom.find(byRole('option'))), '没有设备');
  });
});

describe('NumberField', () => {
  const field = (props: Record<string, unknown> = {}) =>
    controlled('NumberField', { value: 5, min: 0, max: 10, ariaLabel: '并发数', unit: '个', ...props }, 'onCommit');
  const input = (view: ReturnType<typeof field>) => view.find(byRole('spinbutton'))!;
  const steppers = (view: ReturnType<typeof field>) => view.all((node) => node.props?.className === 'ui-number-step');
  const press = (view: ReturnType<typeof field>, key: string) => {
    const event = keyEvent({ key });
    input(view).props.onKeyDown(event);
    view.render();
    return event;
  };
  const type = (view: ReturnType<typeof field>, value: string) => {
    input(view).props.onChange({ target: { value } });
    view.render();
  };

  test('exposes spinbutton semantics and unit', () => {
    const view = field({ id: 'workers' });
    const box = input(view);
    assert.equal(box.props.type, 'text');
    assert.equal(box.props.inputMode, 'numeric');
    assert.equal(box.props.id, 'workers');
    assert.equal(box.props['aria-label'], '并发数');
    assert.equal(box.props['aria-valuenow'], 5);
    assert.equal(box.props['aria-valuemin'], 0);
    assert.equal(box.props['aria-valuemax'], 10);
    assert.equal(box.props.value, '5');
    assert.equal(text(view.find((node) => node.props?.className === 'ui-number-unit')), '个');
    const [minus, plus] = steppers(view);
    assert.equal(minus!.props['aria-label'], '减少');
    assert.equal(plus!.props['aria-label'], '增加');
    assert.equal(minus!.props.tabIndex, -1);
    assert.equal(minus!.props.type, 'button');
  });

  test('stepper buttons keep focus, commit and respect the bounds', () => {
    const view = field({ value: 9 });
    const mousedown = pointerEvent();
    steppers(view)[1]!.props.onMouseDown(mousedown);
    assert.equal(mousedown.prevented, true);
    steppers(view)[1]!.props.onClick();
    view.render();
    assert.deepEqual(view.changes, [10]);
    assert.equal(steppers(view)[1]!.props.disabled, true);
    assert.equal(steppers(view)[0]!.props.disabled, false);
    const low = field({ value: 0 });
    assert.equal(steppers(low)[0]!.props.disabled, true);
    assert.equal(field({ disabled: true }).all((node) => node.props?.disabled === true).length, 3);
  });

  test('keys step, page, jump to the bounds and clamp', () => {
    const view = field({ step: 2 });
    assert.equal(press(view, 'ArrowUp').prevented, true);
    press(view, 'ArrowDown');
    press(view, 'PageUp');
    press(view, 'PageDown');
    press(view, 'End');
    press(view, 'Home');
    press(view, 'ArrowDown');
    assert.deepEqual(view.changes, [7, 5, 10, 0, 10, 0]);
  });

  test('typing stays a draft until Enter or blur commits it', () => {
    const view = field();
    type(view, '');
    assert.equal(input(view).props.value, '');
    assert.equal(input(view).props['aria-valuenow'], 5);
    type(view, '8');
    assert.equal(input(view).props.value, '8');
    assert.deepEqual(view.changes, []);
    press(view, 'Enter');
    assert.deepEqual(view.changes, [8]);
    view.render({ value: 8 });
    type(view, '3');
    input(view).props.onBlur();
    view.render();
    assert.deepEqual(view.changes, [8, 3]);
  });

  test('steps start from the typed draft and never emit fractional steps from decimals', () => {
    const view = field();
    type(view, '7');
    press(view, 'ArrowUp');
    assert.deepEqual(view.changes, [8]);
    type(view, '2.5');
    press(view, 'ArrowUp');
    assert.deepEqual(view.changes, [8, 4]);
    assert.equal(Number.isInteger(view.changes.at(-1)), true);
  });

  test('without onInvalid, out-of-range input clamps and text reverts', () => {
    const view = field();
    type(view, '99');
    press(view, 'Enter');
    assert.deepEqual(view.changes, [10]);
    view.render({ value: 10 });
    type(view, 'abc');
    input(view).props.onBlur();
    view.render();
    assert.deepEqual(view.changes, [10]);
    assert.equal(input(view).props.value, '10');
  });

  test('with onInvalid, the raw draft is reported and nothing is committed', () => {
    const invalid: string[] = [];
    const view = field({ onInvalid: (raw: string) => invalid.push(raw) });
    type(view, '2.5');
    press(view, 'Enter');
    assert.deepEqual(invalid, ['2.5']);
    assert.equal(input(view).props.value, '2.5', 'Enter keeps the draft for correction');
    type(view, '-3');
    input(view).props.onBlur();
    view.render();
    assert.deepEqual(invalid, ['2.5', '-3']);
    assert.equal(input(view).props.value, '5', 'blur reverts');
    assert.deepEqual(view.changes, []);
  });

  test('Escape reverts a modified draft inside the field, but bubbles when unmodified', () => {
    const view = field();
    const cleanEscape = press(view, 'Escape');
    assert.equal(cleanEscape.stopped, false);
    assert.equal(cleanEscape.prevented, false);
    type(view, '9');
    const escape = press(view, 'Escape');
    assert.equal(escape.stopped, true);
    assert.equal(input(view).props.value, '5');
    assert.deepEqual(view.changes, []);
  });

  test('follows a new value from its parent when not editing', () => {
    const view = field();
    view.render({ value: 6 });
    assert.equal(input(view).props.value, '6');
  });
});

describe('CardMenu', () => {
  const calls: string[] = [];
  const items = [
    { id: 'rename', label: '重命名', onSelect: () => calls.push('rename') },
    { id: 'send', label: '发送文件', disabled: true, title: '设备离线', onSelect: () => calls.push('send') },
    'separator' as const,
    { id: 'remove', label: '移除', danger: true, onSelect: () => calls.push('remove') },
  ];
  const menu = (props: Record<string, unknown> = {}) => {
    calls.length = 0;
    const harness = uiHarness(code);
    const view = {
      tree: undefined as unknown,
      render: () => (view.tree = harness.render('CardMenu', { label: '更多操作', items, ...props })),
      find: (check: (node: UiNode) => boolean) => findNode(view.tree, check),
      all: (check: (node: UiNode) => boolean) => all(view.tree, check),
    };
    view.render();
    return view;
  };
  const triggerOf = (view: ReturnType<typeof menu>) =>
    view.find((node) => node.props?.className === 'icon-button tiny card-menu-trigger')!;
  const openMenu = (view: ReturnType<typeof menu>) => {
    triggerOf(view).props.onClick();
    view.render();
  };

  test('renders nothing without an actionable item', () => {
    assert.equal(menu({ items: [] }).tree, null);
    assert.equal(menu({ items: ['separator'] }).tree, null);
  });

  test('the trigger announces a menu popup', () => {
    const view = menu({ disabled: true });
    const button = triggerOf(view);
    assert.equal(button.props.type, 'button');
    assert.equal(button.props['aria-haspopup'], 'menu');
    assert.equal(button.props['aria-expanded'], false);
    assert.equal(button.props['aria-label'], '更多操作');
    assert.equal(button.props.disabled, true);
    assert.equal(view.find(byRole('menu')), undefined);
  });

  test('clicks, presses and keys inside never reach the card underneath', () => {
    const view = menu();
    const root = view.tree as UiNode;
    for (const handler of ['onClick', 'onMouseDown', 'onPointerDown']) {
      const event = pointerEvent();
      root.props[handler](event);
      assert.equal(event.stopped, true, handler);
    }
    const enter = keyEvent({ key: 'Enter' });
    root.props.onKeyDown(enter);
    assert.equal(enter.stopped, true);
    const escape = keyEvent({ key: 'Escape' });
    root.props.onKeyDown(escape);
    assert.equal(escape.stopped, false, 'Escape on the closed trigger still closes the surrounding sheet');
    openMenu(view);
    const popup = view.find(byRole('menu'))!;
    for (const handler of ['onClick', 'onMouseDown', 'onPointerDown']) {
      const event = pointerEvent();
      popup.props[handler](event);
      assert.equal(event.stopped, true, `menu ${handler}`);
    }
  });

  test('opens with items, a separator and a danger item', () => {
    const view = menu();
    openMenu(view);
    const popup = view.find(byRole('menu'))!;
    assert.equal(triggerOf(view).props['aria-expanded'], true);
    assert.equal(triggerOf(view).props['aria-controls'], popup.props.id);
    assert.match(popup.props.className, /context-menu card-menu-popover/);
    const entries = view.all(byRole('menuitem'));
    assert.deepEqual(
      entries.map((entry) => text(entry)),
      ['重命名', '发送文件', '移除'],
    );
    assert.equal(view.all(byRole('separator')).length, 1);
    assert.equal(entries[2]!.props.className, 'danger');
    assert.equal(entries[1]!.props.disabled, true);
    assert.equal(entries[1]!.props['aria-disabled'], true);
    assert.equal(entries[1]!.props.title, '设备离线');
  });

  test('choosing an item runs it and closes the menu', () => {
    const view = menu();
    openMenu(view);
    view.all(byRole('menuitem'))[2]!.props.onClick();
    view.render();
    assert.deepEqual(calls, ['remove']);
    assert.equal(view.find(byRole('menu')), undefined);
    openMenu(view);
    const enter = keyEvent({ key: 'Enter' });
    view.all(byRole('menuitem'))[0]!.props.onKeyDown(enter);
    view.render();
    assert.equal(enter.prevented, true);
    assert.deepEqual(calls, ['remove', 'rename']);
    assert.equal(triggerOf(view).props['aria-expanded'], false);
  });

  test('a disabled item does not run', () => {
    const view = menu();
    openMenu(view);
    view.all(byRole('menuitem'))[1]!.props.onClick();
    view.all(byRole('menuitem'))[1]!.props.onKeyDown(keyEvent({ key: ' ' }));
    view.render();
    assert.deepEqual(calls, []);
    assert.ok(view.find(byRole('menu')));
  });

  test('Escape and Tab close the menu; Escape stays inside', () => {
    const view = menu();
    openMenu(view);
    const escape = keyEvent({ key: 'Escape' });
    view.find(byRole('menu'))!.props.onKeyDown(escape);
    view.render();
    assert.equal(escape.stopped, true);
    assert.equal(escape.prevented, true);
    assert.equal(view.find(byRole('menu')), undefined);
    openMenu(view);
    const tab = keyEvent({ key: 'Tab' });
    view.find(byRole('menu'))!.props.onKeyDown(tab);
    view.render();
    assert.equal(tab.prevented, false);
    assert.equal(view.find(byRole('menu')), undefined);
    assert.deepEqual(calls, []);
  });

  test('ArrowDown on the trigger opens the menu, and disabling closes it', () => {
    const harness = uiHarness(code);
    let props: Record<string, unknown> = { label: '更多操作', items };
    let tree = harness.render('CardMenu', props);
    const trigger = () => findNode(tree, (node) => node.props?.className === 'icon-button tiny card-menu-trigger')!;
    trigger().props.onKeyDown(keyEvent({ key: 'ArrowDown' }));
    tree = harness.render('CardMenu', props);
    assert.ok(findNode(tree, byRole('menu')));
    // Popover becomes visible once measured/positioned (never stuck at visibility: hidden).
    assert.equal(findNode(tree, byRole('menu'))!.props.style?.visibility, undefined);
    props = { ...props, disabled: true };
    tree = harness.render('CardMenu', props);
    assert.equal(findNode(tree, byRole('menu')), undefined);
  });

  test('dismisses on capture scroll and swallows clicks on sibling elements inside the containing quota-card', () => {
    class FakeNode {
      contains(target: unknown) {
        return target === this;
      }
    }
    const listeners = new Map<string, Set<(...args: any[]) => void>>();
    const addListener = (type: string, fn: (...args: any[]) => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    };
    const removeListener = (type: string, fn: (...args: any[]) => void) => {
      listeners.get(type)?.delete(fn);
    };
    const sibling = new FakeNode();
    const card = {
      contains: (target: unknown) => target === sibling || target === hostNode,
    };
    const hostNode = Object.assign(new FakeNode(), {
      closest: (sel: string) => (sel === '.quota-card' ? card : null),
    });
    const harness = uiHarness(code, {
      Node: FakeNode,
      document: {
        body: null,
        addEventListener: addListener,
        removeEventListener: removeListener,
      },
      window: { addEventListener() {}, removeEventListener() {}, innerWidth: 1280, innerHeight: 800 },
    });
    const props = { label: '更多操作', items };
    let tree = harness.render('CardMenu', props) as UiNode;
    (tree.props.ref as { current: unknown }).current = hostNode;
    findNode(tree, (node) => node.props?.className === 'icon-button tiny card-menu-trigger')!.props.onClick();
    tree = harness.render('CardMenu', props) as UiNode;
    assert.ok(findNode(tree, byRole('menu')));

    // Capture scroll on an unrelated container keeps the menu open; scroll on an ancestor of the anchor closes it.
    assert.ok((listeners.get('scroll')?.size ?? 0) > 0, 'registers capture scroll listener');
    const unrelated = new FakeNode();
    for (const fn of [...(listeners.get('scroll') ?? [])]) fn({ target: unrelated });
    tree = harness.render('CardMenu', props) as UiNode;
    assert.ok(findNode(tree, byRole('menu')), 'unrelated scroll leaves menu open');
    const scroller = Object.assign(new FakeNode(), {
      contains: (target: unknown) => target === hostNode,
    });
    for (const fn of [...(listeners.get('scroll') ?? [])]) fn({ target: scroller });
    tree = harness.render('CardMenu', props) as UiNode;
    assert.equal(findNode(tree, byRole('menu')), undefined);

    // Reopen, click outside on sibling inside .quota-card -> closes menu and swallows the following click.
    findNode(tree, (node) => node.props?.className === 'icon-button tiny card-menu-trigger')!.props.onClick();
    tree = harness.render('CardMenu', props) as UiNode;
    assert.ok(findNode(tree, byRole('menu')));
    for (const fn of [...(listeners.get('pointerdown') ?? [])]) fn({ target: sibling });
    tree = harness.render('CardMenu', props) as UiNode;
    assert.equal(findNode(tree, byRole('menu')), undefined);
    const click = Object.assign(pointerEvent(), { target: sibling });
    for (const fn of [...(listeners.get('click') ?? [])]) fn(click);
    assert.equal(click.stopped, true);
    assert.equal(click.prevented, true);
    harness.unmount();
  });
});
