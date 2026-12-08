import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fork } from '../src/server/platform/test-process.ts';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Store } from '../src/server/store.ts';
import type { AppState, RuntimeTarget, Workflow } from '../src/shared/types.ts';

test(
  'an executor and model picked in the composer keep the task: what they cannot run stops instead of moving on',
  { timeout: 180_000 },
  async (t) => {
    const sourceRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
    const directory = realpathSync.native(mkdtempSync(join(tmpdir(), 'composer-pin-http-'))),
      dataDir = join(directory, '.data');
    const cli = join(directory, 'mock-codex.mjs'),
      log = join(directory, 'turns.jsonl');
    // Only this protocol fixture executes. It never contacts a provider or reads user credentials.
    writeFileSync(
      cli,
      `
import { createInterface } from 'node:readline';
import { appendFileSync } from 'node:fs';
const card = process.argv[2];
const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
const notify = (method, params) => send({ method, params });
const threadId = 'fixture-thread-' + process.pid, turnId = 'fixture-turn';
createInterface({ input: process.stdin }).on('line', line => {
  const message = JSON.parse(line), p = message.params || {};
  if (message.method === 'initialize') return send({ id: message.id, result: {} });
  if (message.method === 'initialized') return;
  if (message.method === 'account/read') return send({ id: message.id, result: { account: { type: 'chatgpt' }, requiresOpenaiAuth: true } });
  if (message.method === 'model/list') return send({ id: message.id, result: { data: [{ model: 'fixture-model', displayName: 'Fixture', supportedReasoningEfforts: ['low','medium','high'], defaultReasoningEffort: 'medium' }] } });
  if (message.method === 'account/rateLimits/read') return send({ id: message.id, result: { rateLimitsByLimitId: { fixture: { primary: { usedPercent: 10, resetsAt: Math.floor(Date.now()/1000)+3600, windowDurationMins: 300 } } } } });
  if (message.method === 'thread/start' || message.method === 'thread/resume') return send({ id: message.id, result: { thread: { id: threadId } } });
  if (message.method === 'turn/start') {
    appendFileSync(${JSON.stringify(log)}, JSON.stringify({ card, model: p.model ?? null }) + '\\n');
    notify('turn/started', { threadId, turn: { id: turnId, status: 'inProgress' } });
    send({ id: message.id, result: { turn: { id: turnId, status: 'inProgress' } } });
    notify('item/completed', { threadId, turnId, item: { id: 'reply', type: 'agentMessage', text: 'Fixture reply from ' + card + '.' } });
    return notify('turn/completed', { threadId, turn: { id: turnId, status: 'completed' } });
  }
  if (message.id !== undefined) send({ id: message.id, result: {} });
});
`,
    );
    const card = (id: string): RuntimeTarget => ({
      id,
      provider: 'codex',
      label: id,
      command: process.execPath,
      args: [cli, id],
      environment: 'native',
      enabled: true,
      commandDiscovery: 'fixed',
    });
    const targets: RuntimeTarget[] = [
      card('fixture-a'),
      card('fixture-b'),
      ...(['claude', 'grok', 'pi', 'cursor', 'gemini'] as const).map<RuntimeTarget>((provider) => ({
        id: provider + '-native',
        provider,
        label: 'Disabled fixture',
        command: 'unused',
        environment: 'native',
        enabled: false,
        commandDiscovery: 'fixed',
      })),
    ];
    const store = new Store(dataDir);
    store.setConfig('targets', targets);
    store.setConfig('settings', { architectureProvider: 'codex', designProvider: 'codex', routineProvider: 'codex' });
    store.close();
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
        COMBORUNNER_SECRETS_DIR: join(directory, 'synthetic-secrets'),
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
    child.stdout?.on('data', (chunk) => {
      output += chunk;
    });
    child.stderr?.on('data', (chunk) => {
      output += chunk;
    });
    const exited = new Promise<number | null>((done) => child.once('exit', done));
    t.after(async () => {
      if (child.exitCode === null && child.connected) child.send('shutdown');
      const timer = setTimeout(() => child.kill(), 5000);
      await exited;
      clearTimeout(timer);
      const absolute = resolve(directory);
      assert.ok(
        absolute.startsWith(realpathSync.native(tmpdir()) + sep) && basename(absolute).startsWith('composer-pin-http-'),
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
    const request = async <T>(path: string, body?: unknown) => {
      const response = await fetch(`http://127.0.0.1:${port}${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { 'Content-Type': 'application/json', 'x-agent-token': token, 'x-pugport-owner': owner },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(15_000),
      });
      const value = await response.json();
      assert.equal(response.status >= 200 && response.status < 300, true, JSON.stringify(value));
      return value as T;
    };
    const settled = async (id: string) => {
      for (let i = 0; i < 1000; i++) {
        const workflow = (await request<AppState>('/api/state')).workflows?.find((item) => item.id === id);
        if (workflow && ['completed', 'failed', 'blocked', 'cancelled'].includes(workflow.status)) return workflow;
        await new Promise((done) => setTimeout(done, 30));
      }
      throw new Error(`Workflow ${id} did not settle: ${output.slice(-2000)}`);
    };
    const turns = () =>
      existsSync(log)
        ? readFileSync(log, 'utf8')
            .trim()
            .split('\n')
            .filter(Boolean)
            .map((line) => JSON.parse(line) as { card: string; model: string | null })
        : [];
    let ready = false;
    for (let i = 0; i < 1000 && !ready; i++) {
      const state = await request<AppState>('/api/state');
      ready = ['fixture-a', 'fixture-b'].every((id) =>
        state.runtimes.some((runtime) => runtime.id === id && runtime.status === 'ready'),
      );
      if (!ready) await new Promise((done) => setTimeout(done, 30));
    }
    assert.ok(ready, `Fixture cards never became ready: ${output.slice(-2000)}`);
    const conversation = await request<{ id: string }>('/api/conversations', { title: 'Pinned executor' });
    const send = (body: Record<string, unknown>) =>
      request<{ workflow: Workflow }>(`/api/conversations/${conversation.id}/messages`, {
        mode: 'chat',
        ...body,
      });

    // A model the picked card does not list: the task stops before any turn, on no other card or model.
    const unlisted = await send({
      content: 'Summarize the synthetic notes.',
      runtimeId: 'fixture-a',
      model: 'gone-model',
    });
    const stopped = await settled(unlisted.workflow.id);
    assert.equal(stopped.status, 'blocked');
    assert.match(stopped.error ?? '', /gone-model|指定模型|模型/);
    assert.equal(stopped.input.runtimeId, 'fixture-a');
    assert.equal(stopped.input.model, 'gone-model');
    assert.deepEqual(turns(), []);

    // The same message from a caller that asks for failover still moves on, as before.
    const flexible = await send({
      content: 'Summarize the synthetic notes again.',
      runtimeId: 'fixture-a',
      model: 'gone-model',
      allowExecutorFallback: true,
    });
    assert.equal((await settled(flexible.workflow.id)).status, 'completed');
    assert.equal(turns().length, 1);
    assert.equal(turns()[0]!.model, 'fixture-model');

    // A pick the card can run is used as it is.
    const pinned = await send({
      content: 'One more synthetic summary.',
      runtimeId: 'fixture-b',
      model: 'fixture-model',
    });
    assert.equal((await settled(pinned.workflow.id)).status, 'completed');
    assert.deepEqual(turns().at(-1), { card: 'fixture-b', model: 'fixture-model' });

    // Without a pick, the router chooses as before.
    const automatic = await send({ content: 'A last synthetic summary.' });
    assert.equal((await settled(automatic.workflow.id)).status, 'completed');
    assert.equal(turns().length, 3);

    // A task saved with failover allowed, as every composer pick was before, holds its pick when continued.
    const resumed = await request<{ workflow: Workflow }>(`/api/workflows/${flexible.workflow.id}/continue`, {
      content: 'Continue the second summary.',
    });
    assert.equal((await settled(resumed.workflow.id)).status, 'blocked');
    assert.equal(turns().length, 3);

    // Continuing a task on an executor picked for the continuation holds that pick the same way.
    const continued = await request<{ workflow: Workflow }>(`/api/workflows/${automatic.workflow.id}/continue`, {
      content: 'Go on with the synthetic summary.',
      runtimeId: 'fixture-b',
      model: 'gone-model',
    });
    assert.equal((await settled(continued.workflow.id)).status, 'blocked');
    assert.equal(turns().length, 3);

    // Continuing an automatic task goes on where it ran without making that card a pick, however often it continues.
    const routed = await send({ content: 'A synthetic summary that routing places.' });
    assert.equal((await settled(routed.workflow.id)).status, 'completed');
    const ranOn = turns().at(-1)!.card;
    const onward = await request<{ workflow: Workflow }>(`/api/workflows/${routed.workflow.id}/continue`, {
      content: 'Add one more synthetic point.',
    });
    const first = await settled(onward.workflow.id);
    assert.equal(first.status, 'completed');
    assert.equal(first.input.runtimeId, ranOn);
    assert.equal(turns().at(-1)!.card, ranOn);
    const again = await request<{ workflow: Workflow }>(`/api/workflows/${onward.workflow.id}/continue`, {
      content: 'And another synthetic point.',
    });
    const second = await settled(again.workflow.id);
    assert.equal(second.status, 'completed');
    assert.equal(second.input.allowExecutorFallback, true);
    const resent = await request<{ workflow: Workflow }>(
      `/api/conversations/${conversation.id}/messages/${second.userMessageId}/resend`,
      {},
    );
    const third = await settled(resent.workflow.id);
    assert.equal(third.status, 'completed');
    assert.equal(third.input.allowExecutorFallback, true);
    assert.equal(third.input.automaticExecutorSelection, true);
  },
);
