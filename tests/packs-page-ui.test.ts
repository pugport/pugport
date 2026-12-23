import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findNode, text, uiBundle, uiHarness } from './helpers/ui-harness.ts';
import { builtinPacks } from '../src/shared/packs.ts';

const bundle = uiBundle('src/ui/PacksPage.tsx');
const own = { id: 'mine', name: 'Synthetic team', goal: 'Check claims.', members: [{ name: 'Finder', job: 'Find.' }] };

async function open(packs: unknown[] = [own]) {
  const h = uiHarness(await bundle);
  const calls: unknown[][] = [];
  const props = {
    state: { settings: { packs }, targets: [], runtimes: [] },
    api: async (...args: unknown[]) => void calls.push(args),
    reload: async () => {},
    notify: () => {},
  };
  const render = () => h.render('PackSettings', props);
  return { h, render, calls };
}

test('Settings lists the own packs and every ready-made one; a ready-made one is copied, the own one edited', async () => {
  const f = await open();
  assert.match(text(f.render()), /Synthetic team/);
  for (const pack of builtinPacks) assert.ok(text(f.render()).includes(pack.name));
  const edit = (label: RegExp) =>
    findNode(
      f.render(),
      (node) => node.type === 'button' && label.test(String(node.props['aria-label'])),
    )!.props.onClick();
  const editor = () => findNode(f.render(), (node) => node.type?.name === 'PackEditor')!;
  edit(/改成我的/);
  assert.equal(editor().props.initial.id, undefined);
  assert.equal(editor().props.onDelete, undefined);
  const { members, ...copy } = editor().props.initial;
  await editor().props.onSave({ ...copy, members });
  assert.deepEqual([f.calls[0]![0], f.calls[0]![2]], ['/api/packs', 'POST']);
  assert.equal(editor(), undefined, 'saving closes the panel');
  edit(/编辑/);
  assert.equal(editor().props.initial.id, 'mine');
  await editor().props.onSave(editor().props.initial);
  assert.deepEqual([f.calls[1]![0], f.calls[1]![2]], ['/api/packs/mine', 'PUT']);
  f.h.unmount();
});

test('a draft that cannot be saved says why', async () => {
  const h = uiHarness(await bundle);
  const problem = h.exports.packDraftProblem;
  const member = (name: string) => ({ name, job: '', key: 1 });
  assert.match(problem({ name: ' ', members: [member('A')] }), /名字/);
  assert.match(problem({ name: 'Team', members: [member('')] }), /每位成员/);
  assert.match(problem({ name: 'Team', members: [member('A b'), member('aB')] }), /不能重复/);
  assert.equal(problem({ name: 'Team', members: [member('A'), member('B')] }), '');
});
