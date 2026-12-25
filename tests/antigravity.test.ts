import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  ExecuteContext,
  RunEvent,
  RouteTier,
  RunInput,
  RuntimeSnapshot,
  RuntimeTarget,
  Settings,
} from '../src/shared/types.ts';
import {
  antigravityExecutionArgs,
  antigravityPromptInFile,
  antigravityFailure,
  antigravityLaunchProblem,
  antigravityModels,
  antigravityQuota,
  antigravityQuotaNotRead,
  antigravityQuotaOldAgy,
  antigravityQuotaRetry,
  antigravityUsageReliable,
  createAntigravityAdapter,
} from '../src/server/adapters/antigravity.ts';
import { antigravityModelGroup, quotaWindowsForModel } from '../src/shared/cursor-models.ts';
import { quotaLines, windowName } from '../src/shared/quota-summary.ts';
import { isRemovedGoogleCliLaunch } from '../src/server/platform/executables.ts';
import { antigravityTerminalLoginProblem } from '../src/server/adapters/antigravity-policy.ts';
import { spawnTarget } from '../src/server/adapters/process.ts';
import { parseMcpInput } from '../src/server/extensions.ts';
import { selectAutomaticModel } from '../src/server/model-selection.ts';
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
  for (const args of [['--version'], ['models'], ['usage', '--json'], ['update']])
    assert.equal(antigravityLaunchProblem(target(), args), undefined, args.join(' '));
  // Only agy's exact JSON quota report: no other usage form or extra argument.
  for (const args of [['usage'], ['usage', '--json', '--verbose'], ['--json', 'usage'], ['usage', '--format', 'json']])
    assert.equal(antigravityLaunchProblem(target(), args), 'antigravity-runtime-modified', args.join(' '));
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

/** `agy usage --json` as agy 1.5.29 printed it on macOS (2026-12-11), with made-up shares. */
const usageReport = {
  status: 'SUCCESS',
  command: {
    name: 'usage',
    data: {
      groups: [
        {
          name: 'Gemini Models',
          buckets: [
            {
              id: 'gemini-weekly',
              name: 'Weekly Limit Remaining',
              window: 'weekly',
              remaining_fraction: 0.400978,
              reset_time: '2026-12-14T22:47:53Z',
            },
            {
              id: 'gemini-5h',
              name: 'Five Hour Limit Remaining',
              window: '5h',
              remaining_fraction: 0.957964,
              reset_time: '2026-12-11T16:47:53Z',
            },
          ],
        },
        {
          name: 'Claude and GPT models',
          buckets: [
            {
              id: '3p-weekly',
              name: 'Weekly Limit Remaining',
              window: 'weekly',
              remaining_fraction: 0.466066,
              reset_time: '2026-12-14T22:17:10Z',
            },
            { id: '3p-5h', name: 'Five Hour Limit Remaining', window: '5h', remaining_fraction: 1 },
          ],
        },
      ],
    },
  },
};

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
if (args[0] === '--version') {
  console.log('agy ' + (process.env.FAKE_AGY_VERSION || (mode === 'usage' ? '1.5.29' : '1.5.21')));
  process.exit(0);
}
if (args[0] === 'usage') {
  // agy 1.5.21 has no usage command; 1.5.28 and later answer with the report (shape observed on macOS, 2026-12-11).
  if (mode !== 'usage') { console.error("error: unknown command 'usage'"); process.exit(1); }
  out(${JSON.stringify(usageReport)});
  process.exit(0);
}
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
if (process.env.FAKE_AGY_MODE === '1.6') {
  const step = (step_index, more) => out({ event: 'step_update', step_update: { conversation_id: 'conv-6', step_index, ...more } });
  out({ event: 'init', conversation_id: 'conv-6', init: { model: 'gemini-helium-low' } });
  step(0, { state: 'DONE', step_type: 'user_input' });
  const edit = { step_type: 'tool', tool_name: 'write_file' };
  step(1, { ...edit, state: 'ACTIVE', tool_info: { name: 'write_file' } });
  step(1, { ...edit, state: 'ERROR', tool_info: { name: 'write_file', error: { message: 'user denied permission' } } });
  step(2, { state: 'ACTIVE', step_type: 'agent_response', text_delta: 'Hi ' });
  step(2, { state: 'DONE', step_type: 'agent_response', text_delta: 'there' });
  out({ event: 'result', result: { conversation_id: 'conv-6', status: 'SUCCESS', response: 'Hi there', usage: { input_tokens: 3 } } });
  process.exit(0);
}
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
    for (const key of ['FAKE_AGY_LOG', 'FAKE_AGY_MODE', 'FAKE_AGY_VERSION', 'GEMINI_API_KEY', 'GOOGLE_API_KEY'])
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

/** As agy 1.6.4 prints them: one model per effort. */
const listed = antigravityModels(
  [
    'gemini-4-neon-high\tGemini Neon (High)',
    'gemini-4-neon-xhigh\tGemini Neon (XHigh)',
    'gemini-4-neon-medium\tGemini Neon (Medium)',
    'gemini-4-neon-low\tGemini Neon (Low)',
    'gemini-helium-high\tGemini Helium (High)',
    'gemini-helium-low\tGemini Helium (Low)',
    'gemini-pro-orchestrator\tOrchestrator (Carbon)',
    'claude-sonnet-5-5-low\tClaude Sonnet 5.5 (Low)',
    'claude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)',
    'claude-sonnet-5-5-high\tClaude Sonnet 5.5 (High)',
  ].join('\n'),
);

test('agy models named after their effort are picked by it, and get no second effort', () => {
  assert.deepEqual(listed.find((model) => model.id === 'gemini-4-neon-high')?.efforts, ['high']);
  assert.ok(listed.find((model) => model.id === 'gemini-pro-orchestrator')!.efforts.length > 1);
  assert.ok(
    listed.every((model) => !model.lightweight),
    '"gemini" is no "mini"',
  );
  const pick = (tier: RouteTier, effort: string) =>
    selectAutomaticModel(listed, 'antigravity', { tier, effort, goal: 'balanced' })?.id;
  assert.equal(pick('light', 'low'), 'gemini-helium-low');
  assert.equal(pick('standard', 'medium'), 'claude-sonnet-5-5-medium');
  assert.equal(pick('standard', 'high'), 'claude-sonnet-5-5-high');
  assert.equal(pick('strong', 'high'), 'gemini-4-neon-high');
  assert.equal(pick('strong', 'xhigh'), 'gemini-4-neon-xhigh');

  const runtime = { ...snapshot('agy', 'antigravity', 'gemini-4-neon-high'), models: listed };
  const routed = route(
    { prompt: 'Explain the retry policy.', projectPath: 'example', runtimeId: 'agy', effort: 'xhigh', kind: 'general' },
    [runtime],
    settings,
  );
  assert.equal(routed.effort, listed.find((model) => model.id === routed.model)!.efforts[0]);
  const plain = context(target(), []);
  const args = (model: string, effort: string) =>
    antigravityExecutionArgs({ ...plain, route: { ...plain.route, model, effort } }, 'Hello.');
  assert.ok(!args('gemini-4-neon-high', 'high').includes('--effort'));
  assert.ok(args('gemini-3.5-pro', 'high').includes('--effort'));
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

  // agy 1.5.21 is not asked for `agy usage`: discovery still succeeds and says to update agy.
  assert.equal(found.quota.status, 'unknown');
  assert.equal(found.quota.note, antigravityQuotaOldAgy);

  process.env.FAKE_AGY_MODE = 'signed-out';
  const signedOut = await adapter.discover(agy.target);
  assert.equal(signedOut.status, 'auth-required');
  assert.doesNotMatch(signedOut.quota.note!, /更新 agy/);
});

test('fake agy 1.6: its answer is read, and a read-only task runs in plan mode', async (t) => {
  const agy = fakeAgy(t);
  process.env.FAKE_AGY_MODE = '1.6';
  const events: RunEvent[] = [];
  const ctx = context(agy.target, events);
  ctx.input.permissionMode = 'read-only';
  const result = await createAntigravityAdapter().execute(ctx);
  assert.deepEqual([result.output, result.nativeSessionId], ['Hi there', 'conv-6']);
  const of = (type: string) => events.filter((event) => event.type === type);
  assert.deepEqual(
    of('text').map((event) => event.text),
    ['Hi ', 'there'],
  );
  assert.deepEqual(
    of('tool').map((event) => event.data?.status),
    ['inProgress', 'declined'],
  );
  assert.equal(of('usage').length, 1);
  // Plan mode does nothing beside that flag; without it, a task that names a slash command travels in a file.
  assert.ok(!agy.read().args.includes('--disable-slash-commands'));
  assert.ok(antigravityPromptInFile('Explain this: /logout', 'agy', true));
  assert.ok(!antigravityPromptInFile('Read /Users/me/a.ts and src/b.ts', 'agy', true));
  assert.ok(!antigravityPromptInFile('Explain this: /logout', 'agy'));
});

test('fake agy: discovery reads agy usage --json into Gemini and Claude/GPT windows', async (t) => {
  const agy = fakeAgy(t);
  process.env.FAKE_AGY_MODE = 'usage';
  const found = await createAntigravityAdapter().discover(agy.target);
  assert.equal(found.status, 'ready');
  assert.equal(found.version, '1.5.29');
  assert.deepEqual(agy.read().args, ['usage', '--json']);
  assert.equal(found.quota.status, 'known');
  assert.deepEqual(
    found.quota.windows.map((window) => [window.id, window.usedPercent, window.modelFamily]),
    [
      ['antigravity:gemini-weekly', 59.9, 'gemini'],
      ['antigravity:gemini-5h', 4.2, 'gemini'],
      ['antigravity:3p-weekly', 53.4, 'claude-gpt'],
      ['antigravity:3p-5h', 0, 'claude-gpt'],
    ],
  );
});

test('fake agy: an agy older than 1.5.28 is never asked for agy usage, whose report it could misstate', async (t) => {
  const agy = fakeAgy(t);
  // The fake would answer; agy 1.5.22–1.5.27 really answer, but report missing data as 0 left.
  process.env.FAKE_AGY_MODE = 'usage';
  for (const version of ['1.5.27', '1.5.22', 'dev-build']) {
    process.env.FAKE_AGY_VERSION = version;
    const found = await createAntigravityAdapter().discover(agy.target);
    assert.equal(found.status, 'ready', version);
    assert.deepEqual(agy.read().args, ['models'], `${version}: agy usage was not started`);
    assert.equal(found.quota.status, 'unknown', version);
    assert.deepEqual(found.quota.windows, [], version);
    assert.equal(found.quota.note, antigravityQuotaOldAgy, version);
  }
  // A current agy whose report fails is retried at the next refresh, never told to update.
  process.env.FAKE_AGY_VERSION = '1.5.28';
  process.env.FAKE_AGY_MODE = '';
  const failed = await createAntigravityAdapter().discover(agy.target);
  assert.deepEqual(agy.read().args, ['usage', '--json']);
  assert.equal(failed.quota.status, 'unknown');
  assert.equal(failed.quota.note, antigravityQuotaRetry);
});

test('agy usage --json maps each group’s weekly and 5-hour share, and anything else stays unreported', () => {
  const observedAt = '2026-12-11T12:00:00.000Z';
  const quota = antigravityQuota(JSON.stringify(usageReport), observedAt)!;
  assert.equal(quota.status, 'known');
  assert.equal(quota.observedAt, observedAt);
  assert.match(quota.source, /agy usage/);
  assert.deepEqual(
    quota.windows.map(({ label, durationMinutes, resetsAt, resetNotReported }) => ({
      label,
      durationMinutes,
      resetsAt,
      resetNotReported,
    })),
    [
      {
        label: 'Gemini · 每周额度',
        durationMinutes: 10080,
        resetsAt: '2026-12-14T22:47:53Z',
        resetNotReported: undefined,
      },
      {
        label: 'Gemini · 5 小时额度',
        durationMinutes: 300,
        resetsAt: '2026-12-11T16:47:53Z',
        resetNotReported: undefined,
      },
      {
        label: 'Claude/GPT · 每周额度',
        durationMinutes: 10080,
        resetsAt: '2026-12-14T22:17:10Z',
        resetNotReported: undefined,
      },
      // agy leaves out reset_time on an unused window.
      { label: 'Claude/GPT · 5 小时额度', durationMinutes: 300, resetsAt: null, resetNotReported: true },
    ],
  );
  // The card's short names and the overview's tightest share.
  assert.deepEqual(quota.windows.map(windowName), ['Gemini 周', 'Gemini 5h', 'Claude/GPT 周', 'Claude/GPT 5h']);
  const runtime = { ...snapshot('agy', 'antigravity', 'gemini-4-neon-high'), quota };
  const [line] = quotaLines([runtime], [target({ id: 'agy' })]);
  assert.equal(line?.tightest, 40);

  // Shares are clamped to 0–100%, a bucket without a numeric share is left out, a bad reset time is dropped.
  const odd = antigravityQuota(
    JSON.stringify({
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Gemini Models',
              buckets: [
                { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 1.7, reset_time: 'soon' },
                { id: 'gemini-5h', window: '5h', remaining_fraction: -0.2, reset_time: '2026-12-11T16:47:53Z' },
                { id: 'gemini-daily', window: 'daily', remaining_fraction: 'half' },
                { id: 'gemini-count', window: 'daily', remaining_amount: 12 },
              ],
            },
            {
              name: 'Claude and GPT models',
              buckets: [{ id: '3p-weekly', window: 'weekly', remaining_fraction: 0.5, reset_time: 'soon' }],
            },
            // A group agy may add later is skipped rather than guessed.
            { name: 'Image models', buckets: [{ id: 'img', window: 'weekly', remaining_fraction: 0 }] },
          ],
        },
      },
    }),
  )!;
  assert.deepEqual(
    odd.windows.map((window) => [window.id, window.usedPercent, window.resetsAt, window.durationMinutes]),
    [
      ['antigravity:gemini-weekly', 0, null, 10080],
      ['antigravity:gemini-5h', 100, '2026-12-11T16:47:53Z', 300],
      ['antigravity:3p-weekly', 50, null, 10080],
    ],
  );
  assert.ok(odd.windows.every((window) => typeof window.usedPercent === 'number'));
  assert.equal(odd.source, 'Antigravity CLI · agy usage');

  // A log line before the JSON is tolerated.
  assert.equal(antigravityQuota(`Fetching usage...\n${JSON.stringify(usageReport)}\n`)?.windows.length, 4);
  for (const output of [
    "error: unknown command 'usage'",
    'Usage: agy [options] [command]',
    '',
    '{"status":"ERROR","command":{"name":"usage","data":{}}}',
    JSON.stringify({ ...usageReport, status: 'FAILED' }),
    JSON.stringify({ status: 'SUCCESS', command: { name: 'models', data: usageReport.command.data } }),
    JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups: 'none' } } }),
    JSON.stringify({
      status: 'SUCCESS',
      command: { name: 'usage', data: { groups: [{ name: 'Gemini', buckets: [{ window: 'weekly' }] }] } },
    }),
  ])
    assert.equal(antigravityQuota(output), undefined, output);
});

test('agy usage is trusted only from agy 1.5.28, when agy stopped reporting missing data as 0 left', () => {
  for (const version of ['1.5.28', '1.5.29', '1.5.28-beta.1', '1.6.0', '1.10.0', '2.0.0'])
    assert.equal(antigravityUsageReliable(version), true, version);
  for (const version of ['1.5.27', '1.5.22', '1.5.21', '1.4.99', '0.9.0', undefined, '', 'nightly', '1.5'])
    assert.equal(antigravityUsageReliable(version), false, String(version));
  assert.doesNotMatch(antigravityQuotaNotRead, /不提供可读取/);
  assert.match(antigravityQuotaOldAgy, /1\.5\.28/);
});

test('an incomplete agy report never blocks a model group that routes on main', () => {
  const reset = new Date(Date.now() + 3 * 24 * 3_600_000).toISOString();
  const report = (groups: { name: string; buckets: Record<string, unknown>[] }[]) =>
    JSON.stringify({ status: 'SUCCESS', command: { name: 'usage', data: { groups } } });
  const bucket = (id: string, window: string, remaining_fraction?: number) => ({
    id,
    window,
    reset_time: reset,
    ...(remaining_fraction === undefined ? {} : { remaining_fraction }),
  });
  const gemini = {
    name: 'Gemini Models',
    buckets: [bucket('gemini-weekly', 'weekly', 0.8), bucket('gemini-5h', '5h', 0.9)],
  };
  const models = ['gemini-4-neon-high', 'claude-opus-5-5-high'].map((id) => ({
    id,
    label: id,
    efforts: ['medium' as const],
  }));
  const routable = (quota: RuntimeSnapshot['quota'], allowUnknownQuota: boolean) => {
    const agy: RuntimeSnapshot = { ...snapshot('agy', 'antigravity', models[0]!.id), models, quota };
    const input = { ...baseInput, runtimeId: 'agy', allowUnknownQuota };
    return models.map((model) => route({ ...input, model: model.id }, [agy], settings).model);
  };

  // agy left out the 5-hour share of Claude/GPT: that bucket is dropped, its weekly one still shows.
  const partial = antigravityQuota(
    report([
      gemini,
      { name: 'Claude and GPT models', buckets: [bucket('3p-weekly', 'weekly', 0.5), bucket('3p-5h', '5h')] },
    ]),
    new Date().toISOString(),
  )!;
  assert.deepEqual(
    partial.windows.map((window) => [window.id, window.usedPercent]),
    [
      ['antigravity:gemini-weekly', 20],
      ['antigravity:gemini-5h', 10],
      ['antigravity:3p-weekly', 50],
    ],
  );
  assert.deepEqual(routable(partial, false), ['gemini-4-neon-high', 'claude-opus-5-5-high']);

  // A whole group without shares, or a report with only one group, is no report: both groups stay routable.
  for (const groups of [
    [gemini, { name: 'Claude and GPT models', buckets: [bucket('3p-weekly', 'weekly'), bucket('3p-5h', '5h')] }],
    [gemini],
    [{ name: 'Claude and GPT models', buckets: [bucket('3p-weekly', 'weekly', 0.5)] }],
  ]) {
    assert.equal(antigravityQuota(report(groups)), undefined, JSON.stringify(groups));
    const unreported: RuntimeSnapshot['quota'] = {
      status: 'unknown',
      source: 'Antigravity CLI',
      observedAt: null,
      windows: [],
      note: antigravityQuotaRetry,
    };
    assert.deepEqual(routable(unreported, true), ['gemini-4-neon-high', 'claude-opus-5-5-high']);
  }
});

test('each Antigravity model is held only to its own agy usage group', () => {
  assert.equal(antigravityModelGroup('gemini-4-neon-high'), 'gemini');
  assert.equal(antigravityModelGroup('gemini-pro-orchestrator'), 'gemini');
  assert.equal(antigravityModelGroup('claude-opus-5-5-high'), 'claude-gpt');
  assert.equal(antigravityModelGroup('gpt-6-sol'), 'claude-gpt');
  assert.equal(antigravityModelGroup('mystery-1'), undefined);

  const observedAt = new Date().toISOString();
  const reset = new Date(Date.now() + 3 * 24 * 3_600_000).toISOString();
  const quota = antigravityQuota(
    JSON.stringify({
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          groups: [
            {
              name: 'Gemini Models',
              buckets: [{ id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0, reset_time: reset }],
            },
            {
              name: 'Claude and GPT models',
              buckets: [{ id: '3p-weekly', window: 'weekly', remaining_fraction: 0.6, reset_time: reset }],
            },
          ],
        },
      },
    }),
    observedAt,
  )!;
  const models = ['gemini-4-neon-high', 'claude-opus-5-5-high', 'mystery-1'].map((id) => ({
    id,
    label: id,
    efforts: ['medium' as const],
  }));
  assert.deepEqual(
    models.map((model) => quotaWindowsForModel(quota, model, 'antigravity').map((window) => window.id)),
    [['antigravity:gemini-weekly'], ['antigravity:3p-weekly'], ['antigravity:gemini-weekly', 'antigravity:3p-weekly']],
  );
  const agy: RuntimeSnapshot = { ...snapshot('agy', 'antigravity', 'gemini-4-neon-high'), models, quota };
  const input = { ...baseInput, runtimeId: 'agy', allowUnknownQuota: false };
  // Gemini's spent week does not hold back Claude on the same agy login.
  assert.equal(route({ ...input, model: 'claude-opus-5-5-high' }, [agy], settings).model, 'claude-opus-5-5-high');
  assert.throws(() => route({ ...input, model: 'gemini-4-neon-high' }, [agy], settings));
  assert.equal(route(input, [agy], settings).model, 'claude-opus-5-5-high');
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
