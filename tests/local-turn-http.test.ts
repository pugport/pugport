import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fork } from '../src/server/platform/test-process.ts';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { apiPreset } from '../src/shared/api-providers.ts';
import { apiTarget } from '../src/server/api-providers.ts';
import { Store } from '../src/server/store.ts';
import type { AppState, ConversationMessage, RuntimeTarget } from '../src/shared/types.ts';

/*
 * Through the real message route: a message on a local model card that names an outside agent or a device in its
 * text is refused before either can take it, and nothing is handed over.
 */
test(
  'a local pick that names an outside agent or a device in its text is refused before either takes it',
  { timeout: 180_000 },
  async (t) => {
    const sourceRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
    const directory = realpathSync.native(mkdtempSync(join(tmpdir(), 'local-turn-http-'))),
      dataDir = join(directory, '.data'),
      secrets = join(directory, 'synthetic-secrets');
    const ollama = (id: string, apiBaseUrl?: string): RuntimeTarget => ({
      ...apiTarget(directory, dataDir, apiPreset('ollama')!, id, 'Ollama'),
      ...(apiBaseUrl ? { apiBaseUrl } : {}),
      enabled: true,
    });
    const store = new Store(dataDir);
    store.setConfig('targets', [
      ollama('api-ollama'),
      ollama('api-ollama-name', 'http://localhost:11434/v1'),
      ollama('api-ollama-v6', 'http://[::1]:11434/v1'),
      // A card synced from another computer, pointing at that computer.
      ollama('api-ollama-lan', 'http://192.168.1.20:11434/v1'),
    ]);
    store.close();
    mkdirSync(secrets, { recursive: true });
    // Grok Bot set up through a routine, so a plain-words request selects it (nothing is sent in this test).
    writeFileSync(
      join(dataDir, 'external-agents.json'),
      JSON.stringify({ version: 1, agents: { 'grok-bot': { enabled: true, added: true } } }),
    );
    writeFileSync(
      join(secrets, 'grok-routine.json'),
      JSON.stringify({
        url: 'https://api2.cursor.sh/automations/webhook/synthetic-hook',
        key: 'synthetic-routine-key',
      }),
    );
    writeFileSync(
      join(secrets, 'devices.json'),
      JSON.stringify({
        version: 1,
        devices: [
          {
            id: '00000000-0000-4000-8000-000000000001',
            name: 'Studio-Box',
            address: '100.100.1.1',
            token: Buffer.alloc(32, 7).toString('base64url'),
            peerId: '00000000-0000-4000-8000-000000000002',
            pairedAt: '2026-11-01T00:00:00Z',
          },
        ],
      }),
    );
    const launcher = join(directory, 'server-fixture.mjs');
    writeFileSync(
      launcher,
      `
import { Controller } from ${JSON.stringify(pathToFileURL(join(sourceRoot, 'src/server/controller.ts')).href)};
Controller.prototype.machineReading = () => ({ totalBytes: 32 * 1024 ** 3, cpus: 8, cpuPercent: 20, availableMemoryBytes: 16 * 1024 ** 3, sampledAt: Date.now() });
await import(${JSON.stringify(pathToFileURL(join(sourceRoot, 'src/server/main.ts')).href)});
`,
    );
    const child = fork(launcher, [], {
      cwd: sourceRoot,
      execArgv: ['--import', 'tsx'],
      windowsHide: true,
      env: {
        ...process.env,
        COMBORUNNER_ROOT: sourceRoot,
        COMBORUNNER_DATA_DIR: dataDir,
        COMBORUNNER_SECRETS_DIR: secrets,
        COMBORUNNER_MEMORY_DIR: join(directory, 'private-memory'),
        COMBORUNNER_PORT: '0',
        USERPROFILE: directory,
        HOME: directory,
        JEV_API_KEY: '',
        TYPESAFE_API_KEY: '',
      },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    let output = '';
    child.stdout?.on('data', (chunk) => (output += chunk));
    child.stderr?.on('data', (chunk) => (output += chunk));
    const exited = new Promise<number | null>((done) => child.once('exit', done));
    t.after(async () => {
      if (child.exitCode === null && child.connected) child.send('shutdown');
      const timer = setTimeout(() => child.kill(), 5000);
      await exited;
      clearTimeout(timer);
      const absolute = resolve(directory);
      assert.ok(
        absolute.startsWith(realpathSync.native(tmpdir()) + sep) && basename(absolute).startsWith('local-turn-http-'),
      );
      rmSync(absolute, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });
    let token = '';
    let owner = '';
    const port = await new Promise<number>((done, reject) => {
      child.once('error', reject);
      child.once('exit', (code) => reject(new Error(`Server exited ${code}: ${output}`)));
      child.on('message', (message: { type?: string; token?: string; owner?: string; port?: number }) => {
        if (message.type === 'session') {
          token = message.token ?? '';
          owner = message.owner ?? '';
        }
        if (message.type === 'ready' && message.port) done(message.port);
      });
    });
    const call = async (path: string, body?: unknown) => {
      const response = await fetch(`http://127.0.0.1:${port}${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { 'Content-Type': 'application/json', 'x-agent-token': token, 'x-pugport-owner': owner },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(15_000),
      });
      return { status: response.status, body: (await response.json()) as any };
    };
    const conversation = (await call('/api/conversations', { title: 'Local turn' })).body as { id: string };
    const send = (content: string, runtimeId = 'api-ollama') =>
      call(`/api/conversations/${conversation.id}/messages`, {
        content,
        mode: 'chat',
        runtimeId,
      });
    for (const [content, named] of [
      ['@@Muse 帮我总结这份合同。', 'Muse'],
      ['@@Grok Bot 帮我总结这份合同。', 'Grok Bot'],
      ['@@Studio-Box 跑一下测试。', 'Studio-Box'],
      ['让 Grok Bot 总结这份合同。', 'Grok Bot'],
    ] as const) {
      const refused = await send(content);
      assert.equal(refused.status, 400, `${content}: ${JSON.stringify(refused.body)}`);
      assert.match(JSON.stringify(refused.body), new RegExp(`这一轮只用本机模型：消息里叫了“${named}”`), content);
    }
    // An address on this computer, by name or IPv6, is local; one elsewhere is not.
    for (const card of ['api-ollama-name', 'api-ollama-v6']) {
      const refused = await send('/搜索 最新的合同模板', card);
      assert.equal(refused.status, 400, card);
      assert.match(JSON.stringify(refused.body), /这一轮只用本机模型，不能联网搜索/, card);
    }
    const lan = await send('/搜索 最新的合同模板', 'api-ollama-lan');
    assert.doesNotMatch(JSON.stringify(lan.body), /这一轮只用本机模型/, 'a card at another address is online');
    const state = (await call('/api/state')).body as AppState;
    const messages = (state.conversationMessages ?? []).filter(
      (message: ConversationMessage) => message.conversationId === conversation.id,
    );
    assert.deepEqual(
      messages.filter((message) => message.content !== '/搜索 最新的合同模板'),
      [],
      'nothing was saved, handed over or queued',
    );
    assert.equal((state.workflows ?? []).filter((flow) => flow.conversationId === conversation.id).length, 0);
    // With 本机搜索 on, a search asked of the local pick goes to the local model as its own turn: PugPort's cloud
    // search (which has no key here and would refuse) is never called. Held until tomorrow, so nothing starts.
    const patch = async (body: unknown) =>
      (
        await fetch(`http://127.0.0.1:${port}/api/settings`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', 'x-agent-token': token, 'x-pugport-owner': owner },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(15_000),
        })
      ).status;
    assert.equal(await patch({ localWebSearch: true }), 200);
    if (process.platform !== 'darwin') {
      // 本机搜索 is macOS only: elsewhere the switch changes nothing and the search stays refused.
      const refusedHere = await send('/搜索 合同模板 2026');
      assert.equal(refusedHere.status, 400);
      assert.match(JSON.stringify(refusedHere.body), /这一轮只用本机模型，不能联网搜索/);
    } else {
      const held = { notBefore: new Date(Date.now() + 86_400_000).toISOString() };
      const searched = await call(`/api/conversations/${conversation.id}/messages`, {
        content: '/搜索 合同模板 2026',
        mode: 'chat',
        runtimeId: 'api-ollama',
        schedule: held,
      });
      assert.equal(searched.status, 201, JSON.stringify(searched.body));
      const after = (await call('/api/state')).body as AppState;
      const sent = (after.conversationMessages ?? []).find(
        (message: ConversationMessage) =>
          message.conversationId === conversation.id && message.content === '/搜索 合同模板 2026',
      );
      assert.ok(sent?.workflowId && !sent.webSearch, JSON.stringify(sent));
      const flow = (after.workflows ?? []).find((item) => item.id === sent.workflowId);
      assert.equal(flow?.localTurn, 'api-ollama', 'kept on the local card');
    }
    // Local turns kept away from online tools never search, even with the switch on.
    assert.equal(await patch({ localTurnOfflineTools: true }), 200);
    const offline = await send('/搜索 合同模板 2027');
    assert.equal(offline.status, 400);
    assert.match(JSON.stringify(offline.body), /这一轮只用本机模型，不能联网搜索/);
  },
);
