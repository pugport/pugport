import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { ChildProcess } from 'node:child_process';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { OwnedBackend } from '../src/electron/backend.ts';
import { APP_NAME, APP_VERSION } from '../src/shared/identity.ts';
import { desktopApiBilling, handleApiBillingReply } from '../src/server/api-billing-client.ts';

// The IPC between the backend and the desktop app's billing reader, with in-memory stand-ins for both ends.
class Child extends EventEmitter {
  connected = true;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  pid = 4242;
  stdout = { resume() {} };
  stderr = { resume() {} };
  messages: Record<string, unknown>[] = [];
  send(message: Record<string, unknown>, callback?: (error: Error | null) => void) {
    this.messages.push(message);
    callback?.(null);
    return true;
  }
}

async function started(apiBilling?: (request: unknown) => Promise<unknown>) {
  const child = new Child();
  const dataDir = resolve(tmpdir(), 'pugport-api-billing-relay-unit');
  const backend = new OwnedBackend({
    healthFetch: async () => {
      throw new Error('synthetic offline probe');
    },
    root: resolve('.'),
    port: 54322,
    dataDir,
    startupMs: 500,
    launch: () => child as unknown as ChildProcess,
    terminate: async () => {},
    ...(apiBilling ? { apiBilling } : {}),
  });
  const ready = backend.start();
  child.emit('message', { type: 'ready', name: APP_NAME, version: APP_VERSION, port: 54322, dataDir });
  await ready;
  return child;
}

test('the desktop app answers a billing request from the backend with the same request id', async () => {
  const seen: unknown[] = [];
  const child = await started(async (request) => {
    seen.push(request);
    return { ok: true, billing: { remainingUsd: 5 } };
  });
  child.emit('message', {
    type: 'api-billing',
    requestId: 9,
    request: { action: 'openai-billing-read', targetId: 'fixture' },
  });
  await new Promise((done) => setImmediate(done));
  assert.deepEqual(seen, [{ action: 'openai-billing-read', targetId: 'fixture' }]);
  assert.deepEqual(child.messages.at(-1), {
    type: 'api-billing-result',
    requestId: 9,
    result: { ok: true, billing: { remainingUsd: 5 } },
  });
});

test('without a billing reader the desktop app says so', async () => {
  const child = await started();
  child.emit('message', { type: 'api-billing', requestId: 3, request: {} });
  await new Promise((done) => setImmediate(done));
  const answer = child.messages.at(-1) as { requestId: number; result: { ok: boolean; code: string } };
  assert.equal(answer.requestId, 3);
  assert.equal(answer.result.ok, false);
  assert.equal(answer.result.code, 'unavailable');
});

test('the backend side waits for the matching answer, and is unavailable outside the desktop app', async (t) => {
  const previous = { env: process.env.PUGPORT_API_BILLING, send: process.send, connected: process.connected };
  t.after(() => {
    if (previous.env === undefined) delete process.env.PUGPORT_API_BILLING;
    else process.env.PUGPORT_API_BILLING = previous.env;
    process.send = previous.send;
    Object.defineProperty(process, 'connected', { value: previous.connected, configurable: true, writable: true });
  });
  delete process.env.PUGPORT_API_BILLING;
  assert.equal(desktopApiBilling.available(), false);
  const offline = await desktopApiBilling.request({ action: 'openai-billing-login', targetId: 'fixture' }, 1000);
  assert.equal(offline.code, 'unavailable');

  process.env.PUGPORT_API_BILLING = '1';
  Object.defineProperty(process, 'connected', { value: true, configurable: true, writable: true });
  const sent: Array<{ requestId: number }> = [];
  process.send = ((message: { requestId: number }) => {
    sent.push(message);
    return true;
  }) as typeof process.send;
  assert.equal(desktopApiBilling.available(), true);
  const pending = desktopApiBilling.request({ action: 'openai-billing-login', targetId: 'fixture' }, 5000);
  assert.equal(
    handleApiBillingReply({ type: 'api-billing-result', requestId: sent[0]!.requestId + 100, result: { ok: true } }),
    true,
  );
  assert.equal(
    handleApiBillingReply({ type: 'page-test-result', requestId: 1 }),
    false,
    'other messages are left alone',
  );
  handleApiBillingReply({
    type: 'api-billing-result',
    requestId: sent[0]!.requestId,
    result: { ok: true, message: 'opened' },
  });
  assert.deepEqual(await pending, { ok: true, message: 'opened' });
  const late = await desktopApiBilling.request({ action: 'openai-billing-login', targetId: 'fixture' }, 20);
  assert.equal(late.code, 'timeout', 'no answer in time is a plain timeout, not a hang');
});
