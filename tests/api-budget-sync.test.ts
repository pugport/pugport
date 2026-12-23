import assert from 'node:assert/strict';
import { test } from 'node:test';
import { apiBudgetPolicy, apiBudgetView, renewedApiBudget } from '../src/server/api-budget.ts';
import {
  openAiBillingLoginRequired,
  parseOpenAiBillingReading,
  reconcileBudgetReading,
  usdBalanceReading,
  validBillingReading,
} from '../src/server/api-budget-sync.ts';
import { fetchBalance } from '../src/server/api-providers.ts';
import { Controller } from '../src/server/controller.ts';
import { apiBudgetSyncSource, apiPreset, type ApiBudgetPolicy } from '../src/shared/api-providers.ts';
import { apiBillingPartition, apiBillingTargetPattern } from '../src/shared/api-billing.ts';

const now = Date.parse('2026-12-11T12:00:00Z');
const at = (hours = 0) => new Date(now + hours * 3_600_000).toISOString();
const seconds = (hours: number) => Math.floor((now + hours * 3_600_000) / 1000);

test('OpenAI credit summary JSON: total_available wins, active grants give the earliest renewal', () => {
  const reading = parseOpenAiBillingReading(
    {
      object: 'credit_summary',
      total_granted: 250,
      total_used: 57.89,
      total_available: 192.11,
      grants: {
        object: 'list',
        data: [
          { object: 'credit_grant', grant_amount: 200, used_amount: 7.89, expires_at: seconds(24 * 30) },
          { object: 'credit_grant', grant_amount: 50, used_amount: 50, expires_at: seconds(-24) },
        ],
      },
    },
    now,
  );
  assert.deepEqual(reading, { remainingUsd: 192.11, expiresAt: new Date(seconds(24 * 30) * 1000).toISOString() });
});

test('OpenAI grant lists without a total sum the active grants and skip expired ones', () => {
  const reading = parseOpenAiBillingReading(
    {
      object: 'list',
      data: [
        { grant_amount: 200, used_amount: 12.5, expires_at: seconds(48) },
        { grant_amount: 10, used_amount: 0, expires_at: seconds(-1) },
        { grant_amount: 'bogus' },
      ],
    },
    now,
  );
  assert.deepEqual(reading, { remainingUsd: 187.5, expiresAt: new Date(seconds(48) * 1000).toISOString() });
});

test('a monthly subscription benefit gives the monthly amount and its period end', () => {
  const reading = parseOpenAiBillingReading(
    {
      benefits: [
        { cadence: 'yearly', period_credit_amount_usd: 999, period_end: at(24 * 300) },
        {
          cadence: 'monthly',
          period_credit_amount_usd: 200,
          remaining_credit_amount_usd: 143.2,
          period_end: at(24 * 20),
        },
      ],
    },
    now,
  );
  assert.deepEqual(reading, { remainingUsd: 143.2, monthlyUsd: 200, expiresAt: at(24 * 20) });
});

test('JSON responses and page text combine: JSON first, text fills what is missing', () => {
  const reading = parseOpenAiBillingReading(
    [JSON.stringify({ total_available: 88.4 }), 'Credit remaining US$90.00 / US$200.00 · Renews on Jan 12, 2027'],
    now,
  );
  assert.equal(reading?.remainingUsd, 88.4, 'the JSON balance is preferred over text');
  assert.equal(reading?.monthlyUsd, 200);
  assert.equal(reading?.expiresAt, new Date('Jan 12, 2027').toISOString());
});

test('visible page text: "Credit remaining", thousands separators, a remaining pair, and no monthly without renewal', () => {
  assert.deepEqual(parseOpenAiBillingReading('Billing overview\nCredit remaining\nUS$192.11', now), {
    remainingUsd: 192.11,
  });
  assert.deepEqual(parseOpenAiBillingReading('Credit balance available $1,234.50 Add to credit balance', now), {
    remainingUsd: 1234.5,
  });
  assert.deepEqual(
    parseOpenAiBillingReading('Credit grants  US$192.11 / US$200.00 remaining', now),
    { remainingUsd: 192.11 },
    'without a renewal word the "of" amount is not assumed to be monthly',
  );
  assert.deepEqual(
    parseOpenAiBillingReading(
      'Credit remaining US$12.00 / US$200.00 Resets every month. Renews 2027-01-12T21:24:52Z',
      now,
    ),
    { remainingUsd: 12, monthlyUsd: 200, expiresAt: '2027-01-12T21:24:52.000Z' },
  );
  assert.equal(
    parseOpenAiBillingReading('Credit remaining US$5.00 · Expires Dec 1, 2026', now)?.expiresAt,
    undefined,
    'a renewal already past is not taken',
  );
});

test('nothing is fabricated: empty, malformed, negative, huge or inverted readings are rejected', () => {
  for (const payload of [
    undefined,
    null,
    '',
    'Welcome to the OpenAI platform',
    '{not json',
    { total_available: Number.NaN },
    { total_available: -2_000_000 },
    { total_available: 2_000_000 },
    { total_available: '12.5abc' },
    'Credit remaining US$300.00 / US$200.00',
    'US$192.11 / US$200.00',
    [],
  ])
    assert.equal(parseOpenAiBillingReading(payload, now), undefined, JSON.stringify(payload));
  assert.deepEqual(parseOpenAiBillingReading({ total_available: '0' }, now), { remainingUsd: 0 });
});

test('overdrawn balances count as nothing left, in JSON and in page text', () => {
  assert.deepEqual(parseOpenAiBillingReading({ total_available: -1 }, now), { remainingUsd: 0 });
  assert.deepEqual(parseOpenAiBillingReading({ total_available: '-12.5' }, now), { remainingUsd: 0 });
  assert.deepEqual(
    parseOpenAiBillingReading(
      { cadence: 'monthly', period_credit_amount_usd: 200, remaining_usd: -4, period_end: at(48) },
      now,
    ),
    { remainingUsd: 0, monthlyUsd: 200, expiresAt: at(48) },
  );
  // A negative JSON balance is a reading, so page text below it is not consulted instead.
  assert.deepEqual(parseOpenAiBillingReading([{ total_available: -3 }, 'Credit remaining US$50.00'], now), {
    remainingUsd: 0,
  });
  for (const text of [
    'Credit remaining -$12.50',
    'Credit remaining -US$12.50',
    'Credit balance -$ 12.50',
    'API credit balance −US$7.00',
    'Available credit $-3.00',
  ])
    assert.deepEqual(parseOpenAiBillingReading(text, now), { remainingUsd: 0 }, text);
});

test('spending bars and caps are never read as the balance; explicit balance labels are', () => {
  for (const text of [
    'Monthly spend $15.00 / $120.00',
    'Usage this month US$15.00 / US$120.00 remaining in budget',
    'Spend limit $120.00 · Used $15.00 / $120.00 credit left',
    'Organization budget $15.00 / $120.00',
  ])
    assert.equal(parseOpenAiBillingReading(text, now), undefined, text);
  assert.deepEqual(parseOpenAiBillingReading('Monthly spend $15.00 / $120.00  Credit balance $84.20', now), {
    remainingUsd: 84.2,
  });
  assert.deepEqual(parseOpenAiBillingReading('API credit balance US$31.00', now), { remainingUsd: 31 });
  assert.deepEqual(parseOpenAiBillingReading('Available credit $9.99', now), { remainingUsd: 9.99 });
  assert.deepEqual(parseOpenAiBillingReading('Grant $40.00 / $50.00 remaining', now), { remainingUsd: 40 });
});

test('a reading from the desktop app is validated again before it is trusted', () => {
  assert.deepEqual(validBillingReading({ remainingUsd: 1, monthlyUsd: 200, expiresAt: at(5) }), {
    remainingUsd: 1,
    monthlyUsd: 200,
    expiresAt: at(5),
  });
  for (const value of [
    undefined,
    { remainingUsd: '1' },
    { remainingUsd: -0.01 },
    { remainingUsd: Infinity },
    { remainingUsd: 1, monthlyUsd: 0 },
    { remainingUsd: 1, monthlyUsd: -5 },
    { remainingUsd: 1, expiresAt: 'soon' },
    { remainingUsd: 1, expiresAt: '1970-01-01T00:00:00Z' },
  ])
    assert.equal(validBillingReading(value), undefined, JSON.stringify(value));
});

test('login detection: auth host, login paths and a sign-in form without billing', () => {
  assert.equal(openAiBillingLoginRequired({ url: 'https://auth.openai.com/log-in' }), true);
  assert.equal(openAiBillingLoginRequired({ url: 'https://platform.openai.com/login?next=/billing' }), true);
  assert.equal(openAiBillingLoginRequired({ url: 'not a url' }), true);
  assert.equal(
    openAiBillingLoginRequired({
      url: 'https://platform.openai.com/settings/organization/billing/overview',
      text: 'Welcome back. Log in  Sign up  Continue with Google',
    }),
    true,
  );
  assert.equal(
    openAiBillingLoginRequired({
      url: 'https://platform.openai.com/settings/organization/billing/credit-grants',
      text: 'Billing  Credit grants  Credit remaining US$192.11',
    }),
    false,
  );
});

test('the billing profile is per card, and only API card IDs fit the partition pattern', () => {
  assert.equal(apiBillingPartition('api-openai'), 'persist:pugport-api-billing-api-openai');
  assert.ok(apiBillingTargetPattern.test('api-openai-2'));
  for (const id of ['openai', 'api-', 'api-OpenAI', 'api-openai/../x', `api-${'a'.repeat(41)}`])
    assert.equal(apiBillingTargetPattern.test(id), false, id);
});

const policy = (changes: Partial<ApiBudgetPolicy> = {}): ApiBudgetPolicy => ({
  ...apiBudgetPolicy(
    {
      limitUsd: 200,
      monthlyUsd: 200,
      expiresAt: at(24 * 20),
      perRunUsd: 2,
      maxConcurrentRuns: 2,
      burstConcurrentRuns: 6,
    },
    undefined,
    at(-24 * 10),
  ),
  preferExpiring: false,
  linkedAccountId: 'codex-pro',
  autoSync: true,
  autoSyncIntervalMinutes: 120,
  ...changes,
});
const view = (p: ApiBudgetPolicy, spentUsd: number, reservedUsd = 0) => apiBudgetView(p, spentUsd, reservedUsd, 0, now);

test('drift of $0.50 or more updates on an automatic check; less is left alone', () => {
  const current = policy();
  const small = reconcileBudgetReading({
    policy: current,
    view: view(current, 7.69),
    reading: { remainingUsd: 192, monthlyUsd: 200, expiresAt: current.expiresAt },
    at: at(),
  });
  assert.deepEqual(small, { action: 'unchanged', driftUsd: -0.31 });
  const drifted = reconcileBudgetReading({
    policy: current,
    view: view(current, 7.69),
    reading: { remainingUsd: 150.25, monthlyUsd: 200, expiresAt: current.expiresAt },
    at: at(),
  });
  assert.equal(drifted.action, 'updated');
  if (drifted.action !== 'updated') return;
  assert.equal(drifted.driftUsd, -42.06);
  // Every unrelated setting is kept; the local count starts again at the platform's balance.
  assert.deepEqual(drifted.policy, { ...current, limitUsd: 150.25, startedAt: at() });
  assert.equal(apiBudgetView(drifted.policy, 0, 0, 0, now).remainingUsd, 150.25);
});

test('a requested sync always applies the reading, even with no drift', () => {
  const current = policy();
  const result = reconcileBudgetReading({
    policy: current,
    view: view(current, 8),
    reading: { remainingUsd: 192 },
    force: true,
    at: at(),
  });
  assert.equal(result.action, 'updated');
  if (result.action === 'updated') assert.deepEqual(result.policy, { ...current, limitUsd: 192, startedAt: at() });
});

test('a run holding a reservation defers the reconcile, forced or not', () => {
  const current = policy();
  for (const force of [false, true])
    assert.deepEqual(
      reconcileBudgetReading({ policy: current, view: view(current, 8, 2), reading: { remainingUsd: 10 }, force }),
      { action: 'deferred', reason: 'in-flight' },
    );
});

test('a renewal time moved by a minute or more updates; seconds of difference do not', () => {
  const current = policy();
  const base = { policy: current, view: view(current, 0), at: at() };
  const close = new Date(Date.parse(current.expiresAt!) + 59_000).toISOString();
  assert.equal(
    reconcileBudgetReading({ ...base, reading: { remainingUsd: 200, expiresAt: close } }).action,
    'unchanged',
  );
  const moved = new Date(Date.parse(current.expiresAt!) + 60_000).toISOString();
  const result = reconcileBudgetReading({ ...base, reading: { remainingUsd: 200, expiresAt: moved } });
  assert.equal(result.action, 'updated');
  if (result.action === 'updated') assert.equal(result.policy.expiresAt, moved);
  // A renewal already in the past is never written: the monthly renewal would refill the card at once.
  const past = reconcileBudgetReading({ ...base, reading: { remainingUsd: 200, expiresAt: at(-1) } });
  assert.equal(past.action, 'unchanged');
});

test('a changed monthly grant updates; a monthly amount without any renewal date is not set', () => {
  const current = policy();
  const result = reconcileBudgetReading({
    policy: current,
    view: view(current, 0),
    reading: { remainingUsd: 200, monthlyUsd: 300 },
    at: at(),
  });
  assert.equal(result.action, 'updated');
  if (result.action === 'updated') assert.equal(result.policy.monthlyUsd, 300);
  const plain = apiBudgetPolicy({ limitUsd: 20 }, undefined, at(-1));
  const none = reconcileBudgetReading({
    policy: plain,
    view: view(plain, 0),
    reading: { remainingUsd: 20, monthlyUsd: 200 },
    at: at(),
  });
  assert.equal(none.action, 'unchanged');
});

test('zero or a balance below one reservation is stored cleanly and leaves the card used up', () => {
  const current = policy();
  for (const remainingUsd of [0, 0.3]) {
    const result = reconcileBudgetReading({
      policy: current,
      view: view(current, 0),
      reading: { remainingUsd },
      at: at(),
    });
    assert.equal(result.action, 'updated');
    if (result.action !== 'updated') continue;
    assert.equal(result.policy.limitUsd, remainingUsd);
    assert.equal(apiBudgetView(result.policy, 0, 0, 0, now).phase, 'exhausted');
    // Editing another field later keeps the synced balance instead of failing validation.
    const { startedAt: _startedAt, ...input } = result.policy;
    const edited = apiBudgetPolicy({ ...input, maxConcurrentRuns: 1 }, result.policy, at(1));
    assert.equal(edited.limitUsd, remainingUsd);
    assert.equal(edited.startedAt, result.policy.startedAt);
    // A person still cannot type an amount below one reservation.
    assert.throws(() => apiBudgetPolicy({ ...input, limitUsd: 0.2 }, result.policy, at(1)), /单次预留不能大于整个预算/);
  }
});

test('a card without a budget gets one at the platform balance with default settings', () => {
  const result = reconcileBudgetReading({
    policy: undefined,
    view: undefined,
    reading: { remainingUsd: 42 },
    at: at(),
  });
  assert.deepEqual(result, {
    action: 'updated',
    driftUsd: 42,
    policy: {
      limitUsd: 42,
      perRunUsd: 1,
      maxConcurrentRuns: 1,
      burstConcurrentRuns: 4,
      preferExpiring: true,
      startedAt: at(),
    },
  });
});

test('auto sync settings are validated and kept by ordinary edits', () => {
  const saved = apiBudgetPolicy({ limitUsd: 20, autoSync: true, autoSyncIntervalMinutes: 30 }, undefined, at());
  assert.equal(saved.autoSync, true);
  assert.equal(saved.autoSyncIntervalMinutes, 30);
  for (const autoSyncIntervalMinutes of [14, 1441, 30.5])
    assert.throws(() => apiBudgetPolicy({ autoSyncIntervalMinutes }));
  assert.throws(() => apiBudgetPolicy({ autoSync: 'yes' }));
});

test('key-based USD balances: OpenRouter and Moonshot read through fetchBalance; CNY cards are not synced', async () => {
  const replies: Record<string, unknown> = {
    'https://openrouter.ai/api/v1/credits': { data: { total_credits: 50, total_usage: 12.345 } },
    'https://api.moonshot.ai/v1/users/me/balance': { data: { available_balance: 7.5 } },
  };
  const fake = (async (url: string) =>
    new Response(JSON.stringify(replies[url]), { headers: { 'content-type': 'application/json' } })) as typeof fetch;
  const openrouter = await fetchBalance(apiPreset('openrouter')!, 'sk-fixture', fake, () => new Date(now));
  assert.deepEqual(usdBalanceReading(openrouter), { remainingUsd: 37.655 });
  const moonshot = await fetchBalance(apiPreset('moonshot')!, 'sk-fixture', fake, () => new Date(now));
  assert.deepEqual(usdBalanceReading(moonshot), { remainingUsd: 7.5 });
  assert.equal(usdBalanceReading({ observedAt: at(), amounts: [{ currency: 'CNY', total: 10 }] }), undefined);
  assert.equal(usdBalanceReading({ observedAt: at(), error: 'Key 无效或没有权限。' }), undefined);
  assert.deepEqual(usdBalanceReading({ observedAt: at(), amounts: [{ currency: 'USD', total: -3 }] }), {
    remainingUsd: 0,
  });
  assert.equal(apiBudgetSyncSource('openrouter', 'USD'), 'api');
  assert.equal(apiBudgetSyncSource('moonshot', 'USD'), 'api');
  assert.equal(apiBudgetSyncSource('openai', 'USD'), 'openai-web');
  assert.equal(apiBudgetSyncSource('moonshot-cn', 'CNY'), undefined);
  assert.equal(apiBudgetSyncSource('deepseek', 'CNY'), undefined);
});

/** A bare controller with one API card, as tests/api-budget.test.ts builds them. */
function controllerWith(
  apiProvider: string,
  apiBudget: ApiBudgetPolicy | undefined,
  io: Controller['apiBudgetSyncIo'],
  active = new Map(),
) {
  const target: Record<string, unknown> = {
    id: `api-${apiProvider}`,
    provider: 'pi',
    gateway: 'api',
    apiProvider,
    enabled: true,
    ...(apiBudget ? { apiBudget } : {}),
  };
  const saved: Record<string, unknown> = {};
  const recorded: unknown[] = [];
  const controller = Object.assign(Object.create(Controller.prototype), {
    targets: [target],
    snapshots: [],
    active,
    clock: () => now,
    apiBalances: {},
    apiExtraUsage: {},
    apiBudgetSyncStates: {},
    apiBudgetSyncIo: io,
    targetGeneration: 0,
    store: {
      setConfig: (key: string, value: unknown) => (saved[key] = JSON.parse(JSON.stringify(value))),
      config: (_key: string, fallback: unknown) => fallback,
      db: { prepare: () => ({ all: () => [], get: () => undefined }) },
    },
    spendLedger: { recordBudget: (...args: unknown[]) => recorded.push(args), recordExtraUsage() {} },
    apiBudgetFor: (card: { apiBudget?: ApiBudgetPolicy }) => (card.apiBudget ? view(card.apiBudget, 0) : undefined),
    broadcast() {},
    emit() {},
    apiProviders: () => [],
  }) as Controller;
  return { controller, target, saved, recorded };
}

test('controller: OpenRouter sync reads the key-based balance, applies it and records the sync state', async () => {
  const current = apiBudgetPolicy({ limitUsd: 50, autoSync: true }, undefined, at(-24));
  const { controller, target, saved, recorded } = controllerWith('openrouter', current, {
    readKey: () => 'sk-fixture',
    fetchBalance: async () => ({ observedAt: at(), amounts: [{ currency: 'USD', total: 31.2 }] }),
  });
  await controller.syncApiBudget('api-openrouter');
  assert.deepEqual(target.apiBudget, { ...current, limitUsd: 31.2, startedAt: at() });
  const state = (saved.apiBudgetSyncStates as Record<string, any>)['api-openrouter'];
  assert.equal(state.status, 'synced');
  assert.equal(state.source, 'api');
  assert.equal(state.observedRemainingUsd, 31.2);
  assert.equal(state.driftUsd, -18.8);
  assert.equal(state.lastSyncedAt, at());
  assert.equal((recorded[0] as unknown[])[3], 'sync');
});

test('controller: OpenAI sync without the desktop app explains it and changes nothing', async () => {
  const current = policy();
  const { controller, target, saved } = controllerWith('openai', current, {
    bridge: {
      available: () => false,
      request: async () => assert.fail('no bridge request without the desktop app'),
    },
  });
  await controller.syncApiBudget('api-openai');
  assert.equal(target.apiBudget, current);
  const state = (saved.apiBudgetSyncStates as Record<string, any>)['api-openai'];
  assert.equal(state.status, 'error');
  assert.match(state.error, /PugPort 桌面版/);
});

test('controller: OpenAI login opens the sign-in window, a read reconciles, and an expired sign-in is reported', async () => {
  const requests: unknown[] = [];
  let reply: Record<string, unknown> = {
    ok: true,
    billing: { remainingUsd: 120.5, monthlyUsd: 200, expiresAt: at(24 * 25) },
  };
  const { controller, target, saved } = controllerWith('openai', policy(), {
    bridge: {
      available: () => true,
      request: async (request) => (requests.push(request), reply as never),
    },
  });
  await controller.syncApiBudget('api-openai', { openLogin: true });
  assert.deepEqual(requests, [{ action: 'openai-billing-login', targetId: 'api-openai' }]);
  const budget = target.apiBudget as ApiBudgetPolicy;
  assert.equal(budget.limitUsd, 120.5);
  assert.equal(budget.expiresAt, at(24 * 25));
  assert.equal(budget.linkedAccountId, 'codex-pro');
  let state = (saved.apiBudgetSyncStates as Record<string, any>)['api-openai'];
  assert.equal(state.connected, true);
  assert.equal(state.source, 'openai-web');

  reply = { ok: false, code: 'login-required' };
  await controller.syncApiBudget('api-openai', { automatic: true });
  assert.deepEqual(requests.at(-1), { action: 'openai-billing-read', targetId: 'api-openai' });
  state = (saved.apiBudgetSyncStates as Record<string, any>)['api-openai'];
  assert.equal(state.status, 'login-required');
  assert.equal(state.connected, undefined);
  assert.equal((target.apiBudget as ApiBudgetPolicy).limitUsd, 120.5, 'a failed read changes nothing');

  // A login-required card is skipped by the schedule until the user signs in again.
  assert.deepEqual(controller.apiBudgetSyncDue(now + 24 * 3_600_000), []);
});

test('controller: a reading with invented fields from the bridge is refused', async () => {
  const current = policy();
  const { controller, target, saved } = controllerWith('openai', current, {
    bridge: { available: () => true, request: async () => ({ ok: true, billing: { remainingUsd: -5 } }) as never },
  });
  await controller.syncApiBudget('api-openai');
  assert.equal(target.apiBudget, current);
  assert.equal((saved.apiBudgetSyncStates as Record<string, any>)['api-openai'].status, 'error');
});

test('controller schedule: only enabled opted-in cards past their interval and without running work are due', () => {
  const { controller, target } = controllerWith('openrouter', policy({ autoSyncIntervalMinutes: 60 }), {});
  const states = (controller as unknown as { apiBudgetSyncStates: Record<string, unknown> }).apiBudgetSyncStates;
  assert.deepEqual(controller.apiBudgetSyncDue(now), ['api-openrouter'], 'never checked: due');
  states['api-openrouter'] = { status: 'synced', lastCheckedAt: at(-0.5) };
  assert.deepEqual(controller.apiBudgetSyncDue(now), [], 'checked half an hour ago');
  states['api-openrouter'] = { status: 'synced', lastCheckedAt: at(-1) };
  assert.deepEqual(controller.apiBudgetSyncDue(now), ['api-openrouter']);
  (controller as unknown as { active: Map<string, unknown> }).active.set('run', {
    run: { route: { runtimeId: 'api-openrouter' } },
  });
  assert.deepEqual(controller.apiBudgetSyncDue(now), [], 'a running task holds the sync');
  (controller as unknown as { active: Map<string, unknown> }).active.clear();
  target.apiBudget = policy({ autoSync: false });
  assert.deepEqual(controller.apiBudgetSyncDue(now), [], 'opted out');
  target.apiBudget = policy();
  target.enabled = false;
  assert.deepEqual(controller.apiBudgetSyncDue(now), [], 'disabled card');
});

test('a saved renewal already past is dropped when the platform reports none, with its monthly credit and link', () => {
  const stale = policy({ expiresAt: at(-2) });
  const result = reconcileBudgetReading({
    policy: stale,
    view: view(stale, 0),
    reading: { remainingUsd: 55 },
    at: at(),
  });
  assert.equal(result.action, 'updated');
  if (result.action !== 'updated') return;
  assert.equal(result.policy.expiresAt, undefined);
  assert.equal(result.policy.monthlyUsd, undefined);
  assert.equal(result.policy.linkedAccountId, undefined);
  assert.equal(result.policy.perRunUsd, stale.perRunUsd);
  assert.equal(result.policy.autoSync, true);
  // The synced balance is usable, not expired, and the monthly renewal leaves it alone.
  assert.equal(apiBudgetView(result.policy, 0, 0, 0, now).phase, 'normal');
  assert.equal(renewedApiBudget(result.policy, now), undefined);
  // The result stays a valid saved policy for later edits.
  const { startedAt: _startedAt, ...input } = result.policy;
  assert.doesNotThrow(() => apiBudgetPolicy(input, result.policy, at(1)));
  // Even an automatic check with no balance drift replaces a stale expiry.
  const quiet = reconcileBudgetReading({
    policy: stale,
    view: view(stale, 145),
    reading: { remainingUsd: 55 },
    at: at(),
  });
  assert.equal(quiet.action, 'updated');
  // A one-off credit keeps no stale expiry either; a fresh observed renewal replaces it and keeps the monthly credit.
  const fresh = reconcileBudgetReading({
    policy: stale,
    view: view(stale, 0),
    reading: { remainingUsd: 55, expiresAt: at(24 * 30) },
    at: at(),
  });
  assert.equal(fresh.action, 'updated');
  if (fresh.action === 'updated') {
    assert.equal(fresh.policy.expiresAt, at(24 * 30));
    assert.equal(fresh.policy.monthlyUsd, 200);
    assert.equal(fresh.policy.linkedAccountId, 'codex-pro');
  }
});

test('controller race: a card already running is not read at all, and nothing changes', async () => {
  const current = apiBudgetPolicy({ limitUsd: 50 }, undefined, at(-24));
  let reads = 0;
  const active = new Map([['run', { run: { route: { runtimeId: 'api-openrouter' }, status: 'running' } }]]);
  const { controller, target, saved } = controllerWith(
    'openrouter',
    current,
    { readKey: () => 'sk-fixture', fetchBalance: async () => (reads++, { observedAt: at(), amounts: [] }) },
    active,
  );
  await controller.syncApiBudget('api-openrouter');
  assert.equal(reads, 0, 'the platform is not read while a run is going');
  assert.equal(target.apiBudget, current);
  const state = (saved.apiBudgetSyncStates as Record<string, any>)['api-openrouter'];
  assert.equal(state.status, 'idle');
  assert.match(state.error, /有任务在运行/);
});

test('controller race: run activity, new spend, a new run record or a run still going during the read defers', async () => {
  const scenarios: Record<string, (controller: any, active: Map<string, unknown>, spend: { usd: number }) => void> = {
    'a run started and finished': (controller) => controller.noteApiRunActivity('api-openrouter'),
    'voice tidying spent on the card': (controller) =>
      controller.recordApiExtraUsage('api-openrouter', { tokens: 10, costUsd: 0 }),
    'spend was recorded': (_controller, _active, spend) => void (spend.usd = 3.5),
    'a run is now going': (_controller, active) =>
      void active.set('run', { run: { route: { runtimeId: 'api-openrouter' }, status: 'running' } }),
  };
  for (const [name, during] of Object.entries(scenarios)) {
    const current = apiBudgetPolicy({ limitUsd: 50 }, undefined, at(-24));
    const active = new Map<string, unknown>();
    const spend = { usd: 0 };
    let controller!: Controller;
    const built = controllerWith(
      'openrouter',
      current,
      {
        readKey: () => 'sk-fixture',
        fetchBalance: async () => {
          during(controller, active, spend);
          return { observedAt: at(), amounts: [{ currency: 'USD', total: 20 }] };
        },
      },
      active as never,
    );
    controller = Object.assign(built.controller, {
      apiBudgetFor: (card: { apiBudget?: ApiBudgetPolicy }) =>
        card.apiBudget ? view(card.apiBudget, spend.usd) : undefined,
    });
    await controller.syncApiBudget('api-openrouter');
    assert.equal(built.target.apiBudget, current, `${name}: the budget is untouched`);
    const state = (built.saved.apiBudgetSyncStates as Record<string, any>)['api-openrouter'];
    assert.equal(state.status, 'idle', name);
    assert.equal(state.observedRemainingUsd, 20, `${name}: the reading is still shown`);
    assert.match(state.error, /结束后再校准余额/, name);
  }

  // A run whose record starts at or after the read began defers too (checked in the usage table).
  const current = apiBudgetPolicy({ limitUsd: 50 }, undefined, at(-24));
  const queries: unknown[][] = [];
  const built = controllerWith('openrouter', current, {
    readKey: () => 'sk-fixture',
    fetchBalance: async () => ({ observedAt: at(), amounts: [{ currency: 'USD', total: 20 }] }),
  });
  (built.controller as any).store.db = {
    prepare: (sql: string) => ({
      get: (...args: unknown[]) => (sql.includes('usage_runs') ? (queries.push(args), { 1: 1 }) : undefined),
      all: () => [],
    }),
  };
  await built.controller.syncApiBudget('api-openrouter');
  assert.equal(built.target.apiBudget, current);
  assert.deepEqual(queries, [['api-openrouter', at()]]);

  // Without any activity the same read applies.
  const quiet = controllerWith('openrouter', current, {
    readKey: () => 'sk-fixture',
    fetchBalance: async () => ({ observedAt: at(), amounts: [{ currency: 'USD', total: 20 }] }),
  });
  await quiet.controller.syncApiBudget('api-openrouter');
  assert.equal((quiet.target.apiBudget as ApiBudgetPolicy).limitUsd, 20);
});
