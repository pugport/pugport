import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorkspaceStore } from '../src/server/workspace-store.ts';
import { SyncStore } from '../src/server/account-sync-store.ts';
import { SyncEngine } from '../src/server/account-sync.ts';
import {
  MemorySyncRemote,
  PostgrestSyncRemote,
  SyncRemoteError,
  type PushChange,
} from '../src/server/account-sync-remote.ts';
import { createDataKey } from '../src/server/account-sync-crypto.ts';
import { projectRepoKey } from '../src/server/account-sync-project.ts';
import { removeTreeOptions } from './helpers/temp-dir.ts';
import { appDatabase } from './helpers/app-database.ts';

const config = { url: 'https://synthetic.invalid', publishableKey: 'sb_publishable_synthetic' };
const chat = (id = 'c', extra: Record<string, unknown> = {}) => ({
  id,
  projectId: 'p',
  title: 'Original',
  createdAt: '2026-01-01',
  updatedAt: '2026-01-01',
  ...extra,
});
const message = (id: string, content: string, createdAt = '2026-01-02', conversationId = 'c') => ({
  id,
  conversationId,
  role: 'user',
  content,
  createdAt,
});
function device(t: TestContext, remote: MemorySyncRemote, id: string) {
  const dir = mkdtempSync(join(tmpdir(), 'pugport-sync-resilience-'));
  const db = appDatabase(join(dir, 'studio.sqlite'));
  const workspace = new WorkspaceStore(db, { recoverInterrupted: false });
  const local = new SyncStore(workspace, dir);
  const engine = new SyncEngine({ local, remote, deviceId: id, config, sealKey: createDataKey() });
  t.after(() => {
    engine.stop();
    db.close();
    rmSync(dir, removeTreeOptions);
  });
  return { dir, db, workspace, local, engine, remote };
}
type Device = ReturnType<typeof device>;
const enable = (d: Device) => d.engine.enable({ userId: 'user', generation: d.remote.generation });
async function converge(...devices: Device[]) {
  for (let i = 0; i < 4; i++) for (const d of devices) await d.engine.syncNow();
}
const cloud = (remote: MemorySyncRemote, kind: string, id: string) => remote.records.get(JSON.stringify([kind, id]));

test('a record the cloud refuses for good waits on its own; the rest keeps syncing at the normal pace', async (t) => {
  const remote = new MemorySyncRemote(),
    a = device(t, remote, 'a'),
    b = device(t, remote, 'b');
  a.workspace.save('conversation', 'c', 'p', chat());
  await enable(a);
  await a.engine.syncNow();
  await enable(b);
  await converge(a, b);
  a.workspace.save('message', 'large', 'c', message('large', 'x'.repeat(600000)));
  a.workspace.save('message', 'small', 'c', message('small', 'fits'));
  for (let round = 0; round < 3; round++) {
    await a.engine.syncNow();
    assert.equal(a.engine.status, 'idle');
  }
  assert.deepEqual(a.engine.problems(), {
    held: [{ kind: 'message', id: 'large', owner: 'c', code: 'RECORD_TOO_LARGE' }],
    cloudFull: 0,
  });
  assert.ok(cloud(remote, 'message', 'small'));
  assert.equal(cloud(remote, 'message', 'large'), undefined);
  b.workspace.save('conversation', 'c', 'p', chat('c', { title: 'Renamed on B' }));
  await b.engine.syncNow();
  await a.engine.syncNow();
  assert.equal(a.workspace.get<{ title: string }>('conversation', 'c')!.title, 'Renamed on B');
  a.workspace.save('message', 'large', 'c', message('large', 'shortened'));
  await a.engine.syncNow();
  assert.deepEqual(a.engine.problems().held, []);
  assert.equal(cloud(remote, 'message', 'large')!.body.value.content, 'shortened');
});

test('a card refused because the cloud holds too many keys goes again once something is deleted', async (t) => {
  const remote = new MemorySyncRemote(),
    a = device(t, remote, 'a');
  a.workspace.save('conversation', 'c', 'p', chat());
  a.workspace.save('conversation', 'gone', 'p', chat('gone'));
  await enable(a);
  await a.engine.syncNow();
  const push = remote.push.bind(remote);
  let full = true;
  // Only API cards and server nodes carry stored keys; the engine treats any kind alike.
  remote.push = async (generation, changes) =>
    full
      ? changes.map((change) => ({ kind: change.kind, id: change.id, status: 'error' as const, code: 'SECRET_LIMIT' }))
      : push(generation, changes);
  a.workspace.save('message', 'm', 'c', message('m', 'waits'));
  await a.engine.syncNow();
  assert.deepEqual(
    a.engine.problems().held.map((record) => record.code),
    ['SECRET_LIMIT'],
  );
  full = false;
  a.workspace.deleteRecord('conversation', 'gone');
  await a.engine.syncNow();
  await a.engine.syncNow();
  assert.deepEqual(a.engine.problems().held, []);
  assert.ok(cloud(remote, 'message', 'm'));
});

test('a full cloud takes deletions first, and the space they free goes to the waiting changes', async (t) => {
  const remote = new MemorySyncRemote(60_000),
    a = device(t, remote, 'a');
  a.workspace.save('conversation', 'c', 'p', chat());
  a.workspace.save('conversation', 'old', 'p', chat('old'));
  for (let i = 0; i < 6; i++)
    a.workspace.save('message', `old-${i}`, 'old', message(`old-${i}`, 'o'.repeat(7000), '2026-01-02', 'old'));
  await enable(a);
  await a.engine.syncNow();
  assert.equal(a.engine.status, 'idle');
  for (let i = 0; i < 120; i++) a.workspace.save('message', `new-${i}`, 'c', message(`new-${i}`, 'n'.repeat(1500)));
  for (let round = 0; round < 3; round++) await a.engine.syncNow();
  assert.equal(a.engine.status, 'idle');
  const uploaded = () => [...remote.records.values()].filter((r) => r.id.startsWith('new-') && !r.deleted).length;
  const before = uploaded();
  assert.ok(before < 120);
  assert.equal(a.engine.problems().cloudFull, 120 - before);
  a.workspace.deleteRecord('conversation', 'old');
  for (let i = 0; i < 6; i++) a.workspace.deleteRecord('message', `old-${i}`);
  // After a restart this computer no longer knows the cloud is full; the deletions still go in the first request.
  a.engine.stop();
  await enable(a);
  await a.engine.syncNow();
  for (let i = 0; i < 6; i++) assert.equal(cloud(remote, 'message', `old-${i}`)!.deleted, true);
  await a.engine.syncNow();
  assert.ok(uploaded() > before, `${uploaded()} uploaded after deleting, ${before} before`);
});

class SlowRemote extends MemorySyncRemote {
  /** Requests above these sizes run past the client's time limit. */
  pushBytes = Infinity;
  pullBytes = Infinity;
  pushSizes: number[] = [];
  pullLimits: number[] = [];
  async push(generation: string, changes: PushChange[]) {
    const bytes = Buffer.byteLength(JSON.stringify(changes));
    this.pushSizes.push(bytes);
    if (bytes > this.pushBytes) throw new SyncRemoteError('TIMEOUT');
    return super.push(generation, changes);
  }
  async pull(afterSeq: number, limit = 200) {
    this.pullLimits.push(limit);
    const rows = await super.pull(afterSeq, limit);
    if (rows.reduce((sum, row) => sum + row.size, 0) > this.pullBytes) throw new SyncRemoteError('TIMEOUT');
    return rows;
  }
}

test('on a slow link uploads and downloads shrink until they fit, so a new computer finishes its first pull', async (t) => {
  const remote = new SlowRemote(),
    a = device(t, remote, 'a');
  a.workspace.save('conversation', 'c', 'p', chat());
  for (let i = 0; i < 40; i++) a.workspace.save('message', `m-${i}`, 'c', message(`m-${i}`, 'x'.repeat(20000)));
  await enable(a);
  remote.pushBytes = 150_000;
  for (let round = 0; round < 40 && a.local.pending().length; round++) await a.engine.syncNow();
  assert.equal(a.local.pending().length, 0);
  assert.equal(a.engine.status, 'idle');
  assert.ok(Math.max(...remote.pushSizes.slice(-3)) <= 150_000);

  const b = device(t, remote, 'b');
  remote.pullBytes = 150_000;
  await enable(b);
  for (let round = 0; round < 40 && b.workspace.messages('c').length < 40; round++) await b.engine.syncNow();
  assert.equal(b.workspace.messages('c').length, 40);
  assert.equal(b.engine.status, 'idle');
  assert.ok(remote.pullLimits.at(-1)! < 200);
});

test('the PostgREST transport reports a request that ran out of time apart from a missing connection', async () => {
  const token = `h.${Buffer.from('{"sub":"user"}').toString('base64url')}.s`;
  const failing = (error: Error) =>
    new PostgrestSyncRemote(config, 'user', () => token, (async () => {
      throw error;
    }) as typeof fetch);
  await assert.rejects(failing(new DOMException('slow', 'TimeoutError')).pull(0), { message: 'TIMEOUT' });
  await assert.rejects(failing(new TypeError('fetch failed')).pull(0), { message: 'OFFLINE' });
  const slowBody = new PostgrestSyncRemote(
    config,
    'user',
    () => token,
    (async () =>
      new Response(
        new ReadableStream({
          pull(controller) {
            controller.error(new DOMException('slow', 'TimeoutError'));
          },
        }),
      )) as typeof fetch,
  );
  await assert.rejects(slowBody.pull(0), { message: 'TIMEOUT' });
});

test('one repository is one project however each computer cloned it, whatever the projects are called', async (t) => {
  assert.equal(projectRepoKey('git@github.com:Synthetic/Repo.git'), 'github.com/synthetic/repo');
  assert.equal(projectRepoKey('https://github.com/synthetic/repo'), 'github.com/synthetic/repo');
  assert.equal(projectRepoKey('ssh://git@github.com:22/synthetic/repo.git/'), 'github.com/synthetic/repo');
  assert.notEqual(projectRepoKey('https://github.com/synthetic/other'), 'github.com/synthetic/repo');
  const remote = new MemorySyncRemote(),
    a = device(t, remote, 'a'),
    b = device(t, remote, 'b');
  for (const [d, id, name, url] of [
    [a, 'pa', 'Repo', 'git@github.com:Synthetic/Repo.git'],
    [b, 'pb', 'repo (laptop)', 'https://github.com/synthetic/repo'],
  ] as const) {
    const path = join(d.dir, 'repo');
    mkdirSync(join(path, '.git'), { recursive: true });
    writeFileSync(join(path, '.git', 'config'), `[remote "origin"]\n url = ${url}\n`);
    d.workspace.save('project', id, id, { id, name, gitRemote: url, path });
    d.workspace.save('conversation', `chat-${id}`, id, { ...chat(`chat-${id}`), projectId: id });
  }
  await enable(a);
  await a.engine.syncNow();
  await enable(b);
  await converge(a, b);
  for (const d of [a, b]) {
    assert.deepEqual(
      d.workspace.list<{ id: string }>('project').map((p) => p.id),
      ['pa'],
    );
    for (const id of ['chat-pa', 'chat-pb'])
      assert.equal(d.workspace.get<{ projectId: string }>('conversation', id)!.projectId, 'pa');
    assert.equal(d.workspace.get<{ path: string }>('project', 'pa')!.path, join(d.dir, 'repo'));
  }
});

test('duplicates an older version already made fold into one on every computer without losing chats or folders', async (t) => {
  const remote = new MemorySyncRemote(),
    a = device(t, remote, 'a'),
    b = device(t, remote, 'b');
  const origin = (d: Device, url: string) =>
    writeFileSync(join(d.dir, 'repo', '.git', 'config'), `[remote "origin"]\n url = ${url}\n`);
  for (const [d, id, url] of [
    [a, 'pa', 'git@github.com:synthetic/repo.git'],
    [b, 'pb', 'https://github.com/synthetic/other'],
  ] as const) {
    mkdirSync(join(d.dir, 'repo', '.git'), { recursive: true });
    origin(d, url);
    d.workspace.save('project', id, id, { id, name: `Repo ${id}`, gitRemote: url, path: join(d.dir, 'repo') });
    d.workspace.save('conversation', `chat-${id}`, id, { ...chat(`chat-${id}`), projectId: id });
    d.workspace.save('memory', id, id, { projectId: id, content: `Note ${id}`, revision: 1, updatedAt: '2026-01-01' });
  }
  await enable(a);
  await a.engine.syncNow();
  await enable(b);
  await converge(a, b);
  for (const d of [a, b]) assert.equal(d.workspace.list('project').length, 2);
  // What an older version left: B's clone of the same repository, spelled differently, was always a second project,
  // and both computers hold both copies with nothing left to pull.
  a.engine.stop();
  b.engine.stop();
  const url = 'https://github.com/synthetic/repo';
  origin(b, url);
  cloud(remote, 'project', 'pb')!.body.value.gitRemote = url;
  for (const d of [a, b])
    d.local.suppress(() => {
      const value = d.workspace.get<Record<string, unknown>>('project', 'pb')!;
      d.workspace.save('project', 'pb', 'pb', { ...value, gitRemote: url }, '2000-01-01T00:00:00.000Z');
      const base = d.local.base('project', 'pb')!;
      d.local.setBase('project', 'pb', base.seq, { ...base, value: { ...base.value, gitRemote: url } }, base.deviceId);
    });
  await enable(a);
  await enable(b);
  await converge(a, b);
  for (const d of [a, b]) {
    assert.deepEqual(
      d.workspace.list<{ id: string }>('project').map((p) => p.id),
      ['pa'],
    );
    const project = d.workspace.get<{ path: string; folderMissing?: boolean }>('project', 'pa')!;
    assert.equal(project.path, join(d.dir, 'repo'));
    assert.ok(!project.folderMissing);
    for (const id of ['chat-pa', 'chat-pb'])
      assert.equal(d.workspace.get<{ projectId: string }>('conversation', id)!.projectId, 'pa');
    assert.match(d.workspace.memory('pa').content, /Note pa[\s\S]*Note pb|Note pb[\s\S]*Note pa/);
  }
  // A restart does not delete the folded copy in the cloud, where an older version may still keep its folder.
  for (const d of [a, b]) {
    d.engine.stop();
    await enable(d);
  }
  await converge(a, b);
  assert.equal(cloud(remote, 'project', 'pb')?.deleted, false);
  for (const d of [a, b])
    assert.deepEqual(
      d.workspace.list<{ id: string }>('project').map((p) => p.id),
      ['pa'],
    );
});

test('two folders of one repository on the same computer stay two projects', async (t) => {
  const remote = new MemorySyncRemote(),
    a = device(t, remote, 'a');
  for (const id of ['main', 'second']) {
    const path = join(a.dir, id);
    mkdirSync(join(path, '.git'), { recursive: true });
    writeFileSync(join(path, '.git', 'config'), '[remote "origin"]\n url = https://github.com/synthetic/repo.git\n');
    a.workspace.save('project', id, id, { id, name: id, gitRemote: 'https://github.com/synthetic/repo.git', path });
  }
  await enable(a);
  await a.engine.syncNow();
  assert.equal(a.workspace.list('project').length, 2);
});

test('a computer with a fast clock cannot undo a deletion with messages it sent before it', async (t) => {
  const remote = new MemorySyncRemote(),
    a = device(t, remote, 'a'),
    b = device(t, remote, 'b');
  a.workspace.save('conversation', 'c', 'p', chat());
  await enable(a);
  await a.engine.syncNow();
  await enable(b);
  await converge(a, b);
  // B's clock runs days ahead: its message is dated after A's deletion though it reached the cloud first.
  b.workspace.save('message', 'early', 'c', message('early', 'sent before the deletion', '2026-01-09'));
  await converge(a, b);
  a.workspace.save('conversation', 'c', 'p', chat('c', { deletedAt: '2026-01-05' }));
  b.workspace.save('conversation', 'c', 'p', chat('c', { title: 'Renamed on B' }));
  await converge(a, b);
  for (const d of [a, b]) {
    const value = d.workspace.get<{ deletedAt?: string; title: string }>('conversation', 'c')!;
    assert.equal(value.deletedAt, '2026-01-05');
    assert.equal(value.title, 'Renamed on B');
  }
});

test('after the cloud was reset, a computer that rejoins keeps the newer cloud fields and adds only its own', async (t) => {
  const remote = new MemorySyncRemote(),
    a = device(t, remote, 'a'),
    b = device(t, remote, 'b');
  a.workspace.save('conversation', 'c', 'p', chat());
  await enable(a);
  await a.engine.syncNow();
  await enable(b);
  await converge(a, b);
  b.engine.stop();
  await remote.deleteMyCloudData();
  a.engine.stop();
  a.local.resetAfterCloudDeletion();
  await enable(a);
  a.workspace.save('conversation', 'c', 'p', chat('c', { title: 'Fresh on A' }));
  await a.engine.syncNow();
  b.workspace.save('conversation', 'c', 'p', chat('c', { pinned: true }));
  b.local.resetAfterCloudDeletion();
  await enable(b);
  await converge(b, a);
  for (const d of [a, b]) {
    const value = d.workspace.get<{ title: string; pinned?: boolean }>('conversation', 'c')!;
    assert.equal(value.title, 'Fresh on A');
    assert.equal(value.pinned, true);
  }
});

test('an upload whose answer was lost and a later edit leave one message, not a copy', async (t) => {
  // The next push or the next pull, whichever comes first, finds the version whose answer was lost.
  for (const pullFirst of [false, true]) {
    const remote = new MemorySyncRemote(),
      a = device(t, remote, 'a');
    a.workspace.save('conversation', 'c', 'p', chat());
    await enable(a);
    await a.engine.syncNow();
    const push = remote.push.bind(remote);
    remote.push = async (generation, changes) => {
      await push(generation, changes);
      remote.push = push;
      throw new SyncRemoteError('TIMEOUT');
    };
    a.workspace.save('message', 'm', 'c', message('m', 'first'));
    await a.engine.syncNow();
    assert.equal(cloud(remote, 'message', 'm')!.body.value.content, 'first');
    a.workspace.save('message', 'm', 'c', message('m', 'edited'));
    if (pullFirst) await a.engine.syncNow(false);
    await a.engine.syncNow();
    await a.engine.syncNow();
    assert.deepEqual(
      a.workspace.messages('c').map((m) => [m.id, m.content]),
      [['m', 'edited']],
    );
    assert.equal(cloud(remote, 'message', 'm')!.body.value.content, 'edited');
    assert.equal([...remote.records.values()].filter((r) => r.kind === 'message').length, 1);
  }
});

test('a computer set up from a copy of another one’s data folder merges that computer’s changes', async (t) => {
  // Both copies hold the same device id. The copy meets the other's version on a pull, or as the answer to its push.
  for (const pullFirst of [true, false]) {
    const remote = new MemorySyncRemote(),
      first = device(t, remote, 'a'),
      copy = device(t, remote, 'a');
    first.workspace.save('conversation', 'c', 'p', chat());
    await enable(first);
    await first.engine.syncNow();
    await enable(copy);
    await converge(first, copy);
    copy.workspace.save('conversation', 'c', 'p', chat('c', { title: 'Renamed on the copy' }));
    first.workspace.save('conversation', 'c', 'p', chat('c', { pinned: true }));
    await first.engine.syncNow();
    await copy.engine.syncNow(!pullFirst);
    await converge(copy, first);
    for (const value of [
      first.workspace.get<{ title: string; pinned?: boolean }>('conversation', 'c')!,
      copy.workspace.get<{ title: string; pinned?: boolean }>('conversation', 'c')!,
      cloud(remote, 'conversation', 'c')!.body.value as { title: string; pinned?: boolean },
    ]) {
      assert.equal(value.title, 'Renamed on the copy');
      assert.equal(value.pinned, true);
    }
  }
});

test('a project the owner removed never folds into the live one, whichever id is lower', async (t) => {
  const url = 'https://github.com/synthetic/repo';
  const real = (d: Device, id: string) => {
    const path = join(d.dir, 'repo');
    mkdirSync(join(path, '.git'), { recursive: true });
    writeFileSync(join(path, '.git', 'config'), `[remote "origin"]\n url = ${url}\n`);
    d.workspace.save('project', id, id, { id, name: 'Repo', gitRemote: url, path });
    d.workspace.save('conversation', `chat-${id}`, id, { ...chat(`chat-${id}`), projectId: id });
  };
  const live = (d: Device, id: string) => {
    const project = d.workspace.get<{ removedAt?: string }>('project', id)!;
    assert.equal(project.removedAt, undefined);
    assert.equal(d.workspace.get<{ deletedAt?: string }>('conversation', `chat-${id}`)!.deletedAt, undefined);
    assert.equal(d.workspace.get<{ projectId: string }>('conversation', `chat-${id}`)!.projectId, id);
  };
  for (const [ghost, kept] of [
    ['p1', 'p2'],
    ['p2', 'p1'],
  ]) {
    // On one computer: an older version left a "folder missing" copy, which the owner removed.
    const remote = new MemorySyncRemote(),
      a = device(t, remote, 'a');
    real(a, kept);
    // The copy another computer uploaded: no folder here.
    a.workspace.save('project', ghost, ghost, { id: ghost, name: 'Repo', gitRemote: url });
    a.workspace.save('conversation', `chat-${ghost}`, ghost, { ...chat(`chat-${ghost}`), projectId: ghost });
    a.workspace.removeProject(ghost);
    await enable(a);
    await a.engine.syncNow();
    live(a, kept);
    assert.ok(a.workspace.get<{ removedAt?: string }>('project', ghost)!.removedAt);
    assert.equal(cloud(remote, 'project', kept)!.body.value.removedAt, undefined);

    // From another computer: the project removed there arrives at a computer whose own copy is live.
    const shared = new MemorySyncRemote(),
      b = device(t, shared, 'b'),
      c = device(t, shared, 'c');
    real(b, ghost);
    await enable(b);
    await b.engine.syncNow();
    b.workspace.removeProject(ghost);
    await b.engine.syncNow();
    real(c, kept);
    await enable(c);
    await converge(c, b);
    live(c, kept);
    for (const d of [b, c]) {
      assert.ok(d.workspace.get<{ removedAt?: string }>('project', ghost)!.removedAt);
      assert.ok(d.workspace.get<{ deletedAt?: string }>('conversation', `chat-${ghost}`)!.deletedAt);
      assert.equal(d.workspace.get<{ removedAt?: string }>('project', kept)!.removedAt, undefined);
    }
    assert.equal(cloud(shared, 'project', kept)!.body.value.removedAt, undefined);
  }
});

test('after a dead VPN or a sleep, uploads and downloads grow back to full size once requests go through', async (t) => {
  const remote = new SlowRemote(),
    a = device(t, remote, 'a'),
    b = device(t, remote, 'b');
  a.workspace.save('conversation', 'c', 'p', chat());
  await enable(a);
  await a.engine.syncNow();
  await enable(b);
  await converge(a, b);
  // Every request runs out of time, whatever its size, as behind a captive portal.
  remote.pushBytes = remote.pullBytes = -1;
  for (let i = 0; i < 40; i++) a.workspace.save('message', `m-${i}`, 'c', message(`m-${i}`, 'x'.repeat(20000)));
  for (let i = 0; i < 10; i++) {
    await a.engine.syncNow();
    await a.engine.syncNow(false);
  }
  assert.equal(remote.pullLimits.at(-1), 1);
  remote.pushBytes = remote.pullBytes = Infinity;
  const pushed = remote.pushSizes.length;
  for (let round = 0; round < 40 && a.local.pending().length; round++) await a.engine.syncNow();
  assert.equal(a.local.pending().length, 0);
  assert.ok(Math.max(...remote.pushSizes.slice(pushed)) > 100_000, `${remote.pushSizes.slice(pushed)}`);
  // Idle polls are enough for downloads to grow back; the next backlog comes in full pages again.
  for (let i = 0; i < 40; i++) await a.engine.syncNow(false);
  for (let i = 0; i < 300; i++) b.workspace.save('message', `n-${i}`, 'c', message(`n-${i}`, 'short'));
  for (let round = 0; round < 10 && b.local.pending().length; round++) await b.engine.syncNow();
  const pulled = remote.pullLimits.length;
  const received = () =>
    a.workspace.list<{ id: string }>('message', 'c', Number.MAX_SAFE_INTEGER).filter((m) => m.id.startsWith('n-'))
      .length;
  for (let round = 0; round < 40 && received() < 300; round++) await a.engine.syncNow(false);
  assert.equal(received(), 300);
  assert.ok(remote.pullLimits.slice(pulled).includes(200), `${remote.pullLimits.slice(pulled)}`);
});

test('a computer that folded a project keeps it when another computer removes its own copy of the folded one', async (t) => {
  const url = 'https://github.com/synthetic/repo';
  const clone = (d: Device, id: string, folder: string) => {
    const path = join(d.dir, folder);
    mkdirSync(join(path, '.git'), { recursive: true });
    writeFileSync(join(path, '.git', 'config'), `[remote "origin"]\n url = ${url}\n`);
    d.workspace.save('project', id, id, { id, name: `Repo ${id}`, gitRemote: url, path });
    d.workspace.save('conversation', `chat-${id}`, id, { ...chat(`chat-${id}`), projectId: id });
  };
  const remote = new MemorySyncRemote(),
    a = device(t, remote, 'a'),
    b = device(t, remote, 'b');
  // B keeps two clones of the repository, so both stay projects there; A has one folder and folds pz into pa.
  clone(b, 'pa', 'repo-a');
  clone(b, 'pz', 'repo-z');
  await enable(b);
  await b.engine.syncNow();
  clone(a, 'pa', 'repo');
  await enable(a);
  await converge(a, b);
  assert.deepEqual(
    a.workspace.list<{ id: string }>('project').map((p) => p.id),
    ['pa'],
  );
  b.workspace.removeProject('pz');
  await converge(b, a);
  const kept = a.workspace.get<{ removedAt?: string }>('project', 'pa')!;
  assert.equal(kept.removedAt, undefined);
  assert.equal(a.workspace.get<{ deletedAt?: string }>('conversation', 'chat-pa')!.deletedAt, undefined);
  assert.equal(b.workspace.get<{ removedAt?: string }>('project', 'pa')!.removedAt, undefined);
  assert.ok(b.workspace.get<{ removedAt?: string }>('project', 'pz')!.removedAt);
  // The other way round: restoring the copy there does not bring back the project the owner removed here.
  a.workspace.removeProject('pa');
  await converge(a, b);
  b.workspace.restoreProject('pz');
  await converge(b, a);
  assert.ok(a.workspace.get<{ removedAt?: string }>('project', 'pa')!.removedAt);
});
