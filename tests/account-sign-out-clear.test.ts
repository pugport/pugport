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
import { SyncStore } from '../src/server/account-sync-store.ts';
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
  // A launch: a new service on the same database, files and cloud.
  const launch = () =>
    new AccountService({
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
  const f = { service: launch() };
  t.after(async () => {
    await f.service.close();
    db.close();
    rmSync(dir, removeTreeOptions);
  });
  /** Quits without finishing anything in flight, and starts again. */
  const relaunch = async () => {
    await f.service.close();
    f.service = launch();
    return f.service;
  };
  const session = () =>
    f.service.handleMainMessage({
      type: 'account-session',
      session: {
        userId: 'user',
        email: 'test@example.invalid',
        accessToken: 'synthetic-access',
        expiresAt: Date.now() + 3600000,
      },
    });
  const signIn = async () => {
    await session();
    if (f.service.view().setup === 'merge') await f.service.merge(true, false);
    assert.equal(f.service.view().setup, 'ready');
  };
  const sync = async () => {
    await (f.service as unknown as { engine: SyncEngine }).engine.syncNow();
    assert.equal(f.service.view().sync, 'idle');
  };
  const nodes = () =>
    (JSON.parse(readFileSync(devicesFile, 'utf8')).devices as { id: string }[]).map((d) => d.id).sort();
  const backups = () => readdirSync(dir).filter((name) => name.startsWith('before-account-sync-'));
  const cloudChat = (id: string) => remote.records.get(JSON.stringify(['conversation', id]));
  return {
    get service() {
      return f.service;
    },
    relaunch,
    session,
    workspace,
    db,
    remote,
    state,
    cards,
    keys,
    serversFile,
    servers,
    nodes,
    backups,
    signIn,
    sync,
    cloudChat,
  };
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
  assert.equal((await post({ sessionId, clearLocalData: true, confirmed: true, acceptUnuploaded: -1 })).status, 400);
  assert.deepEqual(calls, []);
  await post({ sessionId });
  await post({ sessionId, clearLocalData: true, confirmed: true });
  await post({ sessionId, clearLocalData: true, confirmed: true, acceptUnuploaded: 2 });
  assert.deepEqual(calls, [{}, { clearLocalData: true }, { clearLocalData: true, acceptUnuploaded: 2 }]);
  assert.ok(existsSync(f.serversFile));
});

test('when forgetting the account fails, nothing is deleted and the next sign-in deletes nothing in the cloud', async (t) => {
  const f = fixture(t);
  await f.signIn();
  f.workspace.save('conversation', 'chat', '', { id: 'chat', title: 'Synthetic chat' });
  await f.sync();
  t.mock.method(
    SyncStore.prototype,
    'forgetAccount',
    () => {
      throw Error('disk full');
    },
    { times: 1 },
  );
  const view = await f.service.signOut({ clearLocalData: true });
  assert.equal(view.auth.phase, 'signed-out');
  assert.deepEqual(view.cleared, { chats: 0, chatsLeft: 0, apiCards: 0, nodes: 0, backups: 0, failed: ['sync'] });
  assert.ok(f.workspace.get('conversation', 'chat'));
  assert.equal(f.keys.get('api-paid'), 'sk-synthetic-paid');
  assert.deepEqual(f.nodes(), [enrolled.id, personal.id]);
  assert.equal(f.backups().length, 1);
  assert.equal(f.workspace.get('account-clear', 'pending'), undefined);
  await f.signIn();
  await f.sync();
  await f.sync();
  assert.equal(f.cloudChat('chat')?.deleted, false);
  assert.ok(f.workspace.get('conversation', 'chat'));
  assert.equal(f.keys.get('api-paid'), 'sk-synthetic-paid');
});

test('a quit right after the account was forgotten is finished at the next launch, before its sign-in syncs', async (t) => {
  const f = fixture(t);
  await f.signIn();
  f.workspace.save('conversation', 'chat', '', { id: 'chat', title: 'Synthetic chat' });
  await f.sync();
  // The state a quit leaves after step one: signed out, the account forgotten, the marker written, nothing deleted.
  await f.service.signOut();
  (f.service as unknown as { local: SyncStore }).local.forgetAccount('user');
  const marker = f.workspace.get<{ backups: string[] }>('account-clear', 'pending')!;
  assert.equal(marker.backups.length, 1);
  await f.relaunch();
  assert.ok(f.workspace.get('conversation', 'chat'));
  // The stored sign-in arrives at launch: the clearing finishes first, so its sync sees no deletion to upload.
  await f.session();
  if (f.service.view().setup === 'merge') await f.service.merge(true, false);
  assert.equal(f.workspace.get('account-clear', 'pending'), undefined);
  assert.equal(f.workspace.get('conversation', 'chat'), undefined);
  assert.equal(f.keys.has('api-paid'), false);
  assert.deepEqual(f.nodes(), [personal.id]);
  // The old backup is gone; this sign-in, as on a new computer, takes a fresh one.
  assert.equal(existsSync(marker.backups[0]!), false);
  await f.sync();
  await f.sync();
  assert.equal(f.cloudChat('chat')?.deleted, false);
  assert.ok(f.workspace.get('conversation', 'chat'), 'the chat comes back from the cloud');
});

test('changes the cloud does not have yet are refused until the owner accepts losing that many', async (t) => {
  const f = fixture(t);
  await f.signIn();
  f.workspace.save('conversation', 'chat', '', { id: 'chat', title: 'Synthetic chat' });
  await f.sync();
  // Attachment bytes and imported history never sync; the preview counts them.
  f.workspace.save('message', 'with-file', 'chat', {
    id: 'with-file',
    conversationId: 'chat',
    role: 'user',
    content: 'see file',
    createdAt: '2026-01-02',
    attachments: [{ id: 'a1', name: 'a.png', mimeType: 'image/png', size: 3, kind: 'image' }],
  });
  f.workspace.save('message', 'imported', 'chat', {
    id: 'imported',
    conversationId: 'chat',
    role: 'user',
    content: 'from Claude',
    createdAt: '2026-01-01',
    importedFrom: { source: 'claude', fingerprint: 'f', conversationId: 'x', timestampKind: 'source' },
  });
  await f.sync();
  // Offline: a new chat stays queued.
  f.remote.push = async () => {
    throw new Error('OFFLINE');
  };
  f.workspace.save('conversation', 'late', '', { id: 'late', title: 'Written offline' });
  await (f.service as unknown as { engine: SyncEngine }).engine.syncNow();
  assert.deepEqual(f.service.clearPreview(), { unuploaded: 1, files: 1, imported: 1 });
  await assert.rejects(f.service.signOut({ clearLocalData: true }), /UNUPLOADED_CHANGES/);
  assert.equal(f.service.view().auth.phase, 'signed-in');
  assert.ok(f.workspace.get('conversation', 'late'));
  assert.equal(f.keys.get('api-paid'), 'sk-synthetic-paid');
  const view = await f.service.signOut({ clearLocalData: true, acceptUnuploaded: 1 });
  assert.equal(view.cleared?.chats, 2);
  assert.equal(f.workspace.get('conversation', 'late'), undefined);
});
