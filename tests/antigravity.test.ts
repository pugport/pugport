import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  ExecuteContext,
  RunEvent,
  RunInput,
  RuntimeSnapshot,
  RuntimeTarget,
  Settings,
} from '../src/shared/types.ts';
import {
  antigravityExecutionArgs,
  antigravityFailure,
  antigravityLaunchProblem,
  antigravityModels,
  createAntigravityAdapter,
} from '../src/server/adapters/antigravity.ts';
import { isRemovedGoogleCliLaunch } from '../src/server/platform/executables.ts';
import { antigravityTerminalLoginProblem } from '../src/server/adapters/antigravity-policy.ts';
import { spawnTarget } from '../src/server/adapters/process.ts';
import { parseMcpInput } from '../src/server/extensions.ts';
import { route } from '../src/server/routing.ts';
import { lineExecutor } from '../src/server/node/node-runtimes.ts';
import { Controller } from '../src/server/controller.ts';
import { runUpdate, updatableProviders } from '../src/server/executor-update.ts';
import { defaultTargets } from '../src/server/discovery.ts';
import { nativeCliProviders, providerSpec } from '../src/shared/provider-registry.ts';

// Every process here is the fake agy below; under test PugPort refuses to start any CLI outside a test folder, so
// the owner's real agy (and its Google login) can never be reached.

const target = (extra: Partial<RuntimeTarget> = {}): RuntimeTarget => ({
  id: 'antigravity-native',
  provider: 'antigravity',
  label: 'Antigravity · 本机',
  command: '/opt/agy/bin/agy',
  environment: 'native',
  enabled: true,
  ...extra,
});
const print = ['--output-format', 'stream-json', '--mode', 'auto', '-p', 'Do the task'];

test('only the plain official agy binary may start, with PugPort’s own print flags or a metadata command', () => {
  assert.equal(antigravityLaunchProblem(target(), print), undefined);
  assert.equal(
    antigravityLaunchProblem(target({ command: 'C:\\Users\\x\\AppData\\Local\\agy\\bin\\agy.exe' }), print),
    undefined,
  );
  for (const args of [['--version'], ['models'], ['update']])
    assert.equal(antigravityLaunchProblem(target(), args), undefined, args.join(' '));
  // A wrapper, a renamed binary or saved extra arguments would be a modified runtime.
  for (const extra of [{ command: '/usr/bin/node' }, { command: '/opt/agy-proxy' }, { args: ['--settings', '{}'] }])
    assert.equal(antigravityLaunchProblem(target(extra), print), 'antigravity-runtime-modified');
  // Remote agents, remote control, per-session settings, ACP, MCP and plugins are outside what PugPort runs.
  for (const args of [
    [...print, '--remote-control'],
    ['--remote-agent', ...print],
    ['--settings', '{"modelProvider":"gemini"}', ...print],
    ['--log-file', '/tmp/x', ...print],
    ['acp'],
    ['mcp', 'add', 'x'],
    ['plugin', 'install', 'x'],
    ['remote-control', 'start'],
    ['--output-format', 'stream-json'],
    ['-p'],
  ])
    assert.equal(antigravityLaunchProblem(target(), args), 'antigravity-runtime-modified', args.join(' '));
  // A second, PugPort-made account or a gateway would share or move the entitlement.
  for (const extra of [{ accountId: 'second' }, { accountHome: '/tmp/home' }, { gateway: 'api' as const }])
    assert.equal(antigravityLaunchProblem(target(extra), print), 'antigravity-personal-only');
});

test('the Gemini CLI stays blocked; agy is allowed only as the Antigravity executor', () => {
  assert.equal(isRemovedGoogleCliLaunch({ command: '/x/agy', provider: 'antigravity' }), false);
  for (const provider of ['codex', 'claude', 'pi', undefined])
    assert.equal(isRemovedGoogleCliLaunch({ command: '/x/agy.exe', provider }), true, String(provider));
  for (const launch of [
    { command: 'gemini', provider: 'antigravity' },
    { command: 'C:/npm/gemini.cmd', provider: 'antigravity' },
    { command: 'npx', args: ['@google/gemini-cli'], provider: 'antigravity' },
  ])
    assert.equal(isRemovedGoogleCliLaunch(launch), true, launch.command);
  assert.throws(() => parseMcpInput('gemini mcp'), /Gemini CLI/);
  assert.throws(() => parseMcpInput('agy acp'), /MCP/);
});

test('the Terminal sign-in allows only the unmodified agy login, which no headless launch may run', async () => {
  assert.equal(antigravityTerminalLoginProblem(target(), ['login']), undefined);
  for (const args of [[], ['login', '--no-browser'], ['logout'], ['login', '--status'], ['--version'], ['-p', 'x']])
    assert.equal(antigravityTerminalLoginProblem(target(), args), 'antigravity-runtime-modified', args.join(' '));
  assert.equal(
    antigravityTerminalLoginProblem(target({ command: '/opt/agy/bin/agy-wrapper' }), ['login']),
    'antigravity-runtime-modified',
  );
  assert.equal(
    antigravityTerminalLoginProblem(target({ args: ['--remote-control'] }), ['login']),
    'antigravity-runtime-modified',
  );
  assert.equal(
    antigravityTerminalLoginProblem(target({ provider: 'cursor' }), ['login']),
    'antigravity-runtime-modified',
  );
  for (const extra of [
    { accountId: 'second' },
    { accountHome: '/tmp/second' },
    { gateway: 'api' as const },
    { environment: 'wsl' as const },
    { id: 'antigravity-copy' },
  ])
    assert.equal(
      antigravityTerminalLoginProblem(target(extra), ['login']),
      'antigravity-personal-only',
      JSON.stringify(extra),
    );
  // Headless launches stay exactly as before: `login` is not a print flag or a metadata command.
  assert.equal(antigravityLaunchProblem(target(), ['login']), 'antigravity-runtime-modified');
  await assert.rejects(spawnTarget(target(), ['login']), /antigravity-runtime-modified/);
});

test('spawnTarget refuses a modified Antigravity launch before any process starts', async () => {
  await assert.rejects(spawnTarget(target(), ['--remote-control', '-p', 'x']), /antigravity-runtime-modified/);
  await assert.rejects(spawnTarget(target({ accountId: 'second' }), ['--version']), /antigravity-personal-only/);
  await assert.rejects(spawnTarget(target({ provider: 'codex' }), ['--version']), /provider-retired/);
});

test('Antigravity is a personal, whole-task native CLI: no second accounts, found as agy, updated with agy update', () => {
  const spec = providerSpec('antigravity')!;
  assert.equal(spec.wholeTasksOnly, true);
  assert.equal(spec.personalOnly, true);
  assert.deepEqual(spec.loginArgs, ['login'], "the owner signs in inside agy, with agy's own login command");
  assert.equal(spec.configDir, undefined, 'PugPort never points agy at a copied login folder');
  assert.ok(nativeCliProviders.includes('antigravity'));
  const factory = defaultTargets().find((item) => item.provider === 'antigravity')!;
  assert.equal(factory.id, 'antigravity-native');
  assert.match(factory.command, /(?:^|[\\/])agy(?:\.exe|\.cmd)?$/i);
  assert.equal(factory.commandDiscovery, 'auto');
});

test('agy model listings and failures map to models, quota hand-off and sign-in', () => {
  const models = antigravityModels(
    'Available models:\n  gemini-3.5-pro (default)\n  gemini-3.5-flash\n  - claude-opus-5-5\n',
  );
  assert.deepEqual(
    models.map((model) => model.id),
    ['gemini-3.5-pro', 'gemini-3.5-flash', 'claude-opus-5-5'],
  );
  assert.equal(models.find((model) => model.id === 'gemini-3.5-flash')?.lightweight, true);
  for (const quota of [
    'You have exhausted your quota on this model.',
    'Your AI credits balance is too low to continue.',
    "Your organization's prepaid balance is insufficient. Contact your administrator to add funds.",
    'weekly quota reached',
    'RESOURCE_EXHAUSTED: 429',
  ])
    assert.equal(antigravityFailure(quota).message, 'quota-or-rate-limit', quota);
  assert.equal(antigravityFailure('authentication required').message, 'authentication-required');
  assert.equal(antigravityFailure('MODEL_CAPACITY_EXHAUSTED (503)').message, 'runtime-request-failed');
  // A resumed conversation agy no longer has starts fresh instead of failing the task.
  assert.equal(antigravityFailure('conversation "abc" not found').message, 'native-session-unavailable');
});

const settings: Settings = {
  refreshSeconds: 60,
  reservePercent: 10,
  maxQuotaAgeSeconds: 180,
  preferCli: true,
  designProvider: 'claude',
  architectureProvider: 'codex',
  routineProvider: 'codex',
  defaultProjectPath: 'C:/synthetic',
  maxConcurrentRuns: 0,
  unknownQuotaPolicy: 'manual-only',
  toolApprovalMode: 'auto',
};
const snapshot = (id: string, provider: RuntimeTarget['provider'], model: string): RuntimeSnapshot => ({
  id,
  provider,
  label: id,
  environment: 'native',
  accountFingerprint: `identity-${id}`,
  installed: true,
  status: 'ready',
  models: [{ id: model, label: model, efforts: ['medium'] }],
  quota: { status: 'unknown', source: 'synthetic', observedAt: null, windows: [] },
  // Toolless is claimed here only to prove the terms filter, not the toolless gate, keeps agy out.
  capabilities: { execute: true, resume: true, cancel: true, approvals: false, toolless: true },
  refreshedAt: new Date().toISOString(),
});
const baseInput: RunInput = {
  prompt: 'Synthetic task',
  projectPath: 'C:/synthetic',
  kind: 'general',
  permissionMode: 'read-only',
  allowUnknownQuota: true,
};

test('routing never gives Antigravity a bare completion or someone else’s work, even when pinned', () => {
  const snapshots = [snapshot('agy', 'antigravity', 'gemini-3.5-pro'), snapshot('codex', 'codex', 'gpt-6-sol')];
  assert.equal(route({ ...baseInput, runtimeId: 'agy' }, snapshots, settings).runtimeId, 'agy', 'a whole task may');
  for (const bare of [
    { untrustedContent: true },
    { explicitNoTools: true },
    { memoryDistillation: true },
    { visualAssistant: true },
    { factCheck: true },
    { stepId: 'route-assessment' },
    { permissionOrigin: { mode: 'read-only' as const, source: 'device' as const } },
    { permissionOrigin: { mode: 'read-only' as const, source: 'untrusted' as const } },
    // Folder sorting and titles; a sub-task delegated from a paired device's work keeps `shared`.
    { bareCompletion: true },
    { permissionOrigin: { mode: 'read-only' as const, source: 'parent' as const, shared: true as const } },
  ]) {
    const input = { ...baseInput, ...bare };
    assert.equal(route(input, snapshots, settings).runtimeId, 'codex', JSON.stringify(bare));
    assert.throws(() => route({ ...input, runtimeId: 'agy' }, snapshots, settings), Error, JSON.stringify(bare));
  }
});

test('Antigravity is never advertised to another device', () => {
  const line = { label: 'Antigravity · 本机', provider: 'antigravity', windows: [] };
  assert.equal(lineExecutor(line), undefined);
  assert.ok(lineExecutor({ ...line, label: 'Codex', provider: 'codex' }));
});

test('a quota stop on Antigravity hands the task to the next executor', () => {
  const targets: RuntimeTarget[] = [
    target({ id: 'agy', accountFingerprint: 'identity-agy', command: 'never-executed' }),
    {
      ...target({ id: 'codex', provider: 'codex', label: 'Codex', command: 'never-executed' }),
      accountFingerprint: 'identity-codex',
    },
  ];
  const snapshots = [snapshot('agy', 'antigravity', 'gemini-3.5-pro'), snapshot('codex', 'codex', 'gpt-6-sol')];
  const now = new Date().toISOString();
  const input: RunInput = {
    ...baseInput,
    workflowId: 'workflow',
    stepId: 'step',
    allowExecutorFallback: true,
    executionPolicy: 'cli-only',
  };
  const previous = {
    id: 'previous',
    prompt: input.prompt,
    projectPath: input.projectPath,
    kind: 'general',
    status: 'failed',
    route: {
      runtimeId: 'agy',
      model: 'gemini-3.5-pro',
      kind: 'general',
      accountFingerprint: 'identity-agy',
      reasons: [],
      warnings: [],
    },
    startedAt: now,
    endedAt: now,
    output: '',
    errorCode: 'quota-or-rate-limit',
    events: [],
    workflowId: 'workflow',
    stepId: 'step',
    permissionMode: 'read-only',
    toolApprovalMode: 'auto',
    account: { id: 'agy', label: 'agy', provider: 'antigravity', fingerprint: 'identity-agy' },
    handoffCheckpoint: {
      version: 1,
      source: 'native-tool-results',
      safe: true,
      observedAt: now,
      completedToolIds: [],
      unconfirmedTools: [],
    },
  } as const;
  const controller = Object.assign(Object.create(Controller.prototype), {
    settings,
    targets,
    snapshots,
    active: new Map(),
    store: { run: (id: string) => (id === previous.id ? previous : undefined) },
    accountHealth: { apply: (value: RuntimeSnapshot) => value },
    freeHealth: { apply: (value: RuntimeSnapshot) => value, failure: () => {}, clear: () => {} },
    cooldown: { apply: (value: RuntimeSnapshot) => value },
    tracksIdentity: () => true,
    accountIdentity: (value: RuntimeTarget) => value.accountFingerprint,
    nativeLoginPending: () => false,
  }) as Controller;
  const relay = controller.accountRelay(input, previous as never);
  assert.ok(relay, 'the quota stop is relayed');
  assert.equal(route(relay, snapshots, settings).runtimeId, 'codex');
});

/** A stand-in agy: a script behind `agy` (POSIX) or `agy.cmd` (Windows) in a test folder. */
function fakeAgy(t: { after: (fn: () => void) => void }) {
  const dir = mkdtempSync(join(tmpdir(), 'fake-agy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = join(dir, 'agy.mjs');
  writeFileSync(
    script,
    `import { writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
writeFileSync(process.env.FAKE_AGY_LOG, JSON.stringify({ args, keys: Object.keys(process.env) }));
const out = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
const mode = process.env.FAKE_AGY_MODE;
if (args[0] === '--version') { console.log('agy 1.5.21'); process.exit(0); }
if (args[0] === 'models') {
  // agy 1.5.21's real output when signed out (observed on macOS, 2026-12-02).
  console.log('Fetching available models...');
  if (mode === 'signed-out') { console.error('Error: Please sign in to view available models. Launch the CLI without arguments to sign in.'); process.exit(1); }
  console.log('gemini-3.5-pro (default)'); console.log('gemini-3.5-flash'); process.exit(0);
}
if (args[0] === 'update') { console.log('Already up to date'); process.exit(0); }
if (mode === 'quota') {
  out({ type: 'init', conversation_id: 'conv-1' });
  console.log('AGY_ERROR: You have exhausted your quota on this model.');
  console.error('You have exhausted your quota on this model.');
  process.exit(3);
}
out({ type: 'init', conversation_id: 'conv-1' });
out({ type: 'step_update', step: { id: 's1', type: 'PLANNER_RESPONSE', text: 'Hel' } });
out({ type: 'step_update', step: { id: 's1', type: 'PLANNER_RESPONSE', text: 'Hello' } });
out({ type: 'step_update', step: { id: 's2', tool_name: 'run_command', status: 'running' } });
out({ type: 'step_update', step: { id: 's2', tool_name: 'run_command', status: 'DONE' } });
out({ type: 'step_update', index: 3, step: { delta: ' wor' } });
out({ type: 'step_update', index: 3, step: { delta: 'ld' } });
out({ type: 'result', status: 'SUCCESS', response: 'Hello', conversation_id: 'conv-1', usage: { input_tokens: 3 } });
`,
  );
  const command = join(dir, process.platform === 'win32' ? 'agy.cmd' : 'agy');
  writeFileSync(
    command,
    process.platform === 'win32'
      ? `@"${process.execPath}" "${script}" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`,
    { mode: 0o755 },
  );
  const log = join(dir, 'log.json');
  const saved = { ...process.env };
  process.env.FAKE_AGY_LOG = log;
  // Keys in PugPort's own environment must not reach agy: it runs on the owner's own agy login only.
  process.env.GEMINI_API_KEY = 'synthetic-gemini-key';
  process.env.GOOGLE_API_KEY = 'synthetic-google-key';
  t.after(() => {
    for (const key of ['FAKE_AGY_LOG', 'FAKE_AGY_MODE', 'GEMINI_API_KEY', 'GOOGLE_API_KEY'])
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
  });
  return {
    target: target({ command }),
    read: () => JSON.parse(readFileSync(log, 'utf8')) as { args: string[]; keys: string[] },
  };
}

const context = (agy: RuntimeTarget, events: RunEvent[], extra: Partial<RunInput> = {}): ExecuteContext => ({
  target: agy,
  input: {
    ...baseInput,
    prompt: 'Write a haiku',
    projectPath: process.cwd(),
    permissionMode: 'workspace-write',
    ...extra,
  },
  route: { runtimeId: agy.id, model: 'gemini-3.5-pro', effort: 'high', kind: 'general', reasons: [], warnings: [] },
  approvalMode: 'auto',
  signal: new AbortController().signal,
  emit: (event) => events.push(event),
  approve: async () => {
    throw new Error('headless agy never asks PugPort for approval');
  },
});

test('fake agy: discovered, runs a whole task headless with streaming, and keeps PugPort keys away', async (t) => {
  const agy = fakeAgy(t);
  const adapter = createAntigravityAdapter();
  const found = await adapter.discover(agy.target);
  assert.equal(found.status, 'ready');
  assert.equal(found.version, '1.5.21');
  assert.deepEqual(
    found.models.map((model) => model.id),
    ['gemini-3.5-pro', 'gemini-3.5-flash'],
  );
  assert.equal(found.defaultModel, 'gemini-3.5-pro');
  assert.equal(found.capabilities.toolless, false);

  const events: RunEvent[] = [];
  const result = await adapter.execute(context(agy.target, events));
  assert.equal(result.output, 'Hello');
  assert.equal(result.nativeSessionId, 'conv-1');
  assert.deepEqual(
    events.filter((event) => event.type === 'text').map((event) => event.text),
    ['Hel', 'lo', ' wor', 'ld'],
  );
  assert.deepEqual(
    events.filter((event) => event.type === 'tool').map((event) => event.data?.status),
    ['inProgress', 'completed'],
  );
  const launched = agy.read();
  assert.deepEqual(launched.args, [
    '--output-format',
    'stream-json',
    '--disable-slash-commands',
    '--model',
    'gemini-3.5-pro',
    '--effort',
    'high',
    '--mode',
    'auto',
    '-p',
    'Write a haiku',
  ]);
  assert.ok(!launched.keys.some((key) => /^(?:GEMINI|GOOGLE)_API_KEY$/i.test(key)), launched.keys.join(','));

  process.env.FAKE_AGY_MODE = 'signed-out';
  assert.equal((await adapter.discover(agy.target)).status, 'auth-required');
});

test('fake agy: the nightly CLI update runs agy update', async (t) => {
  const agy = fakeAgy(t);
  const result = await runUpdate(agy.target, new AbortController().signal, tmpdir());
  assert.equal(result.ok, true, result.tail);
  assert.deepEqual(agy.read().args, ['update']);
  assert.ok(updatableProviders.has('antigravity'));
});

test('fake agy: a quota stop surfaces as quota-or-rate-limit; bare completions never start agy', async (t) => {
  const agy = fakeAgy(t);
  const adapter = createAntigravityAdapter();
  process.env.FAKE_AGY_MODE = 'quota';
  await assert.rejects(adapter.execute(context(agy.target, [])), /^Error: quota-or-rate-limit$/);
  for (const extra of [
    { factCheck: true },
    { bareCompletion: true },
    { untrustedContent: true },
    { permissionOrigin: { mode: 'workspace-write' as const, source: 'role' as const, shared: true as const } },
  ]) {
    let started = false;
    const refusing = createAntigravityAdapter({
      spawn: async () => {
        started = true;
        throw new Error('must not start');
      },
    });
    await assert.rejects(refusing.execute(context(agy.target, [], extra)), /antigravity-whole-tasks-only/);
    assert.equal(started, false);
  }
});

test('fake agy: a save-mode chat turn still runs; a task starting with "-" or a long one travels in a file', async (t) => {
  const agy = fakeAgy(t);
  const adapter = createAntigravityAdapter();
  // Save mode puts a text-only copy on every ordinary turn; it is still a whole task.
  assert.equal((await adapter.execute(context(agy.target, [], { textOnlyPrompt: 'x' }))).output, 'Hello');
  for (const prompt of ['--help me fix the build', 'x'.repeat(30_000)]) {
    await adapter.execute(context(agy.target, [], { prompt }));
    const args = agy.read().args;
    const sent = args[args.indexOf('-p') + 1]!;
    assert.match(sent, /^The full task is in the file /);
    assert.equal(args[args.indexOf('--add-dir') + 1]!.length > 0, true);
    assert.ok(!args.includes(prompt));
  }
});

test('read-only tasks run agy in plan mode; nothing reads agy’s login', () => {
  const args = antigravityExecutionArgs(context(target(), [], { permissionMode: 'read-only' }), 'x');
  assert.deepEqual(args.slice(args.indexOf('--mode'), args.indexOf('--mode') + 2), ['--mode', 'plan']);
  assert.ok(!args.includes('--dangerously-skip-permissions'));
  const write = antigravityExecutionArgs(context(target(), [], { prohibitCommands: true }), 'x');
  assert.deepEqual(write.slice(write.indexOf('--mode'), write.indexOf('--mode') + 2), ['--mode', 'accept-edits']);
  assert.equal(
    antigravityLaunchProblem(target(), ['--dangerously-skip-permissions', '-p', 'x']),
    'antigravity-runtime-modified',
  );
  for (const file of ['src/server/adapters/antigravity.ts', 'src/server/adapters/antigravity-policy.ts']) {
    const source = readFileSync(join(import.meta.dirname, '..', file), 'utf8').replace(/^\s*(?:\/\/|\*|\/\*).*$/gm, '');
    assert.doesNotMatch(source, /\.gemini|antigravity-cli|oauth|credential|keyring|keychain/i, file);
  }
});
