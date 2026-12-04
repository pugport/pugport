import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { Store } from '../src/server/store.ts';
import { runExport, runExportRoutes } from '../src/server/run-export.ts';
import type { RunRecord } from '../src/shared/types.ts';
import { listenForFetch } from './helpers/fetch-port.ts';

const stamp = '2026-11-30T10:00:00.000Z';
// Every planted value contains SYNTH-SECRET, so one pattern proves none of them reached the file.
const leaked = /SYNTH-SECRET/;
const run: RunRecord = {
  id: 'run-export-fixture',
  prompt: 'Call the fixture API with sk-SYNTH-SECRET-prompt and report the status.',
  userInput: 'Use password=SYNTH-SECRET-user to sign in to the fixture.',
  projectPath: '/synthetic/project',
  kind: 'routine',
  status: 'failed',
  route: { runtimeId: 'fixture', model: 'fixture-model', kind: 'routine', reasons: [], warnings: [] },
  startedAt: stamp,
  endedAt: stamp,
  context: { tokens: 4321, window: 200000, at: stamp },
  output: 'Sent header Authorization: Bearer SYNTH-SECRET-output and got 401.',
  reasoning: 'Private chain of thought SYNTH-SECRET-reasoning',
  error: 'request failed: api_key=SYNTH-SECRET-error',
  steeringInputs: ['the token: SYNTH-SECRET-steer'],
  verification: { command: 'npm test', status: 'failed', exitCode: 1, output: 'GITHUB_TOKEN=SYNTH-SECRET-verify' },
  events: [
    {
      seq: 3,
      at: stamp,
      type: 'tool',
      data: {
        tool: 'bash',
        toolCallId: 'live-call',
        input: {
          command: 'curl -H "Authorization: Bearer SYNTH-SECRET-argument" https://example.test',
          env: { DB_PASSWORD: 'plain-SYNTH-SECRET-env', OPENAI_API_KEY: 'sk-SYNTH-SECRET-env' },
        },
        output: 'token=SYNTH-SECRET-result',
      },
    },
    { seq: 4, at: stamp, type: 'text', text: 'sk-SYNTH-SECRET-fragment' },
    { seq: 5, at: stamp, type: 'reasoning', text: 'SYNTH-SECRET-reasoning-event' },
  ],
};
const archived = [
  {
    seq: 1,
    at: stamp,
    type: 'approval' as const,
    text: 'Allow curl with password=SYNTH-SECRET-approval?',
    data: { source: 'pugport', tool: 'Bash', command: 'export API_TOKEN=SYNTH-SECRET-audit' },
  },
  {
    seq: 2,
    at: stamp,
    type: 'tool' as const,
    data: {
      tool: 'audit_only_tool',
      toolCallId: 'audit-call',
      arguments: { authorization: 'Basic SYNTH-SECRET-basic' },
    },
  },
  {
    seq: 6,
    at: stamp,
    type: 'usage' as const,
    data: { inputTokens: 1200, outputTokens: 34, totalTokens: 1234, sessionId: 'synthetic-session' },
  },
];

async function fixture(t: TestContext) {
  const dataDir = await mkdtemp(join(tmpdir(), 'pugport-run-export-'));
  const store = new Store(dataDir);
  store.saveRun(run);
  for (const event of archived) store.appendRunAuditEvent(run.id, event);
  const app = express();
  runExportRoutes(app, dataDir, (id) => store.run(id));
  const server = await listenForFetch(app);
  t.after(async () => {
    await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    store.close();
    await rm(dataDir, { recursive: true, force: true });
  });
  const { port } = server.address() as { port: number };
  const post = (id: string) =>
    fetch(`http://127.0.0.1:${port}/api/runs/${encodeURIComponent(id)}/export`, { method: 'POST' });
  return { dataDir, store, post };
}

test('the export route writes a redacted file with the archived audit events', async (t) => {
  const f = await fixture(t);
  assert.match(JSON.stringify(f.store.run(run.id)), leaked, 'the stored run keeps the raw text');
  const response = await f.post(run.id);
  assert.equal(response.status, 200);
  const { path } = (await response.json()) as { path: string };
  assert.equal(path, join(f.dataDir, 'exports', `${run.id}.json`));
  const content = await readFile(path, 'utf8');
  assert.doesNotMatch(content, leaked);
  const data = JSON.parse(content);
  assert.equal(data.schemaVersion, 1);
  assert.equal(data.redacted, true);
  assert.ok(Number.isFinite(Date.parse(data.exportedAt)));
  assert.equal(data.run.id, run.id);
  assert.equal(data.run.reasoning, undefined);
  assert.match(data.run.prompt, /^Call the fixture API with \[redacted\] and report the status\.$/);
  assert.deepEqual(data.run.context, { tokens: 4321, window: 200000, at: stamp });
  assert.deepEqual(
    data.run.events.map((event: { sequence: number; type: string }) => [event.sequence, event.type]),
    [
      [1, 'approval'],
      [2, 'tool'],
      [3, 'tool'],
      [4, 'text'],
      [6, 'usage'],
    ],
  );
  assert.equal(data.run.events[1].data.tool, 'audit_only_tool');
  assert.equal(data.run.events[2].data.input.env.DB_PASSWORD, '[redacted]');
  assert.equal(data.run.events[3].textCharacters, run.events[1]!.text!.length);
  assert.equal(data.run.events[4].data.inputTokens, 1200);
  assert.equal(data.run.events[4].data.totalTokens, 1234);
});

test('an unknown run is not exported', async (t) => {
  const f = await fixture(t);
  const response = await f.post('missing-run');
  assert.equal(response.status, 404);
  assert.equal(existsSync(join(f.dataDir, 'exports')), false);
});

test('the export redacts a live run record without an archive', () => {
  const content = JSON.stringify(runExport(run, stamp));
  assert.doesNotMatch(content, leaked);
  assert.match(content, /"redacted":true/);
});
