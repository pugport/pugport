import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { spawn as nativeSpawn } from 'node:child_process';
import { ensureGrokBotRunning } from '../src/server/external-agents/grok-desktop.ts';
import { grokWindowAction, startGrokBot } from '../src/electron/grok-bot-launch.ts';
import type {
  ChildProcess,
  ChildProcessWithoutNullStreams,
  SpawnOptions,
  spawn,
} from '../src/server/platform/test-process.ts';
import { currentHost, type Host } from '../src/server/platform/host.ts';
import { fakeHost, fakeTree } from './helpers/fake-host.ts';
import { electronModule } from './helpers/electron-harness.ts';

test('main launches only the default Grok Bot path with a clean detached environment and a bounded hidden minimizer', async () => {
  const executable = 'C:\\Synthetic\\Programs\\Grok Bot\\Grok Bot.exe';
  const host = fakeHost('win32', {
    env: {
      LOCALAPPDATA: 'C:\\Synthetic',
      electron_run_as_node: '1',
      PUGPORT_WEB_BRIDGE: '1',
      COMBORUNNER_PORT: '4317',
      AGENT_STUDIO_PORT: '4317',
      Path: 'synthetic',
    },
    fs: fakeTree({ [executable]: 'file' }),
  });
  let unrefs = 0;
  let helpers = 0;
  const launch = ((command: string, args: readonly string[] | undefined, options?: SpawnOptions) => {
    assert.deepEqual(options?.env, { LOCALAPPDATA: 'C:\\Synthetic', Path: 'synthetic' });
    if (command === executable) {
      assert.equal(options?.stdio, 'ignore');
      assert.deepEqual(args, []);
      assert.equal(options?.detached, true);
      assert.equal(options?.windowsHide, undefined);
    } else {
      helpers++;
      assert.equal(options?.windowsHide, true);
      assert.match(command, /System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/);
      assert.equal(options?.detached, undefined);
      assert.equal(options?.timeout, 40_000);
      assert.deepEqual(options?.stdio, ['pipe', 'pipe', 'ignore']);
      assert.deepEqual(args?.slice(0, -1), [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-WindowStyle',
        'Hidden',
        '-EncodedCommand',
      ]);
      const script = Buffer.from(args!.at(-1)!, 'base64').toString('utf16le');
      assert.match(script, /Get-Process -Id 123/);
      assert.match(script, /ToUnixTimeMilliseconds/);
      assert.match(script, /AddSeconds\(25\)/);
      assert.match(script, /ShowWindow\(\$hwnd, 7\)/);
      assert.match(script, /GetForegroundWindow\(\) -eq \$foreground/);
    }
    const child = Object.assign(new EventEmitter(), {
      pid: 123,
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      unref: () => {
        unrefs++;
      },
    });
    queueMicrotask(() => child.emit('spawn'));
    return child;
  }) as unknown as typeof spawn;
  await startGrokBot(host, launch);
  assert.equal(unrefs, 2);
  assert.equal(helpers, 1);
  assert.equal(host.env.electron_run_as_node, '1');
  await assert.rejects(
    startGrokBot(host, (() => {
      const child = new EventEmitter();
      queueMicrotask(() => child.emit('error', new Error('synthetic launch failure')));
      return child;
    }) as unknown as typeof spawn),
    /synthetic launch failure/,
  );
  await assert.rejects(
    startGrokBot(fakeHost('win32'), () => assert.fail('missing executable must not launch')),
    /not found/,
  );
});

for (const phase of ['before check', 'during check', 'poll', 'reconnect'] as const) {
  test(`stopping ${phase} cancels desktop preflight without further starts or polls`, async () => {
    let stopped = phase === 'before check';
    let checks = 0;
    let starts = 0;
    let clock = 0;
    assert.equal(
      await ensureGrokBotRunning({
        platform: 'win32',
        stopped: () => stopped,
        isRunning: async () => {
          checks++;
          if (phase === 'during check') stopped = true;
          return phase === 'reconnect' && checks > 1;
        },
        start: async () => {
          starts++;
        },
        now: () => clock,
        sleep: async (ms) => {
          clock += ms;
          stopped = true;
        },
      }),
      false,
    );
    assert.equal(starts, phase === 'poll' || phase === 'reconnect' ? 1 : 0);
    assert.equal(checks, phase === 'before check' ? 0 : phase === 'during check' ? 1 : 2);
    assert.equal(clock, phase === 'poll' ? 1000 : phase === 'reconnect' ? 5000 : 0);
  });
}

test('a Grok Bot process that exits during reconnect does not pass preflight', async () => {
  const states = [false, true, false];
  const waits: number[] = [];
  assert.equal(
    await ensureGrokBotRunning({
      platform: 'win32',
      isRunning: async () => states.shift()!,
      start: async () => {},
      sleep: async (ms) => {
        waits.push(ms);
      },
    }),
    false,
  );
  assert.deepEqual(waits, [5000]);
});

for (const failure of ['throw', 'error', 'timeout'] as const) {
  test(`window helper ${failure} does not delay or reject the successful desktop launch`, async () => {
    const executable = 'C:\\Synthetic\\Programs\\Grok Bot\\Grok Bot.exe';
    const host = fakeHost('win32', {
      env: { LOCALAPPDATA: 'C:\\Synthetic' },
      fs: fakeTree({ [executable]: 'file' }),
    });
    let helper: EventEmitter | undefined;
    let posts = 0;
    const started = startGrokBot(host, ((command: string) => {
      if (command !== executable && failure === 'throw') throw new Error('synthetic helper failure');
      const child = Object.assign(new EventEmitter(), {
        pid: 123,
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        unref() {},
      });
      if (command === executable) queueMicrotask(() => child.emit('spawn'));
      else helper = child;
      return child;
    }) as unknown as typeof spawn).then(() => {
      posts++;
    });
    await started;
    assert.equal(posts, 1, 'the send path continues before the helper finishes');
    if (failure === 'error') helper!.emit('error', new Error('synthetic PowerShell failure'));
    if (failure === 'timeout') helper!.emit('exit', null, 'SIGTERM');
    helper?.emit('close');
  });
}

for (const scenario of ['appears', 'old', 'focus', 'switched', 'switched back', 'background', 'new name'] as const) {
  test(`fake window management: ${scenario}`, async () => {
    const executable = 'C:\\Synthetic\\Programs\\Grok Bot\\Grok Bot.exe';
    const host = fakeHost('win32', { env: { LOCALAPPDATA: 'C:\\Synthetic' }, fs: fakeTree({ [executable]: 'file' }) });
    const commands: { window?: string; pid?: number; refocus: boolean }[] = [];
    const helper = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      unref() {},
      kill() {
        assert.fail('valid fake snapshots must not kill the helper');
      },
    });
    helper.stdin.on('data', (line) => commands.push(JSON.parse(line.toString())));
    await startGrokBot(
      host,
      ((command: string) => {
        if (command !== executable) return helper;
        const child = Object.assign(new EventEmitter(), { pid: 123, unref() {} });
        queueMicrotask(() => child.emit('spawn'));
        return child;
      }) as unknown as typeof spawn,
      scenario === 'background' ? undefined : Buffer.from([200, 1, 0, 0]),
    );
    const foregroundPid = ['focus', 'switched back', 'background'].includes(scenario)
      ? 123
      : scenario === 'switched'
        ? 999
        : 456;
    const foreground = foregroundPid === 123 ? '789' : foregroundPid === 999 ? '999' : '456';
    if (scenario === 'switched back')
      helper.stdout.write(JSON.stringify({ foreground: '999', foregroundPid: 999, processes: [] }) + '\n');
    const target = {
      pid: scenario === 'old' || scenario === 'new name' ? 222 : 123,
      name: 'Grok Bot',
      startedAt: scenario === 'old' ? 0 : Date.now() + 1000,
      window: '789',
    };
    helper.stdout.write(
      JSON.stringify({
        foreground,
        foregroundPid,
        processes: [
          { pid: 222, name: 'Grok Bot', startedAt: 0, window: '111' },
          { ...target, window: '0' },
        ],
      }) + '\n',
    );
    helper.stdout.write(JSON.stringify({ foreground, foregroundPid, processes: [target] }) + '\n');
    helper.stdout.write(JSON.stringify({ foreground, foregroundPid, processes: [target] }) + '\n');
    const minimized = commands.filter((action) => action.window);
    assert.equal(minimized.length, scenario === 'old' ? 0 : 1);
    if (scenario !== 'old')
      assert.deepEqual(minimized[0], { window: '789', pid: target.pid, refocus: scenario === 'focus' });
    assert.equal(commands.filter((action) => action.refocus).length, scenario === 'focus' ? 1 : 0);
    helper.emit('close');
  });
}

test('a similarly named process is not a newly launched Grok Bot', () => {
  assert.equal(
    grokWindowAction(123, 1000, '456', true, {
      foreground: '456',
      foregroundPid: 456,
      processes: [{ pid: 999, name: 'Other Grok Bot', startedAt: 2000, window: '789' }],
    }).target,
    undefined,
  );
});

/** A real window helper process: bounded waits, and on timeout a report of what it did so far. */
class WatchedHelper {
  readonly started = Date.now();
  readonly lines: string[] = [];
  readonly sent: string[] = [];
  stderr = '';
  exit?: string;
  private closed = false;
  private readonly changed = new EventEmitter();

  constructor(readonly child: ChildProcessWithoutNullStreams) {
    const changed = () => this.changed.emit('change');
    createInterface({ input: child.stdout }).on('line', (line) => {
      this.lines.push(line);
      changed();
    });
    child.stderr.setEncoding('utf8').on('data', (text: string) => {
      this.stderr = (this.stderr + text).slice(-4000);
      changed();
    });
    child.once('exit', (code, signal) => {
      this.exit = `exited with code ${code}, signal ${signal}`;
      changed();
    });
    child.once('error', (error) => {
      this.exit ??= `failed to run: ${error.message}`;
      changed();
    });
    child.once('close', () => {
      this.closed = true;
      changed();
    });
    const write = child.stdin.write.bind(child.stdin) as (chunk: string) => boolean;
    child.stdin.write = ((chunk: string) => {
      this.sent.push(chunk.trim());
      return write(chunk);
    }) as typeof child.stdin.write;
  }

  report(heading: string) {
    return [
      `window helper: ${heading} (${Date.now() - this.started} ms after start)`,
      `process ${this.child.pid ?? 'without pid'}: ${this.exit ?? 'still running'}`,
      `stdout lines: ${this.lines.length}, last: ${this.lines.at(-1) ?? '(none)'}`,
      `last action sent: ${this.sent.at(-1) ?? '(none)'}`,
      `stderr: ${this.stderr.trim() || '(empty)'}`,
    ].join('\n');
  }

  until(phase: string, ms: number, done: () => boolean) {
    return new Promise<void>((resolve, reject) => {
      const finish = (error?: Error) => {
        clearTimeout(timer);
        this.changed.off('change', check);
        if (error) reject(error);
        else resolve();
      };
      const check = () => {
        if (done()) finish();
        else if (this.closed) finish(new Error(this.report(`closed before ${phase}`)));
      };
      const timer = setTimeout(() => finish(new Error(this.report(`no ${phase} within ${ms} ms`))), ms);
      this.changed.on('change', check);
      check();
    });
  }

  /** Ends the helper and anything it started, then releases the pipes, whether or not it finished. */
  async stop() {
    if (!this.exit && this.child.pid) {
      if (process.platform === 'win32') {
        // A process the helper started can keep its pipes open after the helper itself is gone.
        const tree = nativeSpawn(
          join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe'),
          ['/pid', String(this.child.pid), '/t', '/f'],
          { windowsHide: true, stdio: 'ignore', timeout: 10_000 },
        );
        await new Promise((resolve) => tree.once('close', resolve).once('error', resolve));
      }
      this.child.kill('SIGKILL');
      await this.until('exit after stop', 5_000, () => !!this.exit).catch(() => {});
    }
    this.child.stdin.destroy();
    this.child.stdout.destroy();
    this.child.stderr.destroy();
  }
}

/** startGrokBot on a synthetic Windows host; `spawnHelper` starts the real window helper process. */
async function launchWatchedHelper(
  spawnHelper: (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess,
) {
  const executable = 'C:\\Synthetic\\Programs\\Grok Bot\\Grok Bot.exe';
  const host = fakeHost('win32', { env: { LOCALAPPDATA: 'C:\\Synthetic' }, fs: fakeTree({ [executable]: 'file' }) });
  let helper: WatchedHelper | undefined;
  let failure: unknown;
  await startGrokBot(
    host,
    ((command: string, args: readonly string[], options: SpawnOptions) => {
      if (command === executable) {
        const child = Object.assign(new EventEmitter(), { pid: 123, unref() {} });
        queueMicrotask(() => child.emit('spawn'));
        return child;
      }
      try {
        helper = new WatchedHelper(spawnHelper(command, args, options) as ChildProcessWithoutNullStreams);
        return helper.child;
      } catch (error) {
        // startGrokBot swallows helper failures (best effort), which would hide a failed assertion here.
        failure = error;
        throw error;
      }
    }) as unknown as typeof spawn,
    Buffer.from([200, 1, 0, 0]),
  );
  if (failure) throw failure;
  assert.ok(helper, 'startGrokBot did not start the window helper');
  return helper;
}

const standInHelper = `
process.stderr.write('stand-in started\\n');
console.log(JSON.stringify({ foreground: '456', foregroundPid: 456, processes: [{ pid: 123, name: 'Grok Bot', startedAt: Date.now(), window: '789' }] }));
require('node:readline').createInterface({ input: process.stdin }).once('line', (line) => {
  process.stderr.write('read ' + line + '\\n', () => process.argv[1] === 'stall' || process.exit(0));
});`;

for (const scenario of ['exits', 'stall'] as const)
  test(`window helper watcher with a stand-in helper that ${scenario === 'exits' ? 'exits' : 'stalls'}: bounded wait, report and cleanup`, async () => {
    const helper = await launchWatchedHelper(() =>
      nativeSpawn(process.execPath, ['-e', standInHelper, scenario], { stdio: 'pipe' }),
    );
    try {
      await helper.until('first window snapshot', 30_000, () => helper.lines.length > 0);
      await helper.until('echo of the action', 30_000, () => /^read /m.test(helper.stderr));
      assert.deepEqual(JSON.parse(helper.sent[0]), { window: '789', pid: 123, refocus: false });
      if (scenario === 'exits') {
        await helper.until('exit', 30_000, () => !!helper.exit);
        assert.match(helper.exit!, /code 0,/);
      } else
        await assert.rejects(
          helper.until('exit', 300, () => !!helper.exit),
          (error: Error) => {
            assert.match(error.message, /^window helper: no exit within 300 ms \(\d+ ms after start\)$/m);
            assert.match(error.message, /^process \d+: still running$/m);
            assert.match(error.message, /^stdout lines: 1, last: \{"foreground":"456"/m);
            assert.match(error.message, /^last action sent: \{"window":"789","pid":123,"refocus":false\}$/m);
            assert.match(error.message, /^stderr: stand-in started\r?\nread \{"window":"789"/m);
            return true;
          },
        );
    } finally {
      await helper.stop();
    }
    assert.ok(helper.exit);
    assert.ok(helper.child.stdin.destroyed && helper.child.stdout.destroyed && helper.child.stderr.destroyed);
  });

// A PowerShell class stands in for the native window class, so the test needs no C# compiler. The trace lines on stderr
// show how far the script got when a run times out.
function fakeWindowScript(script: string) {
  const fake = script
    .replace(
      /^\$ErrorActionPreference = 'Stop'\r?\n/m,
      (line) =>
        `${line}[Console]::Error.WriteLine('trace=started interactive=' + [Environment]::UserInteractive + ' session=' + [Diagnostics.Process]::GetCurrentProcess().SessionId)\n`,
    )
    .replace(
      /Add-Type @'[\s\S]*?'@/,
      () => `class GrokWindow {
  static [bool] IsWindowVisible([IntPtr]$hwnd) { return $hwnd.ToInt64() -eq 789 }
  static [IntPtr] GetForegroundWindow() { return [IntPtr]::new(789) }
  static [uint32] GetWindowThreadProcessId([IntPtr]$hwnd, [ref]$processId) { $processId.Value = [uint32]123; return 1 }
  static [bool] ShowWindow([IntPtr]$hwnd, [int]$command) { [Console]::Error.WriteLine('minimize=' + $hwnd + ':' + $command); return $true }
  static [bool] SetForegroundWindow([IntPtr]$hwnd) { [Console]::Error.WriteLine('focus=' + $hwnd); return $true }
}`,
    )
    .replace(
      /  \$targets = .*\r?\n/,
      () => `  $exited = [PSCustomObject]@{ Id = 999; ProcessName = 'Grok Bot'; MainWindowHandle = [IntPtr]::new(789) }
  $exited | Add-Member -MemberType ScriptProperty -Name StartTime -Value { throw 'synthetic process exited' }
  $targets = @($exited, [PSCustomObject]@{ Id = 123; ProcessName = 'Grok Bot'; StartTime = [DateTime]::Now; MainWindowHandle = [IntPtr]::new(789) })
`,
    )
    .replace(
      /  \$line = \[Console\]::ReadLine\(\)\r?\n/,
      (line) =>
        `  [Console]::Error.WriteLine('trace=snapshot written')\n${line}  [Console]::Error.WriteLine('trace=read ' + $line)\n`,
    );
  assert.doesNotMatch(fake, /DllImport|user32|Get-Process/);
  assert.equal(fake.match(/trace=/g)?.length, 3);
  return fake;
}

/** Session, CPU time and window title of a stuck helper: they tell a blocked PowerShell from a busy one. */
function tasklistRow(pid: number) {
  return new Promise<string>((resolve) => {
    let output = '';
    const tasklist = nativeSpawn(
      join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tasklist.exe'),
      ['/v', '/fo', 'csv', '/fi', `PID eq ${pid}`],
      { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], timeout: 10_000 },
    );
    tasklist.stdout.setEncoding('utf8').on('data', (text: string) => (output += text));
    tasklist.stderr.setEncoding('utf8').on('data', (text: string) => (output += text));
    tasklist.once('error', (error) => resolve(`failed: ${error.message}`));
    tasklist.once('close', (code) => resolve(output.trim() || `exited with code ${code} and no output`));
  });
}

test(
  'hidden PowerShell adapter skips an exited process and uses fake window APIs to minimize and refocus once',
  { skip: process.platform !== 'win32', timeout: 120_000 },
  async () => {
    const helper = await launchWatchedHelper((command, args, options) => {
      assert.equal(options.windowsHide, true);
      assert.equal(options.timeout, 40_000);
      assert.deepEqual(options.env, { LOCALAPPDATA: 'C:\\Synthetic' });
      const script = fakeWindowScript(Buffer.from(args.at(-1)!, 'base64').toString('utf16le'));
      return nativeSpawn(command, [...args.slice(0, -1), Buffer.from(script, 'utf16le').toString('base64')], {
        ...options,
        // The synthetic host has a single variable; the desktop app hands PowerShell its full environment.
        env: process.env,
        // stderr carries the fake window calls and the trace lines for a timeout report.
        stdio: ['pipe', 'pipe', 'pipe'],
        // Each phase below has its own limit, and a stuck helper must still be running when it is examined.
        timeout: undefined,
      });
    });
    try {
      await helper
        .until('first window snapshot', 30_000, () => helper.lines.length > 0)
        .catch(async (error: Error) => {
          if (helper.exit) throw error;
          const state = await tasklistRow(helper.child.pid!);
          // If PowerShell only runs the script once stdin closes, the second report shows it.
          helper.child.stdin.end();
          await helper.until('exit after stdin closed', 5_000, () => !!helper.exit).catch(() => {});
          throw new Error([error.message, `tasklist: ${state}`, helper.report('5 s after closing stdin')].join('\n'));
        });
      await helper.until('exit', 10_000, () => !!helper.exit);
      assert.match(helper.exit!, /code 0,/, helper.report('did not exit cleanly'));
      assert.deepEqual(
        helper.stderr.split(/\r?\n/).filter((line) => /^(minimize|focus)=/.test(line)),
        ['minimize=789:7', 'focus=456'],
        helper.report('unexpected window calls'),
      );
    } finally {
      await helper.stop();
    }
  },
);

test('tasklist allows ten seconds, matches the exact image and never launches without a main callback', async (t) => {
  let output = '"Grok Bot.exe","123","Console","1","10,000 K"';
  const run = t.mock.method(currentHost(), 'run', (async (file, args, options) => {
    assert.match(file, /System32[\\/]tasklist\.exe$/);
    assert.deepEqual(args, ['/FI', 'IMAGENAME eq Grok Bot.exe', '/FO', 'CSV', '/NH']);
    assert.equal(options?.timeout, 10_000);
    assert.equal(options?.windowsHide, true);
    return { stdout: output, stderr: '' };
  }) satisfies Host['run']);
  assert.equal(await ensureGrokBotRunning({ platform: 'win32' }), true);
  output = '"Other Grok Bot.exe","123"';
  assert.equal(await ensureGrokBotRunning({ platform: 'win32' }), false);
  assert.equal(run.mock.calls.length, 2);
});

test('test mode refuses the real Grok Bot launcher', async () => {
  await assert.rejects(startGrokBot(), /refused Grok Bot launch/);
});

test('main bridge dispatches minimized start without opening a protocol or a browser', async () => {
  let launches = 0;
  let fail: string | undefined;
  const { WebBridge } = await electronModule(
    'src/electron/web-bridge.ts',
    {
      shell: {
        openExternal() {
          assert.fail('must not activate protocol');
        },
      },
      BrowserWindow: class {
        constructor() {
          assert.fail('must not create browser');
        }
      },
    },
    {
      syntheticLaunch: async (_host: unknown, _launch: unknown, handle: Buffer) => {
        assert.equal(handle.readUInt32LE(), 456);
        launches++;
        if (fail) throw Object.assign(new Error('synthetic failure'), { name: fail });
      },
    },
    {
      './grok-bot-launch.ts': 'export const startGrokBot = globalThis.syntheticLaunch;',
    },
  );
  const bridge = new WebBridge({
    port: 1234,
    mainWindow: () => ({
      isDestroyed: () => false,
      isFocused: () => true,
      getNativeWindowHandle: () => Buffer.from([200, 1, 0, 0]),
    }),
  });
  const request = { action: 'desktop-start-minimized', agentId: 'grok-bot', url: 'arbitrary ignored input' };
  assert.equal((await bridge.handle(request)).ok, true);
  fail = 'Error';
  assert.deepEqual({ ...(await bridge.handle(request)) }, { ok: false, code: 'error' });
  fail = 'GrokBotNotInstalledError';
  assert.deepEqual({ ...(await bridge.handle(request)) }, { ok: false, code: 'not-installed' });
  assert.equal((await bridge.handle({ ...request, agentId: 'muse' })).ok, false);
  bridge.dispose();
  assert.equal((await bridge.handle(request)).code, 'closed');
  assert.equal(launches, 3);
});
