import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test, type TestContext } from 'node:test';
import { AgentBridge } from '../src/server/agent-bridge.ts';
import { extensions } from '../src/server/extensions.ts';
import type { ConnectorService } from '../src/server/connectors.ts';
import type { Controller } from '../src/server/controller.ts';
import type { Workspace } from '../src/server/workspace.ts';

const sha = 'b'.repeat(40);

function fixture(t: TestContext, project = true) {
  const events: { type: string; data?: Record<string, unknown> }[] = [];
  const started: unknown[] = [];
  const caller = {
    run: { id: 'run', workflowId: 'wf' },
    target: { provider: 'codex' },
    delegate: false,
    recycle: false,
    child: false,
    write: false,
    network: false,
    signal: new AbortController().signal,
  };
  const controller = Object.assign(new EventEmitter(), {
    dataDir: '.',
    agentBridgeCaller: () => caller,
    returnExecution: () => async () => {},
    recordRunEvent: (_id: string, event: { type: string; data?: Record<string, unknown> }) => events.push(event),
  }) as unknown as Controller;
  const workspace = {
    store: {
      get: (kind: string, id: string) =>
        kind === 'workflow' && id === 'wf'
          ? { id, projectId: 'p', conversationId: 'c', input: {} }
          : kind === 'project' && id === 'p' && project
            ? { id, scope: 'project' }
            : kind === 'conversation' && id === 'c'
              ? { id, projectId: 'p' }
              : undefined,
    },
    takeNotices: () => [],
    restoreAutoArchivedWorkflow: () => {},
    judgeRunner: {
      start: async (input: unknown) => {
        started.push(input);
        return { judge_id: 'jg-one', status: 'running', sha, executor: 'codex', file: 'verdict.md' };
      },
      result: async () => ({ judge_id: 'jg-one', status: 'completed' }),
      cancel: async () => ({ judge_id: 'jg-one', status: 'cancelled' }),
    },
  } as unknown as Workspace;
  const bridge = new AgentBridge(workspace, controller, 'unused', {}, {
    toolsFor: async () => [],
  } as unknown as ConnectorService);
  t.after(() => bridge.close());
  return { bridge, events, started };
}

async function call(bridge: AgentBridge, name: string, args: unknown) {
  const response = await bridge.handle('Bearer synthetic', {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name, arguments: args },
  });
  return (response.body as { result: { isError?: boolean; content: { text: string }[] } }).result;
}

test('a built-in tool call that breaks its advertised schema is refused before the handler runs', async (t) => {
  t.mock.method(extensions, 'bridgeTools', () => []);
  const f = fixture(t);
  const result = await call(f.bridge, 'run_judge', { sha, claim: 'claim', wait: 5, verbose: true });
  assert.equal(result.isError, true);
  assert.equal(
    result.content[0].text,
    'Invalid arguments for run_judge: wait is not a parameter of this tool (allowed: sha, claim, wait_seconds); ' +
      'verbose is not a parameter of this tool (allowed: sha, claim, wait_seconds). ' +
      'Nothing was run; fix the arguments and call it again.',
  );
  assert.deepEqual(f.started, []);
  const recorded = f.events.filter((event) => event.data?.kind === 'pugportToolCall' || event.type === 'tool');
  assert.ok(
    JSON.stringify(f.events).includes('Invalid arguments for run_judge'),
    'the refusal is kept in the run audit like any other tool failure',
  );
  assert.ok(recorded.length || f.events.length);
});

test('mistyped arguments and unknown parameters are named together in one refusal', async (t) => {
  t.mock.method(extensions, 'bridgeTools', () => []);
  const f = fixture(t);
  const result = await call(f.bridge, 'run_judge', { sha, claim: 7, wait_seconds: '30', wait: 1 });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /claim must be string, got integer/);
  assert.match(result.content[0].text, /wait_seconds must be integer, got string/);
  assert.match(result.content[0].text, /wait is not a parameter of this tool/);
  assert.deepEqual(f.started, []);
});

test('missing fields and ranges are left to the handler, which explains the domain rule', async (t) => {
  t.mock.method(extensions, 'bridgeTools', () => []);
  const f = fixture(t);
  const result = await call(f.bridge, 'judge_result', { judge_id: 'jg-one', wait_seconds: 301 });
  assert.equal(result.isError, true);
  assert.equal(result.content[0].text, 'wait_seconds 必须是 0 至 300 的整数。');
});

test('arguments that fit the schema reach the handler unchanged', async (t) => {
  t.mock.method(extensions, 'bridgeTools', () => []);
  const f = fixture(t);
  const result = await call(f.bridge, 'run_judge', { sha, claim: 'claim' });
  assert.equal(result.isError, undefined);
  assert.deepEqual(f.started, [{ projectId: 'p', sha, claim: 'claim' }]);
});

test('the shape is checked before eligibility; a well-formed call still gets the tool own refusal', async (t) => {
  t.mock.method(extensions, 'bridgeTools', () => []);
  const f = fixture(t, false);
  const malformed = await call(f.bridge, 'run_judge', { sha, claim: 'claim', unknown: 1 });
  assert.match(malformed.content[0].text, /unknown is not a parameter of this tool/);
  const wellFormed = await call(f.bridge, 'run_judge', { sha, claim: 'claim' });
  assert.equal(wellFormed.isError, true);
  assert.match(wellFormed.content[0].text, /只有项目任务可以运行判官/);
  assert.deepEqual(f.started, []);
});
