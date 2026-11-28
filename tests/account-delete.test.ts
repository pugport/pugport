import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { allowedOrigin, createDeleteAccountHandler } from '../supabase/functions/_shared/account-delete.ts';

const userId = '00000000-0000-4000-8000-0000000000aa';
const nowMs = Date.UTC(2026, 10, 28, 12, 0, 0);
const nowSeconds = nowMs / 1000;
const token = (payload: Record<string, unknown>) =>
  `e30.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.synthetic-signature`;
const fresh = token({ sub: userId, amr: [{ method: 'oauth', timestamp: nowSeconds - 60 }] });

type Call = { url: string; method: string; authorization: string | null; apikey: string | null; body?: string };
function backend(answers: Partial<Record<'user' | 'cleanup' | 'delete', Response>> = {}) {
  const calls: Call[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const headers = new Headers(init?.headers);
    calls.push({
      url: String(input),
      method: init?.method ?? 'GET',
      authorization: headers.get('authorization'),
      apikey: headers.get('apikey'),
      ...(init?.body ? { body: String(init.body) } : {}),
    });
    assert.equal(init?.redirect, 'error');
    const url = String(input);
    if (url.endsWith('/auth/v1/user')) return answers.user ?? Response.json({ id: userId });
    if (url.endsWith('/rest/v1/rpc/delete_account_data')) return answers.cleanup ?? new Response(null, { status: 204 });
    if (url.includes('/auth/v1/admin/users/')) return answers.delete ?? Response.json({});
    throw Error(`unexpected ${url}`);
  };
  const handler = createDeleteAccountHandler({
    url: 'https://synthetic.invalid/',
    serviceKey: 'synthetic-service-key',
    fetch,
    now: () => nowMs,
  });
  return { calls, handler };
}
const post = (bearer?: string, origin: string | null = 'https://account.pugport.com', method = 'POST') =>
  new Request('https://synthetic.invalid/functions/v1/delete-account', {
    method,
    headers: {
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
      ...(origin ? { origin } : {}),
    },
  });

test('CORS allows only the account console and loopback dev origins', async () => {
  for (const origin of [
    'https://account.pugport.com',
    'http://127.0.0.1:4321',
    'http://localhost:5173',
    'http://localhost',
  ])
    assert.ok(allowedOrigin(origin), origin);
  for (const origin of [
    'http://account.pugport.com',
    'https://account.pugport.com.evil.example',
    'https://evil.example',
    'http://localhost.evil.example',
    'http://127.0.0.1.evil.example:80',
    'https://localhost:5173',
    'null',
  ])
    assert.ok(!allowedOrigin(origin), origin);

  const { calls, handler } = backend();
  const preflight = await handler(post(undefined, 'http://localhost:5173', 'OPTIONS'));
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get('access-control-allow-origin'), 'http://localhost:5173');
  assert.match(preflight.headers.get('access-control-allow-headers')!, /authorization/);
  assert.equal(preflight.headers.get('vary'), 'Origin');
  const foreign = await handler(post(fresh, 'https://evil.example'));
  assert.equal(foreign.status, 403);
  assert.deepEqual(await foreign.json(), { error: 'origin_not_allowed' });
  assert.equal(foreign.headers.get('access-control-allow-origin'), null);
  assert.equal(calls.length, 0);
  const wrongMethod = await handler(post(fresh, 'https://account.pugport.com', 'GET'));
  assert.equal(wrongMethod.status, 405);
  assert.equal(calls.length, 0);
});

test('a fresh Google sign-in deletes the data, then the user, with the service key', async () => {
  const { calls, handler } = backend();
  const response = await handler(post(fresh));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { deleted: true });
  assert.equal(response.headers.get('access-control-allow-origin'), 'https://account.pugport.com');
  assert.deepEqual(
    calls.map((call) => `${call.method} ${new URL(call.url).pathname}`),
    ['GET /auth/v1/user', 'POST /rest/v1/rpc/delete_account_data', `DELETE /auth/v1/admin/users/${userId}`],
  );
  // The user's token only proves the session; the privileged calls never carry it.
  assert.equal(calls[0].authorization, `Bearer ${fresh}`);
  for (const call of calls.slice(1)) assert.equal(call.authorization, 'Bearer synthetic-service-key');
  for (const call of calls) assert.equal(call.apikey, 'synthetic-service-key');
  assert.deepEqual(JSON.parse(calls[1].body!), { p_user: userId });
  assert.deepEqual(JSON.parse(calls[2].body!), { should_soft_delete: false });
  // A request without Origin (not a browser page) still needs the session check.
  assert.equal((await backend().handler(post(fresh, null))).status, 200);
});

test('a stale, missing or non-OAuth sign-in needs re-authentication and deletes nothing', async () => {
  const cases = [
    token({ sub: userId, amr: [{ method: 'oauth', timestamp: nowSeconds - 301 }] }),
    token({ sub: userId }),
    token({ sub: userId, amr: [{ method: 'password', timestamp: nowSeconds - 10 }] }),
    token({ sub: userId, amr: [{ method: 'otp', timestamp: nowSeconds }] }),
    token({ sub: userId, amr: [{ method: 'oauth', timestamp: nowSeconds + 3600 }] }),
    token({ sub: userId, amr: [{ method: 'oauth', timestamp: 'recent' }] }),
  ];
  for (const stale of cases) {
    const { calls, handler } = backend();
    const response = await handler(post(stale));
    assert.equal(response.status, 401);
    assert.deepEqual(await response.json(), { error: 'reauth_required' });
    assert.deepEqual(
      calls.map((call) => new URL(call.url).pathname),
      ['/auth/v1/user'],
    );
  }
  // The newest OAuth entry counts, as after a refresh that keeps an older one.
  const mixed = token({
    sub: userId,
    amr: [
      { method: 'oauth', timestamp: nowSeconds - 4000 },
      { method: 'oauth', timestamp: nowSeconds - 299 },
    ],
  });
  assert.equal((await backend().handler(post(mixed))).status, 200);
});

test('missing, revoked or mismatched sessions are refused before any privileged call', async () => {
  for (const [bearer, answers] of [
    [undefined, {}],
    ['not a token', {}],
    [fresh, { user: Response.json({ code: 403, error_code: 'session_not_found' }, { status: 403 }) }],
    [fresh, { user: Response.json({}, { status: 401 }) }],
    [token({ sub: 'someone-else', amr: [{ method: 'oauth', timestamp: nowSeconds }] }), {}],
    [fresh, { user: Response.json({ id: 'not-a-uuid' }) }],
  ] as const) {
    const { calls, handler } = backend(answers);
    const response = await handler(post(bearer));
    assert.equal(response.status, 401, String(bearer));
    assert.deepEqual(await response.json(), { error: 'auth_required' });
    assert.ok(calls.every((call) => new URL(call.url).pathname === '/auth/v1/user'));
  }
});

test('a refused Vault cleanup keeps the account; other failures report without details', async () => {
  const vault = backend({
    cleanup: Response.json({ code: 'P0001', message: 'VAULT_CLEANUP_FAILED' }, { status: 400 }),
  });
  const kept = await vault.handler(post(fresh));
  assert.equal(kept.status, 500);
  assert.deepEqual(await kept.json(), { error: 'cleanup_failed' });
  assert.ok(!vault.calls.some((call) => call.url.includes('/admin/users/')));

  const rpcDown = await backend({ cleanup: new Response('internal detail', { status: 503 }) }).handler(post(fresh));
  assert.equal(rpcDown.status, 502);
  assert.deepEqual(await rpcDown.json(), { error: 'service_unavailable' });
  const authDown = await backend({ user: new Response('', { status: 500 }) }).handler(post(fresh));
  assert.equal(authDown.status, 502);
  const deleteDown = await backend({ delete: new Response('internal detail', { status: 500 }) }).handler(post(fresh));
  assert.equal(deleteDown.status, 502);
  assert.deepEqual(await deleteDown.json(), { error: 'delete_failed' });
  assert.equal((await backend({ delete: new Response('', { status: 404 }) }).handler(post(fresh))).status, 200);
  // The user delete may fail after the data is gone: the page must not read that as nothing deleted.
  const lost = await createDeleteAccountHandler({
    url: 'https://synthetic.invalid',
    serviceKey: 'synthetic-service-key',
    now: () => nowMs,
    fetch: async (input) => {
      const url = String(input);
      if (url.endsWith('/auth/v1/user')) return Response.json({ id: userId });
      if (url.includes('/admin/users/')) throw new TypeError('network');
      return new Response(null, { status: 204 });
    },
  })(post(fresh));
  assert.equal(lost.status, 502);
  assert.deepEqual(await lost.json(), { error: 'delete_failed' });
});

test('the function skips the gateway JWT check and reads only the default secrets', async () => {
  const config = await readFile(new URL('../supabase/config.toml', import.meta.url), 'utf8');
  assert.match(config, /\[functions\.delete-account\]\nverify_jwt = false/);
  const entry = await readFile(new URL('../supabase/functions/delete-account/index.ts', import.meta.url), 'utf8');
  assert.deepEqual([...entry.matchAll(/Deno\.env\.get\('(\w+)'\)/g)].map((match) => match[1]).sort(), [
    'SUPABASE_SERVICE_ROLE_KEY',
    'SUPABASE_URL',
  ]);
});
