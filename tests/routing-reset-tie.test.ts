import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resetTieBands, resetTieMs, route } from '../src/server/routing.ts';
import type { RunInput, RuntimeSnapshot, Settings } from '../src/shared/types.ts';

// Reset times that differ by provider precision or refresh jitter must not override the configured preference.
const timestamp = Date.parse('2026-09-26T12:00:00.000Z');
const iso = (offset = 0) => new Date(timestamp + offset).toISOString();
const baseSettings: Settings = {
  routePreferencesEnabled: true,
  refreshSeconds: 60,
  reservePercent: 10,
  maxQuotaAgeSeconds: 180,
  preferCli: true,
  designProvider: 'claude',
  architectureProvider: 'codex',
  routineProvider: 'codex',
  unknownQuotaPolicy: 'manual-only',
  defaultProjectPath: 'C:/projects/example',
  maxConcurrentRuns: 2,
};
const input: RunInput = { prompt: 'Implement a parser', projectPath: baseSettings.defaultProjectPath, kind: 'general' };
const reset = 30 * 60_000;

function account(provider: 'codex' | 'claude', id: string, resetOffset: number, used = 20): RuntimeSnapshot {
  return {
    id,
    provider,
    label: id,
    environment: 'native',
    installed: true,
    status: 'ready',
    models:
      provider === 'codex'
        ? [{ id: 'gpt-6-sol', label: 'Sol', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' }]
        : [{ id: 'sonnet', label: 'Sonnet', efforts: ['low', 'medium', 'high'] }],
    quota: {
      status: 'known',
      source: 'mock',
      observedAt: iso(-1000),
      // No window length: pace and capacity stay out of the comparison, so the reset order is what is tested.
      windows: [{ id: 'weekly', label: 'weekly', usedPercent: used, resetsAt: iso(reset + resetOffset) }],
    },
    capabilities: { execute: true, resume: true, cancel: true, approvals: true },
    refreshedAt: iso(-1000),
  };
}

const order = (general: string[]): Settings => ({ ...baseSettings, routePolicy: { general } });
const pick = (snapshots: RuntimeSnapshot[], config: Settings) => route(input, snapshots, config, new Set(), timestamp);

test('resets within the tolerance tie, so the configured platform order decides', () => {
  for (const skew of [1, 1000, 30_000, resetTieMs]) {
    for (const [first, second] of [
      ['codex', 'claude'],
      ['claude', 'codex'],
    ] as const) {
      // The other platform resets a little earlier, as one millisecond of jitter between two reads would make it.
      const preferred = account(first, `${first}-native`, 0);
      const other = account(second, `${second}-native`, -skew);
      const decision = pick([other, preferred], order([first, second]));
      assert.equal(decision.runtimeId, preferred.id, `${second} ${skew} ms earlier must not override ${first}`);
      assert.doesNotMatch(decision.reasons.join('\n'), /临近重置偏好优先于默认平台/);
    }
  }
});

test('a reset clearly earlier than the tolerance still wins over the configured order', () => {
  for (const skew of [resetTieMs + 1, 5 * 60_000, 20 * 60_000]) {
    const preferred = account('codex', 'codex-native', 0);
    const sooner = account('claude', 'claude-native', -skew);
    const decision = pick([preferred, sooner], order(['codex', 'claude']));
    assert.equal(decision.runtimeId, sooner.id, `a reset ${skew} ms sooner is a real opportunity`);
    assert.match(decision.reasons.join('\n'), /临近重置偏好优先于默认平台 codex/);
  }
  // Without the expiring-quota preference the configured order wins as before.
  const preferred = account('codex', 'codex-native', 0);
  const sooner = account('claude', 'claude-native', -20 * 60_000);
  assert.equal(
    route(
      { ...input, schedule: { preferExpiringQuota: false } },
      [preferred, sooner],
      order(['codex', 'claude']),
      new Set(),
      timestamp,
    ).runtimeId,
    preferred.id,
  );
});

test('accounts of one platform tie on near-equal resets and fall back to their usual order', () => {
  const native = account('codex', 'codex-native', 0);
  const jittered = account('codex', 'codex-second', -1);
  assert.equal(pick([jittered, native], baseSettings).runtimeId, native.id, 'the native account wins the tie');
  const sooner = account('codex', 'codex-second', -2 * 60_000);
  assert.equal(pick([sooner, native], baseSettings).runtimeId, sooner.id, 'a two-minute earlier reset still wins');
});

test('three accounts near a band edge route the same way in every input order', () => {
  // a and b share the band that starts at a; c is 80 s after a but only 40 s after b. More quota left breaks the tie
  // (c > b > a). Pairwise "within a minute" ties would cycle here (b before a, a before c, c before b), so the
  // winner would depend on input order.
  const a = account('codex', 'codex-a', 0, 30);
  const b = account('codex', 'codex-b', 40_000, 25);
  const c = account('codex', 'codex-c', 80_000, 20);
  const permutations = [
    [a, b, c],
    [a, c, b],
    [b, a, c],
    [b, c, a],
    [c, a, b],
    [c, b, a],
  ];
  for (const snapshots of permutations)
    assert.equal(pick(snapshots, baseSettings).runtimeId, b.id, snapshots.map((s) => s.id).join(','));
});

test('reset bands are fixed per value, so the comparison stays transitive', () => {
  const minute = resetTieMs;
  assert.deepEqual(resetTieBands([0, minute, minute + 1, 2 * minute, 2 * minute + 2, undefined]), [
    0,
    0,
    1,
    1,
    2,
    undefined,
  ]);
  // Bands are anchored on the earliest reset, not on input order.
  const values = [5, minute + 4, 2 * minute + 3, 3 * minute + 2, 61_000, 0, undefined];
  const expected = resetTieBands(values);
  const reversed = resetTieBands([...values].reverse()).reverse();
  assert.deepEqual(reversed, expected);
  // Any three values: ranks never contradict the order of their reset times, and a clear gap always separates them.
  const compare = (x: number, y: number) => (expected[x] ?? Infinity) - (expected[y] ?? Infinity);
  for (let x = 0; x < values.length; x++)
    for (let y = 0; y < values.length; y++) {
      const left = values[x],
        right = values[y];
      if (left !== undefined && right !== undefined && right - left > minute) assert.ok(compare(x, y) < 0);
      if (left !== undefined && right !== undefined && left <= right) assert.ok(compare(x, y) <= 0);
      for (let z = 0; z < values.length; z++)
        if (compare(x, y) <= 0 && compare(y, z) <= 0) assert.ok(compare(x, z) <= 0, `${x} ${y} ${z}`);
    }
});
