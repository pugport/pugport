import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import express from 'express';
import type { CallerKind } from '../src/server/caller-identity.ts';
import { RemoteServerMonitor, remoteServerRoutes } from '../src/server/remote-servers.ts';
import type { RemoteServersView } from '../src/shared/remote-servers.ts';
import { removeTreeOptions } from './helpers/temp-dir.ts';

// Synthetic servers and fake SSH only; nothing here reaches a real machine.
type Harness = {
  file: string;
  directory: string;
  monitor: RemoteServerMonitor;
  request: (method: string, path: string, body?: unknown) => Promise<{ status: number; body: any }>;
  disk: () => any;
  write: (value: unknown) => void;
};

async function withServer(options: { caller?: CallerKind; owner?: boolean }, run: (harness: Harness) => Promise<void>) {
  const directory = mkdtempSync(join(tmpdir(), 'pugport-remote-entries-'));
  // A folder that does not exist yet: the first write makes it.
  const file = join(directory, 'data', 'remote-servers.json');
  const monitor = new RemoteServerMonitor(file, async () => {
    throw new Error('no ssh in tests');
  });
  const app = express();
  app.use(express.json());
  app.use((_req, res, next) => {
    res.locals.owner = options.owner ?? true;
    next();
  });
  remoteServerRoutes(app, monitor, async () => options.caller ?? 'other', {
    get: () => undefined,
    save: () => {},
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise<void>((resolve) => server.once('listening', () => resolve()));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const harness: Harness = {
    file,
    directory,
    monitor,
    async request(method, path, body) {
      const response = await fetch(base + path, {
        method,
        headers: body === undefined ? {} : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await response.text();
      return { status: response.status, body: text ? JSON.parse(text) : undefined };
    },
    disk: () => JSON.parse(readFileSync(file, 'utf8')),
    write: (value) => {
      rmSync(join(directory, 'data'), removeTreeOptions);
      mkdirSync(join(directory, 'data'), { recursive: true });
      writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value, null, 2));
    },
  };
  try {
    await run(harness);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    rmSync(directory, removeTreeOptions);
  }
}

const leftovers = (harness: Harness) => readdirSync(join(harness.directory, 'data')).filter((n) => n.endsWith('.tmp'));
const names = (view: RemoteServersView) => view.servers.map((server) => server.name);

test('POST creates the file and the entry, and answers with the refreshed list', async () => {
  await withServer({}, async (harness) => {
    const created = await harness.request('POST', '/api/remote-servers/entries', {
      name: '  test-arm  ',
      ssh: 'test-arm',
      provider: 'Example Cloud',
      expiresOn: '2026-11-09',
      note: '',
    });
    assert.equal(created.status, 201);
    assert.deepEqual(names(created.body), ['test-arm']);
    assert.equal(created.body.error, undefined);
    assert.deepEqual(harness.disk(), {
      servers: [{ name: 'test-arm', ssh: 'test-arm', provider: 'Example Cloud', expiresOn: '2026-11-09' }],
    });
    assert.deepEqual(leftovers(harness), []);

    const again = await harness.request('POST', '/api/remote-servers/entries', { name: 'test-arm' });
    assert.equal(again.status, 409);
    assert.equal(again.body.error, '列表中已有同名服务器。');
    // Names are matched exactly: another case is another server.
    assert.equal((await harness.request('POST', '/api/remote-servers/entries', { name: 'TEST-ARM' })).status, 201);

    for (const body of [
      { name: 'bad-ssh', ssh: '-oProxyCommand=touch /tmp/x' },
      { name: 'bad-date', expiresOn: '2026-02-30' },
      { name: 'misspelt', expiresAt: '2026-11-09' },
      { name: 'exec-cmd', statusCommand: 'id' },
      { name: 'exec-lines', statusLines: 2 },
      { name: 'exec-svc', services: ['nginx'] },
      { name: 'exec-gcp', gcp: { project: 'p', zone: 'z', instance: 'i' } },
      { name: '.' },
      { name: '..' },
      { name: '' },
      {},
      [],
    ]) {
      const refused = await harness.request('POST', '/api/remote-servers/entries', body);
      assert.equal(refused.status, 400, JSON.stringify(body));
    }
    assert.deepEqual(names(harness.disk()), ['test-arm', 'TEST-ARM']);
  });
});

test('POST stops at 50 servers', async () => {
  await withServer({}, async (harness) => {
    harness.write({ servers: Array.from({ length: 50 }, (_, index) => ({ name: `box-${index}` })) });
    const refused = await harness.request('POST', '/api/remote-servers/entries', { name: 'one-more' });
    assert.equal(refused.status, 400);
    assert.equal(harness.disk().servers.length, 50);
  });
});

test('PATCH edits, renames and clears fields, keeping unknown keys and untouched fields on disk', async () => {
  await withServer({}, async (harness) => {
    const gcp = { project: 'example-project', zone: 'us-central1-a', instance: 'test-vm' };
    harness.write({
      version: 7,
      futureSettings: { colour: 'blue' },
      servers: [
        {
          name: 'test-vm',
          ssh: 'test-vm',
          note: 'old note',
          credit: '$300',
          expiresOn: '2026-11-09',
          gcp,
          services: ['nginx'],
          statusCommand: 'uptime',
          addedByNewerVersion: { keep: true },
        },
        { name: 'other', provider: 'Example Cloud', alsoUnknown: 1 },
        'not even an object',
      ],
    });
    const edited = await harness.request('PATCH', '/api/remote-servers/entries/test-vm', {
      name: 'renamed-vm',
      note: null,
      credit: '   ',
      expiresOn: '',
      provider: ' Example Cloud ',
    });
    assert.equal(edited.status, 200, JSON.stringify(edited.body));
    assert.deepEqual(harness.disk(), {
      version: 7,
      futureSettings: { colour: 'blue' },
      servers: [
        {
          name: 'renamed-vm',
          ssh: 'test-vm',
          gcp,
          services: ['nginx'],
          statusCommand: 'uptime',
          addedByNewerVersion: { keep: true },
          provider: 'Example Cloud',
        },
        { name: 'other', provider: 'Example Cloud', alsoUnknown: 1 },
        'not even an object',
      ],
    });

    const collision = await harness.request('PATCH', '/api/remote-servers/entries/renamed-vm', { name: 'other' });
    assert.equal(collision.status, 409);
    assert.equal(harness.disk().servers[0].name, 'renamed-vm');
    // Its own name again is not a collision.
    assert.equal(
      (await harness.request('PATCH', '/api/remote-servers/entries/renamed-vm', { name: 'renamed-vm' })).status,
      200,
    );

    const missing = await harness.request('PATCH', '/api/remote-servers/entries/test-vm', { note: 'x' });
    assert.equal(missing.status, 404);
    assert.equal(missing.body.error, '找不到这台服务器。');

    for (const body of [
      { ssh: '-oProxyCommand=evil' },
      { expiresOn: '2026-02-30' },
      { expiresAt: '2026-11-09' },
      { name: null },
      { name: '' },
      { name: '.' },
      { name: '..' },
      { statusCommand: 'whoami' },
      { statusLines: 3 },
      { services: ['ssh'] },
      { gcp: { project: 'p', zone: 'z', instance: 'i' } },
    ]) {
      const refused = await harness.request('PATCH', '/api/remote-servers/entries/renamed-vm', body);
      assert.equal(refused.status, 400, JSON.stringify(body));
    }
    assert.equal(harness.disk().servers[0].ssh, 'test-vm');
    assert.deepEqual(leftovers(harness), []);
  });
});

test('a broken or missing file is refused and never overwritten', async () => {
  await withServer({}, async (harness) => {
    assert.equal((await harness.request('PATCH', '/api/remote-servers/entries/x', { note: 'y' })).status, 404);
    assert.equal((await harness.request('DELETE', '/api/remote-servers/entries/x')).status, 404);
    for (const broken of ['{"servers": [', '[]', '{"servers": {}}', '{}', 'null']) {
      harness.write(broken);
      for (const [method, path, body] of [
        ['POST', '/api/remote-servers/entries', { name: 'new' }],
        ['PATCH', '/api/remote-servers/entries/x', { note: 'y' }],
        ['DELETE', '/api/remote-servers/entries/x', undefined],
      ] as const) {
        const refused = await harness.request(method, path, body);
        assert.equal(refused.status, 422, `${method} ${broken}`);
        assert.equal(refused.body.error, '远程服务器列表格式无效。');
        assert.equal(readFileSync(harness.file, 'utf8'), broken);
      }
    }
    // A byte-order mark is fine.
    harness.write('﻿{"servers":[{"name":"x"}]}');
    assert.equal((await harness.request('PATCH', '/api/remote-servers/entries/x', { note: 'y' })).status, 200);
    assert.deepEqual(harness.disk(), { servers: [{ name: 'x', note: 'y' }] });
  });
});

test('DELETE removes one entry, keeps the rest, and takes encoded names', async () => {
  await withServer({}, async (harness) => {
    harness.write({
      meta: 'kept',
      servers: [{ name: 'a box / with slash' }, { name: 'keep me', extra: true }, { name: '中文 机器' }],
    });
    const removed = await harness.request(
      'DELETE',
      `/api/remote-servers/entries/${encodeURIComponent('a box / with slash')}`,
    );
    assert.equal(removed.status, 200);
    // The list keeps a field this version does not know, so the refreshed view says the file needs a look.
    assert.equal(removed.body.error, '远程服务器列表格式无效。');
    assert.deepEqual(harness.disk(), {
      meta: 'kept',
      servers: [{ name: 'keep me', extra: true }, { name: '中文 机器' }],
    });
    assert.equal(
      (await harness.request('DELETE', `/api/remote-servers/entries/${encodeURIComponent('中文 机器')}`)).status,
      200,
    );
    assert.equal((await harness.request('DELETE', '/api/remote-servers/entries/nobody')).status, 404);
    assert.deepEqual(harness.disk(), { meta: 'kept', servers: [{ name: 'keep me', extra: true }] });
    assert.deepEqual(leftovers(harness), []);
  });
});

test('only the desktop window may change the list', async () => {
  for (const options of [{ caller: 'executor' as const }, { caller: 'unknown' as const }, { owner: false }]) {
    await withServer(options, async (harness) => {
      const original = JSON.stringify({ servers: [{ name: 'x' }] });
      harness.write(original);
      for (const [method, path, body] of [
        ['POST', '/api/remote-servers/entries', { name: 'new' }],
        ['PATCH', '/api/remote-servers/entries/x', { note: 'y' }],
        ['DELETE', '/api/remote-servers/entries/x', undefined],
      ] as const) {
        const refused = await harness.request(method, path, body);
        assert.equal(refused.status, options.caller === 'unknown' ? 503 : 403, `${method} ${JSON.stringify(options)}`);
        assert.equal(readFileSync(harness.file, 'utf8'), original);
      }
      // Reading stays open.
      assert.equal((await harness.request('GET', '/api/remote-servers')).status, 200);
    });
  }
});

test('entries named like other routes do not collide with them', async () => {
  await withServer({}, async (harness) => {
    for (const name of ['gcloud', 'instabox', 'enrollments', 'disconnect'])
      assert.equal((await harness.request('POST', '/api/remote-servers/entries', { name })).status, 201);
    for (const name of ['gcloud', 'instabox', 'enrollments', 'disconnect'])
      assert.equal(
        (await harness.request('PATCH', `/api/remote-servers/entries/${name}`, { note: `n-${name}` })).status,
        200,
      );
    const list = await harness.request('GET', '/api/remote-servers');
    assert.equal(list.status, 200);
    assert.deepEqual(names(list.body), ['gcloud', 'instabox', 'enrollments', 'disconnect']);
    const gcloud = await harness.request('GET', '/api/remote-servers/gcloud');
    assert.equal(gcloud.status, 200);
    assert.equal(gcloud.body.needed, false);
    // No instabox here: the action route still answers as itself.
    const action = await harness.request('POST', '/api/remote-servers/instabox/action', {});
    assert.equal(action.status, 404);
    assert.equal(action.body.error, '找不到 instabox 机器');
    assert.equal((await harness.request('DELETE', '/api/remote-servers/entries/gcloud')).status, 200);
    assert.deepEqual(names(harness.disk()), ['instabox', 'enrollments', 'disconnect']);
  });
});

test('parallel changes are applied one after another, none lost, no temp files left', async () => {
  await withServer({}, async (harness) => {
    harness.write({ top: 1, servers: [{ name: 'shared', unknown: 'x' }] });
    const results = await Promise.all([
      ...Array.from({ length: 12 }, (_, index) =>
        harness.request('POST', '/api/remote-servers/entries', { name: `box-${index}` }),
      ),
      harness.request('PATCH', '/api/remote-servers/entries/shared', { note: 'one' }),
      harness.request('PATCH', '/api/remote-servers/entries/shared', { credit: '$5' }),
      // Direct calls share the same lock as the routes.
      harness.monitor.updateEntry('shared', { region: 'region-a' }).then(() => ({ status: 200 })),
    ]);
    assert.deepEqual(
      results.map((result) => result.status),
      [...Array(12).fill(201), 200, 200, 200],
    );
    const disk = harness.disk();
    assert.equal(disk.top, 1);
    assert.deepEqual(disk.servers[0], { name: 'shared', unknown: 'x', note: 'one', credit: '$5', region: 'region-a' });
    assert.deepEqual(
      disk.servers
        .slice(1)
        .map((server: { name: string }) => server.name)
        .sort(),
      Array.from({ length: 12 }, (_, index) => `box-${index}`).sort(),
    );
    assert.deepEqual(leftovers(harness), []);
  });
});

test('a removed or re-pointed entry drops its last readings', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'pugport-remote-entries-'));
  const file = join(directory, 'remote-servers.json');
  try {
    let calls = 0;
    const monitor = new RemoteServerMonitor(file, async () => {
      calls += 1;
      return 'cores 2\n';
    });
    writeFileSync(file, JSON.stringify({ servers: [{ name: 'a', ssh: 'box-a' }] }));
    assert.equal((await monitor.view(true)).servers[0]?.live?.cores, 2);
    // A note changes nothing about what is read.
    await monitor.updateEntry('a', { note: 'hello' });
    assert.equal((await monitor.view(false)).servers[0]?.live?.cores, 2);
    await monitor.deleteEntry('a');
    await monitor.addEntry({ name: 'a', ssh: 'box-a' });
    assert.equal((await monitor.view(false)).servers[0]?.live, undefined);
    assert.equal(calls, 1);
  } finally {
    rmSync(directory, removeTreeOptions);
  }
});

test('ambiguous duplicate names refuse PATCH and DELETE with 409 without overwriting', async () => {
  await withServer({}, async (harness) => {
    const initial = {
      servers: [
        { name: 'dup', note: 'first' },
        { name: ' dup ', note: 'second' },
      ],
    };
    harness.write(initial);
    const patched = await harness.request('PATCH', '/api/remote-servers/entries/dup', { note: 'edited' });
    assert.equal(patched.status, 409);
    const removed = await harness.request('DELETE', '/api/remote-servers/entries/dup');
    assert.equal(removed.status, 409);
    assert.deepEqual(harness.disk(), initial);
  });
});

test('an in-flight SSH probe cannot repopulate live readings after deleteEntry', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'pugport-remote-entries-'));
  const file = join(directory, 'remote-servers.json');
  try {
    let finishProbe!: (output: string) => void;
    const monitor = new RemoteServerMonitor(
      file,
      () =>
        new Promise<string>((resolve) => {
          finishProbe = resolve;
        }),
    );
    writeFileSync(file, JSON.stringify({ servers: [{ name: 'a', ssh: 'box-a' }] }));
    const inFlight = monitor.view(true);
    await new Promise((resolve) => setTimeout(resolve, 10));
    await monitor.deleteEntry('a');
    await monitor.addEntry({ name: 'a', ssh: 'box-a' });
    finishProbe('cores 8\n');
    await inFlight;
    assert.equal((await monitor.view(false)).servers[0]?.live, undefined);
  } finally {
    rmSync(directory, removeTreeOptions);
  }
});

test('unexpected filesystem write errors return 500 JSON instead of throwing 400', async () => {
  await withServer({}, async (harness) => {
    // Putting a directory where the JSON file lives makes reading/replacing fail unexpectedly.
    mkdirSync(harness.file, { recursive: true });
    const result = await harness.request('POST', '/api/remote-servers/entries', { name: 'box-1' });
    assert.equal(result.status, 500);
    assert.equal(typeof result.body?.error, 'string');
  });
});
