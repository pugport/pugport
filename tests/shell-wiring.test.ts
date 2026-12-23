import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { codexAdapter } from '../src/server/adapters/codex.ts';
import { PersonalMemoryService } from '../src/server/personal-memory.ts';
import { nodeSlackHost } from '../src/server/node/slack-host.ts';
import { slackHostRequestSchema } from '../src/server/node/peer-protocol.ts';
import type { SlackConfigStore } from '../src/server/slack-config.ts';
import type { ExecuteContext } from '../src/shared/types.ts';
import { normalPrompt } from './helpers/normal-prompt.ts';
import { fixture, input, result, settled } from './helpers/session-workspace.ts';
import { removeTreeOptions } from './helpers/temp-dir.ts';

const tempDir = (t: Parameters<typeof fixture>[0], prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, removeTreeOptions));
  return dir;
};

for (const mode of ['chat', 'build'] as const)
  test(`wired but empty personal memory keeps the Normal ${mode} prompt byte-identical`, async (t) => {
    const expected = readFileSync(new URL(`./fixtures/work-modes-normal-${mode}.txt`, import.meta.url), 'utf8');
    const dataDir = tempDir(t, 'pugport-shell-memory-');
    const prompt = await normalPrompt(t, mode, (f) => {
      f.workspace.personalMemory = new PersonalMemoryService(dataDir);
    });
    assert.equal(prompt, expected);
  });

test('curated memory reaches ordinary chats, never incognito ones, which also lose personal instructions', async (t) => {
  const f = fixture(t, false);
  f.controller.targets = f.controller.targets.slice(0, 1);
  f.controller.snapshots = f.controller.snapshots.slice(0, 1);
  f.controller.settings.globalInstructions = 'SYNTHETIC_OWNER_INSTRUCTION';
  const memory = new PersonalMemoryService(tempDir(t, 'pugport-shell-memory-'));
  const added = memory.applyToolMutation(
    { incognito: false, permissionOriginSource: 'user' },
    { action: 'add', target: 'memory', content: 'SYNTHETIC_CURATED_FACT', source: 'user' },
  );
  assert.equal(added.ok, true);
  f.workspace.personalMemory = memory;
  const prompts: string[] = [];
  t.mock.method(codexAdapter, 'execute', async (ctx: ExecuteContext) => {
    prompts.push(ctx.input.prompt);
    return result('completed', 'Synthetic reply.');
  });
  const project = await f.workspace.createProject(f.directory);
  for (const incognito of [false, true]) {
    const conversation = f.workspace.createConversation(project.id, '新对话', incognito);
    const sent = await f.workspace.send(conversation.id, { ...input, mode: 'chat', runtimeId: 'mock' });
    assert.equal((await settled(f.workspace, sent.workflow.id)).status, 'completed');
  }
  assert.match(prompts[0]!, /SYNTHETIC_OWNER_INSTRUCTION/);
  assert.match(prompts[0]!, /SYNTHETIC_CURATED_FACT/);
  assert.doesNotMatch(prompts[1]!, /SYNTHETIC_OWNER_INSTRUCTION|SYNTHETIC_CURATED_FACT|个人指令|精选记忆/);
});

test('a handover from a desktop that still has Slack Bots is accepted; its bindings are ignored and not stored', async (t) => {
  const flagFile = join(tempDir(t, 'pugport-shell-slack-'), 'slack-host.json');
  const gateway = { saveTokens: async () => {}, setStandby: async () => {}, setEnabled: async () => {} };
  const store = { update: async (change: (config: Record<string, unknown>) => void) => change({}) };
  const host = nodeSlackHost({
    store: store as unknown as SlackConfigStore,
    gateway: gateway as unknown as Parameters<typeof nodeSlackHost>[0]['gateway'],
    flagFile,
    desktopName: 'Desktop',
  });
  // A flag file written before Bots were removed still says who hosts Slack.
  writeFileSync(flagFile, JSON.stringify({ host: true, bots: [{ botId: 'bot-default', enabled: false }] }));
  assert.equal(host.hostsSlack(), true);
  const request = slackHostRequestSchema.parse({
    host: true,
    appToken: 'xapp-1-A0SYNTH-0000000000-syntheticappsecretAAAA',
    botToken: ['xoxb', '0000000000', '0000000000', 'syntheticbotsecretBBBB'].join('-'),
    users: [],
    bots: [{ botId: 'bot-channel', channel: 'C0SYNTH', enabled: true, presetId: 'investigation' }],
  });
  assert.deepEqual(await host.host(request), { slackHost: true });
  assert.equal(readFileSync(flagFile, 'utf8'), '{"host":true}\n');
  await host.host({ host: false });
  assert.equal(readFileSync(flagFile, 'utf8'), '{"host":false}\n');
});
