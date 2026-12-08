import { threadId } from 'node:worker_threads';

/**
 * Windows: one process creation at a time across every thread of the backend that creates processes.
 *
 * libuv creates the child's ends of its stdio pipes as inheritable handles, and CreateProcess passes every inheritable
 * handle of this process to the new child. Within one event loop Node never overlaps two creations, but the launcher
 * threads (launcher-thread.ts) each have their own loop: when two of them create processes at the same moment, each
 * child can inherit the other's pipe ends. A short-lived child's output then stays open until the unrelated child that
 * inherited its write end exits, so its 'close' waits for that child (a CLI runs for minutes).
 *
 * The lock is one 32-bit cell in a SharedArrayBuffer the backend's thread creates and gives every launcher thread. It
 * is held only around the call that creates the process (spawn, execFile, fork return right after CreateProcess), so a
 * thread waits at most for one other creation: about 0.7 s on a PC with real-time scanning. The backend's thread
 * itself takes it only for the launches it still makes directly (synchronous ones, which hold it until they return,
 * and launches a thread could not take); every asynchronous launch is made on a launcher thread. While the backend's
 * thread waits, launcher threads let it go first, so it waits for the creation in progress only, never for a queue of
 * them (measured with eight creations in flight on a scanned PC: longest wait 0.6-0.7 s, against 1.3-3.3 s without that
 * priority; spawnLockWaits reports it).
 *
 * A thread that ends while holding it (terminated in the middle of a creation) cannot release it: the backend's thread
 * releases it when that thread exits, and a waiter that sees the same holder for STALE_MS takes it over, so a lost
 * holder delays creation but never stops it. Off Windows there is no lock and every call runs at once.
 */

const FREE = 0;
const OWNER = 0;
const TURN = 1;
/** 1 while the backend's thread waits for the lock: launcher threads let it go first. */
const MAIN_WAITING = 2;
/** Far above one creation; reached only when the holder's thread is gone (or one synchronous launch runs this long). */
const STALE_MS = 10_000;
/** How often a waiter checks for a stale holder. */
const POLL_MS = 50;

let cells: Int32Array | undefined;
let shared: SharedArrayBuffer | undefined;
/** Never 0 (free): the backend's thread is threadId 0. */
const self = threadId + 1;
const main = threadId === 0;
let held = false;
const waits = { count: 0, totalMs: 0, longestMs: 0 };

/** A new lock to share with the launcher threads, on Windows only. */
export function createSpawnLock(platform: NodeJS.Platform = process.platform): SharedArrayBuffer | undefined {
  return platform === 'win32' ? new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 3) : undefined;
}

/** Makes this thread's process creations take the lock (undefined: they no longer do). */
export function useSpawnLock(buffer: SharedArrayBuffer | undefined): void {
  shared = buffer;
  cells = buffer ? new Int32Array(buffer) : undefined;
}

/**
 * The lock this thread uses, to give another thread that creates processes (a Worker whose code launches helpers)
 * through its workerData; that thread calls useSpawnLock with it and the backend's thread releases it when that thread
 * exits (releaseSpawnLockOf).
 */
export function sharedSpawnLock(): SharedArrayBuffer | undefined {
  return shared;
}

/** Called by the backend's thread when a thread that shared the lock has exited: what it held is free again. */
export function releaseSpawnLockOf(buffer: SharedArrayBuffer | undefined, thread: number): void {
  if (!buffer || thread < 0) return;
  const lock = new Int32Array(buffer);
  if (Atomics.compareExchange(lock, OWNER, thread + 1, FREE) === thread + 1) Atomics.notify(lock, OWNER);
}

/** How long this thread has waited for the lock so far. */
export function spawnLockWaits(): { count: number; totalMs: number; longestMs: number } {
  return { ...waits };
}

function acquire(lock: Int32Array) {
  let started: number | undefined;
  let turn = -1;
  let since = 0;
  for (;;) {
    if (!main && Atomics.load(lock, MAIN_WAITING)) {
      started ??= performance.now();
      Atomics.wait(lock, MAIN_WAITING, 1, POLL_MS);
      continue;
    }
    const owner = Atomics.compareExchange(lock, OWNER, FREE, self);
    if (owner === FREE) break;
    const now = performance.now();
    started ??= now;
    if (main) Atomics.store(lock, MAIN_WAITING, 1);
    const current = Atomics.load(lock, TURN);
    if (current !== turn) {
      turn = current;
      since = now;
    } else if (now - since > STALE_MS && Atomics.compareExchange(lock, OWNER, owner, self) === owner) break;
    Atomics.wait(lock, OWNER, owner, POLL_MS);
  }
  Atomics.add(lock, TURN, 1);
  if (main && Atomics.exchange(lock, MAIN_WAITING, 0)) Atomics.notify(lock, MAIN_WAITING);
  if (started === undefined) return;
  const ms = performance.now() - started;
  waits.count++;
  waits.totalMs += ms;
  waits.longestMs = Math.max(waits.longestMs, ms);
}

const windows = new WeakMap<object, readonly [number, number]>();

/**
 * When the process `child` was created: Date.now() just before and just after the call that created it. On Windows the
 * call holds the lock, so no other process of this backend is created inside the window, and a process with the same
 * id, the same parent and a creation time inside it is this one (process-jobs.ts relies on that).
 */
export function creationWindow(child: object): readonly [number, number] | undefined {
  return windows.get(child);
}

/** For a process created on a launcher thread, which measured the window there (launcher-thread.ts). */
export function recordCreationWindow(child: object, window: readonly [number, number]): void {
  windows.set(child, window);
}

function timed<T>(create: () => T): T {
  const before = Date.now();
  const created = create();
  if (created !== null && typeof created === 'object') windows.set(created, [before, Date.now()]);
  return created;
}

/** Runs `create` (a call that creates a process) holding the lock, when this thread has one. */
export function withSpawnLock<T>(create: () => T): T {
  const lock = cells;
  // Not shared on this thread: one event loop creates one process at a time.
  if (!lock) return timed(create);
  // Already held by this call's caller, which measures the window.
  if (held) return create();
  acquire(lock);
  held = true;
  try {
    return timed(create);
  } finally {
    held = false;
    // Only if it is still ours (a waiter takes over a holder it thinks is gone).
    if (Atomics.compareExchange(lock, OWNER, self, FREE) === self) Atomics.notify(lock, OWNER);
  }
}
