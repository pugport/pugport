import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkspaceStore } from '../src/server/workspace-store.ts';
import { AccountService } from '../src/server/account-service.ts';
import { MemorySyncRemote, PostgrestSyncRemote, SyncRemoteError } from '../src/server/account-sync-remote.ts';
import { RemoteServerMonitor } from '../src/server/remote-servers.ts';
import { APP_VERSION } from '../src/shared/identity.ts';
import { removeTreeOptions } from './helpers/temp-dir.ts';

const migrations = new URL('../supabase/migrations/', import.meta.url);
const sql = readFileSync(new URL('0010_account_console.sql', migrations), 'utf8');
const functionBody = (source: string, name: string) => {
  const start = source.search(new RegExp(`create (?:or replace )?function ${name.replace('.', '\\.')}\\(`));
  assert.ok(start >= 0, name);
  return source.slice(start, source.indexOf('end $$;', start));
};
const deletes = (body: string) => [...body.matchAll(/delete from ([\w.]+) where user_id = \w+;/g)].map((m) => m[1]);

test('0010 keeps server_status owner-only under RLS, with no anon access', () => {
  assert.match(sql, /alter table public\.server_status enable row level security;/);
  assert.match(sql, /revoke all on public\.server_status from public, anon, authenticated;/);
  const grants = sql.match(/^grant [^;]*;/gm) ?? [];
  assert.deepEqual(grants, [
    'grant select, insert, update, delete on public.server_status to authenticated;',
    'grant execute on function public.delete_my_cloud_data() to authenticated;',
    'grant execute on function public.delete_account_data(uuid) to service_role;',
  ]);
  const policies = sql.match(/create policy [^;]*;/g) ?? [];
  assert.equal(policies.length, 4);
  const owner = '\\(\\(select auth\\.uid\\(\\)\\) = user_id\\)';
  for (const policy of policies) {
    assert.match(policy, /on public\.server_status for (select|insert|update|delete) to authenticated/);
    assert.doesNotMatch(policy, /\b(anon|public)\b(?!\.)/);
  }
  const policy = (op: string) => policies.find((p) => p.includes(`for ${op} `))!;
  assert.match(policy('select'), new RegExp(`using ${owner};$`));
  assert.match(policy('insert'), new RegExp(`with check ${owner};$`));
  assert.match(policy('update'), new RegExp(`using ${owner} with check ${owner};$`));
  assert.match(policy('delete'), new RegExp(`using ${owner};$`));
  assert.match(sql, /state text not null check \(state in \('online','offline','unreachable','unknown'\)\)/);
  assert.match(sql, /primary key \(user_id, server_id\)/);
  assert.match(sql, /user_id uuid not null default auth\.uid\(\) references auth\.users\(id\) on delete cascade/);
  assert.match(sql, /alter table public\.devices add column app_version text null/);
  // The owner guard pins user_id to the caller and caps rows, like the device limit in 0001.
  const guard = functionBody(sql, 'public.server_status_guard');
  assert.match(guard, /security invoker set search_path = ''/);
  assert.match(guard, /NEW\.user_id := auth\.uid\(\);/);
  assert.match(guard, />= 100 then\s+raise exception 'SERVER_STATUS_LIMIT'/);
  assert.match(sql, /before insert or update on public\.server_status/);
  assert.doesNotMatch(sql, /function public\.pull_sync_records/);
});

test('0010 cloud deletion keeps 0008 and adds server_status; account cleanup covers every user table', () => {
  const plain = readFileSync(new URL('0008_plain_sync.sql', migrations), 'utf8');
  const before = deletes(functionBody(plain, 'public.delete_my_cloud_data'));
  const after = deletes(functionBody(sql, 'public.delete_my_cloud_data'));
  assert.deepEqual(after, [...before, 'public.server_status']);
  assert.match(functionBody(sql, 'public.delete_my_cloud_data'), /purge_orphan_secrets\(caller\)/);

  const userTables = new Set<string>();
  for (const file of readdirSync(migrations)
    .filter((name) => name.endsWith('.sql'))
    .sort())
    for (const [, table, columns] of readFileSync(new URL(file, migrations), 'utf8').matchAll(
      /create table (public\.\w+) \(([\s\S]*?)\);$/gm,
    ))
      if (/^\s*user_id uuid/m.test(columns)) userTables.add(table);
  assert.ok(userTables.has('public.sync_records') && userTables.has('public.problem_report_admins'));
  const cleanup = functionBody(sql, 'public.delete_account_data');
  assert.match(cleanup, /security definer set search_path = ''/);
  assert.deepEqual(new Set(deletes(cleanup)), userTables);
  // Vault rows do not cascade from auth.users: purge, then refuse to continue if any is left.
  assert.match(cleanup, /purge_orphan_secrets\(p_user\);\s+if exists[\s\S]*orphan_secrets[\s\S]*VAULT_CLEANUP_FAILED/);
  assert.match(
    sql,
    /revoke all on function public\.server_status_guard\(\), public\.delete_my_cloud_data\(\), public\.delete_account_data\(uuid\)\s+from public, anon, authenticated;/,
  );
});

test('0010 smoke SQL covers privileges, RLS, Vault cleanup and rolls back', () => {
  const smoke = readFileSync(new URL('../supabase/tests/0010_account_console_smoke.sql', import.meta.url), 'utf8');
  for (const [, name] of sql.matchAll(/\bcreate (?:or replace )?function (public\.\w+)\(/g))
    assert.ok(smoke.includes(name + '('), name);
  for (const check of ["has_table_privilege('anon', 'public.server_status'", 'SERVER_STATUS_LIMIT', 'vault.secrets'])
    assert.ok(smoke.includes(check), check);
  assert.match(smoke, /set local role service_role;/);
  assert.match(smoke, /\nrollback;\s*$/);
  assert.doesNotMatch(smoke, /^\s*commit\b/im);
});

const config = { url: 'https://synthetic.invalid', publishableKey: 'sb_publishable_test' };
const jwt = `e30.${Buffer.from(JSON.stringify({ sub: 'u' })).toString('base64url')}.synthetic`;

test('device rows carry the app version and fall back while the column is missing', async () => {
  const bodies: Record<string, unknown>[] = [];
  let missingColumn = true;
  const remote = new PostgrestSyncRemote(
    config,
    'u',
    () => jwt,
    async (url, init) => {
      assert.match(String(url), /\/rest\/v1\/devices\?on_conflict=user_id,id$/);
      const body = JSON.parse(String(init?.body));
      bodies.push(body);
      if (missingColumn && 'app_version' in body)
        return Response.json({ code: 'PGRST204', message: "Could not find the 'app_version' column" }, { status: 400 });
      return new Response(null, { status: 201 });
    },
  );
  const device = { id: 'd', name: 'Synthetic PC', platform: 'win32', cli_providers: [], app_version: '0.0.41' };
  await remote.upsertDevice(device);
  assert.deepEqual(
    bodies.map((body) => body.app_version),
    ['0.0.41', undefined],
  );
  missingColumn = false;
  bodies.length = 0;
  await remote.upsertDevice({ ...device, app_version: 'v'.repeat(80) });
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].app_version, 'v'.repeat(64));
  // Without a version there is nothing to drop: the error stays.
  const failing = new PostgrestSyncRemote(
    config,
    'u',
    () => jwt,
    async () => new Response('{}', { status: 400 }),
  );
  await assert.rejects(failing.upsertDevice({ ...device, app_version: undefined }), (error: unknown) => {
    return error instanceof SyncRemoteError && error.code === 'HTTP_400';
  });
});

test('server status rows are upserted through the signed-in REST client', async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  const remote = new PostgrestSyncRemote(
    config,
    'u',
    () => jwt,
    async (url, init) => {
      calls.push({ url: String(url), init: init! });
      return new Response(null, { status: 201 });
    },
  );
  const row = {
    server_id: 'a'.repeat(64),
    state: 'unreachable' as const,
    detail: 'timeout',
    checked_at: '2026-11-28T12:00:00.000Z',
    device_id: 'device-a',
  };
  await remote.upsertServerStatus(row);
  assert.match(calls[0].url, /\/rest\/v1\/server_status\?on_conflict=user_id,server_id$/);
  assert.equal(calls[0].init.method, 'POST');
  const headers = calls[0].init.headers as Record<string, string>;
  assert.equal(headers.Prefer, 'resolution=merge-duplicates');
  assert.equal(headers.Authorization, `Bearer ${jwt}`);
  assert.deepEqual(JSON.parse(String(calls[0].init.body)), row);
});

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'account-console-'));
  const db = new DatabaseSync(join(dir, 'studio.sqlite'));
  const workspace = new WorkspaceStore(db, { recoverInterrupted: false });
  const remote = new MemorySyncRemote(undefined, 'user');
  const service = new AccountService({
    workspace,
    directory: dir,
    secretsDirectory: join(dir, 'secrets'),
    config,
    desktop: true,
    remote: () => remote,
    providers: () => [],
  });
  t.after(async () => {
    await service.close();
    db.close();
    rmSync(dir, removeTreeOptions);
  });
  const session = () =>
    service.handleMainMessage({
      type: 'account-session',
      session: {
        userId: 'user',
        email: 'test@example.invalid',
        accessToken: 'synthetic',
        expiresAt: Date.now() + 3600000,
      },
    });
  return { service, session, remote };
}
const flush = async () => {
  for (let n = 0; n < 50; n++) await Promise.resolve();
};

test('the device row written at sign-in names this build', async (t) => {
  const f = fixture(t);
  await f.session();
  assert.equal(f.service.view().setup, 'ready');
  const devices = [...f.remote.devices.values()];
  assert.equal(devices.length, 1);
  assert.equal(devices[0].app_version, APP_VERSION);
});

test('server status is written on change, at most once a minute per server, only with sync on', async (t) => {
  const f = fixture(t);
  const report = (state: 'online' | 'unreachable', detail?: string) =>
    f.service.reportServerStatus('synthetic-box', {
      state,
      ...(detail ? { detail } : {}),
      checkedAt: new Date(Date.now()).toISOString(),
    });
  report('online');
  assert.equal(f.remote.serverStatus.size, 0, 'signed out');
  await f.session();
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.parse('2026-11-28T12:00:00Z') });
  const writes = t.mock.method(f.remote, 'upsertServerStatus');
  const id = createHmac('sha256', 'user').update('remote-server\0synthetic-box').digest('hex');
  const device = [...f.remote.devices.keys()][0];

  report('online');
  await flush();
  assert.deepEqual(f.remote.serverStatus.get(id), {
    server_id: id,
    state: 'online',
    detail: null,
    checked_at: '2026-11-28T12:00:00.000Z',
    device_id: device,
  });
  t.mock.timers.tick(20_000);
  report('online');
  await flush();
  assert.equal(writes.mock.callCount(), 1, 'unchanged');

  // A change inside the minute waits for it; only the latest state goes out.
  report('unreachable', 'timeout');
  t.mock.timers.tick(10_000);
  report('unreachable', 'ssh-failed');
  t.mock.timers.tick(29_999);
  await flush();
  assert.equal(writes.mock.callCount(), 1);
  t.mock.timers.tick(1);
  await flush();
  assert.equal(writes.mock.callCount(), 2);
  assert.equal(f.remote.serverStatus.get(id)?.state, 'unreachable');
  assert.equal(f.remote.serverStatus.get(id)?.detail, 'ssh-failed');
  assert.equal(f.remote.serverStatus.get(id)?.checked_at, '2026-11-28T12:00:30.000Z');

  // Back to the written state before the minute is up: nothing to send.
  t.mock.timers.tick(5_000);
  report('online');
  report('unreachable', 'ssh-failed');
  t.mock.timers.tick(60_000);
  await flush();
  assert.equal(writes.mock.callCount(), 2);

  // A failed write is retried on the next report, still at most once a minute.
  f.remote.online = false;
  report('online');
  await flush();
  assert.equal(writes.mock.callCount(), 3);
  f.remote.online = true;
  report('online');
  await flush();
  assert.equal(writes.mock.callCount(), 3);
  t.mock.timers.tick(60_000);
  await flush();
  assert.equal(writes.mock.callCount(), 4);
  assert.equal(f.remote.serverStatus.get(id)?.state, 'online');

  // An unchanged state still refreshes checked_at every ten minutes.
  t.mock.timers.tick(9 * 60_000);
  report('online');
  await flush();
  assert.equal(writes.mock.callCount(), 4);
  t.mock.timers.tick(60_000);
  report('online');
  await flush();
  assert.equal(writes.mock.callCount(), 5);

  f.service.action('sign-out');
  report('unreachable', 'timeout');
  t.mock.timers.tick(120_000);
  await flush();
  assert.equal(writes.mock.callCount(), 5, 'signed out');
});

test('each server check reports its state with a fixed code, never ssh output or addresses', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'pugport-console-monitor-'));
  t.after(() => rmSync(directory, removeTreeOptions));
  const file = join(directory, 'remote-servers.json');
  writeFileSync(file, JSON.stringify({ servers: [{ name: 'synthetic-box', ssh: 'synthetic-box' }] }));
  let clock = Date.parse('2026-11-28T12:00:00Z');
  let answer: () => Promise<string> = async () => 'cores 2\n';
  const reports: unknown[] = [];
  const monitor = new RemoteServerMonitor(
    file,
    () => answer(),
    () => clock,
    undefined,
    undefined,
    {
      onStatus: (server, status) => {
        reports.push({ name: server.name, ...status });
        throw Error('reporting must not break the card');
      },
    },
  );
  assert.equal((await monitor.view(true)).servers[0].live?.online, true);
  const failures: [unknown, string][] = [
    [
      Object.assign(Error('tunnel'), { sshOutput: 'ssh: connect to host 203.0.113.9 port 22: refused' }),
      'tunnel-failed',
    ],
    [Object.assign(Error('ssh exited 255'), { code: 255 }), 'ssh-failed'],
    [Object.assign(Error('timeout'), { code: 'ETIMEDOUT' }), 'timeout'],
    [Object.assign(Error('spawn ssh'), { code: 'ENOENT' }), 'ssh-missing'],
    [Error('anything else at 198.51.100.7'), 'check-failed'],
  ];
  for (const [error] of failures) {
    clock += 3 * 60_000;
    answer = () => Promise.reject(error);
    assert.equal((await monitor.view(true)).servers[0].live?.online, false);
  }
  assert.deepEqual(reports, [
    { name: 'synthetic-box', state: 'online', checkedAt: '2026-11-28T12:00:00.000Z' },
    ...failures.map(([, detail], i) => ({
      name: 'synthetic-box',
      state: 'unreachable',
      detail,
      checkedAt: new Date(Date.parse('2026-11-28T12:00:00Z') + (i + 1) * 3 * 60_000).toISOString(),
    })),
  ]);
  assert.doesNotMatch(JSON.stringify(reports), /203\.0\.113|198\.51\.100|ssh:/);
});
