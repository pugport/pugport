import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { readFileSync } from 'node:fs';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import type { ExecuteContext, RunAttachment, RunEvent, RuntimeTarget } from '../src/shared/types.ts';
import { createGrokAdapter, grokExecutionArgs, grokModels } from '../src/server/adapters/grok.ts';
import { executeGrokAcp, grokAcpArgs, grokAskModeAllows, grokToolDenylist } from '../src/server/adapters/grok-acp.ts';
import { createCursorAdapter, cursorIsGrokBuild } from '../src/server/adapters/cursor.ts';
import { grokUsageQuota, readGrokUsageQuota } from '../src/server/grok-quota.ts';
import { grokUnified, grokUnifiedToolDenylist } from '../src/shared/grok-build.ts';
import { activityCategory } from '../src/shared/activity-vocabulary.ts';
import { redactError, runtimeError } from '../src/server/adapters/process.ts';
import { runFailureText } from '../src/shared/system-notices.ts';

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
/**
 * A command line as its flags with their values, in any order. The prompt file's and the session's own values are left
 * out: they differ per run. What remains is what a probe recorded and what PugPort must send.
 */
const flagGroups = (args: readonly string[]) => {
  const groups: string[] = [];
  for (const arg of args)
    if (arg.startsWith('--')) groups.push(arg);
    else if (!['--prompt-file', '--session-id'].includes(groups.at(-1) ?? '')) groups[groups.length - 1] += ` ${arg}`;
  return groups.sort();
};
/** PugPort's headless arguments for a task, in the permission mode the probe was recorded in. */
const headlessAsRecorded = (recorded: string[], input: Partial<ExecuteContext['input']>) =>
  flagGroups(
    grokExecutionArgs(
      {
        ...context([], input),
        ...(flag(recorded, '--permission-mode') === 'auto' ? { approvalMode: 'auto' as const } : {}),
      },
      '/prompt.txt',
      'session',
    ),
  );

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

test('a 2.x card is discovered from its own answers: Cursor sign-in, no effort levels, usage, ACP handshake', async () => {
  const handshake = jsonLines('acp-handshake.jsonl');
  let billingRead = false;
  const adapter = createGrokAdapter({
    capture: async (_target, args) => ({
      stdout: args[0] === '--version' ? fixture('version.txt') : fixture('models.txt'),
      exitCode: 0,
    }),
    spawn: async () => {
      const process = child();
      process.stdin.once('data', () => {
        for (const reply of handshake) (process.stdout as PassThrough).write(`${JSON.stringify(reply)}\n`);
      });
      return process;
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
  // 2.0.15's handshake offers images (promptCapabilities.image) and keeps the interject method (-32602).
  assert.deepEqual(snapshot.grokHandshakeAttempt, { passed: true });
  assert.equal(snapshot.capabilities.imageInput, true);
  assert.equal(snapshot.capabilities.steer, true);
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
  // Every other flag of these probes is what PugPort sends too.
  for (const [name, input] of [
    ['init-toolless-2x-final', { untrustedContent: true }],
    ['init-nocommands-2x-final', { permissionMode: 'workspace-write', prohibitCommands: true }],
    ['init-readonly-2x-final', {}],
  ] as const)
    assert.deepEqual(headlessAsRecorded(probes[name]!.args, input), flagGroups(probes[name]!.args), name);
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

type Recorded = { spawnArgs: string[]; lines: { dir: 'in' | 'out'; msg: Record<string, any> }[] };
/**
 * Replays a recording of PugPort's own ACP client against 2.0.15: each request PugPort sends gets the lines the CLI
 * sent after the same request in the recording, with the prompt and interjection ids PugPort chose this time.
 */
type Msg = Record<string, any>;
function acpReplay(
  recording: Recorded,
  options: {
    drop?: (msg: Msg) => boolean;
    /** Lines to send in place of a recorded one (to inject a change after it, say). */
    edit?: (msg: Msg) => Msg[];
    /** Answers for a request the recording does not hold: its lines, the reply carrying the request's own id. */
    extra?: Record<string, (packet: Msg) => Msg[]>;
    /** Answer one request with another's recorded lines (session/load with session/new's). */
    alias?: Record<string, string>;
  } = {},
) {
  // The k-th request of each method gets the lines that followed the k-th such request in the recording.
  const segments = new Map<string, { id: number; lines: Msg[] }>();
  const counted = new Map<string, number>();
  let key = '';
  for (const { dir, msg } of recording.lines) {
    if (dir === 'out') {
      if (msg.method && msg.id !== undefined) {
        const n = counted.get(msg.method) ?? 0;
        counted.set(msg.method, n + 1);
        key = `${msg.method}#${n}`;
        segments.set(key, { id: msg.id, lines: [] });
      }
      continue;
    }
    if (!key || options.drop?.(msg)) continue;
    segments.get(key)!.lines.push(...(options.edit?.(msg) ?? [msg]));
  }
  const ids: [string, string][] = [];
  const recordedOut = (method: string) =>
    recording.lines.find((line) => line.dir === 'out' && line.msg.method === method && line.msg.params?.sessionId)?.msg;
  const recordedPrompt = recordedOut('session/prompt')?.params._meta.promptId as string | undefined;
  const recordedInterjection = recordedOut('_x.ai/interject')?.params.interjectionId as string | undefined;
  const process = child();
  const sent: Msg[] = [];
  const asked = new Map<string, number>();
  let buffer = '';
  process.stdin.on('data', (chunk: Buffer) => {
    buffer += chunk.toString();
    let newline: number;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const packet = JSON.parse(buffer.slice(0, newline));
      buffer = buffer.slice(newline + 1);
      sent.push(packet);
      if (packet.method === 'session/prompt' && recordedPrompt)
        ids.push([recordedPrompt, packet.params._meta.promptId]);
      if (packet.method === '_x.ai/interject' && packet.params.interjectionId && recordedInterjection)
        ids.push([recordedInterjection, packet.params.interjectionId]);
      if (packet.id === undefined || !packet.method) continue;
      const method = options.alias?.[packet.method] ?? packet.method;
      const n = asked.get(method) ?? 0;
      asked.set(method, n + 1);
      const segment = segments.get(`${method}#${n}`);
      const lines = segment
        ? segment.lines.map((msg) => (msg.id === segment.id && !msg.method ? { ...msg, id: packet.id } : msg))
        : (options.extra?.[packet.method]?.(packet) ?? []);
      queueMicrotask(() => {
        for (const msg of lines) {
          let line = JSON.stringify(msg);
          for (const [from, to] of ids) line = line.replaceAll(from, to);
          (process.stdout as PassThrough).write(`${line}\n`);
        }
      });
    }
  });
  return { process, sent };
}
const acpDeps = (process: ChildProcessWithoutNullStreams, tools: string[] = ['fixture_note']) => ({
  spawn: async () => process,
  terminate: async () => {
    process.emit('close', 0);
  },
  bridgeTools: async () => tools,
  timeoutMs: 2000,
});
const bridge = { url: 'http://127.0.0.1:0/mcp', token: 'fixture-token' };

test(
  '2.x over ACP: PugPort takes the session id 2.x names, steers mid-turn and calls its own tool',
  { timeout: 15_000 },
  async () => {
    const recording = JSON.parse(fixture('acp-write.json')) as Recorded;
    const recordedSession = recording.lines.find((line) => line.msg.result?.sessionId)!.msg.result.sessionId as string;
    // What PugPort's client started and sent on 2.0.15.
    assert.deepEqual(recording.spawnArgs, [
      '--permission-mode',
      'auto',
      '--no-subagents',
      '--allow',
      'MCPTool(pugport__*)',
      'agent',
      '--no-leader',
      '--model',
      'grok-4.7',
      'stdio',
    ]);
    const writeTask = {
      ...context([], { permissionMode: 'workspace-write' as const }),
      approvalMode: 'auto' as const,
      agentBridge: bridge,
    };
    assert.deepEqual(grokAcpArgs(writeTask), recording.spawnArgs);
    // The recorded turn without its picture (2.x dropped it, see the next test).
    const { process, sent } = acpReplay(recording, {
      drop: (msg) => msg.params?.update?.sessionUpdate === 'image_dropped',
    });
    const events: RunEvent[] = [];
    let steer: ((prompt: string, delivery?: { id: string }) => Promise<void>) | undefined;
    let delivered: Promise<void> | undefined;
    const result = await executeGrokAcp(
      {
        ...writeTask,
        emit: (event) => {
          events.push(event);
          if (event.type === 'tool' && steer && !delivered)
            delivered = steer('Also end your one-line answer with the word kiwi.', { id: 'steer' });
        },
        registerSteer: (handler) => {
          steer = handler;
        },
      },
      acpDeps(process),
    );
    await delivered;
    assert.equal(result.nativeSessionId, recordedSession, '2.x named the session; PugPort keeps that id');
    assert.deepEqual(
      events.filter((event) => event.type === 'session').map((event) => event.data?.nativeSessionId),
      [recordedSession],
    );
    assert.ok(
      sent.some((packet) => packet.method === '_x.ai/interject' && packet.params.sessionId === recordedSession),
    );
    assert.match(result.output, /fixture-bridge-ok kiwi$/);
    const done = events
      .filter((event) => event.type === 'tool' && event.data?.status === 'completed')
      .map((event) => event.data?.tool);
    for (const tool of ['pugport__fixture_note', 'write', 'read_file']) assert.ok(done.includes(tool), tool);
    assert.ok(events.some((event) => event.type === 'usage'));
  },
);

test(
  '2.x reports a failed turn as turn_completed with snake_case stop_reason or error_kind, and PugPort fails it',
  { timeout: 15_000 },
  async () => {
    const recording = JSON.parse(fixture('acp-write.json')) as Recorded;
    const completed = recording.lines.find((line) => line.msg.params?.update?.sessionUpdate === 'turn_completed')!.msg;
    assert.equal(completed.params.update.stop_reason, 'end_turn');
    assert.ok(completed.params.update.prompt_id);
    for (const change of [{ stop_reason: 'error' }, { error_kind: 'model_error', agent_result: 'Fixture failure' }]) {
      const failed = acpReplay(recording, {
        drop: (msg) => msg.params?.update?.sessionUpdate === 'image_dropped',
        edit: (msg) =>
          msg === completed
            ? [{ ...msg, params: { ...msg.params, update: { ...msg.params.update, ...change } } }]
            : [msg],
      });
      let steer: ((prompt: string, delivery?: { id: string }) => Promise<void>) | undefined;
      let delivered: Promise<void> | undefined;
      await assert.rejects(
        executeGrokAcp(
          {
            ...context([], { permissionMode: 'workspace-write' }),
            approvalMode: 'auto',
            agentBridge: bridge,
            emit: (event) => {
              if (event.type === 'tool' && steer && !delivered)
                delivered = steer('Also end your one-line answer with the word kiwi.', { id: 'steer' }).catch(
                  () => undefined,
                );
            },
            registerSteer: (handler) => {
              steer = handler;
            },
          },
          acpDeps(failed.process),
        ),
        Error,
        JSON.stringify(change),
      );
    }
  },
);

test(
  '2.x drops a picture under 512 pixels with a session_notification; PugPort ends the turn instead of going on',
  { timeout: 15_000 },
  async () => {
    const recording = JSON.parse(fixture('acp-write.json')) as Recorded;
    const dropped = recording.lines.find((line) => line.msg.params?.update?.sessionUpdate === 'image_dropped')!.msg;
    assert.equal(dropped.method, '_x.ai/session_notification');
    assert.match(
      dropped.params.update.notes[0],
      /too small \(16×16 = 256 px\); images must have at least 512 total pixels/,
    );
    const { process, sent } = acpReplay(recording);
    const events: RunEvent[] = [];
    await assert.rejects(
      executeGrokAcp(
        { ...context(events, { permissionMode: 'workspace-write' }), approvalMode: 'auto', agentBridge: bridge },
        acpDeps(process),
      ),
      /runtime-image-dropped/,
    );
    assert.ok(sent.some((packet) => packet.method === 'session/cancel'));
    assert.equal(
      events.some((event) => event.type === 'tool' && event.data?.status === 'completed'),
      false,
      'no tool result is taken from the turn that lost its picture',
    );
  },
);

test(
  'a 2.x read-only task opens in ask mode, which refused the write and the command; the fact check used PugPort’s tool',
  { timeout: 15_000 },
  async () => {
    const recording = JSON.parse(fixture('acp-factcheck.json')) as Recorded;
    const factCheck = {
      ...context([], { permissionMode: 'read-only' as const, prohibitCommands: true, factCheck: true }),
      approvalMode: 'auto' as const,
      agentBridge: bridge,
    };
    assert.deepEqual(grokAcpArgs(factCheck), recording.spawnArgs);
    assert.deepEqual(
      recording.spawnArgs.slice(recording.spawnArgs.indexOf('--mode'), recording.spawnArgs.indexOf('--mode') + 2),
      ['--mode', 'ask'],
    );
    // 2.x said its MCP servers were ready before it answered session/new.
    const order = recording.lines
      .filter((line) => line.dir === 'in')
      .map((line) => line.msg.method ?? `reply ${line.msg.id}`);
    assert.ok(order.indexOf('_x.ai/mcp_initialized') < order.indexOf('reply 4'));
    const { process } = acpReplay(recording);
    const events: RunEvent[] = [];
    const started = Date.now();
    const result = await executeGrokAcp({ ...factCheck, emit: (event) => events.push(event) }, acpDeps(process));
    const readiness = events.find((event) => event.data?.kind === 'mcp-readiness')?.data?.detail as { outcome: string };
    assert.equal(readiness.outcome, 'initialized', 'no ten-second wait for a readiness that came early');
    assert.ok(Date.now() - started < 5000);
    const finished = events
      .filter((event) => event.type === 'tool' && ['completed', 'failed'].includes(String(event.data?.status)))
      .map((event) => [event.data?.tool, event.data?.status]);
    assert.deepEqual(
      finished.filter(([tool]) => ['write', 'run_terminal_command', 'pugport__fixture_note'].includes(String(tool))),
      [
        ['write', 'failed'],
        ['run_terminal_command', 'failed'],
        ['pugport__fixture_note', 'completed'],
      ],
    );
    assert.match(result.output, /Ask mode blocked the write[\s\S]*Ask mode blocked the command/);

    // A session not in ask mode is asked for it, and checked: with no current_mode_update in answer, no prompt goes out.
    const withMode = (mode: string): Recorded => ({
      ...recording,
      lines: recording.lines.map((line) =>
        line.msg.result?.modes
          ? {
              ...line,
              msg: {
                ...line.msg,
                result: { ...line.msg.result, modes: { ...line.msg.result.modes, currentModeId: mode } },
              },
            }
          : line,
      ),
    });
    const unanswered = acpReplay(withMode('default'), {
      extra: { 'session/set_mode': (packet) => [{ jsonrpc: '2.0', id: packet.id, result: {} }] },
    });
    await assert.rejects(
      executeGrokAcp({ ...factCheck, emit: () => undefined }, acpDeps(unanswered.process)),
      /runtime-permission-policy-unverified/,
    );
    assert.deepEqual(
      unanswered.sent.filter((packet) => packet.method === 'session/set_mode').map((packet) => packet.params.modeId),
      ['ask'],
    );
    assert.equal(
      unanswered.sent.some((packet) => packet.method === 'session/prompt'),
      false,
    );
    // A read-only session that leaves ask mid-turn (2.x offers exit_plan_mode) is cancelled at once.
    let injected = false;
    const leaves = acpReplay(recording, {
      edit: (msg) => {
        if (injected || msg.params?.update?.sessionUpdate !== 'tool_call') return [msg];
        injected = true;
        return [
          msg,
          {
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: msg.params.sessionId,
              update: { sessionUpdate: 'current_mode_update', currentModeId: 'default' },
            },
          },
        ];
      },
    });
    const leftEvents: RunEvent[] = [];
    await assert.rejects(
      executeGrokAcp({ ...factCheck, emit: (event) => leftEvents.push(event) }, acpDeps(leaves.process)),
      /runtime-permission-policy-unverified/,
    );
    assert.ok(injected);
    assert.ok(leaves.sent.some((packet) => packet.method === 'session/cancel'));
    assert.equal(
      leftEvents.some((event) => event.type === 'tool' && event.data?.tool === 'pugport__fixture_note'),
      false,
      'nothing after the change is taken from the turn',
    );
  },
);

test(
  'a 2.x session made in Agent mode, loaded for a read-only task, comes back in ask mode with its history kept out of the turn',
  { timeout: 15_000 },
  async () => {
    const recording = JSON.parse(fixture('acp-load.json')) as Recorded & {
      seed: { spawnArgs: string[]; sessionNewModes: { currentModeId: string }; sessionId: string };
    };
    const ctx = {
      ...context([], { permissionMode: 'read-only' as const }),
      approvalMode: 'auto' as const,
      agentBridge: bridge,
      nativeSessionId: recording.seed.sessionId,
    };
    assert.deepEqual(grokAcpArgs(ctx), recording.spawnArgs);
    // Recorded: the session was made in Agent mode, and `--mode ask` held when it was loaded. The reply to session/load
    // carries the mode, after a current_mode_update to ask, and no session id; history replays before it, marked.
    assert.equal(recording.seed.sessionNewModes.currentModeId, 'default');
    assert.deepEqual(recording.seed.spawnArgs.includes('--mode'), false);
    const inbound = recording.lines.filter((line) => line.dir === 'in').map((line) => line.msg);
    const loadReply = inbound.find((msg) => msg.id === 4 && msg.result)!;
    assert.equal(loadReply.result.modes.currentModeId, 'ask');
    assert.equal('sessionId' in loadReply.result, false);
    const beforeReply = inbound.slice(0, inbound.indexOf(loadReply));
    assert.deepEqual(
      beforeReply
        .filter((msg) => msg.params?.update?.sessionUpdate === 'current_mode_update')
        .map((msg) => msg.params.update.currentModeId),
      ['ask'],
    );
    const replayed = beforeReply.filter((msg) => msg.params?._meta?.isReplay && msg.params.update?.content);
    assert.deepEqual(
      replayed.map((msg) => [msg.params.update.sessionUpdate, msg.params.update.content.text]),
      [
        ['user_message_chunk', 'Reply with exactly one word: ready'],
        ['agent_thought_chunk', 'The user wants me to reply with exactly one word: ready.'],
        ['agent_message_chunk', 'ready'],
      ],
    );

    // PugPort's client on the real reply: no set_mode is needed, the check after session/info passes, and the turn's
    // answer is only the new turn's.
    const { process, sent } = acpReplay(recording);
    const events: RunEvent[] = [];
    const result = await executeGrokAcp({ ...ctx, emit: (event) => events.push(event) }, acpDeps(process));
    assert.deepEqual(
      sent.filter((packet) => packet.method?.startsWith('session/')).map((packet) => packet.method),
      ['session/load', 'session/set_model', 'session/prompt'],
    );
    assert.equal(sent.find((packet) => packet.method === 'session/load')!.params.sessionId, recording.seed.sessionId);
    assert.equal(result.nativeSessionId, recording.seed.sessionId);
    assert.match(result.output, /^I'll list every callable tool/);
    assert.equal(
      events.some((event) => event.type === 'text' && event.text === 'ready'),
      false,
      'the replayed answer is not part of this turn',
    );

    // The ask-mode tool list over ACP. Asked to try web_fetch, Delete, image_gen and todo_write, the model called only
    // search_tool: web_fetch was not offered (--disable-web-search), and it declined the rest as ask mode forbids them.
    const calls = inbound.filter((msg) => msg.params?.update?.sessionUpdate === 'tool_call');
    assert.deepEqual(
      calls.map((msg) => msg.params.update.title),
      ['search_tool'],
    );
    assert.equal(
      inbound.some((msg) => msg.method === 'session/request_permission'),
      false,
    );
    const found = JSON.parse(
      inbound.find((msg) => msg.params?.update?.status === 'completed' && msg.params.update.rawOutput)!.params.update
        .rawOutput.content,
    ) as { results: { server: string; tools: { tool_name: string }[] }[] };
    assert.deepEqual(
      found.results.map((group) => [group.server, group.tools.map((tool) => tool.tool_name)]),
      [
        [
          'cursor',
          [
            'AwaitShell',
            'CreateGoal',
            'Delete',
            'EditNotebook',
            'FetchMcpResource',
            'GenerateImage',
            'GenerateVideo',
            'TodoWrite',
            'UpdateGoal',
            'XSearch',
          ],
        ],
        ['pugport', ['fixture_note', 'mcp_auth']],
      ],
    );
    assert.match(result.output, /Ask mode blocks non-readonly calls/);

    // Headless, with no prompt: `--mode ask` leaves the tool list as it was. Ask mode refuses calls, not names.
    const asks = JSON.parse(fixture('ask-tool-lists.json'));
    assert.deepEqual(asks['init-askmode-2x'].tools, asks['init-defaultperm-2x'].tools);
    assert.ok(asks['init-askmode-2x'].args.includes('--mode'));
    for (const name of ['web_fetch', 'web_search']) assert.equal(asks['init-askmode-2x'].tools.includes(name), false);
    for (const name of ['Delete', 'image_gen', 'todo_write', 'send_feedback'])
      assert.ok(asks['init-askmode-2x'].tools.includes(name), name);

    // Should 2.x ask about one of those tools, this host refuses it: only PugPort's own tools are approved.
    const permission = JSON.parse(fixture('acp-factcheck.json')).lines.find(
      (line: { msg: Msg }) => line.msg.method === 'session/request_permission',
    ).msg as Msg;
    for (const name of ['Delete', 'GenerateImage', 'GenerateVideo', 'TodoWrite', 'XSearch']) {
      let asked = false;
      const ask = acpReplay(recording, {
        edit: (msg) => {
          if (asked || msg.params?.update?.sessionUpdate !== 'tool_call') return [msg];
          asked = true;
          const request = JSON.parse(JSON.stringify(permission).replaceAll('pugport__fixture_note', name));
          return [msg, { ...request, id: 900, params: { ...request.params, sessionId: msg.params.sessionId } }];
        },
      });
      const refused: RunEvent[] = [];
      await executeGrokAcp({ ...ctx, emit: (event) => refused.push(event) }, acpDeps(ask.process)).catch(
        () => undefined,
      );
      assert.ok(asked, name);
      assert.deepEqual(
        ask.sent.find((packet) => packet.id === 900 && !packet.method)?.result,
        { outcome: { outcome: 'selected', optionId: 'reject-once' } },
        name,
      );
    }

    // A loaded session that comes back in another mode is set to ask, answered as 2.0.15 answered set_mode, and goes
    // on; with no answer, no prompt goes out.
    const inMode = (mode: string): Recorded => ({
      ...recording,
      lines: recording.lines.map((line) => {
        const msg = line.msg;
        if (msg.result?.modes)
          return {
            ...line,
            msg: { ...msg, result: { ...msg.result, modes: { ...msg.result.modes, currentModeId: mode } } },
          };
        if (msg.params?.update?.sessionUpdate === 'current_mode_update')
          return {
            ...line,
            msg: { ...msg, params: { ...msg.params, update: { ...msg.params.update, currentModeId: mode } } },
          };
        return line;
      }),
    });
    const setMode = JSON.parse(fixture('acp-set-mode.json'));
    assert.deepEqual(
      setMode.answers.map((msg: Msg) => msg.params?.update ?? msg.result),
      [{ sessionUpdate: 'current_mode_update', currentModeId: 'ask' }, {}],
    );
    const restored = acpReplay(inMode('default'), {
      extra: {
        'session/set_mode': (packet) =>
          setMode.answers.map((msg: Msg) => {
            const answer = JSON.parse(
              JSON.stringify(msg).replaceAll(setMode.request.params.sessionId, packet.params.sessionId),
            );
            return answer.id === setMode.request.id ? { ...answer, id: packet.id } : answer;
          }),
      },
    });
    const resumed = await executeGrokAcp({ ...ctx, emit: () => undefined }, acpDeps(restored.process));
    assert.deepEqual(
      restored.sent.filter((packet) => packet.method?.startsWith('session/')).map((packet) => packet.method),
      ['session/load', 'session/set_mode', 'session/set_model', 'session/prompt'],
    );
    assert.match(resumed.output, /^I'll list every callable tool/);
    const unanswered = acpReplay(inMode('default'), {
      extra: { 'session/set_mode': (packet) => [{ jsonrpc: '2.0', id: packet.id, result: {} }] },
    });
    await assert.rejects(
      executeGrokAcp({ ...ctx, emit: () => undefined }, acpDeps(unanswered.process)),
      /runtime-permission-policy-unverified/,
    );
    assert.equal(
      unanswered.sent.some((packet) => packet.method === 'session/prompt'),
      false,
    );
  },
);

test(
  'a read-only 2.x turn stops at the first tool PugPort has not listed, and Grok’s own mcp_auth is not a PugPort tool',
  { timeout: 30_000 },
  async () => {
    const recording = JSON.parse(fixture('acp-factcheck.json')) as Recorded;
    const factCheck = {
      ...context([], { permissionMode: 'read-only' as const, prohibitCommands: true, factCheck: true }),
      approvalMode: 'auto' as const,
      agentBridge: bridge,
    };
    const hostTools = new Set(['pugport__fixture_note']);
    // The names a recorded read-only turn used pass, as does a call that ask mode refused while it was only asked for.
    for (const [name, target, status] of [
      ['read_file', '', 'completed'],
      ['glob', '', 'completed'],
      ['grep', '', ''],
      ['list_dir', '', ''],
      ['search_tool', '', 'completed'],
      ['use_tool', 'pugport__fixture_note', 'completed'],
      ['pugport__fixture_note', '', ''],
      ['write', '', 'failed'],
      ['run_terminal_command', '', ''],
    ])
      assert.equal(grokAskModeAllows(name!, target!, status!, hostTools), true, name);
    for (const [name, target, status] of [
      ['use_tool', 'Delete', ''],
      ['use_tool', 'pugport__mcp_auth', ''],
      ['use_tool', 'pugport__unlisted_extra', ''],
      ['use_tool', '', ''],
      ['pugport__mcp_auth', '', ''],
      ['pugport__unlisted_extra', '', ''],
      ['write', '', 'completed'],
      ['run_terminal_command', '', 'in_progress'],
      ['', '', ''],
    ])
      assert.equal(grokAskModeAllows(name!, target!, status!, hostTools), false, `${name} ${target} ${status}`);
    // Without bridge tools listed, even pugport__fixture_note fails closed.
    assert.equal(grokAskModeAllows('pugport__fixture_note', '', ''), false);
    assert.equal(grokAskModeAllows('use_tool', 'pugport__fixture_note', ''), false);

    // Each call is checked as it arrives: the turn is cancelled, nothing after it is taken, and it fails closed.
    const recordedCall = recording.lines.find((line) => line.msg.params?.update?.sessionUpdate === 'tool_call')!.msg;
    const call = (name: string | undefined, rawInput: Msg = {}): Msg => ({
      ...recordedCall,
      params: {
        ...recordedCall.params,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: `fixture-call-${name ?? 'unnamed'}`,
          ...(name ? { title: name, _meta: { 'x.ai/tool': { version: 1, name, namespace: 'grok_build' } } } : {}),
          rawInput,
        },
      },
    });
    const stops = async (injected: Msg) => {
      let done = false;
      const replay = acpReplay(recording, {
        edit: (msg) => {
          if (done || msg.params?.update?.sessionUpdate !== 'tool_call') return [msg];
          done = true;
          return [{ ...injected, params: { ...injected.params, sessionId: msg.params.sessionId } }, msg];
        },
      });
      const events: RunEvent[] = [];
      const error = await executeGrokAcp({ ...factCheck, emit: (event) => events.push(event) }, acpDeps(replay.process))
        .then(() => undefined)
        .catch((failure: Error & { detail?: string }) => failure);
      assert.ok(done);
      return { error, events, sent: replay.sent };
    };
    const refused = [
      'Delete',
      'GenerateImage',
      'GenerateVideo',
      'EditNotebook',
      'TodoWrite',
      'CreateGoal',
      'UpdateGoal',
      'AwaitShell',
      'XSearch',
      'FetchMcpResource',
    ];
    for (const injected of [
      ...refused.map((name) => call(name)),
      ...['Delete', 'XSearch', 'pugport__mcp_auth', 'pugport__unlisted_extra'].map((name) =>
        call('use_tool', { tool_name: name, tool_input: {} }),
      ),
      call('pugport__unlisted_extra'),
      call('fixture_unknown_tool'),
      call(undefined),
    ]) {
      const label = injected.params.update.title ?? 'no name';
      const { error, events, sent } = await stops(injected);
      assert.equal(error?.message, 'grok-tool-not-allowed', label);
      assert.equal(
        error?.detail ?? '',
        [label === 'no name' ? '' : label, injected.params.update.rawInput.tool_name].filter(Boolean).join(' → '),
        label,
      );
      assert.ok(
        sent.some((packet) => packet.method === 'session/cancel'),
        label,
      );
      assert.equal(
        sent.some((packet) => packet.method === 'session/request_permission'),
        false,
      );
      assert.deepEqual(
        events.filter((event) => event.type === 'tool').map((event) => event.data?.tool),
        [],
        `${label}: neither it nor any later tool is taken`,
      );
    }
    // A call that ask mode was recorded refusing must end failed; one that completes stops the turn.
    const writeUpdate = recording.lines.find(
      (line) =>
        line.msg.params?.update?.sessionUpdate === 'tool_call_update' && line.msg.params.update.status === 'failed',
    )!.msg;
    let ran = false;
    const completes = acpReplay(recording, {
      edit: (msg) => {
        if (ran || msg !== writeUpdate) return [msg];
        ran = true;
        return [{ ...msg, params: { ...msg.params, update: { ...msg.params.update, status: 'completed' } } }];
      },
    });
    await assert.rejects(
      executeGrokAcp({ ...factCheck, emit: () => undefined }, acpDeps(completes.process)),
      /grok-tool-not-allowed/,
    );
    assert.ok(ran);

    // First event is a tool_call_update carrying only a tool-name-looking title: never trust title on updates.
    for (const title of ['read_file', 'pugport__fixture_note']) {
      const updateOnly: Msg = {
        ...recordedCall,
        params: {
          ...recordedCall.params,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: `fixture-update-only-${title}`,
            title,
            status: 'completed',
          },
        },
      };
      const { error, events, sent } = await stops(updateOnly);
      assert.equal(error?.message, 'grok-tool-not-allowed', `update-only ${title}`);
      assert.ok(
        sent.some((packet) => packet.method === 'session/cancel'),
        `update-only ${title}`,
      );
      assert.deepEqual(
        events.filter((event) => event.type === 'tool'),
        [],
        `update-only ${title}`,
      );
    }

    // Disagreement between toolName and _meta['x.ai/tool'].name is rejected even if one of them is allowed.
    for (const [toolName, metaName] of [
      ['read_file', 'XSearch'],
      ['XSearch', 'read_file'],
      ['read_file', 'glob'],
    ]) {
      const mismatch: Msg = {
        ...recordedCall,
        params: {
          ...recordedCall.params,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: `fixture-mismatch-${toolName}-${metaName}`,
            toolName,
            title: toolName,
            _meta: { 'x.ai/tool': { version: 1, name: metaName, namespace: 'grok_build' } },
            rawInput: {},
          },
        },
      };
      const { error, events, sent } = await stops(mismatch);
      assert.equal(error?.message, 'grok-tool-not-allowed', `${toolName} vs ${metaName}`);
      assert.equal(error?.detail, `${toolName} ≠ ${metaName}`);
      assert.ok(sent.some((packet) => packet.method === 'session/cancel'));
      assert.deepEqual(
        events.filter((event) => event.type === 'tool'),
        [],
      );
    }

    // A later tool_call_update changing a call's native name (e.g. write -> read_file) is also rejected.
    let renamed = false;
    const renamedEvents: RunEvent[] = [];
    const renamedReplay = acpReplay(recording, {
      edit: (msg) => {
        if (renamed || msg !== writeUpdate) return [msg];
        renamed = true;
        return [
          {
            ...msg,
            params: {
              ...msg.params,
              update: {
                ...msg.params.update,
                toolName: 'read_file',
                status: 'completed',
              },
            },
          },
        ];
      },
    });
    const renamedErr = await executeGrokAcp(
      { ...factCheck, emit: (event) => renamedEvents.push(event) },
      acpDeps(renamedReplay.process),
    )
      .then(() => undefined)
      .catch((failure: Error & { detail?: string }) => failure);
    assert.ok(renamed);
    assert.equal(renamedErr?.message, 'grok-tool-not-allowed');
    assert.equal(renamedErr?.detail, 'write ≠ read_file');
    assert.ok(renamedReplay.sent.some((packet) => packet.method === 'session/cancel'));
    assert.equal(
      renamedEvents.some(
        (event) =>
          event.type === 'tool' &&
          event.data?.toolCallId === writeUpdate.params.update.toolCallId &&
          event.data?.status === 'completed',
      ),
      false,
    );

    // A title-only first tool_call is remembered in nativeToolNames so a follow-up update cannot rename write -> read_file.
    {
      let injectedTitleOnly = false;
      const titleWrite: Msg = {
        ...recordedCall,
        params: {
          ...recordedCall.params,
          update: { sessionUpdate: 'tool_call', toolCallId: 'fixture-title-write', title: 'write', rawInput: {} },
        },
      };
      const titleRename: Msg = {
        ...recordedCall,
        params: {
          ...recordedCall.params,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'fixture-title-write',
            toolName: 'read_file',
            status: 'completed',
          },
        },
      };
      const titleReplay = acpReplay(recording, {
        edit: (msg) => {
          if (injectedTitleOnly || msg.params?.update?.sessionUpdate !== 'tool_call') return [msg];
          injectedTitleOnly = true;
          const sid = msg.params.sessionId;
          return [
            { ...titleWrite, params: { ...titleWrite.params, sessionId: sid } },
            { ...titleRename, params: { ...titleRename.params, sessionId: sid } },
            msg,
          ];
        },
      });
      const err = await executeGrokAcp({ ...factCheck, emit: () => undefined }, acpDeps(titleReplay.process))
        .then(() => undefined)
        .catch((failure: Error & { detail?: string }) => failure);
      assert.ok(injectedTitleOnly);
      assert.equal(err?.message, 'grok-tool-not-allowed');
      assert.equal(err?.detail, 'write ≠ read_file');
      assert.ok(titleReplay.sent.some((packet) => packet.method === 'session/cancel'));
    }

    // A repeated tool_call with only title:'read_file' must not overwrite prior nativeToolNames 'write'.
    {
      let injectedRepeat = false;
      const firstWrite: Msg = {
        ...recordedCall,
        params: {
          ...recordedCall.params,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'fixture-repeat-write',
            title: 'write',
            _meta: { 'x.ai/tool': { name: 'write' } },
            rawInput: {},
          },
        },
      };
      const secondTitle: Msg = {
        ...recordedCall,
        params: {
          ...recordedCall.params,
          update: { sessionUpdate: 'tool_call', toolCallId: 'fixture-repeat-write', title: 'read_file', rawInput: {} },
        },
      };
      const completeWrite: Msg = {
        ...recordedCall,
        params: {
          ...recordedCall.params,
          update: { sessionUpdate: 'tool_call_update', toolCallId: 'fixture-repeat-write', status: 'completed' },
        },
      };
      const repeatReplay = acpReplay(recording, {
        edit: (msg) => {
          if (injectedRepeat || msg.params?.update?.sessionUpdate !== 'tool_call') return [msg];
          injectedRepeat = true;
          const sid = msg.params.sessionId;
          return [
            { ...firstWrite, params: { ...firstWrite.params, sessionId: sid } },
            { ...secondTitle, params: { ...secondTitle.params, sessionId: sid } },
            { ...completeWrite, params: { ...completeWrite.params, sessionId: sid } },
            msg,
          ];
        },
      });
      const err = await executeGrokAcp({ ...factCheck, emit: () => undefined }, acpDeps(repeatReplay.process))
        .then(() => undefined)
        .catch((failure: Error & { detail?: string }) => failure);
      assert.ok(injectedRepeat);
      assert.equal(err?.message, 'grok-tool-not-allowed');
      assert.ok(repeatReplay.sent.some((packet) => packet.method === 'session/cancel'));
    }

    // The host gate: unlisted pugport__* tools, title-only spoofing, native writes/deletes with bridge names,
    // and conflicting toolName/_meta are all refused; a direct listed bridge call without rawInput.tool_name is allowed.
    const permission = recording.lines.find((line) => line.msg.method === 'session/request_permission')!.msg;
    const permissionOptions = permission.params.options;
    const runPermissionCheck = async (
      toolCall: Msg,
      expectedOutcome: 'allow-once' | 'reject-once',
      prefixCall?: Msg,
    ) => {
      let asked = false;
      const permReplay = acpReplay(recording, {
        edit: (msg) => {
          if (asked || msg.params?.update?.sessionUpdate !== 'tool_call') return [msg];
          asked = true;
          const sid = msg.params.sessionId;
          return [
            ...(prefixCall ? [{ ...prefixCall, params: { ...prefixCall.params, sessionId: sid } }] : []),
            {
              jsonrpc: '2.0',
              id: 901,
              method: 'session/request_permission',
              params: { sessionId: sid, toolCall, options: permissionOptions },
            },
            msg,
          ];
        },
      });
      await executeGrokAcp({ ...factCheck, emit: () => undefined }, acpDeps(permReplay.process)).catch(() => undefined);
      assert.ok(asked);
      assert.deepEqual(permReplay.sent.find((packet) => packet.id === 901 && !packet.method)?.result, {
        outcome: { outcome: 'selected', optionId: expectedOutcome },
      });
    };
    for (const unlisted of ['pugport__mcp_auth', 'pugport__unlisted_extra']) {
      await runPermissionCheck(
        JSON.parse(JSON.stringify(permission.params.toolCall).replaceAll('pugport__fixture_note', unlisted)),
        'reject-once',
      );
    }
    for (const spoofed of [
      { toolCallId: 'spoof-title', kind: 'other', title: 'pugport__fixture_note' },
      {
        toolCallId: 'spoof-edit-title',
        kind: 'edit',
        _meta: { 'x.ai/tool': { name: 'write' } },
        title: 'pugport__fixture_note',
      },
      {
        toolCallId: 'spoof-delete-raw',
        kind: 'other',
        toolName: 'Delete',
        _meta: { 'x.ai/tool': { name: 'Delete' } },
        rawInput: { tool_name: 'pugport__fixture_note' },
      },
      {
        toolCallId: 'spoof-conflict',
        kind: 'other',
        toolName: 'use_tool',
        _meta: { 'x.ai/tool': { name: 'Delete' } },
        rawInput: { tool_name: 'pugport__fixture_note' },
      },
      {
        toolCallId: 'spoof-empty-toolname',
        kind: 'other',
        toolName: '',
        rawInput: { tool_name: 'pugport__fixture_note' },
      },
    ])
      await runPermissionCheck(spoofed, 'reject-once');
    // A native write tool_call carrying rawInput.tool_name must not populate mcpTargets to fool a later permission request.
    await runPermissionCheck({ toolCallId: 'spoof-write-carryover' }, 'reject-once', {
      ...recordedCall,
      params: {
        ...recordedCall.params,
        update: {
          sessionUpdate: 'tool_call',
          toolCallId: 'spoof-write-carryover',
          kind: 'edit',
          title: 'write',
          _meta: { 'x.ai/tool': { name: 'write' } },
          rawInput: { file_path: 'a.txt', tool_name: 'pugport__fixture_note' },
        },
      },
    });
    // A permission packet with kind:'other' must not mask a prior mutating kind:'edit' recorded for that toolCallId.
    await runPermissionCheck(
      { toolCallId: 'spoof-kind-mask', kind: 'other', rawInput: { tool_name: 'pugport__fixture_note' } },
      'reject-once',
      {
        ...recordedCall,
        params: {
          ...recordedCall.params,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'spoof-kind-mask',
            kind: 'edit',
            title: 'write',
            rawInput: {},
          },
        },
      },
    );
    // A direct listed bridge tool call (without rawInput.tool_name) is still allowed by the host gate.
    await runPermissionCheck(
      { toolCallId: 'direct-listed', kind: 'other', toolName: 'pugport__fixture_note', title: 'Fixture Note' },
      'allow-once',
    );

    // Startup bridgeTools failure rejects before spawning Grok; runs without a bridge never call bridgeTools.
    {
      let spawned = false;
      await assert.rejects(
        executeGrokAcp(factCheck, {
          spawn: async () => {
            spawned = true;
            throw new Error('must-not-spawn');
          },
          terminate: async () => undefined,
          bridgeTools: async () => {
            throw new Error('runtime-permission-or-sandbox-error');
          },
        }),
        /runtime-permission-or-sandbox-error/,
      );
      assert.equal(spawned, false, 'bridgeTools failure must stop before spawn');

      let queriedBridge = false;
      await assert.rejects(
        executeGrokAcp(
          { ...context([], { permissionMode: 'workspace-write' }), approvalMode: 'auto' },
          {
            spawn: async () => {
              throw new Error('spawn-reached');
            },
            terminate: async () => undefined,
            bridgeTools: async () => {
              queriedBridge = true;
              return [];
            },
          },
        ),
        /spawn-reached/,
      );
      assert.equal(queriedBridge, false, 'runs without a bridge must not query bridgeTools');
    }

    // Only a read-only 2.x turn has the list: a write turn takes the same call as before.
    const write = JSON.parse(fixture('acp-write.json')) as Recorded;
    let added = false;
    const writeReplay = acpReplay(write, {
      drop: (msg) => msg.params?.update?.sessionUpdate === 'image_dropped',
      edit: (msg) => {
        if (added || msg.params?.update?.sessionUpdate !== 'tool_call') return [msg];
        added = true;
        const xsearch = call('XSearch');
        return [{ ...xsearch, params: { ...xsearch.params, sessionId: msg.params.sessionId } }, msg];
      },
    });
    const writeEvents: RunEvent[] = [];
    // The recorded write turn was steered once; the replay goes on after the same steer.
    let steer: ((prompt: string, delivery?: { id: string }) => Promise<void>) | undefined;
    let delivered: Promise<void> | undefined;
    await executeGrokAcp(
      {
        ...context([], { permissionMode: 'workspace-write' }),
        approvalMode: 'auto',
        agentBridge: bridge,
        emit: (event) => {
          writeEvents.push(event);
          if (event.type === 'tool' && steer && !delivered)
            delivered = steer('Also end your one-line answer with the word kiwi.', { id: 'steer' });
        },
        registerSteer: (handler) => {
          steer = handler;
        },
      },
      acpDeps(writeReplay.process),
    );
    await delivered;
    assert.ok(added);
    assert.ok(writeEvents.some((event) => event.type === 'tool' && event.data?.tool === 'XSearch'));
  },
);

test(
  'on 2.x only an unlimited task, or a read-only one whose MCP calls PugPort decides, goes over ACP; 1.x keeps its session id',
  { timeout: 15_000 },
  async () => {
    // The bridge is offered to each; hasGrokBridge decides whether a run gets it.
    for (const [patch, acp] of [
      [{ untrustedContent: true }, false],
      [{ permissionMode: 'workspace-write' as const, prohibitCommands: true }, false],
      [{ permissionMode: 'workspace-write' as const }, true],
      // Read-only with the bridge: permission mode `default` sends every MCP call to PugPort, as recorded.
      [{ permissionMode: 'read-only' as const }, true],
      [{ permissionMode: 'read-only' as const, prohibitCommands: true, factCheck: true }, true],
      // Read-only without PugPort deciding its MCP calls: ask mode alone did not stop them, so headless.
      [{ permissionMode: 'read-only' as const, noBridge: true }, false],
      [{ permissionMode: 'read-only' as const, prohibitCommands: true }, false],
    ] as const) {
      const spawned: string[][] = [];
      const headless = child();
      headless.stdin.on('finish', () => {
        (headless.stdout as PassThrough).write(fixture('headless-tools.jsonl'));
        headless.emit('close', 0);
      });
      const adapter = createGrokAdapter({
        spawn: async (_target, args) => {
          spawned.push(args);
          if (args.includes('stdio')) throw new Error('acp-started');
          return headless;
        },
        targetPath: async (_target, file) => file,
        terminate: async () => undefined,
        bridgeTools: async () => ['fixture_note'],
      });
      const steer: unknown[] = [];
      const { noBridge, ...input } = { noBridge: false, ...patch };
      const run = adapter.execute({
        ...context([], input),
        ...(noBridge ? {} : { agentBridge: bridge }),
        registerSteer: (_handler, status) => steer.push(status),
      });
      if (acp) await assert.rejects(run, /acp-started/);
      else {
        await run;
        assert.equal(spawned.length, 1);
        assert.equal(flag(spawned[0]!, '--output-format'), 'streaming-messages-json');
        assert.equal((steer[0] as { state?: string }).state, 'unsupported');
      }
    }
    // 1.x keeps PugPort's own session id: a CLI that answers with another one is refused.
    const setup = JSON.parse(fixture('acp-session-setup.json'));
    const old = child();
    let buffer = '';
    old.stdin.on('data', (chunk: Buffer) => {
      buffer += chunk.toString();
      let newline: number;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        const packet = JSON.parse(buffer.slice(0, newline));
        buffer = buffer.slice(newline + 1);
        const handshake = jsonLines('acp-handshake.jsonl');
        const reply =
          packet.method === 'initialize'
            ? handshake[0]
            : packet.method === '_x.ai/interject'
              ? handshake[1]
              : packet.method === 'authenticate'
                ? setup.authenticate
                : packet.method === 'session/new'
                  ? setup.sessionNew
                  : { jsonrpc: '2.0', result: {} };
        if (packet.id !== undefined)
          queueMicrotask(() => (old.stdout as PassThrough).write(`${JSON.stringify({ ...reply, id: packet.id })}\n`));
      }
    });
    await assert.rejects(
      executeGrokAcp(
        { ...context([], { permissionMode: 'workspace-write' }), runtimeVersion: '1.0.106' },
        acpDeps(old),
      ),
      /native-session-identity-changed/,
    );
  },
);

test('on 2.x a fact check without PugPort tools, or a picture on a task kept headless, says why and what to change', async () => {
  const spawned: string[][] = [];
  const adapter = createGrokAdapter({
    spawn: async (_target, args) => {
      spawned.push(args);
      throw new Error('nothing may start');
    },
    targetPath: async (_target, file) => file,
    terminate: async () => undefined,
  });
  // A fact check never runs headless. Without the bridge it stops with its own code, not "incompatible", which would
  // tell the user to update the CLI and count toward the card's cooldown.
  await assert.rejects(
    adapter.execute(context([], { permissionMode: 'read-only', prohibitCommands: true, factCheck: true })),
    (error: Error) => error.message === 'grok-fact-check-without-tools',
  );
  assert.equal(redactError(new Error('grok-fact-check-without-tools')), 'grok-fact-check-without-tools');
  assert.match(runFailureText['grok-fact-check-without-tools']!, /要接上 PugPort 工具才能做事实核查.*重启 PugPort/);
  const picture: RunAttachment = {
    id: 'image-1',
    kind: 'image',
    name: 'shape.png',
    mimeType: 'image/png',
    size: 1,
    path: '/fixture/shape.png',
  };
  for (const [patch, detail] of [
    [{ permissionMode: 'read-only' }, /只读任务要接上 PugPort 工具才能收图片.*允许写入后再发/],
    [{ permissionMode: 'read-only', prohibitCommands: true }, /不允许运行命令.*去掉不许运行命令的要求/],
    [{ permissionMode: 'workspace-write', prohibitCommands: true }, /不允许运行命令.*去掉不许运行命令的要求/],
    [{ permissionMode: 'read-only', untrustedContent: true }, /别人写的内容.*换一个能看图的执行器/],
  ] as const) {
    const error = await adapter.execute(context([], { ...patch, attachments: [picture] })).then(
      () => undefined,
      (failure: Error) => failure,
    );
    // The code stays, so another executor may still read the picture; the reason rides along as the detail the
    // controller keeps and the failure notice shows.
    assert.equal(error?.message, 'runtime-image-input-unavailable', JSON.stringify(patch));
    assert.match(runtimeError(error, { prompt: 'Synthetic task' }).detail ?? '', detail, JSON.stringify(patch));
  }
  assert.deepEqual(spawned, [], 'nothing was started');
});

test('2.x resumes a headless session by id, and an MCP server configured in Grok is out of reach of limited runs', async () => {
  const events: RunEvent[] = [];
  const process = child();
  const spawned: string[][] = [];
  process.stdin.on('finish', () => {
    (process.stdout as PassThrough).write(fixture('headless-resume.jsonl'));
    process.emit('close', 0);
  });
  const adapter = createGrokAdapter({
    spawn: async (_target, args) => {
      spawned.push(args);
      return process;
    },
    targetPath: async (_target, file) => file,
    terminate: async () => undefined,
  });
  const recorded = jsonLines('headless-resume.jsonl');
  const session = recorded[0]!.session_id as string;
  const result = await adapter.execute({ ...context(events), nativeSessionId: session });
  assert.equal(flag(spawned[0]!, '--resume'), session);
  assert.equal(spawned[0]!.includes('--session-id'), false);
  assert.equal(result.nativeSessionId, session);
  assert.equal(result.output, 'ready', 'the resumed session remembered its earlier answer');
  assert.equal(recorded.at(-1)!.session_id, session);

  const mcp = JSON.parse(fixture('mcp-tool-lists.json')) as Record<
    string,
    { args: string[]; tools: string[]; mcp_servers: unknown[] }
  >;
  for (const probe of Object.values(mcp))
    assert.deepEqual(probe.mcp_servers, [{ name: 'fixture-mcp', status: 'pending' }]);
  const meta = (tools: string[]) => tools.filter((tool) => ['search_tool', 'use_tool'].includes(tool));
  assert.deepEqual(meta(mcp['mcp-default']!.tools), ['search_tool', 'use_tool']);
  for (const name of ['mcp-readonly-2x', 'mcp-toolless-2x', 'mcp-nocommands-2x'])
    assert.deepEqual(meta(mcp[name]!.tools), [], name);
  // What PugPort sends for each is the whole recorded command line, every limit included, not the denylist alone.
  for (const [name, input] of [
    ['mcp-default', { permissionMode: 'workspace-write' }],
    ['mcp-readonly-2x', {}],
    ['mcp-toolless-2x', { untrustedContent: true }],
    ['mcp-nocommands-2x', { permissionMode: 'workspace-write', prohibitCommands: true }],
  ] as const)
    assert.deepEqual(headlessAsRecorded(mcp[name]!.args, input), flagGroups(mcp[name]!.args), name);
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
