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
import { accountChatIds } from '../src/shared/account-sync.ts';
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
        // A card that arrives from the cloud is added, with its key.
        for (const item of desired) {
          const { key, ...value } = item.value as ApiSyncRecord['value'] & { key?: string };
          const existing = cards.find((entry) => entry.id === item.id);
          if (existing) existing.value = value;
          else cards.push({ id: item.id, value });
          if (typeof key === 'string') await store?.save(item.id, key);
        }
      },
    },
    {
      read: (id) => keys.get(id),
      save: async (id, key) => void keys.set(id, key),
      remove: async (id) => void keys.delete(id),
    },
  );
  const state = {
    busy: false,
    pruned: 0,
    syncedWhenChatsWent: undefined as boolean | undefined,
    failChats: 0,
    /** Chat removals asked for, and a gate that holds one while it is deleting. */
    chatCalls: 0,
    hold: undefined as Promise<void> | undefined,
    holding: false,
  };
  // The same choice as the app's (workspace.ts): a time leaves out chats created after it.
  const chatIds = (createdBefore?: string) =>
    accountChatIds(
      workspace.list<{ id: string; createdAt?: string }>('conversation', undefined, Number.MAX_SAFE_INTEGER),
      createdBefore,
    );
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
      chatIds,
      clearChats: async (only) => {
        state.chatCalls++;
        if (state.hold) {
          state.holding = true;
          await state.hold;
          state.holding = false;
        }
        state.syncedWhenChatsWent = !!db.prepare("SELECT 1 FROM sqlite_master WHERE name='sync_state'").get()
          ? !!db.prepare('SELECT 1 FROM sync_state').get()
          : false;
        if (state.failChats > 0) {
          state.failChats--;
          throw Error('chat folder locked');
        }
        const ids = chatIds().filter((id) => !only || only.includes(id));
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
    devicesFile,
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
  // Only the check before clearing reads the cloud (it confirms the cloud holds this computer's data); clearing itself
  // needs no network.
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
  // The chat written offline is also what the online check finds missing in the cloud.
  assert.deepEqual(await f.service.clearPreview(), {
    unuploaded: 1,
    files: 1,
    imported: 1,
    cloud: { confirmed: false, reason: 'behind', missing: { chats: 1 } },
  });
  await assert.rejects(f.service.signOut({ clearLocalData: true }), /UNUPLOADED_CHANGES/);
  await assert.rejects(f.service.signOut({ clearLocalData: true, acceptUnuploaded: 1 }), /CLOUD_NOT_CONFIRMED/);
  assert.equal(f.service.view().auth.phase, 'signed-in');
  assert.ok(f.workspace.get('conversation', 'late'));
  assert.equal(f.keys.get('api-paid'), 'sk-synthetic-paid');
  const view = await f.service.signOut({ clearLocalData: true, acceptUnuploaded: 1, acceptUnconfirmed: true });
  assert.equal(view.cleared?.chats, 2);
  assert.equal(f.workspace.get('conversation', 'late'), undefined);
});

test('before clearing, the cloud is checked online to hold this computer’s data; when it cannot be, the owner chooses', async (t) => {
  const f = fixture(t);
  await f.signIn();
  f.workspace.save('conversation', 'chat', '', { id: 'chat', title: 'Synthetic chat' });
  await f.sync();
  assert.deepEqual((await f.service.clearPreview()).cloud, { confirmed: true });
  // Offline: the outbox is empty, but nothing shows the cloud has a copy.
  f.remote.online = false;
  assert.deepEqual((await f.service.clearPreview()).cloud, { confirmed: false, reason: 'offline' });
  await assert.rejects(f.service.signOut({ clearLocalData: true }), /CLOUD_NOT_CONFIRMED/);
  f.remote.online = true;
  // The cloud is behind: a chat this computer synced is no longer there.
  const record = f.remote.records.get(JSON.stringify(['conversation', 'chat']))!;
  f.remote.records.delete(JSON.stringify(['conversation', 'chat']));
  assert.deepEqual((await f.service.clearPreview()).cloud, {
    confirmed: false,
    reason: 'behind',
    missing: { chats: 1 },
  });
  await assert.rejects(f.service.signOut({ clearLocalData: true }), /CLOUD_NOT_CONFIRMED/);
  f.remote.records.set(JSON.stringify(['conversation', 'chat']), record);
  // The keyed card is missing from the cloud; the keyless card that is there does not hide it.
  const paid = f.remote.records.get(JSON.stringify(['api-provider', 'api-paid']))!;
  f.remote.records.delete(JSON.stringify(['api-provider', 'api-paid']));
  assert.deepEqual((await f.service.clearPreview()).cloud, {
    confirmed: false,
    reason: 'behind',
    missing: { apiCards: 1 },
  });
  f.remote.records.set(JSON.stringify(['api-provider', 'api-paid']), paid);
  assert.deepEqual((await f.service.clearPreview()).cloud, { confirmed: true });
  // Nothing was deleted by the refusals, and this computer stays signed in.
  assert.equal(f.service.view().auth.phase, 'signed-in');
  assert.ok(f.workspace.get('conversation', 'chat'));
  assert.equal(f.keys.get('api-paid'), 'sk-synthetic-paid');
  // The cloud was deleted on another computer: a new generation, so this computer's data is not in it.
  const generation = f.remote.generation;
  await f.remote.deleteMyCloudData();
  assert.notEqual(f.remote.generation, generation);
  assert.deepEqual((await f.service.clearPreview()).cloud, { confirmed: false, reason: 'reset' });
  await assert.rejects(f.service.signOut({ clearLocalData: true }), /CLOUD_NOT_CONFIRMED/);
  // The owner chose to clear anyway.
  const view = await f.service.signOut({ clearLocalData: true, acceptUnconfirmed: true });
  assert.equal(view.auth.phase, 'signed-out');
  assert.equal(view.cleared?.chats, 1);
  assert.equal(f.workspace.get('conversation', 'chat'), undefined);
});

test('a clearing step that fails is tried again at each start, only on what it recorded, until it finishes', async (t) => {
  const f = fixture(t);
  await f.signIn();
  f.workspace.save('conversation', 'chat', '', { id: 'chat', title: 'Synthetic chat' });
  await f.sync();
  f.state.failChats = 2;
  let view = await f.service.signOut({ clearLocalData: true });
  assert.deepEqual(view.cleared?.failed, ['chats']);
  // Keys and nodes went; the chat stays for now, and Settings says so until it goes.
  assert.equal(f.keys.has('api-paid'), false);
  assert.deepEqual(f.nodes(), [personal.id]);
  assert.ok(f.workspace.get('conversation', 'chat'));
  assert.deepEqual(view.clearPending, {
    attempts: 1,
    failed: ['chats'],
    left: { chats: 1, apiCards: 0, nodes: 0, backups: 0 },
  });
  // Made here after the sign-out: a new chat and a new key. A retry does not touch them.
  f.workspace.save('conversation', 'later', '', { id: 'later', title: 'Started while signed out' });
  f.cards.push(card('api-later', 'deepseek'));
  f.keys.set('api-later', 'sk-synthetic-later');
  // Next start: tried again, fails again.
  await (await f.relaunch()).resumeClearing();
  assert.equal(f.service.view().clearPending?.attempts, 2);
  // A sign-in meanwhile does not sync: it waits for the clearing.
  await f.session();
  assert.equal(f.service.view().setup, 'clearing');
  assert.equal(f.cloudChat('later'), undefined, 'nothing went to the cloud');
  // The start after that: it finishes, and only what it recorded went.
  await f.relaunch();
  await f.service.resumeClearing();
  view = f.service.view();
  assert.equal(view.clearPending, undefined);
  assert.equal(f.workspace.get('account-clear', 'pending'), undefined);
  assert.equal(f.workspace.get('conversation', 'chat'), undefined);
  assert.ok(f.workspace.get('conversation', 'later'));
  assert.equal(f.keys.get('api-later'), 'sk-synthetic-later');
  // The cloud copy of the cleared chat is untouched.
  assert.equal(f.cloudChat('chat')?.deleted, false);
});

test('retries stop after the limit; the owner can try again or keep what is left, and a waiting sign-in then syncs', async (t) => {
  const { maxClearAttempts } = await import('../src/server/account-service.ts');
  const f = fixture(t);
  await f.signIn();
  f.workspace.save('conversation', 'chat', '', { id: 'chat', title: 'Synthetic chat' });
  await f.sync();
  f.state.failChats = 1000;
  await f.service.signOut({ clearLocalData: true });
  for (let start = 2; start <= maxClearAttempts + 2; start++) await (await f.relaunch()).resumeClearing();
  const pending = f.service.view().clearPending!;
  assert.equal(pending.attempts, maxClearAttempts);
  assert.equal(pending.stopped, 'retries');
  // The owner's "try again" runs one more attempt even after the limit.
  f.state.failChats = 0;
  await f.service.signOut();
  await f.session();
  assert.equal(f.service.view().setup, 'clearing');
  await f.service.retryClearing();
  assert.equal(f.service.view().clearPending, undefined);
  assert.equal(f.workspace.get('conversation', 'chat'), undefined);
  // The waiting sign-in goes on once the clearing has finished.
  for (let i = 0; i < 50 && f.service.view().setup !== 'ready' && f.service.view().setup !== 'merge'; i++)
    await new Promise((resolve) => setTimeout(resolve, 20));
  if (f.service.view().setup === 'merge') await f.service.merge(true, false);
  assert.equal(f.service.view().setup, 'ready');
});

test('keeping what is left ends the clearing; the next sign-in asks before merging it', async (t) => {
  const f = fixture(t);
  await f.signIn();
  f.workspace.save('conversation', 'chat', '', { id: 'chat', title: 'Synthetic chat' });
  await f.sync();
  f.state.failChats = 1000;
  await f.service.signOut({ clearLocalData: true });
  await f.session();
  assert.equal(f.service.view().setup, 'clearing');
  f.service.dismissClearing();
  assert.equal(f.service.view().clearPending, undefined);
  assert.equal(f.workspace.get('account-clear', 'pending'), undefined);
  for (let i = 0; i < 50 && f.service.view().setup !== 'merge'; i++)
    await new Promise((resolve) => setTimeout(resolve, 20));
  // The chat stayed; the sign-in now asks before anything of this computer's goes to the cloud.
  assert.equal(f.service.view().setup, 'merge');
  assert.ok(f.workspace.get('conversation', 'chat'));
});

/** One computer for the two-account tests: its own database, files and key store; the clouds are shared. */
function computer(t: TestContext, clouds: Map<string, MemorySyncRemote>) {
  const dir = mkdtempSync(join(tmpdir(), 'account-clear-order-'));
  const db = new DatabaseSync(join(dir, 'studio.sqlite'));
  const workspace = new WorkspaceStore(db, { recoverInterrupted: false });
  const serversFile = join(dir, 'remote-servers.json');
  const devicesFile = join(dir, 'devices.json');
  writeFileSync(serversFile, JSON.stringify({ servers: [] }));
  writeFileSync(devicesFile, JSON.stringify({ version: 1, devices: [] }));
  const cards: ApiSyncRecord[] = [];
  const keys = new Map<string, string>();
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
        for (const item of desired) {
          const { key, ...value } = item.value as ApiSyncRecord['value'] & { key?: string };
          const existing = cards.find((entry) => entry.id === item.id);
          if (existing) existing.value = value;
          else cards.push({ id: item.id, value });
          if (typeof key === 'string') await store?.save(item.id, key);
        }
      },
    },
    {
      read: (id) => keys.get(id),
      save: async (id, key) => void keys.set(id, key),
      remove: async (id) => void keys.delete(id),
    },
  );
  const files = () => new AccountSyncFiles(new DeviceStore(devicesFile), serversFile, () => {}, api);
  // The same choice as the app's (workspace.ts): a time leaves out chats created after it.
  const chatIds = (createdBefore?: string) =>
    accountChatIds(
      workspace.list<{ id: string; createdAt?: string }>('conversation', undefined, Number.MAX_SAFE_INTEGER),
      createdBefore,
    );
  const launch = (withFiles: boolean) =>
    new AccountService({
      workspace,
      directory: dir,
      secretsDirectory: join(dir, 'secrets'),
      config,
      desktop: true,
      remote: (session) => clouds.get(session.userId)!,
      ...(withFiles ? { files: files() } : {}),
      chatIds,
      clearChats: async (only) => {
        const ids = chatIds().filter((id) => !only || only.includes(id));
        for (const id of ids) workspace.deleteRecord('conversation', id);
        return { deleted: ids.length, left: 0 };
      },
    });
  const c = { service: launch(true) };
  t.after(async () => {
    await c.service.close();
    db.close();
    rmSync(dir, removeTreeOptions);
  });
  const session = (userId: string) =>
    c.service.handleMainMessage({
      type: 'account-session',
      session: {
        userId,
        email: `${userId}@example.invalid`,
        accessToken: 'synthetic-access',
        expiresAt: Date.now() + 3600000,
      },
    });
  const ready = async () => {
    for (let i = 0; i < 100 && !['ready', 'merge'].includes(c.service.view().setup); i++)
      await new Promise((resolve) => setTimeout(resolve, 20));
    if (c.service.view().setup === 'merge') await c.service.merge(true, true);
    assert.equal(c.service.view().setup, 'ready');
  };
  const sync = async () => {
    await (c.service as unknown as { engine: SyncEngine }).engine.syncNow();
    assert.equal(c.service.view().sync, 'idle');
  };
  return {
    get service() {
      return c.service;
    },
    relaunch: async (withFiles: boolean) => {
      await c.service.close();
      c.service = launch(withFiles);
      return c.service;
    },
    files,
    session,
    ready,
    sync,
    workspace,
    cards,
    keys,
    nodes: () => (JSON.parse(readFileSync(devicesFile, 'utf8')).devices as { id: string }[]).map((d) => d.id),
    addNode: (node: typeof enrolled) => writeFileSync(devicesFile, JSON.stringify({ version: 1, devices: [node] })),
  };
}

for (const order of ['files first', 'sign-in first'] as const)
  test(`a resumed clearing and the sync files set up at launch (${order}): the new account keeps its data, the old one's stays gone`, async (t) => {
    const clouds = new Map([
      ['alice', new MemorySyncRemote(undefined, 'alice')],
      ['bob', new MemorySyncRemote(undefined, 'bob')],
    ]);
    // Bob's data, from another computer.
    const other = computer(t, clouds);
    await other.session('bob');
    await other.ready();
    other.workspace.save('conversation', 'chat-bob', '', { id: 'chat-bob', title: 'Bob' });
    other.cards.push(card('api-bob', 'deepseek'));
    other.keys.set('api-bob', 'sk-synthetic-bob');
    await other.sync();
    await other.sync();
    // This computer synced Alice, then her clearing was cut short right after the account was forgotten.
    const here = computer(t, clouds);
    here.addNode(enrolled);
    await here.session('alice');
    await here.ready();
    here.workspace.save('conversation', 'chat-alice', '', { id: 'chat-alice', title: 'Alice' });
    here.cards.push(card('api-alice', 'deepseek'));
    here.keys.set('api-alice', 'sk-synthetic-alice');
    await here.sync();
    await here.sync();
    const targets = { chats: ['chat-alice'], ...(await here.files().accountTargets()) };
    await here.service.signOut();
    (here.service as unknown as { local: SyncStore }).local.forgetAccount('alice', targets);
    // The next launch, where the API card and device files are set up after the service starts.
    const service = await here.relaunch(false);
    let signedIn: Promise<void>;
    if (order === 'files first') {
      service.setSyncFiles(here.files());
      void service.resumeClearing();
      signedIn = here.session('bob');
    } else {
      // Bob's stored sign-in arrives before the files: the clearing waits for them, and the sign-in for the clearing.
      signedIn = here.session('bob');
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(here.keys.get('api-alice'), 'sk-synthetic-alice', 'nothing removed without the files');
      service.setSyncFiles(here.files());
    }
    await signedIn;
    await here.ready();
    await here.sync();
    await here.sync();
    // Alice's items are gone from this computer and did not go to Bob's cloud.
    assert.equal(here.workspace.get('conversation', 'chat-alice'), undefined);
    assert.equal(here.keys.has('api-alice'), false);
    assert.deepEqual(here.nodes(), []);
    const bob = clouds.get('bob')!;
    assert.equal(bob.records.get(JSON.stringify(['conversation', 'chat-alice'])), undefined);
    assert.equal(bob.records.get(JSON.stringify(['api-provider', 'api-alice'])), undefined);
    assert.equal(bob.records.get(JSON.stringify(['server-node', enrolled.id])), undefined);
    // Bob's data came down and stayed: the clearing finished before his sync began.
    assert.ok(here.workspace.get('conversation', 'chat-bob'));
    assert.equal(here.keys.get('api-bob'), 'sk-synthetic-bob');
    // Alice's cloud copy is untouched.
    assert.equal(clouds.get('alice')!.records.get(JSON.stringify(['conversation', 'chat-alice']))?.deleted, false);
    assert.equal(here.service.view().clearPending, undefined);
  });

test('a clearing found next to an account that already synced here deletes nothing more and does not hold its sync', async (t) => {
  const f = fixture(t);
  await f.signIn();
  f.workspace.save('conversation', 'chat', '', { id: 'chat', title: 'Synthetic chat' });
  await f.sync();
  // A record of an unfinished clearing next to a sync baseline (as an older version could leave it).
  const local = (f.service as unknown as { local: SyncStore }).local;
  local.updateClearing({
    account: 'old',
    backups: [],
    startedAt: '2026-01-01T00:00:00.000Z',
    targets: { chats: ['chat'], apiCards: ['api-paid'], nodes: [] },
  });
  await f.service.signOut();
  await (await f.relaunch()).resumeClearing();
  assert.ok(f.workspace.get('conversation', 'chat'));
  assert.equal(f.keys.get('api-paid'), 'sk-synthetic-paid');
  assert.equal(f.service.view().clearPending?.stopped, 'signed-in');
  await assert.rejects(f.service.retryClearing(), /CLEAR_SUPERSEDED/);
  await f.session();
  if (f.service.view().setup === 'merge') await f.service.merge(true, false);
  assert.equal(f.service.view().setup, 'ready');
  f.service.dismissClearing();
  assert.equal(f.service.view().clearPending, undefined);
});

test('trying a clearing again waits until no task runs', async (t) => {
  const f = fixture(t);
  await f.signIn();
  f.workspace.save('conversation', 'chat', '', { id: 'chat', title: 'Synthetic chat' });
  await f.sync();
  f.state.failChats = 1;
  await f.service.signOut({ clearLocalData: true });
  f.state.busy = true;
  await assert.rejects(f.service.retryClearing(), /TASKS_RUNNING/);
  assert.ok(f.workspace.get('conversation', 'chat'));
  f.state.busy = false;
  await f.service.retryClearing();
  assert.equal(f.workspace.get('conversation', 'chat'), undefined);
  assert.equal(f.service.view().clearPending, undefined);
});

test('cards or nodes that cannot be read are not counted as in the cloud: the owner is asked before clearing', async (t) => {
  const f = fixture(t);
  await f.signIn();
  await f.sync();
  // Without the cloud's card and node rows, this computer's cards and node are what it lacks.
  for (const key of [...f.remote.records.keys()])
    if (key.includes('"api-provider"') || key.includes('"server-node"')) f.remote.records.delete(key);
  assert.deepEqual((await f.service.clearPreview()).cloud, {
    confirmed: false,
    reason: 'behind',
    missing: { apiCards: 2, nodes: 1 },
  });
  // devices.json or the card store cannot be read: not confirmed, never a count of zero.
  const unreadable = t.mock.method(AccountSyncFiles.prototype, 'syncedCounts', async () => {
    throw Error('devices.json unreadable');
  });
  assert.deepEqual((await f.service.clearPreview()).cloud, { confirmed: false, reason: 'error' });
  await assert.rejects(f.service.signOut({ clearLocalData: true }), /CLOUD_NOT_CONFIRMED/);
  unreadable.mock.restore();
  // The card and device files are not set up yet on this desktop: not confirmed either.
  const options = (f.service as unknown as { options: { files?: unknown } }).options;
  const files = options.files;
  options.files = undefined;
  assert.deepEqual((await f.service.clearPreview()).cloud, { confirmed: false, reason: 'error' });
  options.files = files;
  assert.equal(f.keys.get('api-paid'), 'sk-synthetic-paid');
  assert.deepEqual(f.nodes(), [enrolled.id, personal.id]);
});

test('a clearing recorded by 0.1.6 (no list of what goes) is listed before anything is deleted, so later items stay', async (t) => {
  const f = fixture(t);
  await f.signIn();
  f.workspace.save('conversation', 'chat', '', { id: 'chat', title: 'Synthetic chat' });
  await f.sync();
  await f.service.signOut();
  // What 0.1.6 leaves when it quits mid-clear: the account forgotten, a record without targets.
  (f.service as unknown as { local: SyncStore }).local.forgetAccount('user');
  assert.equal(f.workspace.get<{ targets?: unknown }>('account-clear', 'pending')!.targets, undefined);
  // The record is listed and counted before the first deletion.
  const original = AccountSyncFiles.prototype.removeAccountItems;
  const seen: { targets?: unknown; attempts?: number }[] = [];
  t.mock.method(
    AccountSyncFiles.prototype,
    'removeAccountItems',
    function (this: AccountSyncFiles, ...args: Parameters<typeof original>) {
      seen.push(
        structuredClone(f.workspace.get<{ targets?: unknown; attempts?: number }>('account-clear', 'pending')!),
      );
      return original.apply(this, args);
    },
  );
  f.state.failChats = 1;
  await (await f.relaunch()).resumeClearing();
  assert.deepEqual(seen[0], {
    ...seen[0],
    attempts: 1,
    targets: { chats: ['chat'], apiCards: ['api-paid'], nodes: [enrolled.id] },
  });
  assert.equal(f.keys.has('api-paid'), false);
  assert.ok(f.workspace.get('conversation', 'chat'), 'the chats step failed');
  // Made after that, while signed out: a chat and a key. The next start takes only what was listed.
  f.workspace.save('conversation', 'later', '', { id: 'later', title: 'Started while signed out' });
  f.cards.push(card('api-later', 'deepseek'));
  f.keys.set('api-later', 'sk-synthetic-later');
  await (await f.relaunch()).resumeClearing();
  assert.equal(f.workspace.get('account-clear', 'pending'), undefined);
  assert.equal(f.workspace.get('conversation', 'chat'), undefined);
  assert.ok(f.workspace.get('conversation', 'later'));
  assert.equal(f.keys.get('api-later'), 'sk-synthetic-later');
});

test('a 0.1.6 clearing whose cards cannot be listed deletes nothing that time', async (t) => {
  const f = fixture(t);
  await f.signIn();
  f.workspace.save('conversation', 'chat', '', { id: 'chat', title: 'Synthetic chat' });
  await f.sync();
  await f.service.signOut();
  (f.service as unknown as { local: SyncStore }).local.forgetAccount('user');
  t.mock.method(
    AccountSyncFiles.prototype,
    'accountTargets',
    async () => {
      throw Error('card store unreadable');
    },
    { times: 1 },
  );
  await (await f.relaunch()).resumeClearing();
  assert.ok(f.workspace.get('conversation', 'chat'));
  assert.equal(f.keys.get('api-paid'), 'sk-synthetic-paid');
  assert.deepEqual(f.nodes(), [enrolled.id, personal.id]);
  const marker = f.workspace.get<{ targets?: unknown; attempts?: number; failed?: string[] }>(
    'account-clear',
    'pending',
  )!;
  assert.equal(marker.targets, undefined);
  assert.equal(marker.attempts, 1);
  assert.deepEqual(marker.failed, ['keys']);
  // The next start lists it and finishes.
  await (await f.relaunch()).resumeClearing();
  assert.equal(f.workspace.get('account-clear', 'pending'), undefined);
  assert.equal(f.workspace.get('conversation', 'chat'), undefined);
  assert.equal(f.keys.has('api-paid'), false);
});

test('an attempt that ended the app counts towards the limit', async (t) => {
  const { maxClearAttempts } = await import('../src/server/account-service.ts');
  const f = fixture(t);
  await f.signIn();
  f.workspace.save('conversation', 'chat', '', { id: 'chat', title: 'Synthetic chat' });
  await f.sync();
  await f.service.signOut();
  const local = (f.service as unknown as { local: SyncStore }).local;
  local.forgetAccount('user', { chats: ['chat'], apiCards: ['api-paid'], nodes: [enrolled.id] });
  // Each of the last attempts was counted when it started, then the app ended before it recorded anything else.
  local.updateClearing({ ...local.clearing()!, attempts: maxClearAttempts });
  await (await f.relaunch()).resumeClearing();
  assert.ok(f.workspace.get('conversation', 'chat'));
  assert.equal(f.keys.get('api-paid'), 'sk-synthetic-paid');
  assert.equal(f.service.view().clearPending?.stopped, 'retries');
});

test('trying again while the start-up attempt runs does not bring back the record it removed', async (t) => {
  const f = fixture(t);
  await f.signIn();
  f.workspace.save('conversation', 'chat', '', { id: 'chat', title: 'Synthetic chat' });
  await f.sync();
  f.state.failChats = 1;
  await f.service.signOut({ clearLocalData: true });
  const before = f.state.chatCalls;
  const service = await f.relaunch();
  const resumed = service.resumeClearing();
  const retried = service.retryClearing();
  await Promise.all([resumed, retried]);
  assert.equal(f.state.chatCalls - before, 1, 'one attempt, not a second on a record brought back');
  assert.equal(f.workspace.get('account-clear', 'pending'), undefined);
  assert.equal(f.workspace.get('conversation', 'chat'), undefined);
  assert.equal(service.view().clearPending, undefined);
});

test('keeping what is left is refused while an attempt is deleting', async (t) => {
  const f = fixture(t);
  await f.signIn();
  f.workspace.save('conversation', 'chat', '', { id: 'chat', title: 'Synthetic chat' });
  await f.sync();
  f.state.failChats = 1;
  await f.service.signOut({ clearLocalData: true });
  let release!: () => void;
  f.state.hold = new Promise<void>((resolve) => (release = resolve));
  const retried = f.service.retryClearing();
  try {
    for (let i = 0; i < 100 && !f.state.holding; i++) await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(f.state.holding, true);
    assert.throws(() => f.service.dismissClearing(), /CLEAR_RUNNING/);
    // While it deletes, the notice does not say it has stopped short.
    assert.equal(f.service.view().clearPending, undefined);
  } finally {
    release();
    f.state.hold = undefined;
    await retried;
  }
  assert.equal(f.workspace.get('account-clear', 'pending'), undefined);
  assert.equal(f.workspace.get('conversation', 'chat'), undefined);
});

test('a change that arrives after the checks, before the account is forgotten, stops the clearing before it starts', async (t) => {
  const f = fixture(t);
  await f.signIn();
  f.workspace.save('conversation', 'chat', '', { id: 'chat', title: 'Synthetic chat' });
  await f.sync();
  const original = AccountSyncFiles.prototype.accountTargets;
  t.mock.method(
    AccountSyncFiles.prototype,
    'accountTargets',
    function (this: AccountSyncFiles) {
      // Written while the sign-out was finishing: the outbox records it.
      f.workspace.save('conversation', 'late', '', { id: 'late', title: 'Written while signing out' });
      return original.call(this);
    },
    { times: 1 },
  );
  const view = await f.service.signOut({ clearLocalData: true });
  assert.equal(view.auth.phase, 'signed-out');
  assert.deepEqual(view.cleared?.failed, ['changes']);
  assert.equal(f.workspace.get('account-clear', 'pending'), undefined);
  assert.ok(f.workspace.get('conversation', 'chat'));
  assert.ok(f.workspace.get('conversation', 'late'));
  assert.equal(f.keys.get('api-paid'), 'sk-synthetic-paid');
  // Signing in again resumes, and the change goes up.
  await f.signIn();
  await f.sync();
  assert.equal(f.cloudChat('late')?.deleted, false);
});

test('a 0.1.6 clearing lists only what was here when the account was forgotten: a chat or node made later stays', async (t) => {
  const f = fixture(t);
  await f.signIn();
  f.workspace.save('conversation', 'chat', '', {
    id: 'chat',
    title: 'Synthetic chat',
    createdAt: '2026-11-01T00:00:00.000Z',
  });
  await f.sync();
  await f.service.signOut();
  // What 0.1.6 leaves when it quits mid-clear: the account forgotten, a record without targets.
  (f.service as unknown as { local: SyncStore }).local.forgetAccount('user');
  const { startedAt } = f.workspace.get<{ startedAt: string }>('account-clear', 'pending')!;
  const later = new Date(Date.parse(startedAt) + 60_000).toISOString();
  // Made after that, before the next start: a chat and a paired node, each with its time.
  f.workspace.save('conversation', 'later', '', { id: 'later', title: 'Started after', createdAt: later });
  const laterNode = {
    ...enrolled,
    id: '00000000-0000-4000-8000-000000000005',
    name: 'synthetic-later',
    enrolledServer: 'synthetic-later',
    peerId: '00000000-0000-4000-8000-000000000006',
    pairedAt: later,
  };
  writeFileSync(f.devicesFile, JSON.stringify({ version: 1, devices: [enrolled, personal, laterNode] }));
  // Without a readable time, a chat is taken, as 0.1.6 would have done.
  f.workspace.save('conversation', 'untimed', '', { id: 'untimed', title: 'No time recorded' });
  await (await f.relaunch()).resumeClearing();
  assert.equal(f.workspace.get('account-clear', 'pending'), undefined);
  assert.equal(f.workspace.get('conversation', 'chat'), undefined);
  assert.equal(f.workspace.get('conversation', 'untimed'), undefined);
  assert.ok(f.workspace.get('conversation', 'later'));
  assert.deepEqual(f.nodes(), [personal.id, laterNode.id].sort());
  // API cards record no time they were added: every card with a key goes, as 0.1.6 would have done.
  assert.equal(f.keys.has('api-paid'), false);
});

for (const when of ['before the sign-out starts', 'during the cloud check'] as const)
  test(`changes made while sync was already paused refuse clearing before signing out (${when})`, async (t) => {
    const f = fixture(t);
    await f.signIn();
    f.workspace.save('conversation', 'chat', '', { id: 'chat', title: 'Synthetic chat' });
    await f.sync();
    // Sync paused while still signed in: from now on the outbox does not record chats and messages.
    const local = (f.service as unknown as { local: SyncStore }).local;
    local.deactivate();
    const write = () =>
      f.workspace.save('conversation', 'paused', '', { id: 'paused', title: 'Written while sync was paused' });
    const original = f.remote.account;
    const asked = t.mock.method(f.remote, 'account', function (this: MemorySyncRemote) {
      if (when === 'during the cloud check') write();
      return original.call(this);
    });
    if (when === 'before the sign-out starts') write();
    await assert.rejects(f.service.signOut({ clearLocalData: true, acceptUnconfirmed: true }), /SYNC_PAUSED_CHANGES/);
    assert.equal(local.unuploaded(), 0, 'the outbox did not count it');
    // Refused before going online when it was already there.
    assert.equal(asked.mock.callCount(), when === 'before the sign-out starts' ? 0 : 1);
    // Still signed in, and nothing was forgotten or deleted.
    assert.equal(f.service.view().auth.phase, 'signed-in');
    assert.equal(local.state()?.account, 'user');
    assert.equal(f.workspace.get('account-clear', 'pending'), undefined);
    assert.ok(f.workspace.get('conversation', 'chat'));
    assert.ok(f.workspace.get('conversation', 'paused'));
    assert.equal(f.keys.get('api-paid'), 'sk-synthetic-paid');
  });
