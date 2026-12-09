import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { readFileSync } from 'node:fs';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import type { ExecuteContext, RunEvent, RuntimeTarget } from '../src/shared/types.ts';
import { createGrokAdapter, grokExecutionArgs, grokModels, grokUnifiedNote } from '../src/server/adapters/grok.ts';
import { executeGrokAcp, grokAcpImageSupport, grokToolDenylist } from '../src/server/adapters/grok-acp.ts';
import { createCursorAdapter, cursorIsGrokBuild } from '../src/server/adapters/cursor.ts';
import { grokUsageQuota, readGrokUsageQuota } from '../src/server/grok-quota.ts';
import { grokUnified, grokUnifiedToolDenylist } from '../src/shared/grok-build.ts';
import { activityCategory } from '../src/shared/activity-vocabulary.ts';

// Replays of Grok Build 2.0.15 recorded on 2026-12-09 (docs/GROK-BUILD-2.md), with paths, account and host replaced.
// Nothing here starts a CLI or reaches a provider.
const fixture = (name: string) => readFileSync(new URL(`./fixtures/grok-build-2/${name}`, import.meta.url), 'utf8');
const jsonLines = (name: string) =>
  fixture(name)
    .split('\n')
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as Record<string, any>);
const probes = JSON.parse(fixture('tool-lists.json')) as Record<
  string,
  { args: string[]; tools: string[] | null; permissionMode?: string; stderr: string }
>;
const recordedVersion = /\b\d+\.\d+\.\d+\b/.exec(fixture('version.txt'))![0];
const target: RuntimeTarget = {
  id: 'grok-fixture',
  provider: 'grok',
  label: 'Grok',
  command: 'fixture',
  environment: 'native',
  enabled: true,
};
const child = () =>
  Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null,
    signalCode: null,
  }) as unknown as ChildProcessWithoutNullStreams;
const context = (events: RunEvent[], patch: Partial<ExecuteContext['input']> = {}): ExecuteContext => ({
  target,
  runtimeVersion: recordedVersion,
  input: {
    prompt: 'Synthetic task',
    projectPath: process.cwd(),
    kind: 'general',
    permissionMode: 'read-only',
    ...patch,
  },
  route: { runtimeId: target.id, model: 'grok-4.7', kind: 'general', reasons: [], warnings: [] },
  signal: new AbortController().signal,
  emit: (event) => events.push(event),
  approve: async () => false,
});
const flag = (args: string[], name: string) => args[args.indexOf(name) + 1];

test('Grok Build 2.x is told apart by its version or its [unified] mark; 1.x and Cursor’s date versions are not', async () => {
  assert.equal(recordedVersion, '2.0.15');
  assert.match(fixture('version.txt'), /\[unified\]/);
  assert.equal(grokUnified(recordedVersion), true);
  for (const version of ['1.0.106', '1.0.46', '2026.12.04-3564be9', '2026.10.01-fixture', 'fixture', undefined])
    assert.equal(grokUnified(version), false, String(version));
  // A unified build whose number alone would not say so is still handled as 2.x, through to execution.
  const versions = ['grok 1.9.0 (fixture) [unified]', 'grok 1.9.0 (fixture)'];
  const discovered = [];
  for (const line of versions) {
    const adapter = createGrokAdapter({
      capture: async (_target, args) => ({
        stdout: args[0] === '--version' ? `${line}\n` : fixture('models.txt'),
        exitCode: 0,
      }),
      spawn: async () => {
        throw new Error('no handshake in this check');
      },
      terminate: async () => undefined,
      quota: async () => grokUsageQuota({}),
      usage: async () => grokUsageQuota({}),
      handshakeTimeoutMs: 1,
    });
    discovered.push((await adapter.discover(target).catch(() => undefined))?.version);
  }
  assert.deepEqual(
    discovered.map((version) => [version, grokUnified(version)]),
    [
      ['1.9.0+unified', true],
      ['1.9.0', false],
    ],
  );
});

test('a 2.x card is discovered from its own answers: Cursor sign-in, no effort levels, usage, headless only', async () => {
  let started = false;
  let billingRead = false;
  const adapter = createGrokAdapter({
    capture: async (_target, args) => ({
      stdout: args[0] === '--version' ? fixture('version.txt') : fixture('models.txt'),
      exitCode: 0,
    }),
    spawn: async () => {
      started = true;
      throw new Error('2.x discovery starts no ACP handshake');
    },
    terminate: async () => undefined,
    quota: async () => {
      billingRead = true;
      throw new Error('2.x has no _x.ai/billing');
    },
    usage: async () => grokUsageQuota(JSON.parse(fixture('usage.json')), '2026-12-09T00:00:00.000Z'),
  });
  const snapshot = await adapter.discover(target);
  assert.equal(snapshot.version, '2.0.15');
  assert.equal(snapshot.status, 'ready');
  assert.equal(snapshot.accounting?.mode, 'subscription', '"logged in with cursor.com" is a subscription sign-in');
  assert.deepEqual(snapshot.models, [{ id: 'grok-4.7', label: 'grok-4.7', efforts: [] }]);
  // 2.0.15's handshake does offer images and the interject method, but PugPort runs 2.x headless only.
  assert.equal(grokAcpImageSupport(jsonLines('acp-handshake.jsonl')[0]!.result), true);
  assert.equal(snapshot.capabilities.imageInput, false);
  assert.equal(snapshot.capabilities.steer, false);
  assert.equal(snapshot.grokHandshakeAttempt, undefined);
  assert.equal(started, false);
  assert.equal(snapshot.note, grokUnifiedNote);
  assert.equal(billingRead, false);
  // Recorded before the test runs used any of the Free plan's daily limit.
  assert.equal(snapshot.quota.status, 'known');
  assert.equal(snapshot.quota.windows[0]?.usedPercent, 0);
  assert.equal(snapshot.quota.windows[0]?.resetsAt, '2026-12-10T04:51:47.000Z');
  assert.equal(snapshot.subscription?.label, 'Free');
  // A 1.x listing of the same model still offers its levels.
  assert.deepEqual(grokModels(fixture('models.txt'), '1.0.106')[0]?.efforts, ['low', 'medium', 'high', 'xhigh']);
});

test('the plan usage reader asks `grok usage --json` and leaves a reply without a percentage unknown', async () => {
  const calls: string[][] = [];
  const quota = await readGrokUsageQuota(target, async (_target, args) => {
    calls.push(args);
    return { stdout: fixture('usage.json'), exitCode: 0 };
  });
  assert.deepEqual(calls, [['usage', '--json']]);
  assert.equal(quota.status, 'known');
  assert.equal(
    grokUsageQuota({ ...JSON.parse(fixture('usage.json')), usedPercent: 11.5 }).windows[0]?.usedPercent,
    11.5,
  );
  for (const reply of [
    { status: 'error', usedPercent: 10 },
    { status: 'ok', usedPercent: null },
    { status: 'ok', usedPercent: 140 },
  ])
    assert.equal(grokUsageQuota(reply).status, 'unknown');
  assert.equal((await readGrokUsageQuota(target, async () => ({ stdout: 'not json', exitCode: 0 }))).status, 'error');
});

test('2.x tool limits use the names 2.0.15 knows; 1.x keeps its arguments exactly', () => {
  const run = (version: string | undefined, input: Partial<ExecuteContext['input']>) =>
    grokExecutionArgs({ ...context([], input), runtimeVersion: version }, '/prompt.txt', 'session');
  // Recorded: 1.x names in the denylist "name no tool" on 2.0.15, and these lists leave what is shown.
  assert.match(probes['headless-legacy-toolless']!.stderr, /name no tool, so they remove nothing/);
  assert.deepEqual(probes['init-toolless-2x-final'], {
    ...probes['init-toolless-2x-final'],
    tools: [],
    stderr: '',
  });
  assert.deepEqual(probes['init-nocommands-2x-final']!.tools, ['read_file', 'search_replace', 'grep', 'write']);
  assert.equal(probes['init-nocommands-2x-final']!.stderr, '');

  const toolless = run(recordedVersion, { untrustedContent: true });
  assert.equal(
    flag(toolless, '--disallowed-tools'),
    flag(probes['init-toolless-2x-final']!.args, '--disallowed-tools'),
  );
  assert.equal(flag(toolless, '--disallowed-tools'), grokUnifiedToolDenylist.join(','));
  assert.equal(flag(toolless, '--deny'), '*');
  const noCommands = run(recordedVersion, { permissionMode: 'workspace-write', prohibitCommands: true });
  assert.equal(
    flag(noCommands, '--disallowed-tools'),
    flag(probes['init-nocommands-2x-final']!.args, '--disallowed-tools'),
  );
  assert.equal(flag(noCommands, '--tools'), 'Read,Grep,Edit,Write');

  for (const version of ['1.0.106', undefined]) {
    assert.equal(flag(run(version, { untrustedContent: true }), '--disallowed-tools'), grokToolDenylist.join(','));
    assert.equal(
      flag(run(version, { permissionMode: 'workspace-write', prohibitCommands: true }), '--disallowed-tools'),
      'Bash,Agent,MCPTool,search_tool,use_tool',
    );
  }
  // Read-only: `--tools Read,Grep` still maps on 2.0.15, but leaves the MCP meta-tools, which a run then called;
  // `--deny MCPTool` names no tool there. On 2.x the meta-tools are removed by name.
  assert.deepEqual(probes['headless-legacy-readonly']!.tools, ['read_file', 'grep', 'search_tool', 'use_tool']);
  assert.deepEqual(probes['init-readonly-2x-final']!.tools, ['read_file', 'grep']);
  assert.equal(probes['init-readonly-2x-final']!.stderr, '');
  const readOnly = run(recordedVersion, {});
  assert.equal(
    flag(readOnly, '--disallowed-tools'),
    flag(probes['init-readonly-2x-final']!.args, '--disallowed-tools'),
  );
  assert.deepEqual(readOnly, [...run('1.0.106', {}), '--disallowed-tools', 'search_tool,use_tool']);
  assert.equal(run('1.0.106', {}).includes('--disallowed-tools'), false);
});

test('the recorded 2.x headless stream gives the same events: Cursor-named tools, answer and usage', async () => {
  const events: RunEvent[] = [];
  const process = child();
  process.stdin.on('finish', () => {
    (process.stdout as PassThrough).write(fixture('headless-tools.jsonl'));
    process.emit('close', 0);
  });
  const adapter = createGrokAdapter({
    spawn: async () => process,
    targetPath: async (_target, file) => file,
    terminate: async () => undefined,
  });
  const result = await adapter.execute(context(events));
  assert.match(result.output, /pumpkin pugport-probe$/);
  const tools = events.filter((event) => event.type === 'tool' && event.data?.kind === 'nativeToolCall');
  assert.deepEqual(
    tools.filter((event) => event.data?.status !== 'inProgress').map((event) => [event.data?.tool, event.data?.status]),
    [
      ['read_file', 'completed'],
      // 2.x's shell tool may leave background work, like 1.x's Bash: its result is no proof the work ended.
      ['run_terminal_command', 'unknown'],
    ],
  );
  assert.ok(
    tools.some(
      (event) =>
        event.data?.tool === 'read_file' && /fixture\/project\/note\.txt/.test(JSON.stringify(event.data?.input)),
    ),
  );
  const usage = events.find((event) => event.type === 'usage')?.data;
  assert.equal(usage?.inputTokens, 208);
  assert.equal(usage?.outputTokens, 152);
  assert.equal(usage?.cacheReadTokens, 27648);
});

test('a recorded 2.x write task under auto writes and runs its command, and shows as edits and commands', async () => {
  // `auto` comes back as `default` in 2.0.15's init line, in every recorded auto run.
  assert.equal(probes['headless-legacy-auto-write']!.permissionMode, 'default');
  assert.equal(flag(probes['headless-legacy-auto-write']!.args, '--permission-mode'), 'auto');
  const events: RunEvent[] = [];
  const process = child();
  process.stdin.on('finish', () => {
    (process.stdout as PassThrough).write(fixture('headless-auto-write.jsonl'));
    process.emit('close', 0);
  });
  const adapter = createGrokAdapter({
    spawn: async () => process,
    targetPath: async (_target, file) => file,
    terminate: async () => undefined,
  });
  const ctx = { ...context(events, { permissionMode: 'workspace-write' as const }), approvalMode: 'auto' as const };
  const result = await adapter.execute(ctx);
  assert.match(result.output, /done$/);
  const done = events.filter(
    (event) => event.type === 'tool' && event.data?.kind === 'nativeToolCall' && event.data?.status !== 'inProgress',
  );
  assert.deepEqual(
    done.map((event) => [event.data?.tool, event.data?.status]),
    [
      ['write', 'completed'],
      ['run_terminal_command', 'unknown'],
    ],
    'neither call waited for an approval or was refused',
  );
  assert.deepEqual(
    ['write', 'search_replace', 'run_terminal_command', 'read_file', 'grep'].map((name) => activityCategory(name)),
    ['write', 'edit', 'command', 'read', 'search'],
  );
});

test('2.x keeps neither PugPort’s ACP session id nor its profile, so a 2.x run goes headless before ACP starts', async () => {
  const setup = JSON.parse(fixture('acp-session-setup.json'));
  // What 2.0.15 answered: its own session id, and an agent of its own instead of comborunner-grok.
  assert.notEqual(setup.sessionNew.result.sessionId, setup.requestedSessionId);
  assert.equal(setup.setModelWithRequestedId.error.code, -32602);
  assert.equal(setup.sessionInfo.result.result.agentName, 'grok-build-plan');
  // Replayed against PugPort's ACP client, each answer is refused before any prompt is sent.
  for (const keepId of [false, true]) {
    const process = child();
    let buffer = '';
    let prompted = false;
    const send = (packet: Record<string, unknown>) =>
      (process.stdout as PassThrough).write(`${JSON.stringify(packet)}\n`);
    process.stdin.on('data', (chunk: Buffer) => {
      buffer += chunk.toString();
      let newline: number;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const packet = JSON.parse(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        queueMicrotask(() => {
          const handshake = jsonLines('acp-handshake.jsonl');
          if (packet.method === 'initialize') send({ ...handshake[0], id: packet.id });
          else if (packet.method === '_x.ai/interject') send({ ...handshake[1], id: packet.id });
          else if (packet.method === 'authenticate') send({ ...setup.authenticate, id: packet.id });
          else if (packet.method === 'session/new') {
            const sessionId = keepId ? packet.params._meta.sessionId : setup.sessionNew.result.sessionId;
            send({ ...setup.sessionNew, id: packet.id, result: { ...setup.sessionNew.result, sessionId } });
          } else if (packet.method === '_x.ai/session/info')
            send({
              ...setup.sessionInfo,
              id: packet.id,
              result: { result: { ...setup.sessionInfo.result.result, sessionId: packet.params.sessionId } },
            });
          else if (packet.method === 'session/prompt') prompted = true;
          else if (packet.method && packet.id !== undefined) send({ jsonrpc: '2.0', id: packet.id, result: {} });
        });
      }
    });
    await assert.rejects(
      executeGrokAcp(context([]), {
        spawn: async () => process,
        terminate: async () => {
          process.emit('close', 0);
        },
        timeoutMs: 1000,
      }),
      new RegExp(keepId ? 'runtime-permission-policy-unverified' : 'native-session-identity-changed'),
    );
    assert.equal(prompted, false);
  }
  // So execute never starts ACP on 2.x: steering is reported unavailable and the run goes headless.
  const events: RunEvent[] = [];
  const steer: unknown[] = [];
  const spawned: string[][] = [];
  const headless = child();
  headless.stdin.on('finish', () => {
    (headless.stdout as PassThrough).write(fixture('headless-tools.jsonl'));
    headless.emit('close', 0);
  });
  const adapter = createGrokAdapter({
    spawn: async (_target, args) => {
      spawned.push(args);
      return headless;
    },
    targetPath: async (_target, file) => file,
    terminate: async () => undefined,
  });
  await adapter.execute({ ...context(events), registerSteer: (_handler, status) => steer.push(status) });
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0]!.includes('stdio'), false);
  assert.equal(flag(spawned[0]!, '--output-format'), 'streaming-messages-json');
  assert.equal((steer[0] as { state?: string }).state, 'unsupported');
  await assert.rejects(
    adapter.execute({
      ...context([]),
      input: {
        ...context([]).input,
        attachments: [
          { id: 'image', name: 'fixture.png', kind: 'image', path: 'never-read.png', mimeType: 'image/png', size: 1 },
        ],
      },
    }),
    /runtime-image-input-unavailable/,
  );
});

test('a cursor-agent that is Grok Build 2.x says so and is neither routed to nor counted as a second allowance', async () => {
  let started = false;
  let usageRead: unknown;
  const adapter = createCursorAdapter({
    capture: async (_target, args) => ({
      stdout: args[0] === 'status' ? fixture('cursor-agent-status.json') : fixture('cursor-agent-about.json'),
      exitCode: 0,
    }),
    spawn: async () => {
      started = true;
      throw new Error('a 2.x cursor-agent must not be started as Cursor');
    },
    terminate: async () => undefined,
    usage: async (_snapshot, identity) => {
      usageRead = identity;
    },
  });
  const snapshot = await adapter.discover({ ...target, id: 'cursor-fixture', provider: 'cursor', label: 'Cursor' });
  assert.equal(snapshot.version, '2.0.15');
  assert.equal(snapshot.status, 'error');
  assert.equal(snapshot.note, cursorIsGrokBuild);
  assert.equal(snapshot.capabilities.execute, false);
  assert.deepEqual(snapshot.models, []);
  assert.equal(snapshot.accountFingerprint, undefined);
  assert.equal(started, false);
  assert.notEqual((usageRead as { state?: string } | undefined)?.state, 'verified');
});
