import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test, type TestContext } from 'node:test';
import express from 'express';
import { parseArgs } from '../src/cli/args.ts';
import {
  budgetJson,
  budgetText,
  budgetUpdate,
  findBudgetCard,
  localTime,
  parseExpiry,
  runBudget,
  type BudgetCommand,
} from '../src/cli/budget.ts';
import { BackendError, PugPortClient } from '../src/cli/client.ts';
import { run } from '../src/cli/run.ts';
import { callerGuards } from '../src/server/caller-identity.ts';
import { localApiGuard, ownerApiGuard } from '../src/server/local-api-guard.ts';
import { publishSessionToken } from '../src/server/platform/desktop-endpoint.ts';
import type { ApiProviderView } from '../src/shared/api-providers.ts';
import { listenForFetch } from './helpers/fetch-port.ts';

const openai: ApiProviderView = {
  targetId: 'api-openai',
  preset: 'openai',
  label: 'OpenAI Pro',
  enabled: true,
  console: 'https://platform.openai.com',
  currency: 'USD',
  budget: {
    policy: {
      limitUsd: 200,
      monthlyUsd: 200,
      expiresAt: '2026-12-12T21:24:52.000Z',
      perRunUsd: 2,
      maxConcurrentRuns: 3,
      burstConcurrentRuns: 6,
      preferExpiring: false,
      linkedAccountId: 'codex-synthetic',
      startedAt: '2026-11-12T21:24:52.000Z',
    },
    spentUsd: 116,
    reservedUsd: 0,
    remainingUsd: 84,
    unreportedRuns: 0,
    phase: 'normal',
    maxConcurrentRuns: 3,
  },
};
const deepseek: ApiProviderView = {
  targetId: 'api-deepseek',
  preset: 'deepseek',
  label: 'DeepSeek',
  enabled: true,
  console: 'https://platform.deepseek.com',
  currency: 'CNY',
};
const twin = (id: string): ApiProviderView => ({ ...deepseek, targetId: id, label: 'Twin' });
const free: ApiProviderView = { ...deepseek, targetId: 'free-synthetic', label: 'Free', tier: 'free' };
const cards = [openai, deepseek, free];

test('pugport budget arguments: list, a card name with spaces, both flag spellings and clear errors', () => {
  assert.deepEqual(parseArgs(['budget']), { kind: 'budget' });
  assert.deepEqual(parseArgs(['budget', '--json']), { kind: 'budget', json: true });
  assert.deepEqual(parseArgs(['budget', '--help']), { kind: 'help' });
  assert.deepEqual(
    parseArgs([
      'budget',
      'OpenAI',
      'Pro',
      '--limit',
      '84.5',
      '--monthly=200',
      '--expires',
      '2026-12-12T21:24:52Z',
      '--per-run',
      '1.25',
      '--reset',
      '--json',
    ]),
    {
      kind: 'budget',
      card: 'OpenAI Pro',
      limitUsd: 84.5,
      monthlyUsd: 200,
      expiresAt: '2026-12-12T21:24:52.000Z',
      perRunUsd: 1.25,
      reset: true,
      json: true,
    },
  );
  assert.deepEqual(parseArgs(['budget', 'api-openai']), { kind: 'budget', card: 'api-openai' });
  for (const [argv, message] of [
    [['budget', '--limit', '84'], /请写要修改的 API 卡/],
    [['budget', '--reset'], /请写要修改的 API 卡/],
    [['budget', 'x', '--limit'], /--limit 后面要写大于 0 的美元金额/],
    [['budget', 'x', '--limit', '-5'], /--limit 后面要写大于 0 的美元金额/],
    [['budget', 'x', '--monthly', '0'], /--monthly 后面要写大于 0/],
    [['budget', 'x', '--per-run', '1e3'], /--per-run 后面要写大于 0/],
    [['budget', 'x', '--limit', 'NaN'], /--limit/],
    [['budget', 'x', '--expires', 'next friday'], /--expires 的格式/],
    [['budget', 'x', '--expires'], /--expires 的格式/],
    [['budget', 'x', '--reset=1'], /不认识：--reset=1/],
    [['budget', 'x', '--limt', '5'], /不认识：--limt/],
    [['budget', '--sync'], /请写要同步的 API 卡/],
    [['budget', 'x', '--sync', '--limit', '5'], /--sync 直接读取平台余额/],
    [['budget', 'x', '--sync', '--reset'], /--sync 直接读取平台余额/],
    [['budget', 'x', '--sync=1'], /不认识：--sync=1/],
  ] as const) {
    const parsed = parseArgs(argv);
    assert.equal(parsed.kind, 'error', argv.join(' '));
    assert.match((parsed as { message: string }).message, message, argv.join(' '));
  }
});

test('--expires takes ISO with an offset, a local time on this computer or a date alone, as ISO UTC', () => {
  assert.equal(parseExpiry('2026-12-12T21:24:52Z'), '2026-12-12T21:24:52.000Z');
  assert.equal(parseExpiry('2026-12-12t21:24:52.5z'), '2026-12-12T21:24:52.500Z');
  assert.equal(parseExpiry('2026-12-12T16:24:52-05:00'), '2026-12-12T21:24:52.000Z');
  assert.equal(parseExpiry('2026-12-13T05:24+0800'), '2026-12-12T21:24:00.000Z');
  assert.equal(parseExpiry('2026-12-12 16:24'), new Date(2026, 11, 12, 16, 24).toISOString());
  assert.equal(parseExpiry('2026-12-12T16:24'), new Date(2026, 11, 12, 16, 24).toISOString());
  assert.equal(parseExpiry(' 2026-12-12 16:24:07 '), new Date(2026, 11, 12, 16, 24, 7).toISOString());
  assert.equal(parseExpiry('2026-12-12'), new Date(2026, 11, 12).toISOString(), 'a date alone is local midnight');
  for (const invalid of [
    '',
    'tomorrow',
    '2026-02-30',
    '2026-13-01',
    '2026-12-12 24:00',
    '2026-12-12 16:60',
    '2026-12-12Z',
    '2026-12-12T16:24+5',
    '2026-12-12T10:00+25:99',
    '2026-12-12T10:00+14:30',
    '2026-12-12T10:00-05:60',
    '12/12/2026',
    '1765574692',
  ])
    assert.equal(parseExpiry(invalid), undefined, invalid);
  assert.match(localTime('2026-12-12T21:24:52.000Z'), /^2026-12-1[23] \d{2}:\d{2}:52 \(UTC[+-]\d{2}:\d{2}\)$/);
});

test('a card is found by exact ID or by name in any letter case; free sources, ambiguity and typos are refused', () => {
  assert.equal(findBudgetCard(cards, 'api-openai'), openai);
  assert.equal(findBudgetCard(cards, 'openai pro'), openai);
  assert.equal(findBudgetCard(cards, '  OPENAI PRO '), openai);
  assert.equal(findBudgetCard([twin('a'), twin('b')], 'b').targetId, 'b', 'an exact ID settles a shared name');
  assert.throws(() => findBudgetCard([twin('a'), twin('b')], 'twin'), /有 2 张 API 卡都叫「twin」，请改用 ID：a、b/);
  assert.throws(
    () => findBudgetCard(cards, 'Free'),
    /找不到名字或 ID 是「Free」的 API 卡。现有：OpenAI Pro（api-openai）、DeepSeek/,
  );
  assert.throws(() => findBudgetCard(cards, 'OpenAI'), /找不到/);
  assert.throws(() => findBudgetCard([free], 'x'), /还没有可设预算的 API 卡/);
});

test('an update keeps every saved setting it does not name and leaves the period start to the server', () => {
  const command = (fields: Omit<BudgetCommand, 'kind'>): BudgetCommand => ({ kind: 'budget', card: 'x', ...fields });
  const { startedAt: _startedAt, ...saved } = openai.budget!.policy;
  assert.deepEqual(budgetUpdate(openai, command({ limitUsd: 84.5 })), { ...saved, limitUsd: 84.5 });
  assert.deepEqual(budgetUpdate(openai, command({ expiresAt: '2027-01-12T21:24:52.000Z', reset: true })), {
    ...saved,
    expiresAt: '2027-01-12T21:24:52.000Z',
    reset: true,
  });
  assert.deepEqual(budgetUpdate(openai, command({ perRunUsd: 0.5, monthlyUsd: 100 })), {
    ...saved,
    perRunUsd: 0.5,
    monthlyUsd: 100,
  });
  // A card without a budget sends only what was given; the server fills in its defaults.
  assert.deepEqual(budgetUpdate(deepseek, command({ limitUsd: 20 })), { limitUsd: 20 });
});

test('the budget list and a single card print balance, monthly credit and the exact renewal time', () => {
  const text = budgetText(openai);
  assert.match(text, /^OpenAI Pro（api-openai）\n/);
  assert.match(text, /剩余 \$84\.00 \/ \$200\.00 · 已用 \$116\.00 · 正常/);
  assert.match(text, /每月续期 \$200\.00/);
  assert.match(text, /下次续期 2026-12-1[23] \d{2}:\d{2}:52 \(UTC[+-]\d{2}:\d{2}\) · 2026-12-12T21:24:52\.000Z/);
  assert.equal(budgetText(deepseek), 'DeepSeek（api-deepseek）\n  没有设预算');
  assert.deepEqual(budgetJson(openai), {
    id: 'api-openai',
    label: 'OpenAI Pro',
    preset: 'openai',
    limitUsd: 200,
    monthlyUsd: 200,
    remainingUsd: 84,
    spentUsd: 116,
    reservedUsd: 0,
    perRunUsd: 2,
    expiresAt: '2026-12-12T21:24:52.000Z',
    startedAt: '2026-11-12T21:24:52.000Z',
    phase: 'normal',
  });
  assert.equal(budgetJson(deepseek).expiresAt, null);
});

test('runBudget lists without writing and saves one card with a merged PUT', async () => {
  const calls: { method: string; path: string; body?: unknown }[] = [];
  const updated: ApiProviderView = {
    ...openai,
    budget: {
      ...openai.budget!,
      policy: { ...openai.budget!.policy, limitUsd: 84.5, startedAt: '2026-12-11T00:00:00.000Z' },
      spentUsd: 0,
      remainingUsd: 84.5,
    },
  };
  const client = {
    get: async <T>(path: string) => (calls.push({ method: 'GET', path }), { apiProviders: cards } as T),
    put: async <T>(path: string, body?: unknown) => (
      calls.push({ method: 'PUT', path, body }),
      [updated, deepseek] as T
    ),
  };
  let printed = '';
  const out = (text: string) => void (printed += text);
  assert.equal(await runBudget(client, { kind: 'budget', json: true }, out), 0);
  assert.deepEqual(
    JSON.parse(printed).cards.map((card: { id: string }) => card.id),
    ['api-openai', 'api-deepseek'],
    'free sources are not listed',
  );
  printed = '';
  assert.equal(await runBudget(client, { kind: 'budget', card: 'openai pro' }, out), 0);
  assert.match(printed, /剩余 \$84\.00/);
  assert.deepEqual(
    calls.map((call) => call.method),
    ['GET', 'GET'],
    'listing and showing never write',
  );
  printed = '';
  await runBudget(client, { kind: 'budget', card: 'OpenAI Pro', limitUsd: 84.5, reset: true, json: true }, out);
  const { startedAt: _startedAt, ...saved } = openai.budget!.policy;
  assert.deepEqual(calls.at(-1), {
    method: 'PUT',
    path: '/api/api-providers/api-openai/budget',
    body: { ...saved, limitUsd: 84.5, reset: true },
  });
  assert.equal(JSON.parse(printed).remainingUsd, 84.5);
  assert.equal(JSON.parse(printed).expiresAt, '2026-12-12T21:24:52.000Z');
});

test('inside an executor, pugport budget still lists but refuses to change a budget before asking PugPort', async (t) => {
  const previous = process.env.PUGPORT_EXECUTOR;
  process.env.PUGPORT_EXECUTOR = '1';
  t.after(() => {
    if (previous === undefined) delete process.env.PUGPORT_EXECUTOR;
    else process.env.PUGPORT_EXECUTOR = previous;
  });
  let stderr = '';
  let requests = 0;
  const client = {
    health: async () => (requests++, true),
  } as unknown as PugPortClient;
  const code = await run(
    { kind: 'budget', card: 'OpenAI Pro', limitUsd: 1 },
    { client, stderr: { write: (text: string) => ((stderr += text), true) } as never, ensure: async () => {} },
  );
  assert.equal(code, 1);
  assert.match(stderr, /only the owner can change an API budget/);
  assert.equal(requests, 0);
});

/** The guards main.ts puts in front of the budget route, with a stand-in route that records what it saved. */
async function budgetServer(t: TestContext, executor: boolean | undefined) {
  const saved: unknown[] = [];
  const app = express();
  const hosts = new Set<string>();
  app.use(localApiGuard('synthetic-session', hosts, new Set()));
  app.use(ownerApiGuard('owner'));
  const { refuseExecutors } = callerGuards(async () => executor);
  app.use('/api/api-providers/:id/budget', express.json({ limit: '16kb', strict: false }));
  app.put('/api/api-providers/:id/budget', refuseExecutors);
  app.get('/api/state', (_req, res) => res.json({ apiProviders: cards }));
  app.put('/api/api-providers/:id/budget', (req, res) => {
    saved.push(req.body);
    res.json(cards);
  });
  const server = await listenForFetch(app);
  t.after(() => new Promise<void>((done) => server.close(() => done())));
  const port = (server.address() as { port: number }).port;
  hosts.add(`127.0.0.1:${port}`);
  t.after(publishSessionToken('synthetic-session', port));
  const put = (headers: Record<string, string> = {}) =>
    fetch(`http://127.0.0.1:${port}/api/api-providers/api-openai/budget`, {
      method: 'PUT',
      headers: { 'x-agent-token': 'synthetic-session', 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ limitUsd: 1 }),
    });
  return { port, saved, put };
}

test('the owner terminal may set an API budget with its session token; PugPort executors and unknown callers may not', async (t) => {
  // The caller check is cached per connection, so each kind of caller gets its own server.
  const terminal = await budgetServer(t, false);
  let printed = '';
  const client = new PugPortClient(terminal.port);
  await runBudget(
    client,
    { kind: 'budget', card: 'openai pro', expiresAt: '2027-01-12T21:24:52.000Z' },
    (text) => void (printed += text),
  );
  const { startedAt: _startedAt, ...policy } = openai.budget!.policy;
  assert.deepEqual(terminal.saved, [{ ...policy, expiresAt: '2027-01-12T21:24:52.000Z' }]);
  assert.match(printed, /OpenAI Pro（api-openai）/);
  assert.equal((await terminal.put({ 'x-pugport-executor': '1' })).status, 403, 'an executor saying so is refused');
  assert.equal((await terminal.put({ 'x-agent-token': 'wrong' })).status, 403, 'the session token is still required');

  const executor = await budgetServer(t, true);
  const refused = await executor.put();
  assert.equal(refused.status, 403, 'a process PugPort started is refused even without the header');
  assert.match((await refused.json()).error, /executors cannot act as the owner/);
  await assert.rejects(
    runBudget(new PugPortClient(executor.port), { kind: 'budget', card: 'api-openai', limitUsd: 1 }, () => {}),
    (error: unknown) => error instanceof BackendError && error.status === 403,
  );
  assert.equal((await executor.put({ 'x-pugport-owner': 'owner' })).status, 200, 'the desktop window still saves');
  assert.equal(executor.saved.length, 1);

  const unknown = await budgetServer(t, undefined);
  assert.equal((await unknown.put()).status, 503, 'a caller that cannot be identified is refused');
  assert.deepEqual(unknown.saved, []);

  // main.ts: the executor check runs before the budget handler, behind both guards.
  const source = readFileSync(new URL('../src/server/main.ts', import.meta.url), 'utf8');
  const refusal = source.indexOf("app.put('/api/api-providers/:id/budget', refuseExecutors);");
  assert.ok(refusal > source.indexOf('app.use(ownerApiGuard('));
  assert.ok(refusal > source.indexOf('app.use(localApiGuard('));
  assert.ok(refusal < source.indexOf("app.put('/api/api-providers/:id/budget', (req, res) => {"));
});

const synced: ApiProviderView = {
  ...openai,
  budget: {
    ...openai.budget!,
    policy: { ...openai.budget!.policy, limitUsd: 192.11, expiresAt: '2027-01-12T21:24:52.000Z' },
    spentUsd: 0,
    remainingUsd: 192.11,
  },
  budgetSync: {
    status: 'synced',
    source: 'openai-web',
    connected: true,
    lastCheckedAt: '2026-12-11T12:00:00.000Z',
    lastSyncedAt: '2026-12-11T12:00:00.000Z',
    observedRemainingUsd: 192.11,
    observedMonthlyUsd: 200,
    observedExpiresAt: '2027-01-12T21:24:52.000Z',
    driftUsd: 108.11,
  },
};

test('pugport budget <card> --sync posts to the sync route and prints the balance and exact renewal time', async () => {
  assert.deepEqual(parseArgs(['budget', 'OpenAI', 'Pro', '--sync', '--json']), {
    kind: 'budget',
    card: 'OpenAI Pro',
    sync: true,
    json: true,
  });
  const calls: { method: string; path: string; body?: unknown }[] = [];
  let reply: ApiProviderView = synced;
  const client = {
    get: async <T>(path: string) => (calls.push({ method: 'GET', path }), { apiProviders: cards } as T),
    put: async <T>() => assert.fail('a sync never PUTs the budget') as T,
    post: async <T>(path: string, body?: unknown) => (calls.push({ method: 'POST', path, body }), [reply] as T),
  };
  let printed = '';
  const out = (text: string) => void (printed += text);
  assert.equal(await runBudget(client, { kind: 'budget', card: 'openai pro', sync: true }, out), 0);
  assert.deepEqual(calls.at(-1), { method: 'POST', path: '/api/api-providers/api-openai/budget/sync', body: {} });
  assert.match(printed, /剩余 \$192\.11 \/ \$192\.11/);
  assert.match(printed, /下次续期 .* · 2027-01-12T21:24:52\.000Z/);
  assert.match(printed, /已同步 .* · 平台余额 \$192\.11 · 每月 \$200\.00 · 续期 /);

  printed = '';
  assert.equal(await runBudget(client, { kind: 'budget', card: 'api-openai', sync: true, json: true }, out), 0);
  const json = JSON.parse(printed);
  assert.equal(json.remainingUsd, 192.11);
  assert.equal(json.expiresAt, '2027-01-12T21:24:52.000Z');
  assert.equal(json.sync.status, 'synced');
  assert.equal(json.sync.observedExpiresAt, '2027-01-12T21:24:52.000Z');

  // A sign-in that has expired is reported and fails the command.
  reply = {
    ...openai,
    budgetSync: { status: 'login-required', source: 'openai-web', error: '网页登录已过期，请重新登录同步。' },
  };
  printed = '';
  assert.equal(await runBudget(client, { kind: 'budget', card: 'api-openai', sync: true }, out), 1);
  assert.match(printed, /网页登录已过期.*连接并同步 OpenAI 余额/);
});

test('inside an executor, pugport budget --sync is refused before asking PugPort', async (t) => {
  const previous = process.env.PUGPORT_EXECUTOR;
  process.env.PUGPORT_EXECUTOR = '1';
  t.after(() => {
    if (previous === undefined) delete process.env.PUGPORT_EXECUTOR;
    else process.env.PUGPORT_EXECUTOR = previous;
  });
  let stderr = '';
  let requests = 0;
  const client = { health: async () => (requests++, true) } as unknown as PugPortClient;
  const code = await run(
    { kind: 'budget', card: 'OpenAI Pro', sync: true },
    { client, stderr: { write: (text: string) => ((stderr += text), true) } as never, ensure: async () => {} },
  );
  assert.equal(code, 1);
  assert.match(stderr, /only the owner can change an API budget/);
  assert.equal(requests, 0);
});

test('the sync route takes the owner terminal and desktop window but refuses PugPort executors', async (t) => {
  async function syncServer(executor: boolean | undefined) {
    const synced: unknown[] = [];
    const app = express();
    const hosts = new Set<string>();
    app.use(localApiGuard('synthetic-session', hosts, new Set()));
    app.use(ownerApiGuard('owner'));
    const { refuseExecutors } = callerGuards(async () => executor);
    app.use('/api/api-providers/:id/budget', express.json({ limit: '16kb', strict: false }));
    app.post('/api/api-providers/:id/budget/sync', refuseExecutors);
    app.get('/api/state', (_req, res) => res.json({ apiProviders: cards }));
    app.post('/api/api-providers/:id/budget/sync', (req, res) => {
      synced.push({ id: req.params.id, body: req.body });
      res.json([synced.length ? { ...openai, budgetSync: { status: 'synced' } } : openai]);
    });
    const server = await listenForFetch(app);
    t.after(() => new Promise<void>((done) => server.close(() => done())));
    const port = (server.address() as { port: number }).port;
    hosts.add(`127.0.0.1:${port}`);
    t.after(publishSessionToken('synthetic-session', port));
    const post = (headers: Record<string, string> = {}) =>
      fetch(`http://127.0.0.1:${port}/api/api-providers/api-openai/budget/sync`, {
        method: 'POST',
        headers: { 'x-agent-token': 'synthetic-session', 'content-type': 'application/json', ...headers },
        body: '{}',
      });
    return { port, synced, post };
  }
  const terminal = await syncServer(false);
  assert.equal(
    await runBudget(new PugPortClient(terminal.port), { kind: 'budget', card: 'api-openai', sync: true }, () => {}),
    0,
  );
  assert.deepEqual(terminal.synced, [{ id: 'api-openai', body: {} }]);
  assert.equal((await terminal.post({ 'x-pugport-executor': '1' })).status, 403, 'an executor saying so is refused');

  const executor = await syncServer(true);
  const refused = await executor.post();
  assert.equal(refused.status, 403, 'a process PugPort started is refused even without the header');
  await assert.rejects(
    runBudget(new PugPortClient(executor.port), { kind: 'budget', card: 'api-openai', sync: true }, () => {}),
    (error: unknown) => error instanceof BackendError && error.status === 403,
  );
  assert.equal((await executor.post({ 'x-pugport-owner': 'owner' })).status, 200, 'the desktop window still syncs');
  assert.equal(executor.synced.length, 1);

  const unknown = await syncServer(undefined);
  assert.equal((await unknown.post()).status, 503, 'a caller that cannot be identified is refused');
  assert.deepEqual(unknown.synced, []);

  // main.ts: the executor check runs before the sync handler, behind both guards.
  const source = readFileSync(new URL('../src/server/main.ts', import.meta.url), 'utf8');
  const refusal = source.indexOf("app.post('/api/api-providers/:id/budget/sync', refuseExecutors);");
  assert.ok(refusal > source.indexOf('app.use(ownerApiGuard('));
  assert.ok(refusal > source.indexOf('app.use(localApiGuard('));
  assert.ok(refusal < source.indexOf("app.post('/api/api-providers/:id/budget/sync', async (req, res) => {"));
});
