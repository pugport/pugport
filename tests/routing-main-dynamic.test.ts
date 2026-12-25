import assert from 'node:assert/strict';
import { test } from 'node:test';
import { quotaPoolKey, route, type RouteCapacity } from '../src/server/routing.ts';
import { apiBudgetPolicy, apiBudgetView } from '../src/server/api-budget.ts';
import { burnKey } from '../src/server/quota-history.ts';
import type { RunInput, RuntimeSnapshot, Settings } from '../src/shared/types.ts';

const now = Date.parse('2026-10-27T01:00:00Z');
const hour = 3_600_000;
const iso = (offset = 0) => new Date(now + offset).toISOString();
const settings: Settings = {
  refreshSeconds: 60,
  reservePercent: 10,
  maxQuotaAgeSeconds: 180,
  preferCli: false,
  routePreferencesEnabled: false,
  routeGoal: 'balanced',
  designProvider: 'claude',
  architectureProvider: 'codex',
  routineProvider: 'cursor',
  unknownQuotaPolicy: 'manual-only',
  defaultProjectPath: 'synthetic',
  maxConcurrentRuns: 8,
};
const input: RunInput = {
  prompt: 'Evaluate the project requirements',
  kind: 'general',
  projectPath: 'synthetic',
  suggestedTier: 'strong',
  suggestedEffort: 'high',
};
function runtime(
  id: string,
  provider: RuntimeSnapshot['provider'],
  left: number,
  reset = 7 * 24 * hour,
): RuntimeSnapshot {
  const model = provider === 'claude' ? 'claude-opus-4-6' : 'gpt-6-astra';
  return {
    id,
    provider,
    label: id,
    accountFingerprint: id,
    environment: 'native',
    installed: true,
    status: 'ready',
    models: [{ id: model, label: model, efforts: ['low', 'medium', 'high'] }],
    quota: {
      status: 'known',
      source: 'synthetic',
      observedAt: iso(),
      windows: [{ id: 'week', label: 'Week', usedPercent: 100 - left, resetsAt: iso(reset) }],
    },
    capabilities: { execute: true, resume: true, cancel: true, approvals: true },
    refreshedAt: iso(),
    ...(provider === 'pi' ? { gateway: 'api', apiProvider: id } : {}),
  };
}
const model = (id: string) => ({ id, label: id, efforts: ['low', 'medium', 'high'] });
const codexLight = () => ({ ...runtime('codex-light', 'codex', 90), models: [model('gpt-5.6-luna')] });
const capacity = (patch: Partial<RouteCapacity> = {}): RouteCapacity => ({
  reservations: new Map(),
  settlingPools: new Set(),
  ...patch,
});
const choose = (sources: RuntimeSnapshot[], cap = capacity(), patch: Partial<RunInput> = {}, config = settings) =>
  route({ ...input, ...patch }, sources, config, cap, now);

test('strong main tasks prefer Codex over Claude while quota remains usable', () => {
  const a = runtime('claude-a', 'claude', 50);
  const b = runtime('codex-b', 'codex', 90);
  assert.equal(choose([a, b]).runtimeId, b.id);
  assert.equal(choose([b, a]).runtimeId, b.id);
  b.quota.windows[0]!.usedPercent = 80;
  assert.equal(choose([a, b]).runtimeId, b.id);
});

test('new main tasks prefer idle same-tier accounts before reset urgency or more remaining quota', () => {
  for (const provider of ['claude', 'codex'] as const) {
    const busy = runtime('claude-busy', 'claude', 90, 0.5 * hour);
    const idle = runtime(`${provider}-idle`, provider, 40);
    const cap = capacity({ reservations: new Map([[quotaPoolKey(busy), 2]]) });
    assert.equal(choose([busy, idle], cap).runtimeId, idle.id);
    assert.match(choose([busy, idle], cap).reasons.join('\n'), /新任务.*负载.*额度/);
  }
});

test('lightweight new tasks prefer the idle Claude account when no free source is enabled for routing', () => {
  const busy = runtime('claude-busy', 'claude', 90, 0.5 * hour);
  const idle = runtime('claude-idle', 'claude', 40);
  const cap = capacity({ reservations: new Map([[quotaPoolKey(busy), 2]]) });
  const free = runtime('free-api', 'pi', 80);
  const patch = { automaticExecutors: [busy.id, idle.id] };
  for (const sources of [
    [busy, idle],
    [busy, idle, { ...free, costTier: 'free' as const }],
    [busy, idle, { ...free, apiProvider: 'ollama' }],
  ]) {
    const decision = choose(sources, cap, patch, { ...settings, routeGoal: 'save' });
    assert.equal(decision.runtimeId, idle.id);
    assert.match(decision.reasons.join('\n'), /新任务.*负载.*额度/);
  }
});

test('requested capability remains ahead of main-task load balancing', () => {
  const strong = runtime('codex-strong', 'codex', 80);
  const standard = runtime('claude-standard', 'claude', 90);
  standard.models = [{ id: 'claude-sonnet-4-6', label: 'Sonnet', efforts: ['medium', 'high'] }];
  const cap = capacity({ reservations: new Map([[quotaPoolKey(strong), 2]]) });
  assert.equal(choose([standard, strong], cap).runtimeId, strong.id);
});

test('strong main tasks prefer Codex before quota approaching reset', () => {
  const soon = runtime('claude-soon', 'claude', 30, 0.5 * hour);
  const later = runtime('codex-later', 'codex', 90);
  assert.equal(choose([soon, later]).runtimeId, later.id);
});

test('near-reset priority requires quota above the reserve in that window, not another window', () => {
  const soon = runtime('claude-soon', 'claude', 90);
  const healthy = runtime('claude-healthy', 'claude', 80);
  soon.quota.windows.push({
    id: 'five_hour',
    label: '5 hours',
    usedPercent: 96,
    resetsAt: iso(0.5 * hour),
    durationMinutes: 300,
  });
  const burn = new Map([
    [burnKey(soon.id, 'five_hour'), { account: '', perHour: 20, periods: 3 }],
    [burnKey(soon.id, 'week'), { account: '', perHour: 10, periods: 3 }],
    [burnKey(healthy.id, 'week'), { account: '', perHour: 10, periods: 3 }],
  ]);
  const patch: Partial<RunInput> = {
    suggestedTier: 'standard',
    suggestedEffort: 'medium',
    schedule: { estimatedMinutes: 5 },
  };
  const pick = () => choose([soon, healthy], capacity({ burn }), patch);
  assert.equal(pick().runtimeId, healthy.id, '4% is usable for short work, but is not a reset opportunity');
  assert.doesNotMatch(pick().reasons.join('\n'), /近期机会窗口内/);
  burn.clear();
  for (const left of [4, 10, 11, 30]) {
    soon.quota.windows[1]!.usedPercent = 100 - left;
    assert.equal(
      pick().runtimeId,
      left > settings.reservePercent ? soon.id : healthy.id,
      `${left}% with no burn history`,
    );
  }
  soon.quota.windows[1]!.usedPercent = 70;
  assert.equal(pick().runtimeId, soon.id, 'unused short-window quota still gets a reset opportunity');
  assert.match(pick().reasons.join('\n'), /近期机会窗口内/);
  soon.quota.windows[1]!.usedPercent = 96;
  burn.set(burnKey(soon.id, 'week'), { account: '', perHour: 0.5, periods: 3 });
  // Keep unrelated weekly waste below the normal waste-ranking threshold.
  assert.equal(pick().runtimeId, healthy.id, 'weekly waste must not validate an exhausted short-window opportunity');
  burn.clear();
  soon.quota.windows[0]!.resetsAt = iso((2 / 3) * hour);
  const laterHealthyWindow = pick();
  assert.equal(laterHealthyWindow.runtimeId, soon.id);
  const opportunity = laterHealthyWindow.reasons.find((reason) => reason.includes('近期机会窗口内'));
  assert.ok(
    opportunity?.includes(iso((2 / 3) * hour)),
    'a scarce earlier window must not hide a healthy later opportunity',
  );
  assert.ok(!opportunity?.includes(iso(0.5 * hour)), 'the scarce window itself remains ineligible');
});

test('valid native continuation stays ahead of another account or platform approaching reset', () => {
  for (const provider of ['claude', 'codex'] as const) {
    const current = runtime('claude-existing', 'claude', 70);
    const other = runtime(`${provider}-soon`, provider, 90, 0.5 * hour);
    const cap = capacity({ continuing: [{ runtimeId: current.id, accountFingerprint: current.accountFingerprint }] });
    const picked = choose([other, current], cap, { continuationRunId: 'prior' });
    assert.equal(picked.runtimeId, current.id);
    assert.match(picked.reasons.join('\n'), /续接本对话的原生会话/);
  }
});

test('continuation cannot bypass quota exhaustion or changed account identity', () => {
  const current = runtime('claude-existing', 'claude', 0, 0.5 * hour);
  const other = runtime('codex-other', 'codex', 90);
  const cap = capacity({ continuing: [{ runtimeId: current.id, accountFingerprint: current.accountFingerprint }] });
  assert.equal(choose([current, other], cap, { continuationRunId: 'prior' }).runtimeId, other.id);
  current.quota.windows[0]!.usedPercent = 30;
  current.quota.windows[0]!.resetsAt = iso(7 * 24 * hour);
  current.accountFingerprint = 'changed-login';
  assert.equal(choose([current, other], cap, { continuationRunId: 'prior' }).runtimeId, other.id);
});

test('manual choices and enabled platform preferences keep their priority', () => {
  const a = runtime('claude-a', 'claude', 50);
  const b = runtime('codex-b', 'codex', 90);
  const cap = capacity({ reservations: new Map([[quotaPoolKey(a), 1]]) });
  for (const pin of [
    { runtimeId: a.id },
    { provider: 'claude' as const },
    { model: a.models[0]!.id },
    {
      confirmedRoute: { runtimeId: a.id, model: a.models[0]!.id, effort: 'high' },
      runtimeId: a.id,
    },
  ])
    assert.equal(choose([a, b], cap, pin).runtimeId, a.id);
  assert.equal(
    choose(
      [a, b],
      cap,
      {},
      {
        ...settings,
        routePreferencesEnabled: true,
        routePolicy: { general: ['claude'] },
      },
    ).runtimeId,
    a.id,
  );
  assert.equal(
    choose([a, b], cap, {
      category: { id: 'research', confidence: 'high', reason: 'fixture' },
      routingRules: {
        version: 2,
        text: '',
        unparsed: [],
        updatedAt: iso(),
        rules: [
          {
            id: 'research',
            category: 'research',
            enabled: true,
            strict: true,
            source: 'manual',
            candidates: [{ runtimeId: a.id }],
          },
        ],
      },
    }).runtimeId,
    a.id,
  );
});

test('CLI-first and lightweight policies are not displaced by idle API capacity', () => {
  const cli = runtime('claude-cli', 'claude', 50);
  const api = runtime('paid-api', 'pi', 90);
  const cap = capacity({ reservations: new Map([[quotaPoolKey(cli), 1]]) });
  assert.equal(choose([cli, api], cap, { executionPolicy: 'cli-first' }).runtimeId, cli.id);
  assert.equal(choose([cli, api], cap, {}, { ...settings, routeGoal: 'save' }).runtimeId, cli.id);
  cli.models = [{ id: 'claude-sonnet-4-6', label: 'Sonnet', efforts: ['medium', 'high'] }];
  assert.equal(choose([cli, api], cap, { executionPolicy: 'cli-first' }).runtimeId, cli.id);
});

test('tier, continuation and expiry ordering stays consistent across all three-candidate permutations', () => {
  const current = runtime('claude-existing', 'claude', 40);
  current.models = [{ id: 'claude-sonnet-4-6', label: 'Sonnet', efforts: ['medium', 'high'] }];
  const sameTier = runtime('api-standard', 'pi', 90);
  const otherTier = runtime('api-strong', 'pi', 90);
  sameTier.models = [{ id: 'gpt-6-sol', label: 'Sol', efforts: ['medium', 'high'], price: { input: 1, output: 2 } }];
  otherTier.models[0]!.price = { input: 1, output: 2 };
  for (const [source, expires] of [
    [sameTier, 12 * hour],
    [otherTier, 48 * hour],
  ] as const)
    source.apiBudgetState = apiBudgetView(
      apiBudgetPolicy({ limitUsd: 20, expiresAt: iso(expires) }, undefined, iso(-10 * 24 * hour)),
      0,
      0,
      0,
      now,
    );
  const cap = capacity({ continuing: [{ runtimeId: current.id, accountFingerprint: current.accountFingerprint }] });
  const all = [current, sameTier, otherTier];
  const light = runtime('claude-light', 'claude', 90);
  light.models = [{ id: 'claude-haiku-4-5', label: 'Haiku', efforts: ['low'] }];
  const warm = { continuationContext: { tokens: 400_000, endedAt: iso(-60_000) } };
  for (const [sources, patch] of [
    [all, { suggestedTier: 'standard' }],
    [all, { suggestedTier: 'standard', ...warm }],
    // Holding a warm chat is one more fixed key: two accounts with the exact tier do not beat it in any order.
    [[current, light, codexLight()], { suggestedTier: 'light', ...warm }],
  ] as Array<[RuntimeSnapshot[], Partial<RunInput>]>)
    for (const a of sources)
      for (const b of sources.filter((item) => item !== a)) {
        const c = sources.find((item) => item !== a && item !== b)!;
        assert.equal(choose([a, b, c], cap, { ...patch, continuationRunId: 'prior' }).runtimeId, current.id);
      }
});

test('existing measured first-response evidence precedes quota only for eligible short chats', () => {
  const slow = runtime('claude-slow', 'claude', 90);
  const fast = runtime('codex-fast', 'codex', 50);
  const sources = [slow, fast];
  const cap = capacity({
    responseLatencyKeys: new Map(sources.map((s) => [s.id, s.id])),
    responseLatencySamples: sources.flatMap((s) =>
      [1, 2].map((n) => ({
        runId: `${s.id}-${n}`,
        runtimeId: s.id,
        key: s.id,
        model: s.models[0]!.id,
        effort: 'high',
        sessionMode: 'new' as const,
        observedAt: iso(-n),
        firstTextMs: s === fast ? 2000 : 20000,
      })),
    ),
  });
  assert.equal(choose(sources, cap, { latencySensitiveChat: true }).runtimeId, fast.id);
  assert.equal(choose(sources, cap).runtimeId, fast.id);
});

const rotate: Settings = { ...settings, accountStrategy: 'rotate' };
const fill: Settings = { ...settings, accountStrategy: 'fill' };

test('rotate gives a new chat to the account that has waited longest, whatever its quota or reset', () => {
  const a = runtime('codex-a', 'codex', 90, 2 * hour);
  const b = runtime('codex-b', 'codex', 40);
  const c = runtime('codex-c', 'codex', 60);
  const lastUsed = new Map([
    [a.id, now - hour],
    [b.id, now - 3 * hour],
    [c.id, now - 2 * hour],
  ]);
  const picked = choose([a, b, c], capacity({ lastUsed }), {}, rotate);
  assert.equal(picked.runtimeId, b.id);
  assert.match(picked.reasons.join('\n'), /轮流使用：这次轮到 codex-b/);
  // One full round visits every account once.
  const order: string[] = [];
  for (let turn = 1; turn <= 6; turn++) {
    const { runtimeId } = choose([a, b, c], capacity({ lastUsed }), {}, rotate);
    order.push(runtimeId);
    lastUsed.set(runtimeId, now + turn);
  }
  assert.deepEqual(order, [b.id, c.id, a.id, b.id, c.id, a.id]);
  // An account never used comes first; one below the reserve line is skipped.
  lastUsed.delete(c.id);
  assert.equal(choose([a, b, c], capacity({ lastUsed }), {}, rotate).runtimeId, c.id);
  c.quota.windows[0]!.usedPercent = 95;
  assert.notEqual(choose([a, b, c], capacity({ lastUsed }), {}, rotate).runtimeId, c.id);
});

test('fill finishes the first account in the user’s order before starting the next', () => {
  const a = runtime('codex-a', 'codex', 15);
  const b = runtime('codex-b', 'codex', 95, 2 * hour);
  const picked = choose([a, b], capacity(), {}, fill);
  assert.equal(picked.runtimeId, a.id);
  assert.match(picked.reasons.join('\n'), /用完一个再换：按账户顺序先用 codex-a/);
  // Also for light work, though only the second account has a model of just that tier.
  b.models.push(model('gpt-6-luna'));
  assert.equal(choose([a, b], capacity(), { suggestedTier: 'light', suggestedEffort: 'low' }, fill).runtimeId, a.id);
  a.quota.windows[0]!.usedPercent = 95;
  assert.equal(choose([a, b], capacity(), {}, fill).runtimeId, b.id);
});

test('taking turns mixes CLIs and never trades the requested capability for a turn', () => {
  const codex = runtime('codex-a', 'codex', 80);
  const claude = runtime('claude-a', 'claude', 80);
  const lastUsed = new Map([[codex.id, now - hour]]);
  assert.equal(choose([codex, claude], capacity({ lastUsed }), {}, rotate).runtimeId, claude.id);
  claude.models = [{ id: 'claude-sonnet-4-6', label: 'Sonnet', efforts: ['medium', 'high'] }];
  assert.equal(choose([codex, claude], capacity({ lastUsed }), {}, rotate).runtimeId, codex.id);
});

test('a chat with a session stays on its account in every mode, so its cache keeps working', () => {
  const a = runtime('codex-a', 'codex', 60);
  const b = runtime('codex-b', 'codex', 60);
  const cap = capacity({
    lastUsed: new Map([[b.id, now - 1000]]),
    continuing: [{ runtimeId: b.id, accountFingerprint: b.id }],
  });
  const patch = {
    continuationRunId: 'before',
    continuationContext: { tokens: 50_000, endedAt: iso(-60_000) },
  } as Partial<RunInput>;
  for (const config of [settings, rotate, fill]) assert.equal(choose([a, b], cap, patch, config).runtimeId, b.id);
});

/** A Claude subscription and an idle Codex account with whole catalogs, and a chat whose last turn ran on Claude. */
const home = () => ({
  ...runtime('claude-home', 'claude', 60),
  models: ['claude-haiku-4-5', 'claude-sonnet-4-6', 'claude-opus-4-6'].map(model),
});
const away = () => ({
  ...runtime('codex-away', 'codex', 90),
  models: ['gpt-5.6-luna', 'gpt-5.6-terra', 'gpt-6-astra'].map(model),
});
type Turn = { tokens?: number; minutesAgo?: number; model?: string; effort?: string; cold?: true };
/** Routes the chat's next message, `minutesAgo` after a turn on `model` left `tokens` of context on `claude-home`. */
const follow = (sources: RuntimeSnapshot[], patch: Partial<RunInput>, turn: Turn = {}, config = settings) =>
  choose(
    sources,
    capacity({
      continuing: [
        {
          runtimeId: 'claude-home',
          accountFingerprint: 'claude-home',
          model: turn.model ?? 'claude-opus-4-6',
          effort: turn.effort ?? 'high',
          tier: 'strong',
          ...(turn.cold ? { cold: true } : {}),
        },
      ],
    }),
    {
      continuationRunId: 'prior',
      continuationContext: { tokens: turn.tokens ?? 400_000, endedAt: iso(-(turn.minutesAgo ?? 20) * 60_000) },
      ...patch,
    },
    config,
  );
const light: Partial<RunInput> = { suggestedTier: 'light', suggestedEffort: 'low' };

test('a warm big chat judged light keeps its account, model and effort, and says why', () => {
  for (const sources of [
    [home(), away()],
    [away(), home()],
  ]) {
    const picked = follow(sources, light);
    assert.equal(picked.runtimeId, 'claude-home');
    assert.equal(picked.model, 'claude-opus-4-6');
    assert.equal(picked.effort, 'high');
    assert.equal(picked.targetTier, 'light');
    assert.deepEqual(picked.why, { tier: 'strong', cause: 'kept', from: 'light' });
    const reasons = picked.reasons.join('\n');
    assert.match(reasons, /上下文还在 claude-opus-4-6 的缓存里，继续用它；换模型要全部重读/);
    // The effort came with the model; whoever judged the message suggested a low one.
    assert.match(reasons, /自动思考强度：high/);
    assert.doesNotMatch(reasons, /调用方建议/);
    // The trace reads these words as the user's own pick.
    assert.doesNotMatch(reasons, /指定|固定|pinned/);
  }
  // Once the cache is cold, for a small context or in a session that cannot go on, the bigger model saves nothing.
  for (const turn of [{ minutesAgo: 61 }, { tokens: 49_000 }, { cold: true as const }]) {
    const picked = follow([home(), away()], light, turn);
    assert.equal(picked.runtimeId, 'claude-home');
    assert.equal(picked.model, 'claude-haiku-4-5');
    assert.equal(picked.effort, 'low');
    assert.deepEqual(picked.why, { tier: 'light', cause: 'judged' });
  }
});

test('a warm chat keeps its account even when only another one has a model of the exact tier', () => {
  const claude = { ...home(), models: ['claude-sonnet-4-6', 'claude-opus-4-6'].map(model) };
  const small = { tokens: 20_000 };
  assert.equal(follow([away(), claude], light, small).runtimeId, 'claude-home');
  assert.equal(follow([away(), claude], light, { ...small, minutesAgo: 61 }).runtimeId, 'codex-away');
  // Within one platform too.
  const other = { ...home(), id: 'claude-other', accountFingerprint: 'claude-other' };
  assert.equal(follow([other, claude], light, small).runtimeId, 'claude-home');
  const cold = follow([other, claude], light, { ...small, minutesAgo: 61 });
  assert.deepEqual([cold.runtimeId, cold.why?.moved], ['claude-other', 'tier']);
});

test('a warm chat still moves up when the message needs more', () => {
  const picked = follow([home(), away()], {}, { model: 'claude-sonnet-4-6', effort: 'low' });
  assert.equal(picked.runtimeId, 'claude-home');
  assert.equal(picked.model, 'claude-opus-4-6');
  assert.equal(picked.effort, 'high');
  assert.deepEqual(picked.why, { tier: 'strong', cause: 'judged' });
  // The model it has is enough, its effort is not: only the effort goes up.
  const effort = follow([home(), away()], {}, { effort: 'low' });
  assert.equal(effort.model, 'claude-opus-4-6');
  assert.equal(effort.effort, 'high');
  // An account without that tier loses the chat, however warm.
  const weak = { ...home(), models: [model('claude-sonnet-4-6')] };
  const moved = follow([weak, away()], {}, { model: 'claude-sonnet-4-6' });
  assert.equal(moved.runtimeId, 'codex-away');
  assert.deepEqual(moved.why, { tier: 'strong', cause: 'judged', moved: 'tier' });
});

test('a small file change on a warm Codex chat still gets the model that finishes it', () => {
  const codex = { ...away(), authMode: 'chatgpt' as const };
  const turn = (last: string) =>
    choose(
      [codex],
      capacity({ continuing: [{ runtimeId: codex.id, accountFingerprint: codex.id, model: last, effort: 'low' }] }),
      {
        ...light,
        prompt: 'Rename one label',
        permissionMode: 'workspace-write',
        requiresFileChanges: true,
        continuationRunId: 'prior',
        continuationContext: { tokens: 80_000, endedAt: iso(-60_000) },
      },
    ).model;
  assert.equal(turn('gpt-5.6-luna'), 'gpt-5.6-terra', 'the automatic pick is a step up, so nothing is kept');
  assert.equal(turn('gpt-6-astra'), 'gpt-6-astra');
});

test('the user asking for light work gets the light model, on the account the chat has', () => {
  const tierWhy = { tier: 'light' as const, cause: 'asked' as const };
  const picked = follow([home(), away()], { ...light, tierWhy });
  assert.equal(picked.runtimeId, 'claude-home');
  assert.equal(picked.model, 'claude-haiku-4-5');
  assert.equal(picked.effort, 'low');
  assert.deepEqual(picked.why, tierWhy);
});

test('a model whose own quota is below the reserve is not kept', () => {
  const claude = home();
  claude.quota.windows.push({
    id: 'opus-week',
    label: 'Opus week',
    usedPercent: 95,
    resetsAt: iso(3 * 24 * hour),
    durationMinutes: 10080,
    modelFamily: 'opus',
  });
  const picked = follow([claude, away()], light);
  assert.equal(picked.runtimeId, 'claude-home');
  assert.equal(picked.model, 'claude-haiku-4-5');
});

test('a warm big chat stays when only its last model or effort asks too much of the account', () => {
  const claude = (window: Partial<RuntimeSnapshot['quota']['windows'][number]>) => {
    const source = home();
    source.quota.windows.push({ id: 'extra', label: 'Extra', usedPercent: 0, resetsAt: null, ...window });
    return source;
  };
  // 4% left for five hours is enough for a light message, though not for a new long task at high effort.
  const short = claude({ usedPercent: 96, resetsAt: iso(3 * hour), durationMinutes: 300 });
  const nearlySpent = follow([short, away()], light);
  assert.deepEqual([nearlySpent.runtimeId, nearlySpent.model], ['claude-home', 'claude-opus-4-6']);
  // Opus alone is far ahead of its weekly plan: the account keeps the chat, on the model the message needs.
  const opusWeek = claude({
    usedPercent: 72,
    resetsAt: iso(4 * 24 * hour),
    durationMinutes: 10080,
    modelFamily: 'opus',
  });
  const ahead = follow([opusWeek, away()], light);
  assert.deepEqual([ahead.runtimeId, ahead.model, ahead.effort], ['claude-home', 'claude-haiku-4-5', 'low']);
  assert.deepEqual(ahead.why, { tier: 'light', cause: 'judged' });
});

test('a model or effort that only the user picks is not kept for the messages after it', () => {
  const claude = home();
  claude.models = ['claude-haiku-4-5', 'claude-opus-4-6', 'claude-fable-5-1'].map((id) => ({
    ...model(id),
    efforts: ['low', 'medium', 'high', 'max'],
  }));
  const next = (turn: Turn, config = settings) => {
    const picked = follow([claude, away()], light, turn, config);
    assert.equal(picked.runtimeId, 'claude-home');
    return [picked.model, picked.effort];
  };
  const fable = { model: 'claude-fable-5-1' };
  assert.deepEqual(next(fable), ['claude-haiku-4-5', 'low']);
  assert.deepEqual(next({ effort: 'max' }), ['claude-opus-4-6', 'low']);
  // Quality mode picks Fable by itself, so there it is worth its cache.
  assert.deepEqual(next(fable, { ...settings, routeGoal: 'quality' }), ['claude-fable-5-1', 'high']);
});

test('a warm chat leaves an account far ahead of plan for one on plan with a model that fits', () => {
  const week = (source: RuntimeSnapshot, usedPercent: number, days: number) => {
    Object.assign(source.quota.windows[0]!, { usedPercent, resetsAt: iso(days * 24 * hour), durationMinutes: 10080 });
    return source;
  };
  // 12% left for six days, against 95% for five.
  const claude = week({ ...home(), models: ['claude-sonnet-4-6', 'claude-opus-4-6'].map(model) }, 88, 6);
  const codex = week(away(), 5, 5);
  const moved = follow([claude, codex], light);
  assert.deepEqual([moved.runtimeId, moved.model], ['codex-away', 'gpt-5.6-luna']);
  assert.equal(moved.why?.moved, 'quota');
  // An account that has only a bigger model than this one is no better place.
  const bigger = { ...codex, models: [model('gpt-6-astra')] };
  assert.equal(follow([claude, bigger], light).runtimeId, 'claude-home');
});

test('in save mode too a chat leaves an account without a model for the message', () => {
  const weak = { ...home(), models: [model('claude-sonnet-4-6')] };
  const save: Settings = { ...settings, routeGoal: 'save' };
  const last = { model: 'claude-sonnet-4-6' };
  const moved = follow([weak, away()], {}, last, save);
  assert.deepEqual([moved.runtimeId, moved.model], ['codex-away', 'gpt-6-astra']);
  assert.equal(moved.why?.moved, 'tier');
  assert.equal(follow([weak, away()], { suggestedTier: 'standard' }, last, save).runtimeId, 'claude-home');
});

test('only the latest session holds the chat; an older one comes next, before accounts it never used', () => {
  const [latest, older, never] = ['codex-latest', 'codex-older', 'codex-never'].map((id, index) =>
    runtime(id, 'codex', 40 + index * 25),
  ) as [RuntimeSnapshot, RuntimeSnapshot, RuntimeSnapshot];
  const cap = capacity({
    continuing: [latest, older].map((s) => ({ runtimeId: s.id, accountFingerprint: s.accountFingerprint })),
  });
  const patch = {
    continuationRunId: 'prior',
    continuationContext: { tokens: 100_000, endedAt: iso(-60_000) },
  } as Partial<RunInput>;
  const pick = (sources: RuntimeSnapshot[]) => choose(sources, cap, patch).runtimeId;
  assert.equal(pick([never, older, latest]), latest.id);
  assert.equal(pick([latest, older, never]), latest.id);
  latest.quota.windows[0]!.usedPercent = 95;
  assert.equal(pick([never, older, latest]), older.id);
  assert.equal(pick([latest, older, never]), older.id);
  assert.equal(choose([latest, older, never], cap, patch).why?.moved, 'quota');
});

test('a chat that leaves its account carries the reason as data', () => {
  const moved = (change: (source: RuntimeSnapshot) => void, patch: Partial<RunInput> = {}) => {
    const source = home();
    change(source);
    const picked = follow([source, away()], patch);
    assert.equal(picked.runtimeId, 'codex-away');
    return picked.why?.moved;
  };
  assert.equal(
    moved((source) => (source.quota.windows[0]!.usedPercent = 100)),
    'quota',
  );
  assert.equal(
    moved((source) => (source.status = 'auth-required')),
    'unavailable',
  );
  // A cooldown waits like a used-up quota, but it is not one.
  assert.equal(
    moved(
      (source) =>
        (source.executorCooldown = {
          reason: 'failures',
          streak: 2,
          errorCode: 'runtime-process-closed',
          observedAt: iso(),
          retryAt: iso(60_000),
        }),
    ),
    'unavailable',
  );
  assert.equal(
    moved(() => undefined, { struggling: { general: ['claude-home'] } }),
    'failing',
  );
  assert.equal(follow([home(), away()], {}).why?.moved, undefined);
  // Without a chat to continue there is nothing to leave.
  assert.deepEqual(choose([home(), away()]).why, { tier: 'strong', cause: 'judged' });
});

test('the reason for the tier is passed on as given, and left out when the user chose the model', () => {
  const tierWhy = {
    tier: 'strong' as const,
    cause: 'again' as const,
    from: 'standard' as const,
    signals: ['sent again'],
  };
  assert.deepEqual(choose([home()], capacity(), { tierWhy }).why, tierWhy);
  // The router's own floor moved the tier: the given reason no longer describes it.
  assert.deepEqual(choose([home()], capacity(), { tierWhy: { tier: 'light', cause: 'asked' } }).why, {
    tier: 'strong',
    cause: 'judged',
  });
  assert.equal(choose([home()], capacity(), { model: 'claude-opus-4-6' }).why, undefined);
  assert.equal(
    choose([home()], capacity(), {
      runtimeId: 'claude-home',
      confirmedRoute: { runtimeId: 'claude-home', model: 'claude-opus-4-6', effort: 'high' },
    }).why,
    undefined,
  );
});
