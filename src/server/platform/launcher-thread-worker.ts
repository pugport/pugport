import { parentPort, workerData } from 'node:worker_threads';
import { createLaunchRelay } from './launcher-relay.ts';
import { useSpawnLock } from './spawn-lock.ts';

// A Windows launcher thread (see launcher-thread.ts and launcher-relay.ts): it creates and relays one process at a time.
const port = parentPort!;
// Shared with the backend's thread and the other launcher threads: one process creation at a time (spawn-lock.ts).
useSpawnLock((workerData as { spawnLock?: SharedArrayBuffer } | undefined)?.spawnLock);
port.on(
  'message',
  createLaunchRelay((message, transfer) => port.postMessage(message, { transfer })),
);
// Sent before any request is handled: until then the calling thread can still take over every launch it asked for.
port.postMessage({ ev: 'ready' });
