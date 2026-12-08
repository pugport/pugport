import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import express from 'express';
import {
  APP_UPDATE_INTERVAL,
  APP_UPDATE_RETRY,
  AppUpdateCheck,
  appUpdateRoutes,
} from '../src/server/app-update-check.ts';
import { localApiGuard, ownerApiGuard } from '../src/server/local-api-guard.ts';
import { listenForFetch } from './helpers/fetch-port.ts';

function fixture(fetcher?: typeof fetch) {
  const db = new DatabaseSync(':memory:');
  const state = { now: 1000, enabled: true, calls: 0, changes: 0 };
  const check = new AppUpdateCheck(
    { db, enabled: () => state.enabled, changed: () => state.changes++ },
    {
      now: () => state.now,
      version: '0.0.34',
      mac: null,
      fetch: async (input, init) => {
        state.calls++;
        assert.equal(input, 'https://api.github.com/repos/pugport/pugport/releases/latest');
        assert.deepEqual(init?.headers, { Accept: 'application/vnd.github+json', 'User-Agent': 'PugPort' });
        assert.ok(init?.signal);
        assert.equal(init?.redirect, 'error');
        return fetcher
          ? fetcher(input, init)
          : Response.json({
              tag_name: 'v0.0.35',
              html_url: 'https://github.com/pugport/pugport/releases/tag/v0.0.35',
            });
      },
    },
  );
  const lastCheck = () =>
    (db.prepare('SELECT lastCheck FROM app_update_check').get() as { lastCheck: number } | undefined)?.lastCheck;
  return { db, state, check, lastCheck };
}

test('checks every 6 hours, records an answered check, and persists the throttle across restart', async () => {
  const f = fixture();
  const pending = f.check.tick();
  assert.equal(f.check.tick(), undefined);
  assert.equal(f.lastCheck(), undefined, 'nothing is recorded before the server answers');
  await pending;
  assert.equal(f.lastCheck(), 1000, 'the check counts from when it started');
  assert.equal(f.check.update?.version, '0.0.35');
  assert.equal(f.state.changes, 1);
  assert.equal(APP_UPDATE_INTERVAL, 6 * 60 * 60_000);
  f.state.now += 6 * 60 * 60_000 - 1;
  assert.equal(f.check.tick(), undefined);
  const restarted = new AppUpdateCheck(
    { db: f.db, enabled: () => true, changed: () => {} },
    {
      now: () => f.state.now,
      mac: null,
      fetch: async () => {
        throw new Error('unexpected request');
      },
    },
  );
  assert.equal(restarted.tick(), undefined);
  assert.equal(restarted.checksHourly(), false);
  f.state.now++;
  await f.check.tick();
  assert.equal(f.state.calls, 2);
  f.db.close();
});

test('disabled checks do not fetch or record a check', () => {
  const f = fixture();
  f.state.enabled = false;
  assert.equal(f.check.tick(), undefined);
  assert.equal(f.state.calls, 0);
  assert.equal(f.db.prepare('SELECT lastCheck FROM app_update_check').get(), undefined);
  f.db.close();
});

test('404, network failure and malformed bodies stay silent and retry after 5, 10, 20 … minutes, at most 6 hours', async () => {
  assert.equal(APP_UPDATE_RETRY, 5 * 60_000);
  for (const fetcher of [
    async () => new Response('', { status: 404 }),
    async () => {
      throw new Error('offline');
    },
    async () => new Response('not json'),
    async () => Response.json(null),
    async () => Response.json({ tag_name: 123, html_url: [] }),
  ] as (typeof fetch)[]) {
    const f = fixture(fetcher);
    await f.check.tick();
    assert.equal(f.check.update, undefined);
    assert.equal(f.state.changes, 0);
    assert.equal(f.lastCheck(), undefined, 'a failure is not a check');
    let calls = 1;
    for (const wait of [5, 10, 20, 40, 80, 160, 320, 360, 360]) {
      f.state.now += wait * 60_000 - 1;
      assert.equal(f.check.tick(), undefined, `waits ${wait} minutes`);
      f.state.now++;
      await f.check.tick();
      assert.equal(f.state.calls, ++calls, `retries after ${wait} minutes`);
    }
    f.db.close();
  }
  // One answer ends the faster retries: the next check waits the full interval.
  let fail = true;
  const f = fixture(async (input, init) =>
    fail
      ? new Response('', { status: 503 })
      : Response.json({ tag_name: 'v0.0.34', html_url: 'https://github.com/pugport/pugport/releases/tag/v0.0.34' }),
  );
  await f.check.tick();
  f.state.now += APP_UPDATE_RETRY;
  fail = false;
  await f.check.tick();
  assert.equal(f.state.calls, 2);
  assert.equal(f.lastCheck(), f.state.now);
  f.state.now += APP_UPDATE_INTERVAL - 1;
  assert.equal(f.check.tick(), undefined);
  f.state.now++;
  await f.check.tick();
  assert.equal(f.state.calls, 3);
  f.db.close();
});

test('accepts only newer plain numeric semver and the repository release URL', async () => {
  for (const [version, url, accepted] of [
    ['v0.0.35', 'https://github.com/pugport/pugport/releases/tag/v0.0.35', true],
    ['0.10.0', 'https://github.com/pugport/pugport/releases/tag/0.10.0', true],
    ['1.0.0', 'https://github.com/pugport/pugport/releases/tag/1.0.0', true],
    ['0.0.34', 'https://github.com/pugport/pugport/releases/tag/0.0.34', false],
    ['0.0.9', 'https://github.com/pugport/pugport/releases/tag/0.0.9', false],
    ['0.0.35-beta', 'https://github.com/pugport/pugport/releases/tag/0.0.35-beta', false],
    ['v0.0.35+build', 'https://github.com/pugport/pugport/releases/tag/x', false],
    ['v0.0.35', 'https://evil.example/pugport/pugport/releases/tag/x', false],
    ['v0.0.35', 'https://github.com/pugport/pugport/releases/../../evil', false],
    ['v0.0.35', 'https://github.com/pugport/pugport/releases-other/x', false],
  ] as const) {
    const f = fixture(async () => Response.json({ tag_name: version, html_url: url }));
    await f.check.tick();
    assert.equal(!!f.check.update, accepted, `${version} ${url}`);
    f.db.close();
  }
});

test('disabling while a request is in flight prevents publishing a notice', async () => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const f = fixture(async () => {
    await pending;
    return Response.json({ tag_name: '1.0.0', html_url: 'https://github.com/pugport/pugport/releases/tag/1.0.0' });
  });
  const checking = f.check.tick();
  f.state.enabled = false;
  release();
  await checking;
  assert.equal(f.check.update, undefined);
  assert.equal(f.state.changes, 0);
  f.db.close();
});

test('a manual check ignores the throttle and the switch, records its time and says what it found', async () => {
  let release = { tag_name: 'v0.0.34', html_url: 'https://github.com/pugport/pugport/releases/tag/v0.0.34' };
  const f = fixture(async () => Response.json(release));
  await f.check.tick();
  assert.equal(f.state.calls, 1);
  f.state.enabled = false;
  f.state.now += 60_000;
  assert.deepEqual(await f.check.checkNow(), { status: 'latest' });
  assert.equal(f.state.calls, 2, 'the 6-hour throttle does not apply to the user');
  assert.equal(f.db.prepare('SELECT lastCheck FROM app_update_check').get()?.lastCheck, f.state.now);
  f.state.enabled = true;
  f.state.now += 6 * 60 * 60_000 - 1;
  assert.equal(f.check.tick(), undefined, 'the next automatic check waits from the manual one');
  f.state.enabled = false;
  release = { tag_name: 'v0.0.35', html_url: 'https://github.com/pugport/pugport/releases/tag/v0.0.35' };
  const [first, second] = await Promise.all([f.check.checkNow(), f.check.checkNow()]);
  assert.deepEqual(first, { status: 'available', version: '0.0.35' });
  assert.equal(second, first, 'a second click joins the running check');
  assert.equal(f.state.calls, 3);
  assert.deepEqual(f.check.visible(), {
    version: '0.0.35',
    url: 'https://github.com/pugport/pugport/releases/tag/v0.0.35',
  });
  assert.equal(f.state.changes, 1);
  release = { tag_name: 'v0.0.34', html_url: 'https://github.com/pugport/pugport/releases/tag/v0.0.34' };
  assert.deepEqual(await f.check.checkNow(), { status: 'latest' });
  assert.equal(f.check.visible(), undefined, 'an up-to-date answer clears the old notice');
  assert.equal(f.state.changes, 2);
  f.db.close();
});

test('a manual check reports failures as errors, never as up to date, and records no check', async () => {
  for (const fetcher of [
    async () => new Response('', { status: 500 }),
    async () => {
      throw new Error('offline');
    },
    async () => Response.json({ tag_name: 'v0.0.35', html_url: 'https://evil.example/x' }),
  ] as (typeof fetch)[]) {
    const f = fixture(fetcher);
    assert.deepEqual(await f.check.checkNow(), { status: 'error' });
    assert.equal(f.check.update, undefined);
    assert.equal(f.lastCheck(), undefined);
    f.db.close();
  }
});

test('automatic results hide while the switch is off; manual ones stay', async () => {
  const f = fixture();
  await f.check.tick();
  assert.equal(f.check.visible()?.version, '0.0.35');
  f.state.enabled = false;
  assert.equal(f.check.visible(), undefined);
  await f.check.checkNow();
  assert.equal(f.check.visible()?.version, '0.0.35');
  f.db.close();
});

test('the check-now route is owner-only and returns the result', async (t) => {
  let checks = 0;
  const app = express();
  const hosts = new Set<string>();
  app.use(localApiGuard('token', hosts, new Set()));
  app.use(ownerApiGuard('owner'));
  app.use(express.json());
  appUpdateRoutes(app, {
    checkNow: async () => {
      checks++;
      return { status: 'available', version: '0.0.41' };
    },
  });
  const server = await listenForFetch(app);
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  hosts.add(new URL(base).host);
  const post = (headers: Record<string, string>) =>
    fetch(`${base}/api/app-update/check`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: '{}',
    });
  assert.equal((await post({})).status, 403);
  assert.equal((await post({ 'x-agent-token': 'token' })).status, 403);
  assert.equal((await post({ 'x-agent-token': 'token', 'x-pugport-owner': 'wrong' })).status, 403);
  assert.equal(checks, 0);
  const response = await post({ 'x-agent-token': 'token', 'x-pugport-owner': 'owner' });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { status: 'available', version: '0.0.41' });
  assert.equal(checks, 1);
});
