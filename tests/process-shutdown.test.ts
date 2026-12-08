import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileAsync = promisify(execFile);
const processModuleUrl = new URL('../src/server/adapters/process.ts', import.meta.url).href;
const fixtureExitUrl = new URL('./helpers/fixture-exit.ts', import.meta.url).href;
const processJobsUrl = new URL('../src/server/platform/process-jobs.ts', import.meta.url).href;
const root = fileURLToPath(new URL('..', import.meta.url));

// Script lines for an isolated case: `args` start a Node process that runs until it is stopped, and `watched` reads the
// exit-watch token it prints. A PID cannot show whether such a process ended (see tests/helpers/fixture-exit.ts).
const watchedChildSource = `
    const args = ['-e', fixtureExitClient + 'watchExit(' + exits.port + ', token => { console.log(token); process.stdin.resume(); setInterval(() => {}, 1000); })'];
    const watched = async child => ({ pid: child.pid, token: String((await once(child.stdout, 'data'))[0]).trim() });`;

// Each case gets a fresh process module. Its intentionally irreversible shutdown gate cannot
// contaminate the Codex adapter tests, even if a caller disables node:test file isolation.
async function isolated(script: string) {
  const { stdout } = await execFileAsync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    cwd: root,
    timeout: 15_000,
    windowsHide: true,
    maxBuffer: 64 * 1024,
  });
  return JSON.parse(stdout.trim()) as Record<string, unknown>;
}

test('spawnTarget marks its child as a PugPort executor', async () => {
  const result = await isolated(`
    import { once } from 'node:events';
    import { spawnTarget } from ${JSON.stringify(processModuleUrl)};
    const target = { id: 'mock', provider: 'codex', label: 'Mock', environment: 'native', enabled: true, command: process.execPath };
    const child = await spawnTarget(target, ['-e', 'process.stdout.write(process.env.PUGPORT_EXECUTOR || "missing")'], { env: { ...process.env, pugport_executor: '0' } });
    let output = ''; child.stdout.on('data', chunk => output += chunk);
    await once(child, 'close');
    process.stdout.write(JSON.stringify({ marker: output }));
  `);
  assert.equal(result.marker, '1');
});

test(
  'application shutdown reaps all live owned children, remains idempotent, and leaves unowned processes alone',
  { timeout: 20_000 },
  async () => {
    const result = await isolated(`
    import assert from 'node:assert/strict';
    import { spawn } from 'node:child_process';
    import { once } from 'node:events';
    import { spawnTarget, terminateProcess, shutdownOwnedProcesses } from ${JSON.stringify(processModuleUrl)};
    import { fixtureExitClient, startFixtureExitWatcher } from ${JSON.stringify(fixtureExitUrl)};
    const target = { id: 'mock', provider: 'codex', label: 'Mock', environment: 'native', enabled: true, command: process.execPath };
    const exits = await startFixtureExitWatcher();
    ${watchedChildSource}
    const unowned = spawn(process.execPath, args, { stdio: 'pipe', windowsHide: true });
    await once(unowned, 'spawn');
    const owned = [];
    const ownedProcesses = [];
    try {
      const unownedProcess = await watched(unowned);
      owned.push(await spawnTarget({ ...target, id: 'quota-discovery' }, args));
      owned.push(await spawnTarget({ ...target, id: 'task-execution' }, args));
      for (const child of owned) ownedProcesses.push(await watched(child));
      await terminateProcess(unowned);
      assert.equal(unowned.exitCode, null);
      const stopping = shutdownOwnedProcesses();
      assert.equal(shutdownOwnedProcesses(), stopping);
      await stopping;
      for (const child of owned)
        assert.ok(child.exitCode !== null || child.signalCode !== null, 'owned child must exit before shutdown resolves');
      await exits.assertEnded(ownedProcesses);
      await exits.assertRunning([unownedProcess]);
      await assert.rejects(spawnTarget(target, args), /operation-cancelled/);
      await shutdownOwnedProcesses();
      process.stdout.write(JSON.stringify({ stopped: owned.length, unownedSurvived: true, lateSpawnBlocked: true }));
    } finally {
      await Promise.all(owned.map(child => terminateProcess(child)));
      const closed = once(unowned, 'close');
      unowned.kill();
      await closed;
      await exits.close();
    }
  `);
    assert.deepEqual(result, { stopped: 2, unownedSurvived: true, lateSpawnBlocked: true });
  },
);

test(
  'shutdown while executable resolution is pending prevents any subsequent OS spawn',
  { timeout: 20_000 },
  async () => {
    const result = await isolated(`
    import assert from 'node:assert/strict';
    import childProcess from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    let calls = 0;
    const originalSpawn = childProcess.spawn;
    childProcess.spawn = (...args) => { calls++; return originalSpawn(...args); };
    syncBuiltinESMExports();
    const { spawnTarget, shutdownOwnedProcesses } = await import(${JSON.stringify(processModuleUrl)});
    const target = { id: 'mock', provider: 'codex', label: 'Mock', environment: 'native', enabled: true, command: process.execPath };
    const pending = spawnTarget(target, ['-e', 'setInterval(() => {}, 1000)']);
    const rejected = assert.rejects(pending, /operation-cancelled/);
    await shutdownOwnedProcesses();
    await rejected;
    assert.equal(calls, 0, 'access/resolve continuation must not launch after shutdown');
    process.stdout.write(JSON.stringify({ spawnCalls: calls }));
  `);
    assert.deepEqual(result, { spawnCalls: 0 });
  },
);

for (const [ignoreTerm, leaderExitsFirst] of [
  [false, false],
  [true, false],
  [false, true],
  [true, true],
])
  test(
    `POSIX cleanup stops a helper ${leaderExitsFirst ? 'whose leader already closed' : 'after its leader exits on EOF'}${ignoreTerm ? ', escalating ignored TERM' : ''}`,
    { skip: process.platform === 'win32', timeout: 20_000 },
    async () => {
      const helperSource = `${ignoreTerm ? "process.on('SIGTERM', () => {});" : ''}console.log('ready');setInterval(() => {}, 1000);`;
      const parentSource = `const {spawn}=require('node:child_process');
        const helper=spawn(process.execPath,['-e',${JSON.stringify(helperSource)}],{stdio:['ignore','pipe','ignore']});
        helper.stdout.once('data',()=>{helper.stdout.destroy();helper.unref();console.log(helper.pid);${leaderExitsFirst ? 'setTimeout(()=>process.exit(0),25)' : ''}});
        process.stdin.resume();process.stdin.on('end',()=>process.exit(0));`;
      const result = await isolated(`
        import assert from 'node:assert/strict';
        import { spawn } from 'node:child_process';
        import { once } from 'node:events';
        import { spawnTarget, terminateProcess, isOwnedProcess, shutdownOwnedProcesses } from ${JSON.stringify(processModuleUrl)};
        const parentSource = ${JSON.stringify(parentSource)};
        const target={id:'synthetic-parent',provider:'codex',label:'Synthetic',environment:'native',enabled:true,command:process.execPath};
        const unrelated=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
        let parent, helperPid;
        try {
          await once(unrelated,'spawn');
          parent=await spawnTarget(target,['-e',parentSource]);
          const [output]=await once(parent.stdout,'data');
          helperPid=Number(output.toString().trim());
          assert.ok(Number.isSafeInteger(helperPid) && helperPid > 0);
          ${leaderExitsFirst ? "await once(parent,'close');assert.equal(isOwnedProcess(parent.pid),false);" : ''}
          await terminateProcess(parent);
          assert.ok(parent.exitCode!==null || parent.signalCode!==null);
          assert.throws(()=>process.kill(helperPid,0),error=>error.code==='ESRCH','helper must be gone before cancellation resolves');
          assert.doesNotThrow(()=>process.kill(unrelated.pid,0));
          await terminateProcess(parent);
          await shutdownOwnedProcesses();
          process.stdout.write(JSON.stringify({parentStopped:true,helperStopped:true,unrelatedSurvived:true}));
        } finally {
          if(helperPid) {try{process.kill(helperPid,'SIGKILL')}catch{}}
          if(parent) await terminateProcess(parent);
          const closed=once(unrelated,'close');unrelated.kill('SIGKILL');await closed;
        }
      `);
      assert.deepEqual(result, { parentStopped: true, helperStopped: true, unrelatedSurvived: true });
    },
  );

for (const signal of ['SIGTERM', 'SIGKILL'])
  for (const disappears of [true, false])
    test(
      `POSIX ${signal} EPERM ${disappears ? 'accepts proven group exit' : 'rejects a group still running'}`,
      { skip: process.platform === 'win32', timeout: 20000 },
      async () => {
        const result = await isolated(`
        import assert from 'node:assert/strict';
        import {once} from 'node:events';
        import {spawnTarget,terminateProcess} from ${JSON.stringify(processModuleUrl)};
        const target={id:'synthetic',provider:'codex',label:'Synthetic',environment:'native',enabled:true,command:process.execPath};
        const child=await spawnTarget(target,['-e',"process.on('SIGTERM',()=>{});console.log('ready');process.stdin.resume();setInterval(()=>{},1000)"]);
        await once(child.stdout,'data');
        const kill=process.kill;
        let denied=0;
        process.kill=(pid,signal)=>{
          if(pid===-child.pid&&signal===${JSON.stringify(signal)}) {
            denied++;
            if(${disappears})kill(pid,'SIGKILL');
            throw Object.assign(new Error('synthetic EPERM after concurrent exit'),{code:'EPERM'});
          }
          return kill(pid,signal);
        };
        try {
          const stopping=terminateProcess(child);
          ${disappears ? "await stopping;assert.throws(()=>kill(-child.pid,0),error=>error.code==='ESRCH');" : "await assert.rejects(stopping,{code:'owned-processes-still-running'});assert.doesNotThrow(()=>kill(-child.pid,0));"}
          assert.equal(denied,1);
          process.stdout.write(JSON.stringify({denied,disappears:${disappears}}));
        } finally {
          process.kill=kill;
          if(child.exitCode===null&&child.signalCode===null){
            const closed=once(child,'close');
            try{kill(-child.pid,'SIGKILL');}catch(error){if(!['ESRCH','EPERM'].includes(error.code))throw error;}
            await closed;
          }
        }
      `);
        assert.deepEqual(result, { denied: 1, disappears });
      },
    );

test('Windows shutdown falls back to the owned child handle when taskkill fails', { timeout: 20_000 }, async () => {
  const result = await isolated(`
    import assert from 'node:assert/strict';
    import childProcess from 'node:child_process';
    import { once } from 'node:events';
    import { syncBuiltinESMExports } from 'node:module';
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const originalSpawn = childProcess.spawn;
    let failedTreeKills = 0;
    childProcess.spawn = (command, args, options) => {
      if (String(command).endsWith('taskkill.exe')) {
        failedTreeKills++;
        return originalSpawn(process.execPath, ['-e', 'process.exit(1)'], options);
      }
      return originalSpawn(command, args, options);
    };
    syncBuiltinESMExports();
    const { spawnTarget, shutdownOwnedProcesses } = await import(${JSON.stringify(processModuleUrl)});
    const { fixtureExitClient, startFixtureExitWatcher } = await import(${JSON.stringify(fixtureExitUrl)});
    // The path of a CLI without a job (no job broker): on Windows the job would stop it before any taskkill.
    (await import(${JSON.stringify(processJobsUrl)})).disableProcessJobs();
    const target = { id: 'mock', provider: 'codex', label: 'Mock', environment: 'native', enabled: true, command: process.execPath };
    const exits = await startFixtureExitWatcher();
    ${watchedChildSource}
    const child = await spawnTarget(target, args);
    let handleKills = 0;
    const originalKill = child.kill.bind(child);
    child.kill = signal => { handleKills++; return originalKill(signal); };
    try {
      const watchedChild = await watched(child);
      await shutdownOwnedProcesses();
      assert.equal(failedTreeKills, 1);
      assert.equal(handleKills, 1, 'failed taskkill must trigger direct child termination');
      assert.ok(child.exitCode !== null || child.signalCode !== null, 'fallback must reap the child before shutdown resolves');
      await exits.assertEnded([watchedChild]);
      process.stdout.write(JSON.stringify({ failedTreeKills, handleKills, childStopped: true }));
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        const closed = once(child, 'close');
        originalKill('SIGKILL');
        await closed;
      }
      await exits.close();
    }
  `);
  assert.deepEqual(result, { failedTreeKills: 1, handleKills: 1, childStopped: true });
});

// #127: the real taskkill is never launched here, so an id Windows has already reused cannot be hit by this test.
test(
  'Windows stop never tree-kills the id of a leader that exited while a helper holds its output',
  { timeout: 20_000 },
  async () => {
    const leaderSource = `const {spawn}=require('node:child_process');
      const helper=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:['ignore','inherit','inherit'],detached:true,windowsHide:true});
      helper.unref();helper.once('spawn',()=>console.log(helper.pid));
      process.stdin.resume();process.stdin.on('end',()=>process.exit(0));`;
    const result = await isolated(`
      import assert from 'node:assert/strict';
      import childProcess from 'node:child_process';
      import { once } from 'node:events';
      import { syncBuiltinESMExports } from 'node:module';
      Object.defineProperty(process, 'platform', { value: 'win32' });
      const originalSpawn = childProcess.spawn;
      const treeKills = [];
      childProcess.spawn = (command, args, options) => {
        if (String(command).endsWith('taskkill.exe')) {
          treeKills.push(args.join(' '));
          return originalSpawn(process.execPath, ['-e', 'process.exit(0)'], options);
        }
        return originalSpawn(command, args, options);
      };
      syncBuiltinESMExports();
      const { spawnTarget, terminateProcess, isOwnedProcess, shutdownOwnedProcesses } = await import(${JSON.stringify(processModuleUrl)});
      const target = { id: 'mock', provider: 'codex', label: 'Mock', environment: 'native', enabled: true, command: process.execPath };
      const helpers = [];
      const start = async () => {
        const leader = await spawnTarget(target, ['-e', ${JSON.stringify(leaderSource)}]);
        const [output] = await once(leader.stdout, 'data');
        const helper = Number(output.toString().trim());
        assert.ok(Number.isSafeInteger(helper) && helper > 0);
        helpers.push(helper);
        const seen = { closed: false };
        leader.once('close', () => { seen.closed = true; });
        return { leader, seen };
      };
      try {
        const running = await start();
        const began = Date.now();
        await terminateProcess(running.leader);
        const stopMs = Date.now() - began;
        assert.equal(running.leader.exitCode, 0);
        assert.ok(stopMs >= 550, 'the helper must have kept close from arriving on its own: ' + stopMs);
        assert.ok(stopMs < 5000, 'termination must stay bounded: ' + stopMs);
        assert.deepEqual(treeKills, []);
        assert.equal(running.seen.closed, true);
        assert.equal(isOwnedProcess(running.leader.pid), false);

        const exited = await start();
        exited.leader.stdin.end();
        await once(exited.leader, 'exit');
        await new Promise(done => setTimeout(done, 200));
        assert.equal(exited.seen.closed, false, 'the helper must still hold the output pipe');
        const shutdownBegan = Date.now();
        await shutdownOwnedProcesses();
        const shutdownMs = Date.now() - shutdownBegan;
        assert.ok(shutdownMs < 5000, 'shutdown must stay bounded: ' + shutdownMs);
        assert.deepEqual(treeKills, []);
        assert.equal(exited.seen.closed, true);
        assert.equal(isOwnedProcess(exited.leader.pid), false);
        process.stdout.write(JSON.stringify({ treeKills: treeKills.length, stopped: true, shutDown: true }));
      } finally {
        for (const helper of helpers) { try { process.kill(helper, 'SIGKILL'); } catch {} }
      }
    `);
    assert.deepEqual(result, { treeKills: 0, stopped: true, shutDown: true });
  },
);

test('shutdown rejects when best-effort termination leaves an owned child running', { timeout: 20_000 }, async () => {
  const result = await isolated(`
    import assert from 'node:assert/strict';
    import childProcess from 'node:child_process';
    import { once } from 'node:events';
    import { syncBuiltinESMExports } from 'node:module';
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const originalSpawn = childProcess.spawn;
    childProcess.spawn = (command, args, options) =>
      String(command).endsWith('taskkill.exe')
        ? originalSpawn(process.execPath, ['-e', 'process.exit(1)'], options)
        : originalSpawn(command, args, options);
    syncBuiltinESMExports();
    const { spawnTarget, shutdownOwnedProcesses } = await import(${JSON.stringify(processModuleUrl)});
    // Without a job, so the failed taskkill and the disabled handle leave the child running.
    (await import(${JSON.stringify(processJobsUrl)})).disableProcessJobs();
    const target = { id: 'mock', provider: 'codex', label: 'Mock', environment: 'native', enabled: true, command: process.execPath };
    const child = await spawnTarget(target, ['-e', 'process.stdin.resume(); setInterval(() => {}, 1000)']);
    const originalKill = child.kill.bind(child);
    child.kill = () => false;
    try {
      const stopping = shutdownOwnedProcesses();
      assert.equal(shutdownOwnedProcesses(), stopping);
      await assert.rejects(stopping, error => {
        assert.ok(error instanceof AggregateError);
        assert.equal(error.code, 'owned-processes-still-running');
        assert.ok(error.errors.some(item => item.message.includes(String(child.pid))));
        return true;
      });
      assert.equal(child.exitCode, null);
      assert.equal(child.signalCode, null);
      await assert.rejects(spawnTarget(target, []), /operation-cancelled/);
      process.stdout.write(JSON.stringify({ rejected: true, lateSpawnBlocked: true }));
    } finally {
      const closed = once(child, 'close');
      originalKill('SIGKILL');
      await closed;
    }
  `);
  assert.deepEqual(result, { rejected: true, lateSpawnBlocked: true });
});

test(
  'retired WSL targets are rejected before path conversion or any OS process can launch',
  { timeout: 20_000 },
  async () => {
    const result = await isolated(`
    import assert from 'node:assert/strict';
    import childProcess from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    Object.defineProperty(process, 'platform', { value: 'win32' });
    let spawns = 0;
    childProcess.spawn = () => { spawns++; throw new Error('WSL retirement must block before spawn'); };
    syncBuiltinESMExports();
    const { spawnTarget, targetPath, shutdownOwnedProcesses } = await import(${JSON.stringify(processModuleUrl)});
    const target = { id: 'mock-wsl', provider: 'codex', label: 'Mock WSL', environment: 'wsl', enabled: true, command: 'codex' };
    for (const value of [target, { ...target, id: 'codex-wsl', environment: 'native' }]) {
      await assert.rejects(targetPath(value, 'C:/project'), /wsl-runtime-retired/);
      await assert.rejects(targetPath(value, '/already/linux/path'), /wsl-runtime-retired/);
      await assert.rejects(spawnTarget(value, ['app-server'], { cwd: 'C:/project' }), /wsl-runtime-retired/);
      await assert.rejects(spawnTarget(value, ['app-server']), /wsl-runtime-retired/);
    }
    await shutdownOwnedProcesses();
    assert.equal(spawns, 0, 'neither wslpath nor a runtime/helper may launch');
    process.stdout.write(JSON.stringify({ spawnCalls: spawns }));
  `);
    assert.deepEqual(result, { spawnCalls: 0 });
  },
);

test(
  'Windows: claude.cmd gets --settings JSON through an owner-only file that is removed when it exits',
  { timeout: 20_000 },
  async () => {
    const result = await isolated(`
    import assert from 'node:assert/strict';
    import childProcess from 'node:child_process';
    import { once } from 'node:events';
    import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
    import { tmpdir } from 'node:os';
    import { join } from 'node:path';
    import { syncBuiltinESMExports } from 'node:module';
    const posixModes = process.platform !== 'win32';
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const originalSpawn = childProcess.spawn;
    const launches = [];
    // Stands in for cmd.exe running the wrapper, or for a directly started claude.exe: up until stdin closes.
    const standIn = ['-e', 'process.stdin.resume(); process.stdin.on("end", () => process.exit(0))'];
    childProcess.spawn = (command, args, options) => {
      if (String(command).endsWith('cmd.exe') || args.includes('--settings')) {
        launches.push({ command: String(command), args });
        return originalSpawn(process.execPath, standIn, options);
      }
      return originalSpawn(command, args, options);
    };
    syncBuiltinESMExports();
    const { spawnTarget, shutdownOwnedProcesses } = await import(${JSON.stringify(processModuleUrl)});
    const folder = mkdtempSync(join(tmpdir(), 'pugport-claude-cmd-'));
    const runTemp = mkdtempSync(join(tmpdir(), 'pugport-claude-run-'));
    try {
      const claude = join(folder, 'claude.cmd');
      writeFileSync(claude, '@echo off\\r\\n');
      const settings = JSON.stringify({ autoMemoryDirectory: 'C:\\\\memory', permissions: { deny: ['Edit(~/.ssh/**)'] } });
      const target = { id: 'claude-native', provider: 'claude', label: 'Claude', environment: 'native', enabled: true, command: claude };
      const args = ['-p', '--settings', settings, '--model', 'sonnet'];
      const options = { runTemp, wrapperFileArguments: ['--settings'] };
      // cmd.exe cannot carry the quotes in the JSON.
      await assert.rejects(spawnTarget(target, args, { runTemp }), /unsafe-wrapper-argument/);

      const child = await spawnTarget(target, args, options);
      const line = launches.at(-1).args[3];
      const file = /"--settings" "([^"]+)"/.exec(line)?.[1];
      assert.ok(file && file.startsWith(runTemp), line);
      assert.equal(readFileSync(file, 'utf8'), settings);
      // Windows reports 0o666 for every file; there the per-user temp folder's ACL keeps it private.
      if (posixModes) assert.equal(statSync(file).mode & 0o077, 0);
      assert.match(line, /"-p" "--settings" "[^"]+" "--model" "sonnet"/);
      const closed = once(child, 'close');
      child.stdin.end();
      await closed;
      assert.deepEqual(readdirSync(runTemp), [], 'the settings file is removed once the CLI has exited');

      // A launch refused for another argument leaves no file behind.
      await assert.rejects(spawnTarget(target, [...args, 'a&b'], options), /unsafe-wrapper-argument/);
      assert.deepEqual(readdirSync(runTemp), []);

      // claude.exe started directly still gets the JSON itself.
      const exe = join(folder, 'claude.exe');
      writeFileSync(exe, '');
      const direct = await spawnTarget({ ...target, command: exe }, args, options);
      assert.deepEqual(launches.at(-1).args, args);
      assert.deepEqual(readdirSync(runTemp), []);
      const exited = once(direct, 'close');
      direct.stdin.end();
      await exited;
      await shutdownOwnedProcesses();
      process.stdout.write(JSON.stringify({ wrapperFile: true, removed: true, direct: true }));
    } finally {
      rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      rmSync(runTemp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  `);
    assert.deepEqual(result, { wrapperFile: true, removed: true, direct: true });
  },
);

test('macOS and Linux still refuse a .cmd target before writing any settings file', { timeout: 20_000 }, async () => {
  const result = await isolated(`
    import assert from 'node:assert/strict';
    import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
    import { tmpdir } from 'node:os';
    import { join } from 'node:path';
    Object.defineProperty(process, 'platform', { value: 'darwin' });
    const { spawnTarget } = await import(${JSON.stringify(processModuleUrl)});
    const folder = mkdtempSync(join(tmpdir(), 'pugport-claude-cmd-'));
    try {
      const claude = join(folder, 'claude.cmd');
      writeFileSync(claude, '@echo off\\n', { mode: 0o755 });
      const target = { id: 'claude-native', provider: 'claude', label: 'Claude', environment: 'native', enabled: true, command: claude };
      await assert.rejects(
        spawnTarget(target, ['--settings', '{"a":1}'], { runTemp: folder, wrapperFileArguments: ['--settings'] }),
        /unsupported-runtime-wrapper/,
      );
      assert.deepEqual(readdirSync(folder), ['claude.cmd']);
      process.stdout.write(JSON.stringify({ refused: true }));
    } finally {
      rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    }
  `);
  assert.deepEqual(result, { refused: true });
});

test(
  'Windows: a timed-out capture stops the CLI tree, not only a .cmd wrapper around it',
  { timeout: 20_000 },
  async () => {
    const result = await isolated(`
    import assert from 'node:assert/strict';
    import childProcess from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const originalSpawn = childProcess.spawn;
    const treeKills = [];
    childProcess.spawn = (command, args, options) => {
      if (String(command).endsWith('taskkill.exe')) {
        treeKills.push(args);
        // Stands in for taskkill /t /f: it stops the process it is given.
        return originalSpawn(process.execPath, ['-e', 'process.kill(Number(process.argv[1]), "SIGKILL")', args[1]], options);
      }
      return originalSpawn(command, args, options);
    };
    syncBuiltinESMExports();
    const { captureTarget, shutdownOwnedProcesses } = await import(${JSON.stringify(processModuleUrl)});
    // A hung metadata command (cursor-agent status on a slow network): it ignores stdin EOF and never exits.
    const target = { id: 'mock', provider: 'cursor', label: 'Mock', environment: 'native', enabled: true, command: process.execPath };
    const args = ['-e', 'process.stdin.resume(); setInterval(() => {}, 1000)'];
    await assert.rejects(captureTarget(target, args, { timeoutMs: 200 }), /runtime-timeout/);
    // child.kill() alone ends a .cmd wrapper's cmd.exe and leaves its node.exe running; only taskkill /t reaches it.
    assert.equal(treeKills.length, 1);
    assert.deepEqual(treeKills[0].slice(2), ['/t', '/f']);
    await shutdownOwnedProcesses();
    process.stdout.write(JSON.stringify({ treeKills: treeKills.length }));
  `);
    assert.deepEqual(result, { treeKills: 1 });
  },
);
