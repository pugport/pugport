import assert from 'node:assert/strict';
import test from 'node:test';
import { homePugs, pugName } from '../src/ui/PugHome.tsx';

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
