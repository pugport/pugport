import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import {
  brokerEntry,
  processJobsReady,
  releaseProcessJob,
  stopProcessJob,
  trackProcessJob,
  useProcessJobs,
} from '../src/server/platform/process-jobs.ts';
import { creationWindow, withSpawnLock } from '../src/server/platform/spawn-lock.ts';
import { spawn } from '../src/server/platform/test-process.ts';
import { removeTreeOptions } from './helpers/temp-dir.ts';

const execFileAsync = promisify(execFile);
const root = fileURLToPath(new URL('..', import.meta.url));
const url = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);

/** A fresh Node with its own process module: shutdown is one-way, and taskkill is watched through child_process. */
async function isolated(script: string, timeout = 60_000) {
  const { stdout } = await execFileAsync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    cwd: root,
    timeout,
    windowsHide: true,
    maxBuffer: 256 * 1024,
  });
  return JSON.parse(stdout.trim().split('\n').at(-1)!) as Record<string, unknown>;
}

test('every process creation records the window it happened in, here and on a launcher thread', async () => {
  const before = Date.now();
  const created = withSpawnLock(() => ({}));
  const window = creationWindow(created);
  assert.ok(window && before <= window[0] && window[0] <= window[1] && window[1] <= Date.now());
  assert.equal(creationWindow({}), undefined);
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  assert.ok(creationWindow(child));
  await once(child, 'exit');
  // The launcher thread measures it around its own creation and hands it over with the process id.
  const result = await isolated(`
    import { once } from 'node:events';
    import { spawn } from ${url('../src/server/platform/test-process.ts')};
    import { useLauncherThread, closeLauncherThread } from ${url('../src/server/platform/launcher-thread.ts')};
    import { creationWindow } from ${url('../src/server/platform/spawn-lock.ts')};
    useLauncherThread({ platform: 'win32' });
    const before = Date.now();
    const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    const early = creationWindow(child) ?? null;
    await once(child, 'spawn');
    const window = creationWindow(child);
    await once(child, 'exit');
    await closeLauncherThread();
    process.stdout.write(JSON.stringify({ early, ordered: !!window && before <= window[0] && window[0] <= window[1] }));
  `);
  assert.deepEqual(result, { early: null, ordered: true });
});

test('without a job broker nothing changes: no job, and the caller keeps its own way of stopping', async () => {
  // Only the backend turns jobs on, and only on Windows.
  assert.equal(await processJobsReady(), false);
  useProcessJobs({ platform: 'darwin' });
  useProcessJobs({ platform: 'linux' });
  assert.equal(await processJobsReady(), false);
  const child = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
  trackProcessJob(child, process.execPath);
  assert.equal(await stopProcessJob(child), false);
  releaseProcessJob(child);
  await once(child, 'exit');
  // A broker that cannot load (here: Win32 is missing) is reported quickly, never waited for.
  if (process.platform !== 'win32') {
    const began = Date.now();
    useProcessJobs({ platform: 'win32' });
    assert.equal(await processJobsReady(), false);
    assert.ok(Date.now() - began < 5000);
  }
});

test('the backend side talks to a broker, and shutdown waits for an idle broker to leave', async (t) => {
  // A stand-in broker (the real one needs Win32): it accepts every job and records what it was asked.
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const directory = mkdtempSync(join(tmpdir(), 'job-broker-stand-in-'));
  t.after(() => rmSync(directory, removeTreeOptions));
  const standIn = join(directory, 'broker.cjs');
  writeFileSync(
    standIn,
    `process.send({ ready: true, secret: process.env.SYNTHETIC_SECRET ?? null });
     const asked = [];
     process.on('message', (m) => { asked.push(m.op); if (m.seq) process.send({ seq: m.seq, ok: true }); });
     process.once('disconnect', () => process.exit(0));`,
  );
  const result = await isolated(`
    import childProcess from 'node:child_process';
    import { once } from 'node:events';
    import { syncBuiltinESMExports } from 'node:module';
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const fork = childProcess.fork;
    childProcess.fork = (_entry, _args, options) => fork(${JSON.stringify(standIn)}, [], { ...options, execArgv: [] });
    syncBuiltinESMExports();
    // The backend's environment holds keys and tokens: the broker gets none of it, and none of it is even read.
    process.env.SYNTHETIC_SECRET = 'synthetic';
    let secretReads = 0;
    process.env = new Proxy(process.env, {
      get: (target, name) => (name === 'SYNTHETIC_SECRET' && secretReads++, Reflect.get(target, name)),
      set: (target, name, value) => ((target[name] = value), true),
    });
    let brokerSecret;
    const listen = childProcess.ChildProcess.prototype.emit;
    childProcess.ChildProcess.prototype.emit = function (event, message, ...rest) {
      if (event === 'message' && message && 'ready' in message) brokerSecret = message.secret;
      return listen.call(this, event, message, ...rest);
    };
    const jobs = await import(${url('../src/server/platform/process-jobs.ts')});
    const { spawn } = await import(${url('../src/server/platform/test-process.ts')});
    jobs.useProcessJobs();
    const ready = await jobs.processJobsReady();
    // Counted when the broker started; the CLI started below gets the environment, as every CLI does.
    const brokerReads = secretReads;
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    jobs.trackProcessJob(child, process.execPath);
    const stopped = await jobs.stopProcessJob(child);
    child.kill();
    await once(child, 'exit');
    jobs.releaseProcessJob(child);
    // An idle broker is unreferenced: without holding it here the process would end with this await unsettled.
    await jobs.closeProcessJobs();
    process.stdout.write(JSON.stringify({ ready, stopped, brokerSecret, brokerReads }));
  `);
  assert.deepEqual(result, { ready: true, stopped: true, brokerSecret: null, brokerReads: 0 });
});

test('the packaged broker is built beside the bundles that start it, loads only koffi, and is not left out', async () => {
  const script = readFileSync(join(root, 'scripts/build.mjs'), 'utf8');
  const outfile = (entry: string) =>
    new RegExp(`entryPoints: \\['${entry.replaceAll('/', '\\/')}'\\][\\s\\S]*?outfile: '([^']+)'`).exec(script)?.[1];
  assert.equal(outfile('src/server/platform/job-broker-entry.ts'), 'dist/server/job-broker.js');
  // Found next to the server bundle, which starts it (main.ts), in the packaged app.
  const server = outfile('src/server/main.ts');
  assert.equal(server, 'dist/server/main.js');
  const module = pathToFileURL(join(root, 'packaged', server!)).href;
  const packaged = join(root, 'packaged', 'dist', 'server', 'job-broker.js');
  assert.equal(
    brokerEntry(module, (file) => file === packaged),
    packaged,
  );
  assert.equal(
    brokerEntry(module, () => false),
    undefined,
    'missing means no broker',
  );
  assert.ok(existsSync(brokerEntry()!), 'the source entry, in a checkout');
  // Its bundle keeps packages external, like mxc-helper.js: only koffi (shipped with the app) and Node built-ins.
  const result = await build({
    entryPoints: [join(root, 'src/server/platform/job-broker-entry.ts')],
    bundle: true,
    platform: 'node',
    format: 'esm',
    packages: 'external',
    target: 'node24',
    write: false,
    metafile: true,
  });
  const imports = Object.values(result.metafile.outputs).flatMap((output) => output.imports.map((entry) => entry.path));
  assert.deepEqual([...new Set(imports.filter((path) => !path.startsWith('node:')))], ['koffi']);
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  assert.equal(manifest.dependencies.koffi, '3.3.3', 'a direct dependency, so the package keeps it');
  // electron-builder packages all of dist unless a files list leaves it out.
  const builder = readFileSync(join(root, 'electron-builder.yml'), 'utf8');
  assert.ok(!/^files:/m.test(builder) || /dist\/(\*\*|server)/.test(builder), 'dist/server is packaged');
});

// Windows: a real CLI leader and a helper it starts with the leader's standard output and error. The helper keeps
// running after the leader exits, so only the job can reach it. A fixture exit watcher, not a process id, shows that
// it ended (tests/helpers/fixture-exit.ts), and taskkill must never run.
// With `thread`, as in the backend: the broker and the CLI are created on launcher threads (main.ts turns them on
// first). That case uses a leader that already exited: only the job can reach its helper, whichever thread stops it.
const windowsCase = (label: string, shim: boolean, leaderExits: boolean, thread = false) =>
  test(
    `Windows stop ends ${label} through the CLI's job, without taskkill`,
    { skip: process.platform !== 'win32' && 'Windows job objects', timeout: 90_000 },
    async () => {
      const result = await isolated(`
      import assert from 'node:assert/strict';
      import childProcess from 'node:child_process';
      import { once } from 'node:events';
      import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      import { tmpdir } from 'node:os';
      import { join } from 'node:path';
      const original = childProcess.spawn;
      const treeKills = [];
      childProcess.spawn = (command, args, options) => {
        if (String(command).toLowerCase().endsWith('taskkill.exe')) treeKills.push(args.join(' '));
        return original(command, args, options);
      };
      syncBuiltinESMExports();
      const { useLauncherThread, closeLauncherThread } = await import(${url('../src/server/platform/launcher-thread.ts')});
      if (${thread}) useLauncherThread({ platform: 'win32' });
      // As main.ts does at backend start.
      (await import(${url('../src/server/platform/process-jobs.ts')})).useProcessJobs();
      const { spawnTarget, terminateProcess, shutdownOwnedProcesses } = await import(${url('../src/server/adapters/process.ts')});
      const { fixtureExitClient, startFixtureExitWatcher } = await import(${url('./helpers/fixture-exit.ts')});
      const exits = await startFixtureExitWatcher();
      const directory = mkdtempSync(join(tmpdir(), 'process-jobs-'));
      const helperSource = fixtureExitClient + 'watchExit(' + exits.port + ', token => { console.log(JSON.stringify({ pid: process.pid, token })); setInterval(() => {}, 1000); })';
      // Started in the leader's first moment (before or right after its job exists), detached, holding its output.
      const leaderSource = "const {spawn}=require('node:child_process');" +
        "const helper=spawn(process.execPath,['-e'," + JSON.stringify(helperSource) + "],{stdio:['ignore','inherit','inherit'],detached:true,windowsHide:true});" +
        "helper.unref();process.stdin.resume();" +
        // A leader that ignores the end of its input runs until it is stopped.
        (${leaderExits} ? "process.stdin.on('end',()=>process.exit(0));" : 'setInterval(()=>{},1000);');
      writeFileSync(join(directory, 'cli.cjs'), leaderSource);
      writeFileSync(join(directory, 'cli.cmd'), '@"' + process.execPath + '" "' + join(directory, 'cli.cjs') + '" %*\\r\\n');
      const target = ${shim}
        ? { id: 'mock', provider: 'codex', label: 'Mock', environment: 'native', enabled: true, command: join(directory, 'cli.cmd') }
        : { id: 'mock', provider: 'codex', label: 'Mock', environment: 'native', enabled: true, command: process.execPath, args: [join(directory, 'cli.cjs')] };
      let helper;
      try {
        const leader = await spawnTarget(target, []);
        const seen = { closed: false };
        leader.once('close', () => { seen.closed = true; });
        leader.stderr.resume();
        const [line] = await once(leader.stdout, 'data');
        helper = JSON.parse(String(line).trim().split('\\n')[0]);
        if (${leaderExits}) {
          leader.stdin.end();
          await once(leader, 'exit');
          await new Promise((done) => setTimeout(done, 300));
          assert.equal(seen.closed, false, 'the helper still holds the output');
        }
        await exits.assertRunning([helper]);
        await terminateProcess(leader);
        assert.ok(leader.exitCode !== null || leader.signalCode !== null);
        assert.equal(seen.closed, true);
        await exits.assertEnded([helper]);
        assert.deepEqual(treeKills, []);
        await shutdownOwnedProcesses();
        await closeLauncherThread();
        process.stdout.write(JSON.stringify({ ended: true, treeKills: treeKills.length }));
      } finally {
        if (helper) await exits.assertEnded([helper]).catch(() => { try { process.kill(helper.pid, 'SIGKILL'); } catch {} });
        await exits.close();
        rmSync(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      }
    `);
      assert.deepEqual(result, { ended: true, treeKills: 0 });
    },
  );

windowsCase('the helper of a CLI that already exited', false, true);
windowsCase('a running CLI and its helper', false, false);
windowsCase('the helper of a .cmd shim whose CLI already exited', true, true);
windowsCase('on launcher threads, as in the backend, the helper of a .cmd shim whose CLI exited', true, true, true);
