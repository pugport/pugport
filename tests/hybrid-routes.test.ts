import assert from 'node:assert/strict';
import test from 'node:test';
import { fork } from '../src/server/platform/test-process.ts';
import { mkdtempSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Store } from '../src/server/store.ts';
import type { AppState, Conversation, Project, RuntimeTarget } from '../src/shared/types.ts';

// The backend runs on whatever system the suite runs on: macOS offers Hybrid, every other system refuses it.
const mac = process.platform === 'darwin';

test('HTTP: the Hybrid pair, mode and privacy policy are accepted on macOS only', { timeout: 60000 }, async (t) => {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const directory = realpathSync.native(mkdtempSync(join(tmpdir(), 'pugport-hybrid-http-')));
  const folder = join(directory, 'project');
  mkdirSync(folder);
  const data = join(directory, 'data');
  const store = new Store(data);
  const fixed = { command: 'unused', environment: 'native', commandDiscovery: 'fixed' } as const;
  store.setConfig('targets', [
    { id: 'claude-native', provider: 'claude', label: 'Cloud fixture', enabled: true, ...fixed },
    { id: 'codex-native', provider: 'codex', label: 'Reader fixture', enabled: true, ...fixed },
    ...(['grok', 'pi', 'cursor'] as const).map((provider) => ({
      id: provider + '-native',
      provider,
      label: 'Disabled fixture',
      enabled: false,
      ...fixed,
    })),
    {
      id: 'api-omlx',
      provider: 'pi',
      gateway: 'api',
      apiProvider: 'omlx',
      apiBaseUrl: 'http://127.0.0.1:8000/v1',
      label: 'Local fixture',
      enabled: true,
      ...fixed,
    },
  ] satisfies RuntimeTarget[]);
  store.close();
  const child = fork(join(root, 'src/server/main.ts'), [], {
    cwd: root,
    execArgv: ['--import', 'tsx'],
    windowsHide: true,
    env: {
      ...process.env,
      COMBORUNNER_ROOT: directory,
      COMBORUNNER_DATA_DIR: data,
      COMBORUNNER_MEMORY_DIR: join(directory, 'memory'),
      COMBORUNNER_PORT: '0',
      USERPROFILE: directory,
      HOME: directory,
      CODEX_HOME: join(directory, 'codex'),
      JEV_API_KEY: '',
      TYPESAFE_API_KEY: '',
    },
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let output = '';
  child.stdout?.on('data', (chunk) => (output += chunk));
  child.stderr?.on('data', (chunk) => (output += chunk));
  const exited = new Promise((done) => child.once('exit', done));
  t.after(async () => {
    if (child.exitCode === null && child.connected) child.send('shutdown');
    const timer = setTimeout(() => child.kill(), 5000);
    await exited;
    clearTimeout(timer);
    assert.equal(dirname(directory).toLowerCase(), realpathSync.native(tmpdir()).toLowerCase());
    assert.ok(basename(directory).startsWith('pugport-hybrid-http-'));
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  let token = '';
  let owner = '';
  const port = await new Promise<number>((done, reject) => {
    child.once('error', reject);
    child.once('exit', () => reject(Error(output)));
    child.on('message', (message: { type?: string; token?: string; owner?: string; port?: number }) => {
      if (message.type === 'session') {
        token = message.token ?? '';
        owner = message.owner ?? '';
      }
      if (message.type === 'ready' && message.port) done(message.port);
    });
  });
  const request = async (path: string, method = 'GET', body?: unknown) =>
    fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', 'x-agent-token': token, 'x-pugport-owner': owner },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(10000),
    });
  const refused = async (path: string, body: unknown, pattern: RegExp) => {
    const response = await request(path, 'PATCH', body);
    const text = await response.text();
    assert.ok(response.status >= 400 && response.status < 500, `${JSON.stringify(body)} -> ${response.status} ${text}`);
    assert.match(text, pattern);
  };
  const state = (await (await request('/api/state')).json()) as AppState;
  assert.equal(state.app.hybridMode, mac ? true : undefined);
  assert.equal(!!state.hybridCards, mac);
  const project = (await (await request('/api/projects', 'POST', { path: folder })).json()) as Project;
  const conversation = (await (
    await request('/api/conversations', 'POST', { projectId: project.id, title: 'Hybrid fixture' })
  ).json()) as Conversation;
  const url = '/api/conversations/' + conversation.id;
  const saved = async () =>
    ((await (await request(url + '?recordOnly=1')).json()) as { conversation: Conversation }).conversation;
  const pair = { cloud: { runtimeId: 'claude-native', model: 'haiku' }, local: { runtimeId: 'api-omlx' } };

  // A request cannot smuggle extra fields into the pair.
  await refused(url, { hybridRoute: { ...pair, cloud: { ...pair.cloud, tools: 'all' } } }, /./);
  await refused(url, { hybridRoute: { cloud: pair.cloud } }, /./);
  await refused('/api/settings', { privacyPolicy: { credential: 'allow' } }, /./);
  await refused('/api/settings', { privacyPolicy: { 'payment-card': 'ask' } }, /./);
  await refused('/api/settings', { privacyPolicy: { 'pet-name': 'mask' } }, /./);

  if (!mac) {
    await refused(url, { workMode: 'hybrid' }, /macOS/);
    await refused(url, { hybridRoute: pair, workMode: 'hybrid' }, /macOS/);
    await refused('/api/settings', { privacyPolicy: { email: 'mask' } }, /macOS/);
    const after = await saved();
    assert.equal(after.workMode, undefined);
    assert.equal(after.hybridRoute, undefined);
    // The other modes are as they were.
    assert.equal((await request(url, 'PATCH', { workMode: 'navigator' })).status, 200);
    assert.equal((await saved()).workMode, 'navigator');
    return;
  }

  const cloudReason = (id: string) => state.hybridCards!.cloud.find((card) => card.id === id)?.reason;
  assert.notEqual(cloudReason('claude-native'), 'reads-files');
  assert.equal(cloudReason('codex-native'), 'reads-files');
  assert.ok(!state.hybridCards!.cloud.some((card) => card.id === 'api-omlx'), 'a local card is not a cloud choice');
  assert.deepEqual(
    state.hybridCards!.local.map((card) => card.id),
    ['api-omlx'],
  );
  await refused(url, { workMode: 'hybrid' }, /先为混合模式选好云端模型和本机模型/);
  await refused(
    url,
    { hybridRoute: { ...pair, cloud: { runtimeId: 'codex-native' } }, workMode: 'hybrid' },
    /读本机文件/,
  );
  await refused(url, { hybridRoute: { ...pair, local: { runtimeId: 'claude-native' } } }, /不是本机模型/);
  await refused(url, { hybridRoute: { ...pair, local: { runtimeId: 'missing-card' } } }, /已不存在/);
  assert.equal((await saved()).workMode, undefined);

  const response = await request(url, 'PATCH', { hybridRoute: pair, workMode: 'hybrid' });
  assert.equal(response.status, 200, await response.clone().text());
  const hybrid = await saved();
  assert.equal(hybrid.workMode, 'hybrid');
  assert.deepEqual(hybrid.hybridRoute, pair);
  await refused(url, { hybridRoute: null }, /先切回普通模式/);
  assert.equal((await request(url, 'PATCH', { workMode: null })).status, 200);
  assert.equal((await saved()).workMode, undefined);
  assert.deepEqual((await saved()).hybridRoute, pair, 'the pair is kept for the next time');
  assert.equal((await request(url, 'PATCH', { workMode: 'hybrid' })).status, 200, 'a saved pair needs no second pick');

  // Tightening is an ordinary setting; loosening needs the owner's click in the desktop window.
  assert.equal((await request('/api/settings', 'PATCH', { privacyPolicy: { email: 'mask' } })).status, 200);
  const loosened = await request('/api/settings', 'PATCH', { privacyPolicy: { email: 'allow' } });
  assert.ok(loosened.status >= 400, String(loosened.status));
  const settings = ((await (await request('/api/state')).json()) as AppState).settings;
  assert.deepEqual(settings?.privacyPolicy, { email: 'mask' });
});
