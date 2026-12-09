import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Worker } from 'node:worker_threads';
import { setTimeout as delay } from 'node:timers/promises';
import { Store } from '../src/server/store.ts';
import { backstopFrames, checkpointFrames, walFileLimit } from '../src/server/wal-checkpointer.ts';

const frames = (store: Store) =>
  store.db.prepare('PRAGMA wal_checkpoint(NOOP)').get() as { log: number; checkpointed: number };
const pragma = (store: Store, name: string) => Object.values(store.db.prepare(`PRAGMA ${name}`).get()!)[0];

/** One commit per row, as the app writes: SQLite's default would checkpoint inside these commits. */
function writeFrames(store: Store, count: number) {
  store.db.exec('CREATE TABLE IF NOT EXISTS filler (value BLOB)');
  const insert = store.db.prepare('INSERT INTO filler VALUES (randomblob(3000))');
  for (let index = 0; index < count; index++) insert.run();
}

/** Only a broken checkpointer reaches the deadline; a slow or busy disk just takes longer to get there. */
async function until(check: () => boolean, message: () => string) {
  const deadline = performance.now() + 60_000;
  while (!check()) {
    assert.ok(performance.now() < deadline, message());
    await delay(25);
  }
}

test('the app store copies the WAL back on its own thread, not inside its commits, and closes last', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'wal-checkpointer-'));
  const wal = join(directory, 'studio.sqlite-wal');
  const store = new Store(directory, { backgroundCheckpoints: true });
  try {
    assert.equal(pragma(store, 'wal_autocheckpoint'), backstopFrames, 'commits must leave checkpoints to the thread');
    assert.equal(pragma(store, 'journal_size_limit'), walFileLimit);
    writeFrames(store, checkpointFrames * 3);
    await until(
      () => frames(store).checkpointed === frames(store).log,
      () => `the WAL was not copied back: ${JSON.stringify(frames(store))}`,
    );
    // Copied back in full, the WAL restarts at the next commit and is trimmed to its usual size.
    await until(
      () => {
        const { log, checkpointed } = frames(store);
        if (checkpointed !== log) return false;
        store.setConfig('probe', { at: performance.now() });
        return frames(store).log < checkpointFrames;
      },
      () => `the WAL did not restart: ${JSON.stringify(frames(store))}`,
    );
    assert.ok(statSync(wal).size <= walFileLimit, `WAL file is ${statSync(wal).size} bytes`);
  } finally {
    store.close();
  }
  // The thread closed its connection first, so the app's close removed the WAL and nothing holds the files open.
  assert.equal(existsSync(wal), false);
  rmSync(directory, { recursive: true });
});

test('commits that never pause still restart the WAL after the backstop', () => {
  const directory = mkdtempSync(join(tmpdir(), 'wal-checkpointer-'));
  const store = new Store(directory, { backgroundCheckpoints: true });
  try {
    // The backstop is the app connection's own autocheckpoint (its 16,000-frame setting is checked above). A smaller one
    // takes the same path without writing 64 MiB or more to a disk that other test files share.
    const backstop = checkpointFrames * 2;
    store.db.exec(`PRAGMA wal_autocheckpoint=${backstop}`);
    store.db.exec('CREATE TABLE filler (id INTEGER PRIMARY KEY, value BLOB)');
    // One 256 KiB row rewritten per commit: about 65 frames each, with no pause for the thread to finish a checkpoint.
    const rewrite = store.db.prepare('INSERT OR REPLACE INTO filler VALUES (1, randomblob(262144))');
    // SQLite skips the backstop checkpoint while the thread holds the checkpoint lock, so the WAL passes the backstop
    // by however much this loop writes during that checkpoint, which depends on the disk. Only the restart is checked.
    const started = performance.now();
    let commits = 0;
    let highest = 0;
    let restarted = false;
    // Without the backstop the WAL never restarts here; only then is this deadline reached, so it can be generous.
    while (!restarted && performance.now() - started < 60_000) {
      rewrite.run();
      commits++;
      const { log } = frames(store);
      restarted = log < highest;
      highest = Math.max(highest, log);
    }
    const seen = `${commits} commits in ${Math.round(performance.now() - started)} ms, at most ${highest} frames`;
    assert.ok(restarted, `the WAL never restarted: ${seen}`);
  } finally {
    store.close();
  }
  rmSync(directory, { recursive: true });
});

test('if its thread stops, the app store checkpoints in its own commits again', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'wal-checkpointer-'));
  const store = new Store(directory, { backgroundCheckpoints: true });
  try {
    const worker = Reflect.get(Reflect.get(store, 'checkpointer') as object, 'worker') as Worker;
    await worker.terminate();
    assert.equal(pragma(store, 'wal_autocheckpoint'), checkpointFrames);
    const commits = checkpointFrames + 10;
    writeFrames(store, commits);
    // Each commit adds at least one frame: a WAL that holds fewer has restarted after a checkpoint.
    const { log, checkpointed } = frames(store);
    assert.ok(checkpointed > 0 || log < commits, `no commit checkpointed: ${JSON.stringify({ log, checkpointed })}`);
  } finally {
    store.close();
  }
  assert.equal(existsSync(join(directory, 'studio.sqlite-wal')), false);
  rmSync(directory, { recursive: true });
});

test('a store opened without the option keeps SQLite checkpointing in its commits', () => {
  const directory = mkdtempSync(join(tmpdir(), 'wal-checkpointer-'));
  const store = new Store(directory);
  try {
    assert.equal(pragma(store, 'wal_autocheckpoint'), checkpointFrames);
    assert.equal(Reflect.get(store, 'checkpointer'), undefined);
  } finally {
    store.close();
  }
  rmSync(directory, { recursive: true });
});
