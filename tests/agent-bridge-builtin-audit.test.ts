import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { extensions } from '../src/server/extensions.ts';
import { readBridge } from './helpers/read-bridge.ts';
import { removeTreeOptions } from './helpers/temp-dir.ts';

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'pugport-builtin-audit-'));
  t.after(async () => {
    assert.ok(resolve(dir).startsWith(resolve(tmpdir()) + sep));
    await rm(dir, removeTreeOptions);
  });
  return readBridge(t, dir);
}
const handlerOf = (events: any[], tool: string) =>
  events.find((event) => event.data?.kind === 'pugportToolCall' && event.data.tool === tool)?.data.handler;
const prohibited = '本轮禁止执行命令；命令工具和未核验的外部工具已关闭，文件读取仍可用。';

test('conversation work, remote and branch tools are audited as builtin', async (t) => {
  const f = await fixture(t);
  for (const name of ['list_conversation_work', 'list_remote_queries', 'run_remote_job', 'commit_branch']) {
    await f.call(name, {});
    assert.equal(handlerOf(f.events, name), 'builtin', name);
  }
});

test('command prohibition still refuses conversation work and remote tools with the unknown-tool message', async (t) => {
  const f = await fixture(t);
  Object.assign(f.caller, { prohibitCommands: true });
  const unknown = await f.call('unknown_synthetic', {});
  assert.equal(unknown.content[0].text, prohibited);
  for (const name of ['list_conversation_work', 'schedule_work', 'list_remote_queries', 'run_remote_query']) {
    const result = await f.call(name, { name: 'synthetic' });
    assert.equal(result.isError, true, name);
    assert.equal(result.content[0].text, prohibited, name);
    assert.equal(handlerOf(f.events, name), 'builtin', name);
  }
});

test('an installed extension tool is still dispatched to the extension', async (t) => {
  const f = await fixture(t);
  const name = 'mcp_synthetic__read';
  t.mock.method(extensions, 'bridgeTools', () => [
    { name, description: 'Synthetic read', inputSchema: { type: 'object' }, annotations: { readOnlyHint: true } },
  ]);
  const calls: string[] = [];
  t.mock.method(extensions, 'call', async (tool: string) => {
    calls.push(tool);
    return { content: [{ type: 'text' as const, text: 'Synthetic extension result' }], isError: false };
  });
  const result = await f.call(name, {});
  assert.equal(result.isError, undefined);
  assert.equal(result.content[0].text, 'Synthetic extension result');
  assert.deepEqual(calls, [name]);
  assert.equal(handlerOf(f.events, name), 'extension');
});
