import { parentPort } from 'node:worker_threads';
import { createLaunchRelay } from './launcher-relay.ts';

// A Windows launcher thread (see launcher-thread.ts and launcher-relay.ts): it creates and relays one process at a time.
const port = parentPort!;
port.on(
  'message',
  createLaunchRelay((message, transfer) => port.postMessage(message, { transfer })),
);
// Sent before any request is handled: until then the calling thread can still take over every launch it asked for.
port.postMessage({ ev: 'ready' });
