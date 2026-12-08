import type { DatabaseSync } from 'node:sqlite';
import { Worker } from 'node:worker_threads';

/** SQLite's default `wal_autocheckpoint`: copy the WAL back once this many frames wait. */
export const checkpointFrames = 1000;
/** Those frames at SQLite's default 4 KiB page: the WAL file's usual size when the app connection checkpoints. */
export const walFileLimit = 4 * 1024 * 1024;
/**
 * The WAL restarts only when a commit finds it fully copied back, and commits that keep arriving during this thread's
 * checkpoints never do, so the app connection still checkpoints past this many frames (about 64 MiB). By then this
 * thread has copied most of them back; owner-scale startup (about 23,000 frames) reaches it at most once.
 */
export const backstopFrames = checkpointFrames * 16;
const pollMs = 250;
const closeWaitMs = 10_000;

// state[0]: 1 once asked to stop. state[1]: 1 while the connection is open, 2 once it is closed (or never opened).
const source = `
const { DatabaseSync } = require('node:sqlite');
const { workerData } = require('node:worker_threads');
const { path, state, pollMs, checkpointFrames } = workerData;
let db;
try {
  if (Atomics.load(state, 0) === 0) {
    db = new DatabaseSync(path);
    const frames = db.prepare('PRAGMA wal_checkpoint(NOOP)');
    const checkpoint = db.prepare('PRAGMA wal_checkpoint(PASSIVE)');
    Atomics.store(state, 1, 1);
    while (Atomics.wait(state, 0, 0, pollMs) === 'timed-out') {
      const { log, checkpointed } = frames.get();
      if (log >= checkpointFrames && checkpointed < log) checkpoint.get();
    }
  }
} finally {
  db?.close();
  Atomics.store(state, 1, 2);
  Atomics.notify(state, 1);
}`;

function supportsNoop(db: DatabaseSync) {
  const { version } = db.prepare('SELECT sqlite_version() AS version').get() as { version: string };
  const [major = 0, minor = 0] = version.split('.').map(Number);
  // Older SQLite reads `wal_checkpoint(NOOP)` as PASSIVE, which would checkpoint on every poll.
  return major > 3 || (major === 3 && minor >= 51);
}

/**
 * A checkpoint flushes the WAL and the database file to disk, and by default SQLite runs it on whichever connection
 * commits past `checkpointFrames`: during startup maintenance, the backend's main thread. On a slow disk (hosted
 * Windows) each flush held the event loop for 0.2–1.2 s. This thread checkpoints at the same threshold on its own
 * connection instead; PASSIVE never waits for, or blocks, the app's readers and writer. The app connection keeps a
 * far higher threshold, `backstopFrames`, so the WAL stays bounded while commits never pause.
 */
export class WalCheckpointer {
  private readonly state = new Int32Array(new SharedArrayBuffer(8));
  private readonly worker: Worker;
  private exited = false;
  private closed = false;

  /** Undefined when this SQLite or process cannot run the thread; SQLite then checkpoints in commits as usual. */
  static start(db: DatabaseSync, path: string) {
    if (!supportsNoop(db)) return undefined;
    try {
      return new WalCheckpointer(db, path);
    } catch (error) {
      console.warn('Background WAL checkpoints unavailable:', error);
      return undefined;
    }
  }

  private constructor(db: DatabaseSync, path: string) {
    this.worker = new Worker(source, { eval: true, workerData: { path, state: this.state, pollMs, checkpointFrames } });
    this.worker.unref();
    // A write burst grows the WAL file up to the backstop; the limit trims it back when the WAL next restarts.
    db.exec(`PRAGMA wal_autocheckpoint=${backstopFrames}; PRAGMA journal_size_limit=${walFileLimit}`);
    this.worker.on('error', (error) => console.warn('Background WAL checkpoints stopped:', error));
    this.worker.once('exit', () => {
      this.exited = true;
      // Never leave the WAL to grow: without this thread the app connection checkpoints again, as SQLite does by default.
      if (!this.closed && db.isOpen) db.exec(`PRAGMA wal_autocheckpoint=${checkpointFrames}`);
    });
  }

  /** Synchronous, so the app connection closes last: SQLite then checkpoints and removes the WAL as before. */
  close() {
    if (this.closed) return;
    this.closed = true;
    Atomics.store(this.state, 0, 1);
    Atomics.notify(this.state, 0);
    const deadline = performance.now() + closeWaitMs;
    for (let stage = Atomics.load(this.state, 1); stage !== 2 && !this.exited; stage = Atomics.load(this.state, 1)) {
      const left = deadline - performance.now();
      if (left <= 0) break;
      Atomics.wait(this.state, 1, stage, left);
    }
  }
}
