import assert from 'node:assert/strict';
import { test } from 'node:test';
import { quotaPoolKey, route, RouteUnavailableError, type RouteCapacity } from '../src/server/routing.ts';
import type { RuntimeSnapshot, Settings } from '../src/shared/types.ts';

// Synthetic cards only; no executor is started.
const now = Date.parse('2026-10-27T20:00:00Z');
const iso = (offset = 0) => new Date(now + offset).toISOString();
const settings = {
  refreshSeconds: 60,
  reservePercent: 10,
  maxQuotaAgeSeconds: 120,
  preferCli: true,
  designProvider: 'claude',
  architectureProvider: 'codex',
  routineProvider: 'codex',
  unknownQuotaPolicy: 'manual-only',
  defaultProjectPath: 'C:/Fixture',
  maxConcurrentRuns: 4,
} as Settings;
const card = (id: string, provider: RuntimeSnapshot['provider'], retryIn?: number): RuntimeSnapshot => ({
  id,
  provider,
  label: id,
  environment: 'native',
  installed: true,
  status: 'ready',
  models: [{ id: `${provider}-model`, label: 'model', efforts: ['low', 'medium', 'high'] }],
  quota: {
    status: 'known',
    source: 'fixture',
    observedAt: iso(),
    windows: [{ id: 'week', label: 'Weekly', usedPercent: 20, resetsAt: iso(3 * 86_400_000), durationMinutes: 10080 }],
  },
  capabilities: { execute: true, resume: true, cancel: true, approvals: true },
  refreshedAt: iso(),
  ...(retryIn === undefined
    ? {}
    : {
        executorCooldown: {
          reason: 'failures' as const,
          streak: 2,
          errorCode: 'runtime-process-closed',
          observedAt: iso(),
          retryAt: iso(retryIn),
        },
      }),
});
const ask = { prompt: 'rename the variable foo to bar', projectPath: 'C:/Fixture', kind: 'auto' as const };

test('automatic routing skips a card in cooldown and says until when', () => {
  const decision = route(
    ask,
    [card('codex-a', 'codex', 5 * 60_000), card('claude-a', 'claude')],
    settings,
    new Set(),
    now,
  );
  assert.equal(decision.runtimeId, 'claude-a');
  // A card PugPort picked itself (a rule or a relay naming it) waits for the cooldown instead of running.
  assert.throws(
    () =>
      route(
        { ...ask, runtimeId: 'codex-a', automaticExecutorSelection: true },
        [card('codex-a', 'codex', 60_000), card('claude-a', 'claude')],
        settings,
        new Set(),
        now,
      ),
    (error: unknown) => error instanceof RouteUnavailableError && error.kind === 'quota',
  );
});

test('a card the user named still runs during its cooldown, and one past retryAt is no longer in it', () => {
  assert.equal(
    route({ ...ask, runtimeId: 'codex-a' }, [card('codex-a', 'codex', 60_000)], settings, new Set(), now).runtimeId,
    'codex-a',
  );
  assert.equal(route(ask, [card('codex-a', 'codex', -1)], settings, new Set(), now).runtimeId, 'codex-a');
});

test('a rested card gets one trial run at a time until a run on it completes', () => {
  const rested = { ...card('codex-a', 'codex'), executorProbing: true as const };
  const running = (...on: RuntimeSnapshot[]): RouteCapacity => ({
    reservations: new Map(on.map((item) => [quotaPoolKey(item), 1])),
    settlingPools: new Set(),
  });
  assert.equal(route(ask, [rested], settings, running(), now).runtimeId, 'codex-a');
  // While the trial runs, the next task waits for it or goes to another card.
  assert.throws(
    () => route(ask, [rested], settings, running(rested), now),
    (error: unknown) =>
      error instanceof RouteUnavailableError &&
      error.kind === 'capacity' &&
      /codex-a：技术失败后的冷却刚结束，先试跑一个任务，完成后再接新任务/.test(error.message),
  );
  assert.equal(route(ask, [rested, card('claude-a', 'claude')], settings, running(rested), now).runtimeId, 'claude-a');
  // The user's own pick runs all the same, and so does everything once the trial succeeded.
  assert.equal(route({ ...ask, runtimeId: 'codex-a' }, [rested], settings, running(rested), now).runtimeId, 'codex-a');
  const proven = card('codex-a', 'codex');
  assert.equal(route(ask, [proven], settings, running(proven), now).runtimeId, 'codex-a');
});

test('when every card is cooling down the task waits for the earliest one', () => {
  assert.throws(
    () =>
      route(
        ask,
        [card('codex-a', 'codex', 15 * 60_000), card('claude-a', 'claude', 5 * 60_000)],
        settings,
        new Set(),
        now,
      ),
    (error: unknown) =>
      error instanceof RouteUnavailableError &&
      error.kind === 'quota' &&
      error.retryAt === iso(5 * 60_000) &&
      /连续 2 次技术失败，冷却到/.test(error.message),
  );
});
