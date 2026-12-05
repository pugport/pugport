import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { closeLauncherThread, launcherRouter, useLauncherThread } from '../src/server/platform/launcher-thread.ts';

// On the Windows backend every asynchronous launch made through src/server/platform/test-process.ts (spawn, execFile,
// fork) is created on a launcher thread (src/server/platform/launcher-thread.ts), so creating a process never holds
// the HTTP thread. These checks turn the launcher on with a Windows host on every platform, so CI runs them on
// Windows, macOS and Linux. tests/launcher-thread.test.ts covers the executor CLIs launched by adapters/process.ts.
const execFileAsync = promisify(execFile);
const root = fileURLToPath(new URL('..', import.meta.url));
const moduleUrl = (path: string) => JSON.stringify(new URL(`../src/server/${path}`, import.meta.url).href);

function fixtureDirectory(t: { after: (fn: () => void) => void }) {
  const directory = mkdtempSync(join(tmpdir(), 'launcher-launches-'));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return directory;
}

// Each case runs in a fresh process, so the launcher and the delay preload belong to it alone.
async function isolated(script: string, execArgv: string[] = [], timeout = 120_000) {
  const { stdout } = await execFileAsync(
    process.execPath,
    [...execArgv, '--import', 'tsx', '--input-type=module', '-e', script],
    { cwd: root, timeout, windowsHide: true, maxBuffer: 1024 * 1024 },
  );
  return JSON.parse(stdout.trim().split('\n').at(-1)!) as Record<string, unknown>;
}

// A small program for every launch below.
const tool = String.raw`
const mode = process.argv[2];
if (mode === 'print') {
  process.stdout.write('out:' + process.argv.slice(3).join(' ') + '\n');
  process.stderr.write('err\n');
} else if (mode === 'fail') {
  process.stdout.write('partial');
  process.stderr.write('bad thing');
  process.exitCode = 3;
} else if (mode === 'upper') {
  let text = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => (text += chunk));
  process.stdin.on('end', () => process.stdout.write(text.toUpperCase()));
} else if (mode === 'bytes') {
  process.stdout.write(Buffer.from([0, 1, 2, 250, 251]));
} else if (mode === 'flood') {
  process.stdout.write('y'.repeat(5000));
} else if (mode === 'quiet') {
  setInterval(() => {}, 1000);
} else if (mode === 'hang') {
  process.stdout.write('started\n');
  setInterval(() => {}, 1000);
} else if (mode === 'exit') {
  process.exitCode = Number(process.argv[3] ?? 0);
}
`;

// A stand-in for the MXC sandbox helper (src/server/sandbox/helper-entry.ts), speaking the same IPC protocol.
const fakeHelper = String.raw`
process.on('message', (message) => {
  if (message.type === 'probe') {
    process.send({ type: 'probe', result: { available: true, from: 'fake' } }, () => process.exit(0));
  } else if (message.type === 'spawn') {
    process.send({ type: 'ready', pid: 4242 });
    if (message.request.crash) return setTimeout(() => process.exit(3), 50);
    process.stdout.write('sandboxed ' + message.request.word + '\n');
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => process.stdout.write('in ' + chunk));
    process.stdin.on('end', () => process.send({ type: 'done', exitCode: 5, timedOut: false }, () => process.exit(0)));
  } else if (message.type === 'echo') {
    process.send({ type: 'echo', value: message.value, connected: process.connected });
  } else if (message.type === 'leave') {
    process.disconnect();
  }
});
`;

function writeFixtures(directory: string) {
  writeFileSync(join(directory, 'tool.cjs'), tool);
  writeFileSync(join(directory, 'helper.cjs'), fakeHelper);
  return { tool: join(directory, 'tool.cjs'), helper: join(directory, 'helper.cjs') };
}

// Every observable result callers rely on, for spawn, execFile, promisified execFile, fork and the sandbox helper
// client, for one launch mode.
function scenarios(directory: string, thread: boolean) {
  const { tool, helper } = writeFixtures(directory);
  return `
    import { once } from 'node:events';
    import { promisify } from 'node:util';
    import { spawn, execFile, fork } from ${moduleUrl('platform/test-process.ts')};
    import { useLauncherThread, closeLauncherThread } from ${moduleUrl('platform/launcher-thread.ts')};
    import { currentHost } from ${moduleUrl('platform/host.ts')};
    import { mxcHelpers } from ${moduleUrl('sandbox/helper-client.ts')};
    if (${thread}) useLauncherThread({ platform: 'win32' });
    const tool = ${JSON.stringify(tool)};
    const node = process.execPath;
    const fields = (error) => error && {
      name: error.name, message: error.message.replace(tool, 'TOOL').replace(node, 'NODE'), code: error.code,
      killed: error.killed, signal: error.signal, errno: typeof error.errno, syscall: error.syscall,
      path: error.path && 'set', spawnargs: error.spawnargs?.length, cmd: error.cmd && 'set',
      stdout: error.stdout, stderr: error.stderr,
    };
    const run = (...args) => new Promise((resolve) => {
      const child = execFile(...args, (error, stdout, stderr) => resolve({
        error: fields(error), stdout: Buffer.isBuffer(stdout) ? [...stdout] : stdout, stderr: Buffer.isBuffer(stderr) ? [...stderr] : stderr,
        killedFlag: child.killed,
      }));
      // Every tool here ends on its own once its input ends (node without arguments reads a script from it).
      child.stdin.end();
    });
    const result = {};
    result.text = await run(node, [tool, 'print', 'a', 'b'], { windowsHide: true });
    result.bytes = await run(node, [tool, 'bytes'], { encoding: 'buffer' });
    result.latin = await run(node, [tool, 'bytes'], { encoding: 'latin1' });
    result.failed = await run(node, [tool, 'fail'], { maxBuffer: 1024 });
    result.timedOut = await run(node, [tool, 'quiet'], { timeout: 300, killSignal: 'SIGKILL' });
    result.overflow = await run(node, [tool, 'flood'], { maxBuffer: 100 });
    result.missing = await run(${JSON.stringify(join(directory, 'missing-tool'))}, []);
    result.noArgs = await run(node, { cwd: ${JSON.stringify(directory)}, env: { ...process.env, PROBE: '1' } });
    {
      // Aborted once it has started and written.
      const controller = new AbortController();
      result.aborted = await new Promise((resolve) => {
        const child = execFile(node, [tool, 'hang'], { signal: controller.signal }, (error, stdout) =>
          resolve({ error: fields(error), stdout, killedFlag: child.killed }),
        );
        child.stdout.once('data', () => controller.abort());
      });
    }
    result.preAborted = await run(node, [tool, 'print'], { signal: AbortSignal.abort() });
    {
      // stdin and live output, as the platform host's run() uses them.
      let live = '';
      const done = new Promise((resolve) => {
        const child = execFile(node, [tool, 'upper'], { encoding: 'utf8' }, (error, stdout) => resolve({ error: fields(error), stdout }));
        child.stdout.on('data', (chunk) => (live += typeof chunk));
        child.stdin.end('quiet words');
      });
      result.input = { ...(await done), live };
    }
    result.host = await currentHost().run(node, [tool, 'upper'], { input: 'via host' });
    result.hostFailure = await currentHost().run(node, [tool, 'fail']).then(() => 'ok', (error) => fields(error));
    {
      const exec = promisify(execFile);
      const pending = exec(node, [tool, 'print', 'p']);
      result.promised = { ...(await pending), child: typeof pending.child };
      result.promisedFailure = await exec(node, [tool, 'fail']).then(() => 'ok', (error) => fields(error));
    }
    {
      // Media decoders and PowerShell: no stdin.
      const child = spawn(node, [tool, 'print', 'x'], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, shell: false });
      const events = [];
      let out = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => (out += chunk));
      child.stderr.resume();
      child.on('exit', (code) => events.push('exit:' + code));
      child.on('close', (code) => events.push('close:' + code));
      const stdin = child.stdin;
      await once(child, 'close');
      result.noStdin = { stdin, out, events, stdio: child.stdio.length };
    }
    {
      // Open-folder style: no pipes, detached, unreferenced.
      const child = spawn(node, [tool, 'exit', '4'], { detached: true, stdio: 'ignore', windowsHide: true });
      child.unref();
      // An unreferenced child does not keep this process running: a timer does, until it has closed.
      const alive = setInterval(() => {}, 1000);
      const [code] = await once(child, 'close');
      clearInterval(alive);
      result.detached = { code, streams: [child.stdin, child.stdout, child.stderr] };
    }
    {
      const child = fork(${JSON.stringify(helper)}, [], { execPath: node, execArgv: [], stdio: ['pipe', 'pipe', 'pipe', 'ipc'], windowsHide: true, serialization: 'json' });
      const ipc = { connectedAtStart: child.connected, messages: [] };
      child.on('message', (message) => ipc.messages.push(message));
      ipc.sent = await new Promise((resolve) => child.send({ type: 'echo', value: { n: 1, list: [1, 'two'], when: new Date(0) } }, (error) => resolve(error ?? null)));
      await once(child, 'message');
      const disconnected = once(child, 'disconnect');
      child.send({ type: 'leave' });
      await disconnected;
      ipc.connectedAfterLeave = child.connected;
      ipc.sendAfterLeave = await new Promise((resolve) => child.send({ type: 'echo' }, (error) => resolve(error?.code ?? null)));
      child.stdout.resume();
      child.stderr.resume();
      child.stdin.end();
      const [code] = await once(child, 'close');
      result.fork = { ...ipc, code, stdio: child.stdio.length };
    }
    {
      // The sandbox helper client, with the real helper's fork options and a fake helper.
      mxcHelpers.launch = () => fork(${JSON.stringify(helper)}, [], { execPath: node, execArgv: [], env: { ...process.env }, stdio: ['pipe', 'pipe', 'pipe', 'ipc'], windowsHide: true, serialization: 'json' });
      result.probe = await mxcHelpers.probe();
      const driver = await mxcHelpers.spawn({ word: 'hello' });
      let out = '';
      driver.standardOutput.setEncoding('utf8');
      driver.standardOutput.on('data', (chunk) => (out += chunk));
      driver.standardError.resume();
      driver.standardInput.end('typed\\n');
      const outcome = await driver.wait();
      result.sandboxed = { id: driver.id, outcome, out };
      const crashed = await mxcHelpers.spawn({ word: 'x', crash: true });
      crashed.standardOutput.resume();
      crashed.standardError.resume();
      result.crashed = await crashed.wait().then(() => 'ok', (error) => error.code);
    }
    await closeLauncherThread();
    process.stdout.write(JSON.stringify(result));
  `;
}

test(
  'spawn, execFile and fork through the launcher thread behave exactly like launches on the calling thread',
  { timeout: 240_000 },
  async (t) => {
    const directory = fixtureDirectory(t);
    const direct = await isolated(scenarios(directory, false));
    const thread = await isolated(scenarios(directory, true));
    assert.deepEqual(thread, direct);
    // Spot checks that the scenarios ran what they claim.
    assert.equal((thread.text as { stdout: string }).stdout, 'out:a b\n');
    assert.deepEqual((thread.bytes as { stdout: number[] }).stdout, [0, 1, 2, 250, 251]);
    assert.equal((thread.failed as { error: { code: number } }).error.code, 3);
    assert.equal((thread.timedOut as { error: { killed: boolean } }).error.killed, true);
    assert.equal((thread.overflow as { error: { code: string } }).error.code, 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER');
    assert.equal((thread.missing as { error: { code: string } }).error.code, 'ENOENT');
    assert.equal((thread.aborted as { error: { name: string } }).error.name, 'AbortError');
    assert.equal((thread.preAborted as { error: { code: string } }).error.code, 'ABORT_ERR');
    assert.deepEqual(thread.input, { error: null, stdout: 'QUIET WORDS', live: 'string' });
    assert.deepEqual(thread.host, { stdout: 'VIA HOST', stderr: '' });
    assert.deepEqual((thread.promised as { child: string }).child, 'object');
    assert.deepEqual(thread.noStdin, { stdin: null, out: 'out:x\n', events: ['exit:0', 'close:0'], stdio: 3 });
    assert.deepEqual(thread.detached, { code: 4, streams: [null, null, null] });
    assert.deepEqual(thread.fork, {
      connectedAtStart: true,
      messages: [
        { type: 'echo', value: { n: 1, list: [1, 'two'], when: '1970-01-01T00:00:00.000Z' }, connected: true },
      ],
      sent: null,
      connectedAfterLeave: false,
      sendAfterLeave: 'ERR_IPC_CHANNEL_CLOSED',
      code: 0,
      stdio: 4,
    });
    assert.deepEqual(thread.probe, { available: true, from: 'fake' });
    assert.deepEqual(thread.sandboxed, {
      id: 4242,
      outcome: { exitCode: 5, timedOut: false },
      out: 'sandboxed hello\nin typed\n',
    });
    assert.equal(thread.crashed, 'sandbox-helper-crashed');
  },
);

// Creating a process holds the thread that asks for it. This preload makes every creation, on any thread, hold its
// thread for a fixed extra time (as real-time virus scanning does on Windows), without loading the CPU, and records
// each one the main (HTTP) thread made.
const delayPreload = String.raw`
const childProcess = require('node:child_process');
const { isMainThread } = require('node:worker_threads');
const original = childProcess.ChildProcess.prototype.spawn;
globalThis.mainThreadLaunches = [];
childProcess.ChildProcess.prototype.spawn = function (options) {
  if (isMainThread) globalThis.mainThreadLaunches.push(require('node:path').basename(String(options?.file)));
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(process.env.LAUNCH_DELAY_MS));
  return original.apply(this, arguments);
};
`;
const LAUNCH_DELAY_MS = 1500;
const STALL_BOUND_MS = 500;

// One launch through each call-site shape the backend uses, made from the call sites themselves where they can run
// under test: git (git.ts), the platform host's run (every platform helper), promisified execFile (GitHub, tools,
// image search, MXC runtime), the unchecked launches, spawn without stdin (media decoders, PowerShell), a detached
// open, the sandbox helper fork (helper-client.ts), and the process start-time lookups of the backend lock and the
// Slack connection lock (server-lock.ts).
function stallProbe(directory: string, thread: boolean) {
  const { tool } = writeFixtures(directory);
  return `
    import { promisify } from 'node:util';
    import { spawn, execFile, uncheckedSpawn, uncheckedExecFile } from ${moduleUrl('platform/test-process.ts')};
    import { useLauncherThread, closeLauncherThread } from ${moduleUrl('platform/launcher-thread.ts')};
    import { currentHost } from ${moduleUrl('platform/host.ts')};
    import { captureGit } from ${moduleUrl('git.ts')};
    import { mxcHelpers } from ${moduleUrl('sandbox/helper-client.ts')};
    import { serverLockHeld } from ${moduleUrl('platform/server-lock.ts')};
    import { slackProcessStartTime } from ${moduleUrl('slack-connection-lock.ts')};
    import { allowTestTool } from ${moduleUrl('platform/under-test.ts')};
    import { existsSync } from 'node:fs';
    import { delimiter, join } from 'node:path';
    if (${thread}) useLauncherThread({ platform: 'win32' });
    const tool = ${JSON.stringify(tool)};
    const node = process.execPath;
    const closed = (child) => new Promise((resolve) => child.once('close', resolve));
    // The read-only program the start-time lookups ask (they ask only about this process).
    allowTestTool(
      process.platform === 'win32'
        ? join(process.env.SystemRoot ?? 'C:\\\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
        : (process.env.PATH ?? '/usr/bin:/bin').split(delimiter).map((dir) => join(dir, 'ps')).find((file) => existsSync(file)),
    );
    const sites = {
      git: () => captureGit(${JSON.stringify(directory)}, ['--version'], { timeoutMs: 60_000 }),
      host: () => currentHost().run(node, [tool, 'upper'], { input: 'x' }),
      promised: () => promisify(execFile)(node, [tool, 'print']),
      // Caller identity, hardware and PDF probes; Laya and ssh.
      uncheckedExecFile: () => promisify(uncheckedExecFile)(node, [tool, 'print']),
      uncheckedSpawn: () => closed(uncheckedSpawn(node, [tool, 'print'], { stdio: ['pipe', 'pipe', 'ignore'] })),
      noStdin: () => closed(spawn(node, [tool, 'print'], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })),
      detached: () => { const child = spawn(node, [tool, 'exit'], { detached: true, stdio: 'ignore' }); child.unref(); return closed(child); },
      sandboxHelper: () => { const child = mxcHelpers.launch(); child.stdout.resume(); child.stderr.resume(); child.kill('SIGKILL'); return closed(child); },
      // The backend lock's owner check (PowerShell CIM on Windows, ps elsewhere): a live PID with another start time.
      // A failed lookup would keep the lock held, so held means the lookup did not run.
      serverLock: async () => { if (await serverLockHeld(process.pid + '\\n1')) throw new Error('backend lock lookup failed'); },
      // The Slack connection lock's process identity, asked on every connect.
      slackLock: async () => { if (!(await slackProcessStartTime(process.pid))) throw new Error('Slack lock lookup failed'); },
    };
    // The longest gap between ticks of a 5 ms timer on this (the HTTP) thread while the launches run.
    let last = performance.now();
    let stall = 0;
    const ticker = setInterval(() => {
      const now = performance.now();
      stall = Math.max(stall, now - last);
      last = now;
    }, 5);
    const launchMs = {};
    for (const [name, site] of Object.entries(sites)) {
      const started = performance.now();
      await site();
      launchMs[name] = Math.round(performance.now() - started);
    }
    clearInterval(ticker);
    // A thread held until the launch returned never ran the timer: count that last gap too.
    stall = Math.max(stall, performance.now() - last);
    await closeLauncherThread();
    process.stdout.write(JSON.stringify({ stall: Math.round(stall), launchMs, mainThreadLaunches: globalThis.mainThreadLaunches }));
  `;
}

test(
  'no launch made through test-process.ts holds the HTTP thread, however long creation takes',
  { timeout: 240_000 },
  async (t) => {
    const directory = fixtureDirectory(t);
    const preload = join(directory, 'launch-delay.cjs');
    writeFileSync(preload, delayPreload);
    process.env.LAUNCH_DELAY_MS = String(LAUNCH_DELAY_MS);
    t.after(() => delete process.env.LAUNCH_DELAY_MS);
    const direct = await isolated(stallProbe(directory, false), ['--require', preload]);
    const thread = await isolated(stallProbe(directory, true), ['--require', preload]);
    t.diagnostic(`calling thread ${JSON.stringify(direct)}; launcher thread ${JSON.stringify(thread)}`);
    const sites = Object.keys(direct.launchMs as Record<string, number>);
    // The injected delay reaches every launch in both modes; on the calling thread it stalls the timer for all of it.
    assert.equal((direct.mainThreadLaunches as string[]).length, sites.length);
    assert.ok((direct.stall as number) >= LAUNCH_DELAY_MS * 0.9, `calling-thread stall ${direct.stall} ms`);
    for (const [site, ms] of Object.entries(thread.launchMs as Record<string, number>))
      assert.ok(ms >= LAUNCH_DELAY_MS * 0.9, `${site}: launcher-thread launch ${ms} ms`);
    // On the launcher thread: no process is created on the HTTP thread, and its timer keeps running.
    assert.deepEqual(thread.mainThreadLaunches, []);
    assert.ok((thread.stall as number) < STALL_BOUND_MS, `launcher-thread stall ${thread.stall} ms`);
  },
);

// --- Every call site goes through test-process.ts -------------------------------------------------------------------

function sources(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) return sources(path);
    return /\.(?:[cm]?ts)$/.test(name) && !name.endsWith('.d.ts') && !name.endsWith('.d.mts') ? [path] : [];
  });
}

/**
 * The code of a source file: comments removed and template-literal text blanked (scripts run in other processes live
 * there), with each `${...}` expression kept as code. Ordinary string literals stay, so module names can be read.
 */
function code(source: string): string {
  let out = '';
  const templates: number[] = []; // brace depth at each open `${`
  let depth = 0;
  let index = 0;
  const template = () => {
    // Inside template text, up to its end or the next `${`.
    while (index < source.length) {
      const char = source[index]!;
      if (char === '\\') index += 2;
      else if (char === '`') {
        index++;
        out += '`';
        return;
      } else if (char === '$' && source[index + 1] === '{') {
        index += 2;
        out += '${';
        templates.push(depth++);
        return;
      } else index++;
    }
  };
  while (index < source.length) {
    const char = source[index]!;
    const next = source[index + 1];
    if (char === '/' && next === '/') while (index < source.length && source[index] !== '\n') index++;
    else if (char === '/' && next === '*') {
      const end = source.indexOf('*/', index + 2);
      index = end < 0 ? source.length : end + 2;
    } else if (char === '/' && /(?:^|[(,=:[!&|?{};+\-*%<>~^]|\breturn)\s*$/.test(out.slice(-12))) {
      // A regular expression literal (it may hold quotes or backticks): kept as code, up to its closing slash.
      let end = index + 1;
      for (let inClass = false; end < source.length && source[end] !== '\n'; end++) {
        if (source[end] === '\\') end++;
        else if (source[end] === '[') inClass = true;
        else if (source[end] === ']') inClass = false;
        else if (source[end] === '/' && !inClass) break;
      }
      out += source.slice(index, end + 1);
      index = end + 1;
    } else if (char === "'" || char === '"') {
      let end = index + 1;
      while (end < source.length && source[end] !== char && source[end] !== '\n') end += source[end] === '\\' ? 2 : 1;
      out += source.slice(index, end + 1);
      index = end + 1;
    } else if (char === '`') {
      out += '`';
      index++;
      template();
    } else if (char === '}' && templates.length && templates.at(-1) === depth - 1) {
      templates.pop();
      depth--;
      out += '}';
      index++;
      template();
    } else {
      if (char === '{') depth++;
      else if (char === '}') depth--;
      out += char;
      index++;
    }
  }
  return out;
}

const CHILD_PROCESS = String.raw`['"](?:node:)?child_process['"]`;

/** Code that loads child_process at run time, and the synchronous launches, in one file. */
function launchUses(file: string) {
  const text = code(readFileSync(file, 'utf8'));
  const direct = [
    ...[...text.matchAll(new RegExp(String.raw`import\s+([^;]*?)\s+from\s*${CHILD_PROCESS}`, 'g'))]
      // import type { X } and import { type X, type Y } load nothing.
      .filter(
        ([, clause]) => !/^type\s/.test(clause!) && !/^\{\s*type\s[^}]*\}$/.test(clause!.replace(/,\s*type\s/g, ' ')),
      )
      .map(([match]) => match),
    ...[...text.matchAll(new RegExp(String.raw`\(\s*${CHILD_PROCESS}\s*\)`, 'g'))].map(([match]) => match),
  ];
  const synchronous = [...text.matchAll(/\b(execFileSync|spawnSync|execSync|runSync)\s*\(/g)].map(([, name]) => name!);
  return { direct, synchronous };
}

test('every process launch in the backend goes through test-process.ts', () => {
  const server = join(root, 'src', 'server');
  // The router itself, and the launcher thread's side that creates the real processes.
  const owners = new Set(['platform/test-process.ts', 'platform/launcher-relay.ts']);
  // Synchronous launches wait for the program to end, so no thread can take them; each is listed with why it stays.
  const synchronousAllowed: Record<string, string> = {
    // excludeFromGit's git rev-parse: never on the HTTP thread. It runs on the local-memory worker thread and in the
    // memory sync CLI process only (pinned by the next test).
    'local-memory.ts': 'execFileSync',
    // runSync, the platform helpers' synchronous form (its declaration, then its execFileSync).
    'platform/host.ts': 'runSync,execFileSync',
    // A lost launcher thread's process tree (rare, see stopOrphan).
    'platform/launcher-thread.ts': 'spawnSync',
    // macOS/Linux login shell PATH, at startup.
    'platform/shell-env.ts': 'runSync',
    // macOS vm_stat.
    'platform/system-stats.ts': 'runSync',
  };
  const directFound: string[] = [];
  const synchronousFound: Record<string, string> = {};
  for (const file of sources(server)) {
    const name = relative(server, file).replaceAll('\\', '/');
    const { direct, synchronous } = launchUses(file);
    if (direct.length && !owners.has(name)) directFound.push(`${name}: ${direct.join(' | ')}`);
    if (synchronous.length && name !== 'platform/test-process.ts') synchronousFound[name] = synchronous.join(',');
  }
  assert.deepEqual(directFound, [], 'import spawn, execFile or fork from platform/test-process.ts instead');
  assert.deepEqual(synchronousFound, synchronousAllowed);
});

test('the local-memory export that runs git synchronously is reached only from its worker thread and CLI', () => {
  const server = join(root, 'src', 'server');
  // What each module is loaded by: static imports, re-exports and dynamic import() of a relative module.
  const importers = new Map<string, { file: string; clause: string }[]>();
  for (const file of sources(server)) {
    const text = code(readFileSync(file, 'utf8'));
    const pattern = /(?:\b(import|export)\s+([^;]*?)\s+from|\bimport\s*\()\s*['"](\.{1,2}\/[^'"]+)['"]/g;
    for (const [, , clause = '*', specifier] of text.matchAll(pattern)) {
      const target = relative(server, join(file, '..', specifier!)).replaceAll('\\', '/');
      importers.set(target, [
        ...(importers.get(target) ?? []),
        { file: relative(server, file).replaceAll('\\', '/'), clause },
      ]);
    }
  }
  const by = (target: string, names?: RegExp) =>
    (importers.get(target) ?? [])
      .filter(({ clause }) => !names || clause === '*' || names.test(clause))
      .map(({ file }) => file)
      .sort();
  // excludeFromGit runs inside these exports (through exportCliPointers).
  assert.deepEqual(
    by(
      'local-memory.ts',
      /\b(?:exportConversationMemory|exportProjectMemory|(?:migrate|remove)LegacyProjectMemory)\b|\*/,
    ),
    ['local-memory-runtime.ts'],
  );
  // The worker (loaded by URL from local-memory-scheduler.ts) and the memory sync CLI, a process of its own.
  assert.deepEqual(by('local-memory-runtime.ts'), ['local-memory-cli.ts', 'local-memory-worker.ts']);
  assert.deepEqual(by('local-memory-worker.ts'), []);
  assert.deepEqual(by('local-memory-cli.ts'), []);
});

test('a call the launcher thread cannot take as data is left to the calling thread, unchanged', () => {
  useLauncherThread({ platform: 'win32' });
  try {
    const route = launcherRouter()!;
    // Each of these returns before anything is created; test-process.ts then makes the call itself, as before.
    const declined: [keyof typeof route, unknown[]][] = [
      ['spawn', ['tool', [], { shell: true }]],
      ['spawn', ['tool', [], { stdio: ['pipe', 'pipe', 'pipe', 'ipc'] }]],
      ['spawn', ['tool', [], { stdio: [process.stdin, 'pipe', 'pipe'] }]],
      ['spawn', ['tool', [], { uid: 0 }]],
      ['spawn', ['tool', [], { argv0: 'other' }]],
      ['execFile', ['tool', ['a\0b']]],
      ['execFile', ['tool', [], { cwd: new URL('file:///') }]],
      ['fork', ['module.js', [], { serialization: 'advanced' }]],
      ['fork', ['module.js', [], { stdio: ['pipe', 'pipe', 'pipe'] }]],
    ];
    for (const [kind, args] of declined) assert.equal(route[kind](args), undefined, `${kind} ${String(args[2])}`);
  } finally {
    void closeLauncherThread();
  }
  // macOS and Linux never route.
  useLauncherThread({ platform: 'darwin' });
  assert.equal(launcherRouter(), undefined);
});

// --- Stops and shutdown while a launch is still on the launcher thread ---------------------------------------------

test(
  'a stop right after a launch waits for its process ID, then stops it by that ID',
  { timeout: 120_000 },
  async (t) => {
    const directory = fixtureDirectory(t);
    const { tool } = writeFixtures(directory);
    // The maintainer's full-suite runner, stopped in the same turn it launched: the launcher thread has not yet
    // reported the process ID. Windows stops the tree with taskkill /t by that ID; elsewhere the process group.
    const result = await isolated(`
    import { spawn, execFile } from ${moduleUrl('platform/test-process.ts')};
    import { useLauncherThread, closeLauncherThread } from ${moduleUrl('platform/launcher-thread.ts')};
    import { FullSuiteRunner } from ${moduleUrl('maintainer/suite-runner.ts')};
    useLauncherThread({ platform: 'win32' });
    const stops = [];
    const kill = process.kill;
    process.kill = (pid, signal) => {
      if (pid < 0) stops.push(-pid);
      return kill.call(process, pid, signal);
    };
    let launched;
    const runner = new FullSuiteRunner({
      config: async () => undefined,
      store: { get: () => undefined, save: () => {} },
      audit: () => {},
      spawn: (...args) => (launched = spawn(...args)),
      exec: (file, args, options, callback) => {
        stops.push(Number(args[args.indexOf('/pid') + 1]));
        return execFile(file, args, options, callback);
      },
    });
    const controller = new AbortController();
    const running = runner.execute(process.execPath, [${JSON.stringify(tool)}, 'hang'], { windowsHide: true }, 60_000, controller.signal);
    const pidAtStop = launched.pid ?? null;
    controller.abort();
    const output = await running;
    if (launched.exitCode === null && launched.signalCode === null) await new Promise((done) => launched.once('close', done));
    await closeLauncherThread();
    process.stdout.write(JSON.stringify({ pidAtStop, pid: launched.pid, error: output.error, stops }));
  `);
    assert.equal(result.pidAtStop, null, 'the stop came before the launcher thread reported the process');
    assert.equal(result.error, 'aborted');
    assert.ok(Number.isSafeInteger(result.pid) && (result.pid as number) > 0);
    assert.deepEqual(result.stops, [result.pid]);
  },
);

test('every stop by a child process ID first waits for a launch the launcher thread is still making', () => {
  const server = join(root, 'src', 'server');
  const unwaited = sources(server).flatMap((file) => {
    const text = readFileSync(file, 'utf8');
    return /windowsTreeKill\(\s*\w+\.pid\b/.test(text) && !/\blaunchSettled\(/.test(text)
      ? [relative(server, file).replaceAll('\\', '/')]
      : [];
  });
  assert.deepEqual(unwaited, [], 'await launchSettled(child) before reading child.pid for a tree stop');
});

// git.ts's captureGit only ends stdin and never listens for 'error' there. Ending the threads while that end is still
// unanswered (it waits behind the launch while the process is being created, and for one round trip after) must fail
// git's call, not emit an unhandled 'error' that ends the backend.
test(
  'ending the launcher threads under a git call that has not answered its stdin end does not crash the backend',
  { timeout: 120_000 },
  async (t) => {
    const directory = fixtureDirectory(t);
    const { tool } = writeFixtures(directory);
    const preload = join(directory, 'launch-delay.cjs');
    writeFileSync(preload, delayPreload);
    process.env.LAUNCH_DELAY_MS = '1000';
    t.after(() => delete process.env.LAUNCH_DELAY_MS);
    const result = await isolated(
      `
    import { execFile } from ${moduleUrl('platform/test-process.ts')};
    import { captureGit } from ${moduleUrl('git.ts')};
    import { useLauncherThread, closeLauncherThread } from ${moduleUrl('platform/launcher-thread.ts')};
    useLauncherThread({ platform: 'win32' });
    // While git is still being created.
    const git = captureGit('.', ['--version'], { timeoutMs: 30_000 });
    await closeLauncherThread();
    const creating = await git;
    // Just after a launch, before the thread has answered its stdin end.
    useLauncherThread({ platform: 'win32' });
    const spawned = await new Promise((resolve) => {
      const child = execFile(process.execPath, [${JSON.stringify(tool)}, 'hang'], (error) => resolve(error?.message ?? null));
      child.once('spawn', () => {
        child.stdin.end();
        void closeLauncherThread();
      });
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    process.stdout.write(JSON.stringify({ creating: { exitCode: creating.exitCode, stdout: creating.stdout }, spawned }));
  `,
      ['--require', preload],
    );
    assert.deepEqual(result, {
      creating: { exitCode: 1, stdout: '' },
      spawned: 'runtime-process-closed',
    });
  },
);

test(
  'shutdown ends the launcher threads only after git and helpers of every stage have finished',
  { timeout: 120_000 },
  async (t) => {
    const directory = fixtureDirectory(t);
    const { tool } = writeFixtures(directory);
    // A workspace-stage launch (git, a decoder, a helper) still running when the process stage has already finished,
    // and one the controller owns (Laya's worker, run finalization's git) that it ends only in its own close, after
    // the workspace's.
    const shutdown = (closeWithProcesses: boolean) =>
      isolated(`
    import { execFile } from ${moduleUrl('platform/test-process.ts')};
    import { useLauncherThread, closeLauncherThread } from ${moduleUrl('platform/launcher-thread.ts')};
    import { closeExecutionResources } from ${moduleUrl('shutdown.ts')};
    useLauncherThread({ platform: 'win32' });
    const output = {};
    const git = (stage) => {
      let child;
      const done = new Promise((resolve) => {
        child = execFile(process.execPath, [${JSON.stringify(tool)}, 'upper'], (error, stdout) => {
          output[stage] = { error: error?.message ?? null, stdout };
          resolve();
        });
      });
      return { done, finish: () => child.stdin.end(stage), spawned: new Promise((resolve) => child.once('spawn', resolve)) };
    };
    const controllerOwned = git('controller');
    // Started long before shutdown, as the controller's are.
    await controllerOwned.spawned;
    await closeExecutionResources({
      workspace: () => {
        const workspace = git('workspace');
        // Its input ends only after the other first stages are done.
        setTimeout(workspace.finish, 300);
        return workspace.done;
      },
      processes: async () => {
        if (${closeWithProcesses}) await closeLauncherThread();
      },
      extensions: async () => {},
      // As controller.close() aborts its runs and ends Laya, then waits for them.
      controller: () => {
        controllerOwned.finish();
        return controllerOwned.done;
      },
      launchers: () => closeLauncherThread(),
    });
    process.stdout.write(JSON.stringify(output));
  `);
    assert.deepEqual(await shutdown(false), {
      controller: { error: null, stdout: 'CONTROLLER' },
      workspace: { error: null, stdout: 'WORKSPACE' },
    });
    // Why the order matters: ending the threads with an earlier stage cuts short what the later ones still own.
    assert.deepEqual(await shutdown(true), {
      controller: { error: 'runtime-process-closed', stdout: '' },
      workspace: { error: 'runtime-process-closed', stdout: '' },
    });
  },
);
