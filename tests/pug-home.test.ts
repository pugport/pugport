import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { DispatchNote, homePugs, pugName } from '../src/ui/PugHome.tsx';

const now = new Date().toISOString();
const reset = (hours: number) => new Date(Date.now() + hours * 3_600_000).toISOString();
const target = (id: string, provider: string, label: string, enabled = true) => ({ id, provider, label, enabled });
const runtime = (id: string, provider: string, windows: [number, number, number][], status = 'ready') => ({
  id,
  provider,
  label: id,
  status,
  installed: status !== 'missing',
  models: [],
  capabilities: {},
  quota: {
    observedAt: windows.length ? now : null,
    windows: windows.map(([durationMinutes, usedPercent, hours]) => ({
      id: String(durationMinutes),
      label: String(durationMinutes),
      durationMinutes,
      usedPercent,
      resetsAt: reset(hours),
    })),
  },
});
const pugs = (targets: unknown[], runtimes: unknown[], runs: unknown[] = []) =>
  homePugs({ targets, runtimes, runs } as never);

test('an account that is not signed in has no pug: it cannot take work yet', () => {
  const row = pugs(
    [target('claude', 'claude', 'Claude · 本机'), target('codex', 'codex', 'Codex · 本机')],
    [runtime('claude', 'claude', [], 'auth-required'), runtime('codex', 'codex', [[10080, 40, 48]])],
  );
  assert.deepEqual(
    row.map((pug) => pug.target.id),
    ['codex'],
  );
});

test('one pug per account that is on and installed, and the one at work is marked', () => {
  const row = pugs(
    [
      target('api', 'api', 'My API card'),
      target('claude', 'claude', 'Claude · 本机'),
      target('grok', 'grok', 'Grok · 本机', false),
      target('cursor', 'cursor', 'Cursor · 本机'),
    ],
    [
      runtime('api', 'api', []),
      runtime('claude', 'claude', [[10080, 40, 48]]),
      runtime('grok', 'grok', [[10080, 1, 48]]),
      runtime('cursor', 'cursor', [], 'missing'),
    ],
    [{ status: 'running', route: { runtimeId: 'claude' } }],
  );
  assert.deepEqual(
    row.map((pug) => [pug.target.id, pug.service, pug.busy]),
    [
      ['claude', 'claude', true],
      ['api', 'other', false],
    ],
  );
});

test('the squares show the weekly limit, or the 5-hour one once that is nearly used up, with its own reset time', () => {
  const claude = [target('claude', 'claude', 'Claude')];
  const [weekly] = pugs(claude, [
    runtime('claude', 'claude', [
      [300, 50, 2],
      [10080, 78, 48],
    ]),
  ]);
  assert.equal(weekly!.left, 22);
  assert.ok(Date.parse(weekly!.resetsAt!) > Date.now() + 40 * 3_600_000);
  const [short] = pugs(claude, [
    runtime('claude', 'claude', [
      [300, 95, 2],
      [10080, 40, 48],
    ]),
  ]);
  assert.equal(short!.left, 5);
  assert.ok(Date.parse(short!.resetsAt!) < Date.now() + 3 * 3_600_000);
});

test('a pug drops "· 本机" from its name unless two accounts would then share one', () => {
  const alone = { targets: [target('claude', 'claude', 'Claude · 本机'), target('codex', 'codex', 'Codex · 本机')] };
  assert.equal(pugName(alone as never, 'Claude · 本机'), 'Claude');
  const two = { targets: [target('a', 'claude', 'Claude · 本机'), target('b', 'claude', 'Claude')] };
  assert.notEqual(pugName(two as never, 'Claude · 本机'), pugName(two as never, 'Claude'));
});

test('the line under the Pugs names only accounts the automatic mode would use', () => {
  const works = { capabilities: { execute: true }, models: [{ id: 'm', label: 'm', efforts: [] }] };
  const native = (...args: Parameters<typeof target>) => ({ ...target(...args), environment: 'native' });
  const codex = [
    native('codex', 'codex', 'Codex · 本机'),
    { ...runtime('codex', 'codex', [[10080, 40, 48]]), ...works },
  ] as const;
  const card = [
    { ...native('api', 'pi', 'My API card'), gateway: 'api' },
    { ...runtime('api', 'pi', []), ...works, gateway: 'api', accounting: { mode: 'usage' } },
  ] as const;
  const note = (items: (typeof codex | typeof card)[], props = {}, settings = {}) =>
    renderToStaticMarkup(
      createElement(DispatchNote, {
        state: { targets: items.map(([one]) => one), runtimes: items.map(([, one]) => one), runs: [], settings },
        ...props,
      } as never),
    )
      .split(/<[^>]*>/)
      .join('');
  assert.equal(note([codex]), '已连上 Codex。再连一个账户，额度用完时能自动接着做。');
  // A card billed by use is never started on its own, so it is not a second account.
  assert.equal(note([codex, card]), '已连上 Codex。再连一个账户，额度用完时能自动接着做。');
  assert.equal(note([card]), 'My API card 按用量收费，“自动”不会用它。要用它，点发送键左边的按钮选它。');
  assert.equal(note([codex], {}, { excludedExecutors: ['codex'] }), '');
  // Someone called by name answers: nothing is chosen automatically.
  assert.equal(note([codex], { named: true }), '');
  assert.equal(note([codex], { named: true, picked: 'codex' }), '下一件交给 Codex，还剩 60%');
});
