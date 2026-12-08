import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  launcherThreadSpawn,
  ThreadChildProcess,
  useLauncherThread,
  type WorkerMessage,
} from '../src/server/platform/launcher-thread.ts';
import { createLaunchRelay } from '../src/server/platform/launcher-relay.ts';

// Windows backends create CLI processes on the launcher thread (src/server/platform/launcher-thread.ts). These checks
// turn it on with a Windows host on every platform, so CI checks the same relay on Windows, macOS and Linux; only the
// loss of a thread with a CLI still running is checked on Windows alone (see that test).
const execFileAsync = promisify(execFile);
const root = fileURLToPath(new URL('..', import.meta.url));
const processModule = new URL('../src/server/adapters/process.ts', import.meta.url).href;
const launcherModule = new URL('../src/server/platform/launcher-thread.ts', import.meta.url).href;
const auditModule = new URL('../src/server/adapters/execution-audit.ts', import.meta.url).href;

function fixtureDirectory(t: { after: (fn: () => void) => void }) {
  const directory = mkdtempSync(join(tmpdir(), 'launcher-thread-'));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return directory;
}

// Each case runs in a fresh process: the shutdown gate in process.ts is one-way.
async function isolated(script: string, execArgv: string[] = [], timeout = 60_000) {
  const { stdout } = await execFileAsync(
    process.execPath,
    [...execArgv, '--import', 'tsx', '--input-type=module', '-e', script],
    { cwd: root, timeout, windowsHide: true, maxBuffer: 1024 * 1024 },
  );
  return JSON.parse(stdout.trim().split('\n').at(-1)!) as Record<string, unknown>;
}

const cli = String.raw`
const mode = process.argv[2];
if (mode === 'echo') {
  process.stderr.write('ready\n');
  let buffer = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buffer += chunk;
    for (let at; (at = buffer.indexOf('\n')) >= 0; buffer = buffer.slice(at + 1))
      process.stdout.write(JSON.stringify({ echo: buffer.slice(0, at).toUpperCase() }) + '\n');
  });
  process.stdin.on('end', () => (process.exitCode = 7));
} else if (mode === 'big') {
  const line = Buffer.alloc(1024, 'abcdefghijklmnopqrstuvwxyz0123456789');
  let left = 3 * 1024;
  const pump = () => {
    while (left > 0) if (left--, !process.stdout.write(line)) return void process.stdout.once('drain', pump);
  };
  pump();
} else if (mode === 'small') {
  process.stdout.write('x'.repeat(100));
} else if (mode === 'hang') {
  process.stdin.resume();
  setInterval(() => {}, 1000);
} else if (mode === 'tick') {
  // Live output every 50 ms, and an answer to each line of input.
  setInterval(() => process.stdout.write('tick\n'), 50);
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => process.stdout.write('got ' + chunk));
} else if (mode === 'tree') {
  const grandchild = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  process.stdout.write(JSON.stringify({ grandchild: grandchild.pid }) + '\n');
  process.stdin.resume();
  setInterval(() => {}, 1000);
}
`;

test('macOS and Linux keep launching on the calling thread', () => {
  for (const platform of ['darwin', 'linux'] as const) {
    useLauncherThread({ platform });
    assert.equal(launcherThreadSpawn(), undefined);
  }
});

// Every observable result the adapters rely on, for one launch mode.
function scenarios(directory: string, thread: boolean) {
  return `
    import { once } from 'node:events';
    import { createHash } from 'node:crypto';
    import { spawnTarget, terminateProcess, shutdownOwnedProcesses } from ${JSON.stringify(processModule)};
    import { auditNativeProcess } from ${JSON.stringify(auditModule)};
    import { useLauncherThread, closeLauncherThread } from ${JSON.stringify(launcherModule)};
    if (${thread}) useLauncherThread({ platform: 'win32' });
    const script = ${JSON.stringify(join(directory, 'cli.cjs'))};
    const target = { id: 'mock', provider: 'codex', label: 'Mock', environment: 'native', enabled: true, command: process.execPath, args: [script] };
    const timeout = (ms) => new Promise((resolve) => setTimeout(() => resolve('timeout'), ms).unref());
    const result = {};

    {
      const child = await spawnTarget(target, ['echo']);
      const events = [];
      child.on('exit', (code, signal) => events.push(['exit', code, signal]));
      child.on('close', (code, signal) => events.push(['close', code, signal]));
      let stdout = '', stderr = '';
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk) => (stdout += chunk));
      child.stderr.on('data', (chunk) => (stderr += chunk));
      const written = await new Promise((resolve) => child.stdin.write('hello\\nworld\\n', (error) => resolve(error ?? null)));
      child.stdin.end();
      await once(child, 'close');
      result.echo = { pid: typeof child.pid, written, stdout, stderr, events, exitCode: child.exitCode, signalCode: child.signalCode, stdinDestroyed: child.stdin.destroyed };
      result.lateWrite = await new Promise((resolve) => {
        child.stdin.once('error', () => {});
        child.stdin.write('late\\n', (error) => resolve(error ? 'error' : 'written'));
      });
    }
    {
      const child = await spawnTarget(target, ['big']);
      const hash = createHash('sha256');
      let bytes = 0;
      let paused = false;
      child.stdout.on('data', (chunk) => {
        hash.update(chunk);
        bytes += chunk.length;
        if (!paused) {
          // A slow reader: the relay must hold the rest back, then deliver it whole and in order.
          paused = true;
          child.stdout.pause();
          setTimeout(() => child.stdout.resume(), 200);
        }
      });
      const [code] = await once(child, 'close');
      result.big = { bytes, sha256: hash.digest('hex'), code };
    }
    {
      // Node resumes stdio nobody reads once the process exits, so 'close' still comes.
      const child = await spawnTarget(target, ['small']);
      result.unread = await Promise.race([once(child, 'close').then(([code]) => code), timeout(15000)]);
    }
    {
      const child = await spawnTarget(target, ['hang']);
      const closed = once(child, 'close');
      const killed = child.kill();
      await closed;
      result.kill = { killed, flag: child.killed, exited: child.exitCode !== null || child.signalCode !== null, again: child.kill() };
    }
    {
      const child = await spawnTarget(target, ['tree']);
      child.stdout.setEncoding('utf8');
      const [line] = await once(child.stdout, 'data');
      const { grandchild } = JSON.parse(line);
      await terminateProcess(child);
      let alive = true;
      for (let tries = 0; tries < 50 && alive; tries++) {
        try { process.kill(grandchild, 0); await timeout(100); } catch { alive = false; }
      }
      result.tree = { childExited: child.exitCode !== null || child.signalCode !== null, grandchildAlive: alive };
    }
    {
      // The run audit records the process ID at start and at exit.
      const events = [];
      const ctx = { target, input: { projectPath: process.cwd() }, emit: (event) => events.push(event) };
      const child = await spawnTarget(target, ['echo']);
      auditNativeProcess(ctx, child, ['echo'], 'test');
      child.stderr.resume();
      child.stdout.resume();
      child.stdin.end();
      await once(child, 'close');
      result.audit = events.map((event) => [event.data.kind, event.data.detail.pid === child.pid && typeof child.pid]);
    }
    result.missingFolder = await spawnTarget(target, ['echo'], { cwd: ${JSON.stringify(join(directory, 'missing'))} }).then(
      () => 'started',
      (error) => error.code ?? error.message,
    );
    ${
      process.platform === 'win32'
        ? `{
      // A .cmd wrapper goes through cmd.exe with verbatim arguments.
      const wrapper = ${JSON.stringify(join(directory, 'cli.cmd'))};
      const child = await spawnTarget({ ...target, command: wrapper, args: [] }, ['echo']);
      let stdout = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => (stdout += chunk));
      child.stderr.resume();
      child.stdin.end('wrapped\\n');
      const [code] = await once(child, 'close');
      result.wrapper = { stdout, code };
    }`
        : ''
    }
    await shutdownOwnedProcesses();
    await closeLauncherThread();
    process.stdout.write(JSON.stringify(result));
  `;
}

test(
  'the launcher thread relays a CLI exactly like a launch on the calling thread',
  { timeout: 180_000 },
  async (t) => {
    const directory = fixtureDirectory(t);
    writeFileSync(join(directory, 'cli.cjs'), cli);
    writeFileSync(join(directory, 'cli.cmd'), `@"${process.execPath}" "${join(directory, 'cli.cjs')}" %*\r\n`);
    const direct = await isolated(scenarios(directory, false));
    const thread = await isolated(scenarios(directory, true));
    assert.deepEqual(thread, direct);
    assert.deepEqual(thread.echo, {
      pid: 'number',
      written: null,
      stdout: '{"echo":"HELLO"}\n{"echo":"WORLD"}\n',
      stderr: 'ready\n',
      events: [
        ['exit', 7, null],
        ['close', 7, null],
      ],
      exitCode: 7,
      signalCode: null,
      stdinDestroyed: true,
    });
    assert.equal(thread.lateWrite, 'error');
    assert.deepEqual(thread.big, {
      bytes: 3 * 1024 * 1024,
      sha256: (direct.big as { sha256: string }).sha256,
      code: 0,
    });
    assert.equal(thread.unread, 0);
    assert.deepEqual(thread.kill, { killed: true, flag: true, exited: true, again: false });
    assert.deepEqual(thread.tree, { childExited: true, grandchildAlive: false });
    assert.deepEqual(thread.audit, [
      ['process-start', 'number'],
      ['process-exit', 'number'],
    ]);
    assert.equal(thread.missingFolder, 'ENOENT');
    if (process.platform === 'win32') assert.deepEqual(thread.wrapper, { stdout: '{"echo":"WRAPPED"}\n', code: 7 });
  },
);

// Creating a process holds the thread that asks for it. This preload makes every launch, on any thread, hold its
// thread for a fixed extra time (as real-time virus scanning does on Windows), without loading the CPU.
const delayPreload = String.raw`
const childProcess = require('node:child_process');
const original = childProcess.ChildProcess.prototype.spawn;
childProcess.ChildProcess.prototype.spawn = function (...args) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.LAUNCH_DELAY_MS));
  return original.apply(this, args);
};
`;
const LAUNCH_DELAY_MS = 2000;
const STALL_BOUND_MS = 500;

function stallProbe(directory: string, thread: boolean) {
  return `
    import { spawnTarget, terminateProcess, shutdownOwnedProcesses } from ${JSON.stringify(processModule)};
    import { useLauncherThread, closeLauncherThread } from ${JSON.stringify(launcherModule)};
    if (${thread}) useLauncherThread({ platform: 'win32' });
    const target = { id: 'mock', provider: 'claude', label: 'Mock', environment: 'native', enabled: true, command: process.execPath, args: [${JSON.stringify(join(directory, 'cli.cjs'))}] };
    // The longest gap between ticks of a 5 ms timer on this (the HTTP) thread while the adapter launch runs.
    let last = performance.now();
    let stall = 0;
    const ticker = setInterval(() => {
      const now = performance.now();
      stall = Math.max(stall, now - last);
      last = now;
    }, 5);
    const started = performance.now();
    const child = await spawnTarget(target, ['hang']);
    const launchMs = performance.now() - started;
    clearInterval(ticker);
    // A thread held until the launch returned never ran the timer: count that last gap too.
    stall = Math.max(stall, performance.now() - last);
    await terminateProcess(child);
    await shutdownOwnedProcesses();
    await closeLauncherThread();
    process.stdout.write(JSON.stringify({ stall: Math.round(stall), launchMs: Math.round(launchMs) }));
  `;
}

test(
  'a CLI launch does not hold the HTTP thread, however long process creation takes',
  { timeout: 180_000 },
  async (t) => {
    const directory = fixtureDirectory(t);
    writeFileSync(join(directory, 'cli.cjs'), cli);
    const preload = join(directory, 'launch-delay.cjs');
    writeFileSync(preload, delayPreload);
    process.env.LAUNCH_DELAY_MS = String(LAUNCH_DELAY_MS);
    t.after(() => delete process.env.LAUNCH_DELAY_MS);
    const direct = await isolated(stallProbe(directory, false), ['--require', preload]);
    const thread = await isolated(stallProbe(directory, true), ['--require', preload]);
    t.diagnostic(`calling thread ${JSON.stringify(direct)}; launcher thread ${JSON.stringify(thread)}`);
    // The injected delay reaches the launch in both modes; on the calling thread it stalls it for all of that time.
    assert.ok((direct.stall as number) >= LAUNCH_DELAY_MS * 0.9, `calling-thread stall ${direct.stall} ms`);
    assert.ok((thread.launchMs as number) >= LAUNCH_DELAY_MS * 0.9, `launcher-thread launch ${thread.launchMs} ms`);
    assert.ok((thread.stall as number) < STALL_BOUND_MS, `launcher-thread stall ${thread.stall} ms`);
  },
);

test(
  'a launch in progress does not hold the output, input or stop of a CLI that is already running',
  { timeout: 180_000 },
  async (t) => {
    const directory = fixtureDirectory(t);
    writeFileSync(join(directory, 'cli.cjs'), cli);
    const preload = join(directory, 'launch-delay.cjs');
    writeFileSync(preload, delayPreload);
    process.env.LAUNCH_DELAY_MS = String(LAUNCH_DELAY_MS);
    t.after(() => delete process.env.LAUNCH_DELAY_MS);
    const result = await isolated(
      `
    import { once } from 'node:events';
    import { spawnTarget, terminateProcess, shutdownOwnedProcesses } from ${JSON.stringify(processModule)};
    import { useLauncherThread, closeLauncherThread } from ${JSON.stringify(launcherModule)};
    useLauncherThread({ platform: 'win32' });
    const target = { id: 'mock', provider: 'claude', label: 'Mock', environment: 'native', enabled: true, command: process.execPath, args: [${JSON.stringify(join(directory, 'cli.cjs'))}] };
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    // CLI A runs and prints a line every 50 ms.
    const a = await spawnTarget(target, ['tick']);
    a.stderr.resume();
    a.stdout.setEncoding('utf8');
    await once(a.stdout, 'data');
    const ticks = [];
    let answered;
    a.stdout.on('data', (chunk) => {
      ticks.push(performance.now());
      if (chunk.includes('got ping')) answered?.();
    });
    // CLI B is asked for: its creation holds whatever thread makes it for LAUNCH_DELAY_MS.
    const started = performance.now();
    let launching = true;
    const b = spawnTarget(target, ['hang']).then((child) => ((launching = false), { child, ms: performance.now() - started }));
    await sleep(400);
    // While B is being created: A's input reaches it and its answer comes back...
    const asked = performance.now();
    await new Promise((resolve) => {
      answered = resolve;
      a.stdin.write('ping\\n');
    });
    const roundTripMs = performance.now() - asked;
    await sleep(300);
    // ...and stopping A ends it.
    const stoppedDuringLaunch = launching;
    const killAt = performance.now();
    const exited = once(a, 'exit');
    a.kill('SIGKILL');
    await exited;
    const killMs = performance.now() - killAt;
    const window = [started, ...ticks.filter((at) => at > started && at < killAt), killAt];
    const outputGapMs = Math.max(...window.slice(1).map((at, index) => at - window[index]));
    const launched = await b;
    await terminateProcess(launched.child);
    await shutdownOwnedProcesses();
    await closeLauncherThread();
    process.stdout.write(JSON.stringify({ stoppedDuringLaunch, launchMs: Math.round(launched.ms), outputGapMs: Math.round(outputGapMs), roundTripMs: Math.round(roundTripMs), killMs: Math.round(killMs) }));
  `,
      ['--require', preload],
      150_000,
    );
    t.diagnostic(JSON.stringify(result));
    // The injected delay held B's creation, and A was stopped while it lasted.
    assert.ok((result.launchMs as number) >= LAUNCH_DELAY_MS * 0.9, `launch of B ${result.launchMs} ms`);
    assert.ok((result.outputGapMs as number) < STALL_BOUND_MS, `A's output stalled ${result.outputGapMs} ms`);
    assert.ok((result.roundTripMs as number) < STALL_BOUND_MS, `A's input answered after ${result.roundTripMs} ms`);
    assert.equal(result.stoppedDuringLaunch, true);
    assert.ok((result.killMs as number) < STALL_BOUND_MS, `A's stop took ${result.killMs} ms`);
  },
);

test(
  'shutdown waits for a launch still in progress on the launcher thread, then stops it',
  { timeout: 120_000 },
  async (t) => {
    const directory = fixtureDirectory(t);
    writeFileSync(join(directory, 'cli.cjs'), cli);
    const preload = join(directory, 'launch-delay.cjs');
    writeFileSync(preload, delayPreload);
    process.env.LAUNCH_DELAY_MS = '1500';
    t.after(() => delete process.env.LAUNCH_DELAY_MS);
    const result = await isolated(
      `
    import { spawnTarget, terminateProcess, shutdownOwnedProcesses } from ${JSON.stringify(processModule)};
    import { useLauncherThread, closeLauncherThread } from ${JSON.stringify(launcherModule)};
    useLauncherThread({ platform: 'win32' });
    const target = { id: 'mock', provider: 'codex', label: 'Mock', environment: 'native', enabled: true, command: process.execPath, args: [${JSON.stringify(join(directory, 'cli.cjs'))}] };
    // Start the thread, so the next launch is held only by the injected delay.
    await terminateProcess(await spawnTarget(target, ['hang']));
    // This CLI ignores the end of its input: only the process-tree stop ends it.
    const launch = spawnTarget(target, ['hang']).then(() => 'started', (error) => error.message);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const shutdown = await shutdownOwnedProcesses().then(() => 'stopped', (error) => error.code ?? error.message);
    const outcome = await launch;
    await closeLauncherThread();
    process.stdout.write(JSON.stringify({ shutdown, outcome }));
  `,
      ['--require', preload],
    );
    assert.deepEqual(result, { shutdown: 'stopped', outcome: 'operation-cancelled' });
  },
);

test('a shutdown that queues several process-tree stops still ends every CLI tree', { timeout: 180_000 }, async (t) => {
  const directory = fixtureDirectory(t);
  writeFileSync(join(directory, 'cli.cjs'), cli);
  writeFileSync(join(directory, 'cli.cmd'), `@"${process.execPath}" "${join(directory, 'cli.cjs')}" %*\r\n`);
  const preload = join(directory, 'launch-delay.cjs');
  writeFileSync(preload, delayPreload);
  // Each taskkill waits this long to be created, on a launcher thread that may first have to load: its 3 s deadline
  // counts from when the process exists, not from when it was asked for. Four CLIs and four taskkills at once also
  // take more threads than are kept idle, so some threads are ended as they finish.
  process.env.LAUNCH_DELAY_MS = '1500';
  t.after(() => delete process.env.LAUNCH_DELAY_MS);
  const result = await isolated(
    `
    import { once } from 'node:events';
    import { spawnTarget, shutdownOwnedProcesses } from ${JSON.stringify(processModule)};
    import { useLauncherThread, closeLauncherThread } from ${JSON.stringify(launcherModule)};
    useLauncherThread({ platform: 'win32' });
    // Windows: through a .cmd wrapper, where stopping only the direct child (cmd.exe) would leave the CLI running.
    const target = process.platform === 'win32'
      ? { id: 'mock', provider: 'claude', label: 'Mock', environment: 'native', enabled: true, command: ${JSON.stringify(join(directory, 'cli.cmd'))}, args: [] }
      : { id: 'mock', provider: 'claude', label: 'Mock', environment: 'native', enabled: true, command: process.execPath, args: [${JSON.stringify(join(directory, 'cli.cjs'))}] };
    const pids = [];
    for (let index = 0; index < 4; index++) {
      const child = await spawnTarget(target, ['tree']);
      child.stdout.setEncoding('utf8');
      child.stderr.resume();
      const [line] = await once(child.stdout, 'data');
      pids.push(JSON.parse(line).grandchild);
    }
    const shutdown = await shutdownOwnedProcesses().then(() => 'stopped', (error) => error.code ?? error.message);
    const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    for (let tries = 0; tries < 50 && pids.some(alive); tries++) await new Promise((resolve) => setTimeout(resolve, 100));
    const survivors = pids.filter(alive);
    for (const pid of survivors) try { process.kill(pid, 'SIGKILL'); } catch {}
    await closeLauncherThread();
    process.stdout.write(JSON.stringify({ shutdown, survivors: survivors.length }));
  `,
    ['--require', preload],
    150_000,
  );
  assert.deepEqual(result, { shutdown: 'stopped', survivors: 0 });
});

// Windows only: off Windows the launcher thread is never on (useLauncherThread), and there a process whose thread died
// cannot be reaped at all: the thread's event loop was the only one waiting for it, so it stays a zombie that keeps its
// process group alive, and no stop from this process can end that group.
test(
  'when the launcher thread dies, its CLI trees are stopped and the next launch works',
  {
    timeout: 120_000,
    skip: process.platform !== 'win32' && 'a dead launcher thread leaves an unreapable process off Windows',
  },
  async (t) => {
    const directory = fixtureDirectory(t);
    writeFileSync(join(directory, 'cli.cjs'), cli);
    writeFileSync(join(directory, 'cli.cmd'), `@"${process.execPath}" "${join(directory, 'cli.cjs')}" %*\r\n`);
    const marker = join(directory, 'crash-now');
    // The real launcher thread, which throws (once) when the marker appears: the thread ends with a CLI still running.
    const crashing = join(directory, 'crashing-worker.mjs');
    writeFileSync(
      crashing,
      `import { existsSync, unlinkSync } from 'node:fs';
await import(${JSON.stringify(new URL('../src/server/platform/launcher-thread-worker.ts', import.meta.url).href)});
setInterval(() => {
  if (!existsSync(${JSON.stringify(marker)})) return;
  unlinkSync(${JSON.stringify(marker)});
  throw new Error('launcher thread crashed');
}, 20);
`,
    );
    const result = await isolated(`
    import { once } from 'node:events';
    import { pathToFileURL } from 'node:url';
    import { writeFileSync } from 'node:fs';
    import { spawnTarget, shutdownOwnedProcesses } from ${JSON.stringify(processModule)};
    import { useLauncherThread, closeLauncherThread } from ${JSON.stringify(launcherModule)};
    useLauncherThread({ platform: 'win32' }, { workerEntry: pathToFileURL(${JSON.stringify(crashing)}).href });
    // No job broker: its thread would be another thread the marker could crash, instead of the CLI's.
    (await import(${JSON.stringify(new URL('../src/server/platform/process-jobs.ts', import.meta.url).href)})).disableProcessJobs();
    // Through a .cmd wrapper: stopping only the direct child (cmd.exe) would leave the CLI and its child running.
    const target = { id: 'mock', provider: 'codex', label: 'Mock', environment: 'native', enabled: true, command: ${JSON.stringify(join(directory, 'cli.cmd'))}, args: [] };
    const child = await spawnTarget(target, ['tree']);
    const events = [];
    child.on('error', (error) => events.push('error:' + error.message));
    child.on('exit', () => events.push('exit'));
    child.stdout.setEncoding('utf8');
    child.stderr.resume();
    const [line] = await once(child.stdout, 'data');
    const { grandchild } = JSON.parse(line);
    // (events.once would reject on the 'error' the lost launch reports first.)
    const closed = new Promise((resolve) => child.once('close', resolve));
    writeFileSync(${JSON.stringify(marker)}, '');
    await closed;
    events.push('close');
    const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
    for (let tries = 0; tries < 50 && alive(grandchild); tries++) await new Promise((resolve) => setTimeout(resolve, 100));
    const grandchildAlive = alive(grandchild);
    if (grandchildAlive) process.kill(grandchild, 'SIGKILL');
    // A new thread takes the next launch.
    const next = await spawnTarget(target, ['echo']);
    let stdout = '';
    next.stdout.setEncoding('utf8');
    next.stdout.on('data', (chunk) => (stdout += chunk));
    next.stderr.resume();
    next.stdin.end('again\\n');
    const [code] = await once(next, 'close');
    await shutdownOwnedProcesses();
    await closeLauncherThread();
    process.stdout.write(JSON.stringify({ events, grandchildAlive, next: { stdout, code } }));
  `);
    assert.deepEqual(result, {
      events: ['error:runtime-process-closed', 'exit', 'close'],
      grandchildAlive: false,
      next: { stdout: '{"echo":"AGAIN"}\n', code: 7 },
    });
  },
);

test(
  'launches asked of a launcher thread that cannot load start on the calling thread instead',
  { timeout: 120_000 },
  async (t) => {
    const directory = fixtureDirectory(t);
    writeFileSync(join(directory, 'cli.cjs'), cli);
    const result = await isolated(`
    import { once } from 'node:events';
    import { pathToFileURL } from 'node:url';
    import { spawnTarget, shutdownOwnedProcesses } from ${JSON.stringify(processModule)};
    import { useLauncherThread, closeLauncherThread, launcherThreadSpawn } from ${JSON.stringify(launcherModule)};
    useLauncherThread({ platform: 'win32' }, { workerEntry: pathToFileURL(${JSON.stringify(join(directory, 'missing-worker.mjs'))}).href });
    const target = { id: 'mock', provider: 'codex', label: 'Mock', environment: 'native', enabled: true, command: process.execPath, args: [${JSON.stringify(join(directory, 'cli.cjs'))}] };
    const run = async (word) => {
      const child = await spawnTarget(target, ['echo']);
      const events = [];
      child.on('exit', (code) => events.push('exit:' + code));
      let stdout = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => (stdout += chunk));
      child.stderr.resume();
      child.stdin.end(word + '\\n');
      const [code] = await once(child, 'close');
      events.push('close:' + code);
      return { stdout, events };
    };
    // Asked for while the thread is still failing to load.
    const queued = await Promise.all(['one', 'two', 'three'].map(run));
    const fallback = launcherThreadSpawn() === undefined;
    const later = await run('four');
    await shutdownOwnedProcesses();
    await closeLauncherThread();
    process.stdout.write(JSON.stringify({ queued, fallback, later }));
  `);
    const echoed = (word: string) => ({ stdout: `{"echo":"${word}"}\n`, events: ['exit:7', 'close:7'] });
    assert.deepEqual(result, {
      queued: [echoed('ONE'), echoed('TWO'), echoed('THREE')],
      fallback: true,
      later: echoed('FOUR'),
    });
  },
);

// A caller that only ends stdin (git's captureGit) has no 'error' listener there. When the threads close with that end
// still unanswered, during creation (it waits behind the launch) or right after it, the end fails through its callback
// alone, as a direct child's stdin does once the process is gone; an 'error' event there would end the backend.
test(
  'closing the launcher threads with a stdin end unanswered does not crash a caller without a stdin listener',
  {
    timeout: 120_000,
  },
  async (t) => {
    const directory = fixtureDirectory(t);
    const preload = join(directory, 'launch-delay.cjs');
    writeFileSync(preload, delayPreload);
    process.env.LAUNCH_DELAY_MS = '1000';
    t.after(() => delete process.env.LAUNCH_DELAY_MS);
    const probe = (spawned: boolean) => `
    import { useLauncherThread, closeLauncherThread, launcherThreadSpawn } from ${JSON.stringify(launcherModule)};
    useLauncherThread({ platform: 'win32' });
    const child = launcherThreadSpawn()(process.execPath, ['-e', 'process.stdin.resume()'], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const events = [];
    child.on('error', (error) => events.push('error:' + error.message));
    child.on('close', () => events.push('close'));
    child.stdout.resume();
    child.stderr.resume();
    if (${spawned}) await new Promise((resolve) => child.once('spawn', resolve));
    const ended = new Promise((resolve) => child.stdin.end((error) => resolve(error?.code ?? 'ended')));
    await closeLauncherThread();
    const end = await ended;
    await new Promise((resolve) => setTimeout(resolve, 200));
    process.stdout.write(JSON.stringify({ end, events, stdinDestroyed: child.stdin.destroyed }));
  `;
    for (const spawned of [false, true])
      assert.deepEqual(
        await isolated(probe(spawned), ['--require', preload]),
        { end: 'EPIPE', events: ['error:runtime-process-closed', 'close'], stdinDestroyed: true },
        spawned ? 'after the launch' : 'during the launch',
      );
  },
);

test('a launch the thread never created ends with error and close, never exit', async () => {
  const posted: unknown[] = [];
  const host = { post: (message: unknown) => (posted.push(message), true), forget() {}, updateRef() {} };
  const child = new ThreadChildProcess(host as never, 1, { command: 'cli', args: [], options: {} });
  const events: string[] = [];
  child.on('error', (error: Error) => events.push(`error:${error.message}`));
  child.on('exit', () => events.push('exit'));
  const closed = new Promise<void>((resolve) => child.on('close', () => resolve()));
  // Node throws an unknown signal at the caller; it never reaches the thread.
  assert.throws(() => child.kill('SIGBOGUS' as NodeJS.Signals), { code: 'ERR_UNKNOWN_SIGNAL' });
  assert.deepEqual(posted, []);
  child.lost();
  await child.launched;
  await closed;
  assert.deepEqual(events, ['error:runtime-process-closed']);
  assert.equal(child.pid, undefined);
  assert.equal(child.kill(), false);
});

test('one bad call on the launcher thread fails only that call, and the thread keeps relaying', async () => {
  const events: WorkerMessage[] = [];
  let notify = () => {};
  const relay = createLaunchRelay((message) => {
    events.push(message);
    notify();
  });
  const next = (ev: WorkerMessage['ev']) =>
    new Promise<WorkerMessage>((resolve) => {
      const check = () => {
        const found = events.find((event) => event.ev === ev);
        if (found) resolve(found);
      };
      notify = check;
      check();
    });
  relay({
    op: 'spawn',
    id: 1,
    command: process.execPath,
    args: ['-e', 'process.stdin.resume(); setInterval(() => {}, 1000)'],
    options: { windowsHide: true },
  });
  await next('spawn');
  assert.doesNotThrow(() => relay({ op: 'kill', id: 1, signal: 'SIGBOGUS' as NodeJS.Signals }));
  const failure = await next('error');
  assert.equal((failure as Extract<WorkerMessage, { ev: 'error' }>).error.code, 'ERR_UNKNOWN_SIGNAL');
  relay({ op: 'kill', id: 1, signal: 'SIGKILL' });
  await next('close');
});

// libuv creates a child's pipe ends inheritable and CreateProcess hands every inheritable handle to the new child, so
// two launcher threads creating processes at the same moment give each child the other's pipe ends: a short child's
// 'close' then waits for the unrelated long-lived child that inherited its output. The creation lock (spawn-lock.ts)
// keeps one creation at a time across the threads and the calling thread's own direct launches.
const LONG_CHILD_MS = 60_000;
// With the lock a short child closes within ~1 ms of its exit; without it, ~0.9 s after (held by a long child).
const CLOSE_BOUND_MS = 500;
// The backend's thread goes first, so it waits for the one creation in flight (~0.7 s measured), never a queue.
const MAIN_WAIT_BOUND_MS = 3_000;
const WAVE_WAIT_MS = 15_000;

function concurrentCreationProbe(serialized: boolean) {
  return `
    import { launcherThreadSpawn, useLauncherThread, closeLauncherThread } from ${JSON.stringify(launcherModule)};
    import { spawnSync } from ${JSON.stringify(new URL('../src/server/platform/test-process.ts', import.meta.url).href)};
    import { spawnLockWaits } from ${JSON.stringify(new URL('../src/server/platform/spawn-lock.ts', import.meta.url).href)};
    useLauncherThread({ platform: 'win32' }, { serializeCreation: ${serialized} });
    const launch = launcherThreadSpawn();
    const node = process.execPath;
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const start = (code) => {
      const child = launch(node, ['-e', code], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
      child.stdout.resume();
      child.stderr.resume();
      return child;
    };
    const longs = [];
    // From each short child's exit to its 'close': how long its pipes stayed open after it ended (-1: never).
    const closeMs = [];
    let syncMs = 0;
    for (let wave = 0; wave < 3; wave++) {
      // Four long-lived and four short children asked for at once, each created on a launcher thread of its own.
      const shorts = [];
      for (let index = 0; index < 4; index++) {
        longs.push(start('setTimeout(() => {}, ${LONG_CHILD_MS})'));
        shorts.push(start(''));
      }
      const closed = shorts.map((child) => new Promise((resolve) => {
        let exitedAt;
        child.once('exit', () => (exitedAt = performance.now()));
        child.once('close', () => resolve(performance.now() - (exitedAt ?? performance.now())));
      }));
      // A synchronous launch on this (the HTTP) thread meanwhile, as stopOrphan's taskkill is.
      await sleep(50);
      const syncAt = performance.now();
      spawnSync(node, ['-e', ''], { stdio: 'pipe', windowsHide: true, timeout: ${LONG_CHILD_MS} });
      syncMs = Math.max(syncMs, performance.now() - syncAt);
      const late = sleep(${WAVE_WAIT_MS}).then(() => -1);
      for (const ms of await Promise.all(closed.map((done) => Promise.race([done, late])))) closeMs.push(Math.round(ms));
    }
    for (const child of longs) child.kill('SIGKILL');
    await closeLauncherThread();
    process.stdout.write(JSON.stringify({ closeMs, syncMs: Math.round(syncMs), mainThreadWaits: spawnLockWaits() }));
  `;
}

test(
  'children created at the same moment on several launcher threads do not hold each other open',
  {
    timeout: 180_000,
    skip: process.platform !== 'win32' && 'the inherited-handle race and its lock exist on Windows only',
  },
  async (t) => {
    const result = await isolated(concurrentCreationProbe(true), [], 150_000);
    const closeMs = result.closeMs as number[];
    // The time the backend's thread spent waiting for the lock while the launcher threads were creating processes.
    const waits = result.mainThreadWaits as { count: number; totalMs: number; longestMs: number };
    assert.ok(
      waits.longestMs < MAIN_WAIT_BOUND_MS,
      `backend thread waited ${waits.longestMs} ms for the creation lock`,
    );
    t.diagnostic(JSON.stringify(result));
    assert.equal(closeMs.length, 12);
    assert.deepEqual(
      closeMs.filter((ms) => ms < 0 || ms >= CLOSE_BOUND_MS),
      [],
      `short children closed after ${JSON.stringify(closeMs)} ms`,
    );
    assert.ok((result.syncMs as number) < MAIN_WAIT_BOUND_MS, `synchronous launch took ${result.syncMs} ms`);
  },
);

// The same race with any other creation in the backend: every module that creates a process with node:child_process
// itself (not through test-process.ts or the relay, which take the lock) must take the creation lock, and every thread
// that launches helpers must be given it.
test('every process creation in the backend takes the creation lock', () => {
  const root = fileURLToPath(new URL('../src/server/', import.meta.url));
  const files = (readdirSync(root, { recursive: true }) as string[]).filter((file) => /\.ts$/.test(file));
  const unlocked = files.filter((file) => {
    const source = readFileSync(join(root, file), 'utf8');
    const creates = /^import\s+(?!type\b)[^;]*from\s+['"](?:node:)?child_process['"]/m.test(source);
    return creates && !/withSpawnLock\(/.test(source);
  });
  assert.deepEqual(unlocked, []);
  const discovery = readFileSync(join(root, 'native-discovery-client.ts'), 'utf8');
  assert.match(discovery, /spawnLock/);
  assert.match(readFileSync(join(root, 'native-discovery-worker.ts'), 'utf8'), /useSpawnLock\(/);
});
