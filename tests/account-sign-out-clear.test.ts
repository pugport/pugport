import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Express } from 'express';
import { WorkspaceStore } from '../src/server/workspace-store.ts';
import { AccountService } from '../src/server/account-service.ts';
import { accountRoutes } from '../src/server/account-routes.ts';
import { MemorySyncRemote } from '../src/server/account-sync-remote.ts';
import { AccountSyncFiles } from '../src/server/account-sync-files.ts';
import { AccountSyncApi, type ApiSyncRecord } from '../src/server/account-sync-api.ts';
import type { SyncEngine } from '../src/server/account-sync.ts';
import { DeviceStore } from '../src/server/devices/store.ts';
import { removeTreeOptions } from './helpers/temp-dir.ts';

const config = { url: 'https://synthetic.invalid', publishableKey: 'sb_publishable_test' };
const enrolled = {
  id: '00000000-0000-4000-8000-000000000001',
  name: 'synthetic-node',
  enrolledServer: 'synthetic-node',
  address: '100.100.1.1',
  token: Buffer.alloc(32, 7).toString('base64url'),
  peerId: '00000000-0000-4000-8000-000000000002',
  pairedAt: '2026-11-01T00:00:00Z',
};
const personal = {
  id: '00000000-0000-4000-8000-000000000003',
  name: 'synthetic-laptop',
  address: '100.100.1.3',
  token: Buffer.alloc(32, 8).toString('base64url'),
  peerId: '00000000-0000-4000-8000-000000000004',
  pairedAt: '2026-11-02T00:00:00Z',
};
const card = (id: string, provider: string): ApiSyncRecord => ({
  id,
  value: { id, card: { apiProvider: provider, label: `Synthetic ${provider}`, enabled: true }, excluded: false },
});

function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'account-clear-'));
  const db = new DatabaseSync(join(dir, 'studio.sqlite'));
  const workspace = new WorkspaceStore(db, { recoverInterrupted: false });
  const remote = new MemorySyncRemote(undefined, 'user');
  const serversFile = join(dir, 'remote-servers.json');
  const devicesFile = join(dir, 'devices.json');
  const servers = JSON.stringify({ servers: [{ name: 'synthetic-box', ssh: 'synthetic-box' }] });
  writeFileSync(serversFile, servers);
  writeFileSync(devicesFile, JSON.stringify({ version: 1, devices: [enrolled, personal] }));
  // The API card store: one paid card with its key, one keyless local model card.
  const cards = [card('api-paid', 'deepseek'), card('api-local', 'ollama')];
  const keys = new Map([['api-paid', 'sk-synthetic-paid']]);
  const api = new AccountSyncApi(
    {
      readSyncedApiCards: async (store) =>
        cards.map((entry) => {
          const key = store?.read(entry.id);
          return { id: entry.id, value: { ...entry.value, ...(key ? { key } : {}) } };
        }),
      applySyncedApiCards: async (desired, _expected, store) => {
        for (const entry of [...cards])
          if (!desired.some((item) => item.id === entry.id)) {
            cards.splice(cards.indexOf(entry), 1);
            await store?.remove(entry.id);
          }
      },
    },
    {
      read: (id) => keys.get(id),
      save: async (id, key) => void keys.set(id, key),
      remove: async (id) => void keys.delete(id),
    },
  );
  const state = { busy: false, pruned: 0, syncedWhenChatsWent: undefined as boolean | undefined };
  const service = new AccountService({
    workspace,
    directory: dir,
    secretsDirectory: join(dir, 'secrets'),
    config,
    desktop: true,
    remote: () => remote,
    files: new AccountSyncFiles(new DeviceStore(devicesFile), serversFile, () => {}, api),
    assertIdle: () => {
      if (state.busy) throw Error('有任务正在运行');
    },
    clearChats: async () => {
      state.syncedWhenChatsWent = !!db.prepare("SELECT 1 FROM sqlite_master WHERE name='sync_state'").get()
        ? !!db.prepare('SELECT 1 FROM sync_state').get()
        : false;
      const ids = workspace
        .list<{ id: string; incognito?: boolean }>('conversation', undefined, Number.MAX_SAFE_INTEGER)
        .filter((item) => !item.incognito)
        .map((item) => item.id);
      for (const id of ids) workspace.deleteRecord('conversation', id);
      return { deleted: ids.length, left: 0 };
    },
    pruneAccessFiles: async () => {
      state.pruned++;
    },
  });
  t.after(async () => {
    await service.close();
    db.close();
    rmSync(dir, removeTreeOptions);
  });
  const signIn = async () => {
    await service.handleMainMessage({
      type: 'account-session',
      session: {
        userId: 'user',
        email: 'test@example.invalid',
        accessToken: 'synthetic-access',
        expiresAt: Date.now() + 3600000,
      },
    });
    if (service.view().setup === 'merge') await service.merge(true, false);
    assert.equal(service.view().setup, 'ready');
  };
  const sync = async () => {
    await (service as unknown as { engine: SyncEngine }).engine.syncNow();
    assert.equal(service.view().sync, 'idle');
  };
  const nodes = () =>
    (JSON.parse(readFileSync(devicesFile, 'utf8')).devices as { id: string }[]).map((d) => d.id).sort();
  const backups = () => readdirSync(dir).filter((name) => name.startsWith('before-account-sync-'));
  return { service, workspace, db, remote, state, cards, keys, serversFile, servers, nodes, backups, signIn, sync };
}

test('signing out without the tick leaves every chat, card, node, key file and the sync state here', async (t) => {
  const f = fixture(t);
  await f.signIn();
  f.workspace.save('conversation', 'chat', '', { id: 'chat', title: 'Synthetic chat' });
  await f.sync();
  await f.service.signOut();
  assert.equal(f.service.view().auth.phase, 'signed-out');
  assert.equal(f.service.view().cleared, undefined);
  assert.ok(f.workspace.get('conversation', 'chat'));
  assert.deepEqual(f.nodes(), [enrolled.id, personal.id]);
  assert.equal(f.keys.get('api-paid'), 'sk-synthetic-paid');
  assert.equal(f.backups().length, 1);
  assert.equal(f.state.pruned, 0);
  assert.equal((f.db.prepare('SELECT account FROM sync_state').get() as { account: string }).account, 'user');
});

test('signing out with “also clear” removes exactly this account’s data, offline, and a later sign-in deletes nothing in the cloud', async (t) => {
  const f = fixture(t);
  await f.signIn();
  f.workspace.save('conversation', 'chat', '', { id: 'chat', title: 'Synthetic chat' });
  f.workspace.save('conversation', 'private', '', { id: 'private', title: 'Incognito', incognito: true });
  await f.sync();
  assert.equal(f.backups().length, 1);
  // Nothing below needs the network.
  const offline = async () => {
    throw new Error('OFFLINE');
  };
  const { push, pull } = f.remote;
  f.remote.push = f.remote.pull = offline;
  const view = await f.service.signOut({ clearLocalData: true });
  assert.equal(view.auth.phase, 'signed-out');
  assert.deepEqual(view.cleared, { chats: 1, chatsLeft: 0, apiCards: 1, nodes: 1, backups: 1, failed: [] });
  // Chats: the synced one, not the incognito one (which never syncs).
  assert.equal(f.workspace.get('conversation', 'chat'), undefined);
  assert.ok(f.workspace.get('conversation', 'private'));
  // Keys: the paid card and its key go; the keyless local card stays.
  assert.deepEqual(
    f.cards.map((entry) => entry.id),
    ['api-local'],
  );
  assert.equal(f.keys.has('api-paid'), false);
  // Nodes: the enrolled node's token and access go, its key folder is pruned; a personal pair stays.
  assert.deepEqual(f.nodes(), [personal.id]);
  assert.equal(f.state.pruned, 1);
  // Remote server names hold no secret and stay as they were.
  assert.equal(readFileSync(f.serversFile, 'utf8'), f.servers);
  // The sync state was forgotten before any chat went, and the pre-sync backup is gone.
  assert.equal(f.state.syncedWhenChatsWent, false);
  assert.equal(f.db.prepare('SELECT 1 FROM sync_state').get(), undefined);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM sync_base').get()!.n, 0);
  assert.deepEqual(f.backups(), []);
  assert.equal(f.workspace.get('account-sync-files', 'manifest'), undefined);
  // The cloud still has the chat, and signing in again brings it back rather than deleting it.
  f.remote.push = push;
  f.remote.pull = pull;
  assert.equal(f.remote.records.get(JSON.stringify(['conversation', 'chat']))?.deleted, false);
  await f.signIn();
  await f.sync();
  await f.sync();
  assert.equal(f.remote.records.get(JSON.stringify(['conversation', 'chat']))?.deleted, false);
  assert.ok(f.workspace.get('conversation', 'chat'));
  assert.equal(f.service.view().cleared, undefined);
});

test('clearing refuses while a task runs or when this computer never synced the account, and stays signed in', async (t) => {
  const f = fixture(t);
  await assert.rejects(f.service.signOut({ clearLocalData: true }), /NOT_CONFIGURED|SIGNED_OUT/);
  await f.signIn();
  f.state.busy = true;
  await assert.rejects(f.service.signOut({ clearLocalData: true }), /TASKS_RUNNING/);
  assert.equal(f.service.view().auth.phase, 'signed-in');
  assert.deepEqual(f.nodes(), [enrolled.id, personal.id]);
  f.state.busy = false;
  f.db.prepare("UPDATE sync_state SET account='someone-else'").run();
  await assert.rejects(f.service.signOut({ clearLocalData: true }), /NO_ACCOUNT_DATA_HERE/);
  assert.equal(f.service.view().auth.phase, 'signed-in');
  assert.equal(f.keys.get('api-paid'), 'sk-synthetic-paid');
});

test('the sign-out route clears only with this sign-in’s id and an explicit confirmation', async (t) => {
  const f = fixture(t);
  await f.signIn();
  const calls: unknown[] = [];
  f.service.signOut = async (options?: { clearLocalData?: boolean }) => {
    calls.push(options ?? {});
    return f.service.view();
  };
  const routes = new Map<string, Function>();
  accountRoutes(
    {
      use() {},
      get() {},
      post(path: string, run: Function) {
        routes.set(path, run);
      },
    } as unknown as Express,
    f.service,
  );
  const post = async (body: unknown) => {
    let status = 200;
    let reply: unknown;
    const res = {
      status(code: number) {
        status = code;
        return res;
      },
      json(value: unknown) {
        reply = value;
      },
    };
    await routes.get('/api/account/sign-out')!({ body }, res);
    return { status, reply };
  };
  const sessionId = f.service.view().sessionId;
  assert.deepEqual(await post({ sessionId, clearLocalData: true }), {
    status: 400,
    reply: { error: 'CLEAR_CONFIRMATION_REQUIRED' },
  });
  assert.deepEqual(await post({ sessionId: 'stale', clearLocalData: true, confirmed: true }), {
    status: 400,
    reply: { error: 'ACCOUNT_SESSION_CHANGED' },
  });
  assert.equal((await post({ sessionId, clearLocalData: false })).status, 400);
  assert.deepEqual(calls, []);
  await post({ sessionId });
  await post({ sessionId, clearLocalData: true, confirmed: true });
  assert.deepEqual(calls, [{}, { clearLocalData: true }]);
  assert.ok(existsSync(f.serversFile));
});
