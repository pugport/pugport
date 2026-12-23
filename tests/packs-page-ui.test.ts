import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findNode, text, uiBundle, uiHarness, type UiNode } from './helpers/ui-harness.ts';
import { builtinPacks } from '../src/shared/packs.ts';

const bundle = uiBundle('src/ui/PacksPage.tsx');
const own = { id: 'mine', name: 'Synthetic team', goal: 'Check claims.', members: [{ name: 'Finder', job: 'Find.' }] };

async function open(packs: unknown[] = [own], projectId?: string) {
  const h = uiHarness(await bundle);
  const started: unknown[][] = [];
  const calls: unknown[][] = [];
  const props = {
    state: { settings: { packs }, targets: [], runtimes: [], conversations: [], workflows: [] },
    api: async (...args: unknown[]) => void calls.push(args),
    reload: async () => {},
    notify: () => {},
    projects: [{ id: 'p', name: 'Fixture project' }],
    projectId,
    running: [{ conversation: { id: 'c', title: 'Synthetic chat', pack: own }, activeCount: 2 }],
    onStart: async (...args: unknown[]) => void started.push(args),
    onOpenRunning: () => {},
  };
  const render = () => h.render('PacksPage', props);
  const row = (name: string) =>
    findNode(
      render(),
      (node) => node.type === 'button' && node.props.className === 'pack-row-main' && text(node).startsWith(name),
    )!;
  return { h, render, row, started, calls };
}

test('the pack page starts a pack where the user is, and keeps code review for projects', async () => {
  const chat = await open();
  assert.match(text(chat.render()), /正在跑/);
  assert.match(text(chat.render()), /Synthetic team/);
  await chat.row('Synthetic team').props.onClick();
  assert.deepEqual(chat.started, [['mine', undefined]]);
  const review = builtinPacks.find((pack) => pack.projectOnly)!;
  assert.equal(chat.row(review.name).props.disabled, true);
  chat.h.unmount();

  const project = await open([own], 'p');
  assert.equal(project.row(review.name).props.disabled, false);
  await project.row(review.name).props.onClick();
  assert.deepEqual(project.started, [[review.id, 'p']]);
  project.h.unmount();
});

test('a ready-made pack is copied as a new one; the own pack is edited in place', async () => {
  const f = await open();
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
