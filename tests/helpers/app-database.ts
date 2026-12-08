import { DatabaseSync } from 'node:sqlite';

/**
 * Opens a database file the way Store opens the app's (WAL, NORMAL sync). With SQLite's defaults every commit
 * creates, flushes and deletes a journal file; on Windows runners that costs about 0.1 s a commit, so a sync test
 * spent most of its time on disk work the app never does.
 */
export function appDatabase(path: string) {
  const db = new DatabaseSync(path);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA busy_timeout=5000');
  return db;
}
