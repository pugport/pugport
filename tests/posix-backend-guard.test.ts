import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fork, spawn, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, writeFile, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer, connect } from 'node:net';
import { fileURLToPath } from 'node:url';
import { OwnedBackend } from '../src/electron/backend.ts';
import { createPosixBackendGuard, parsePosixProcessList } from '../src/electron/posix-backend-guard.ts';
import { removeTreeOptions } from './helpers/temp-dir.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const moduleUrl = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
async function waitFor(check: () => boolean) {
  const until = Date.now() + 10000;
  while (!check()) {
    if (Date.now() >= until) throw Error('Synthetic process observation timed out');
    await new Promise((done) => setTimeout(done, 20));
  }
}
const helperScript = "process.on('SIGTERM',()=>{});setInterval(()=>{},1000)";
const commandScript = `const {spawn}=require('node:child_process');
const helper=spawn(process.execPath,['-e',${JSON.stringify(helperScript)}],{stdio:'ignore'});
helper.once('spawn',()=>console.log(JSON.stringify({command:process.pid,helper:helper.pid})));
process.on('SIGTERM',()=>{});process.stdin.resume();setInterval(()=>{},1000);`;

for (const mode of ['forced-stop', 'crash-recovery', 'normal-cancellation'] as const)
  test(
    `POSIX ${mode} confirms task and descendant exit before completion`,
    { skip: process.platform === 'win32', timeout: 25000 },
    async () => {
      const directory = await mkdtemp(join(tmpdir(), 'pugport-posix-test-'));
      const fixture = join(directory, 'backend.mts');
      await writeFile(
        fixture,
        `
import {waitForPosixContainment} from ${moduleUrl('../src/server/backend-bootstrap.ts')};
import {spawnTarget,terminateProcess} from ${moduleUrl('../src/server/adapters/process.ts')};
import {APP_NAME,APP_VERSION} from ${moduleUrl('../src/shared/identity.ts')};
await waitForPosixContainment(process);
let task;
if(process.env.FIRST==='1') {
  task=await spawnTarget({id:'synthetic',provider:'codex',label:'Synthetic',environment:'native',enabled:true,command:process.execPath},['-e',${JSON.stringify(commandScript)}]);
  let output='';
  await new Promise(done=>task.stdout.on('data',bytes=>{output+=bytes.toString();if(output.includes('\\n'))done()}));
  process.send({type:'probe',...JSON.parse(output.trim()),wrapper:task.pid,path:process.env.PUGPORT_POSIX_GUARD_SOCKET});
}
process.on('message',async value=>{
  if(value.type==='cancel'&&task){
    try {await terminateProcess(task);process.send({type:'cancelled',signal:task.signalCode});}
    catch(error){process.send({type:'cancel-failed',error:error.message});}
  }
});
process.send({type:'ready',name:APP_NAME,version:APP_VERSION,port:54329,dataDir:process.env.COMBORUNNER_DATA_DIR});
setInterval(()=>{},1000);
`,
      );
      const unrelated = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
      await once(unrelated, 'spawn');
      let first: ChildProcess | undefined;
      let launches = 0;
      let cancelled = false;
      let cancellationError: string | undefined;
      let cancellationSignal: string | undefined;
      let diagnostic = '';
      let probe: { command: number; helper: number; wrapper: number; path: string } | undefined;
      const backend = new OwnedBackend({
        root,
        dataDir: directory,
        port: 54329,
        startupMs: 10000,
        shutdownMs: 40,
        killMs: 5000,
        restartBackoffMs: 10,
        guard: createPosixBackendGuard,
        launch: (env) => {
          const child = fork(fixture, [], {
            execPath: process.execPath,
            execArgv: ['--import', 'tsx'],
            cwd: root,
            env: { ...env, FIRST: String(++launches === 1 ? 1 : 0) },
            detached: true,
            stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
          });
          first ??= child;
          child.stderr?.on('data', (bytes) => {
            diagnostic = (diagnostic + bytes.toString()).slice(-4000);
          });
          child.once('exit', (code, signal) => {
            diagnostic += `\nbackend exit ${code} ${signal}`;
          });
          child.on('message', (input) => {
            const value = input as typeof probe & { type?: string; signal?: string; error?: string };
            if (value?.type === 'probe') probe = value;
            if (value?.type === 'cancelled') {
              cancellationSignal = value.signal;
              cancelled = true;
            }
            if (value?.type === 'cancel-failed') cancellationError = value.error;
          });
          return child;
        },
      });
      try {
        await backend.start();
        assert.ok(probe);
        assert.ok(alive(probe.command) && alive(probe.helper));
        for (const packet of ['null', '[]', JSON.stringify({ pid: unrelated.pid, token: 'wrong' })]) {
          const impostor = connect(probe.path);
          impostor.on('error', () => {});
          impostor.once('connect', () => impostor.write(packet + '\n'));
          await once(impostor, 'close');
        }
        if (mode === 'crash-recovery') {
          const exited = once(first!, 'exit');
          first!.kill('SIGKILL');
          await exited;
          await backend.start();
          assert.equal(launches, 2);
          assert.equal(backend.state.phase, 'ready');
        } else if (mode === 'normal-cancellation') {
          first!.send({ type: 'cancel' });
          await waitFor(() => cancelled || cancellationError !== undefined).catch((error: Error) => {
            throw new Error(`${error.message}; ${diagnostic}`);
          });
          assert.equal(cancellationError, undefined, diagnostic);
          assert.equal(cancellationSignal, 'SIGKILL');
        } else {
          await backend.stop();
          assert.equal(backend.state.phase, 'stopped');
        }
        assert.equal(alive(probe.command), false, 'command is gone before completion');
        assert.equal(alive(probe.helper), false, 'descendant is gone before completion');
        assert.equal(alive(probe.wrapper), false, 'group anchor is gone before completion');
        assert.equal(alive(unrelated.pid!), true, 'unrelated child survives');
        await backend.stop();
        await assert.rejects(access(probe.path), { code: 'ENOENT' });
      } finally {
        await backend.stop().catch(() => {});
        if (probe?.wrapper && alive(probe.wrapper)) process.kill(-probe.wrapper, 'SIGKILL');
        const exited = once(unrelated, 'exit');
        unrelated.kill('SIGKILL');
        await exited;
        await rm(directory, removeTreeOptions);
      }
    },
  );

for (const execPath of [
  process.execPath,
  ...(process.platform === 'darwin'
    ? [join(root, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron')]
    : []),
])
  test(
    `POSIX guarded commands preserve stdout, stderr, exit codes and spawn errors under ${execPath === process.execPath ? 'Node' : 'Electron'}`,
    { skip: process.platform === 'win32', timeout: 25000 },
    async () => {
      const directory = await mkdtemp(join(tmpdir(), 'pugport-posix-result-'));
      const fixture = join(directory, 'backend.mts');
      await writeFile(
        fixture,
        `
import {once} from 'node:events';
import {waitForPosixContainment} from ${moduleUrl('../src/server/backend-bootstrap.ts')};
import {spawnPosixTask} from ${moduleUrl('../src/server/platform/posix-task.ts')};
await waitForPosixContainment(process);
const results=[];
for(const code of [0,7]) {
 const task=spawnPosixTask(process.execPath,['-e',"process.stdout.write('output');process.stderr.write('diagnostic');process.exit("+code+")"],{});
 let stdout='',stderr='';task.stdout.on('data',b=>stdout+=b);task.stderr.on('data',b=>stderr+=b);
 await once(task,'close');results.push({code:task.exitCode,signal:task.signalCode,stdout,stderr});
}
const missing=spawnPosixTask('/nonexistent/pugport-test-command',[],{});
const [error]=await once(missing,'error');
await new Promise(done=>missing.once('close',done));
process.send({type:'results',results,error:error.code});process.disconnect();
`,
      );
      const child = fork(fixture, [], {
        execPath,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
        execArgv: ['--import', 'tsx'],
        cwd: root,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });

      const guard = createPosixBackendGuard(child);
      try {
        const [message] = await once(child, 'message').then(async (first) => {
          if ((first[0] as { type?: string }).type === 'results') return first;
          while (true) {
            const next = await once(child, 'message');
            if ((next[0] as { type?: string }).type === 'results') return next;
          }
        });
        assert.deepEqual(message, {
          type: 'results',
          results: [0, 7].map((code) => ({ code, signal: null, stdout: 'output', stderr: 'diagnostic' })),
          error: 'ENOENT',
        });
        await guard.closed;
      } finally {
        await guard.terminate().catch(() => {});
        await rm(directory, removeTreeOptions);
      }
    },
  );

test(
  'owner dying before desktop registration acknowledgement never starts the command',
  { skip: process.platform === 'win32', timeout: 15000 },
  async () => {
    const directory = await mkdtemp('/tmp/pugport-guard-test-');
    const path = join(directory, 'tasks.sock');
    const marker = join(directory, 'command-ran');
    const fixture = join(directory, 'owner.mts');
    let wrapper = 0;
    const server = createServer((socket) =>
      socket.once('data', (bytes) => {
        wrapper = JSON.parse(bytes.toString()).pid;
      }),
    );
    await new Promise<void>((done) => server.listen(path, done));
    await writeFile(
      fixture,
      `
import {spawnPosixTask} from ${moduleUrl('../src/server/platform/posix-task.ts')};
const task=spawnPosixTask(process.execPath,['-e',${JSON.stringify(`require('node:fs').writeFileSync(${JSON.stringify(marker)},'bad')`)}],{});
task.on('error',()=>{});
setInterval(()=>{},1000);
`,
    );
    const owner = fork(fixture, [], {
      execPath: process.execPath,
      execArgv: ['--import', 'tsx'],
      cwd: root,
      env: { ...process.env, PUGPORT_POSIX_GUARD_SOCKET: path, PUGPORT_POSIX_GUARD_TOKEN: 'a'.repeat(32) },
      stdio: 'ignore',
    });
    try {
      await waitFor(() => wrapper > 0);
      const exited = once(owner, 'exit');
      owner.kill('SIGKILL');
      await exited;
      await waitFor(() => !alive(wrapper));
      await assert.rejects(access(marker), { code: 'ENOENT' });
    } finally {
      owner.kill('SIGKILL');
      if (wrapper && alive(wrapper)) process.kill(-wrapper, 'SIGKILL');
      server.close();
      await rm(directory, removeTreeOptions);
    }
  },
);

test(
  'stopping POSIX containment before bootstrap leaves no child or pending startup',
  { skip: process.platform === 'win32', timeout: 10000 },
  async () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    const guard = createPosixBackendGuard(child);
    const rejected = assert.rejects(guard.ready, /取消/);
    try {
      await guard.terminate();
      await rejected;
      await guard.closed;
      assert.equal(alive(child.pid!), false);
    } finally {
      child.kill('SIGKILL');
    }
  },
);

test(
  'a claimed PID with no live group anchor fails cleanup closed without signalling the unrelated process',
  { skip: process.platform === 'win32', timeout: 15000 },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'pugport-posix-unrelated-'));
    const fixture = join(directory, 'backend.mts');
    const unrelated = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { detached: true, stdio: 'ignore' });
    await once(unrelated, 'spawn');
    await writeFile(
      fixture,
      `
import {connect} from 'node:net';
import {waitForPosixContainment} from ${moduleUrl('../src/server/backend-bootstrap.ts')};
await waitForPosixContainment(process);
const socket=connect(process.env.PUGPORT_POSIX_GUARD_SOCKET);
socket.on('error',()=>{});
socket.once('connect',()=>socket.write(JSON.stringify({pid:${unrelated.pid},token:process.env.PUGPORT_POSIX_GUARD_TOKEN})+'\\n'));
socket.once('data',()=>{socket.end();process.send({type:'registered'});});
setInterval(()=>{},1000);
`,
    );
    const child = fork(fixture, [], {
      execPath: process.execPath,
      execArgv: ['--import', 'tsx'],
      cwd: root,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    const guard = createPosixBackendGuard(child);
    try {
      await guard.ready;
      await new Promise<void>((done) =>
        child.on('message', (value) => {
          if ((value as { type?: string }).type === 'registered') done();
        }),
      );
      await assert.rejects(guard.terminate(), /未停止/);
      await assert.rejects(guard.closed, /未停止/);
      assert.equal(alive(unrelated.pid!), true);
    } finally {
      child.kill('SIGKILL');
      const exited = once(unrelated, 'exit');
      unrelated.kill('SIGKILL');
      await exited;
      await rm(directory, removeTreeOptions);
    }
  },
);

test(
  'retrying quit rechecks surviving process groups, logs live pids and basenames on timeout, and quits once gone',
  { skip: process.platform === 'win32', timeout: 20000 },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'pugport-posix-retry-'));
    const fixture = join(directory, 'backend.mts');
    const lingering = spawn(
      process.execPath,
      ['-e', 'process.title="synthetic-worker --api-key=DO_NOT_LOG";setInterval(()=>{},1000)'],
      {
        detached: true,
        stdio: 'ignore',
      },
    );
    await once(lingering, 'spawn');
    await writeFile(
      fixture,
      `
import {connect} from 'node:net';
import {waitForPosixContainment} from ${moduleUrl('../src/server/backend-bootstrap.ts')};
import {APP_NAME,APP_VERSION} from ${moduleUrl('../src/shared/identity.ts')};
await waitForPosixContainment(process);
const socket=connect(process.env.PUGPORT_POSIX_GUARD_SOCKET);
socket.on('error',()=>{});
socket.once('connect',()=>socket.write(JSON.stringify({pid:${lingering.pid},token:process.env.PUGPORT_POSIX_GUARD_TOKEN})+'\\n'));
socket.once('data',()=>{
  socket.end();
  process.send({type:'ready',name:APP_NAME,version:APP_VERSION,port:54331,dataDir:process.env.COMBORUNNER_DATA_DIR});
});
setInterval(()=>{},1000);
`,
    );
    const logs: string[] = [];
    let guardRef: ReturnType<typeof createPosixBackendGuard> | undefined;
    const backend = new OwnedBackend({
      root,
      dataDir: directory,
      port: 54331,
      startupMs: 10000,
      shutdownMs: 50,
      killMs: 5000,
      restartLimit: 0,
      log: (line) => logs.push(line),
      guard: (child) => {
        guardRef = createPosixBackendGuard(child, {
          log: (message) => logs.push(message),
          stopTimeoutMs: 250,
          groupTimeoutMs: 100,
        });
        return guardRef;
      },
      launch: (env) =>
        fork(fixture, [], {
          execPath: process.execPath,
          execArgv: ['--import', 'tsx'],
          cwd: root,
          env,
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        }),
    });
    try {
      await backend.start();
      // First quit fails while the registered process group is still alive, and logs its PID + executable basename.
      await assert.rejects(backend.stop(), /未停止/);
      await assert.rejects(guardRef!.closed, /未停止/);
      assert.equal(alive(lingering.pid!), true, 'guard must not signal stored task PIDs');
      const timeoutLog = logs.find((line) => line.includes('posix guard timeout:'));
      assert.ok(timeoutLog, `expected timeout diagnostic log, got: ${logs.join('\n')}`);
      assert.match(timeoutLog, new RegExp(`\\b${lingering.pid}:[^\\s/\\\\()]+\\(pgid=${lingering.pid}\\)`));
      assert.doesNotMatch(timeoutLog, /DO_NOT_LOG|api-key|\/Users\/|\/usr\/|\/opt\//);

      // Retrying while the group is STILL alive must keep refusing quit.
      await assert.rejects(backend.stop(), /未停止/);
      assert.equal(alive(lingering.pid!), true);

      // Once the process group exits, retrying quit succeeds immediately instead of deadlocking forever.
      const exited = once(lingering, 'exit');
      lingering.kill('SIGKILL');
      await exited;
      await backend.stop();
      assert.equal(backend.state.phase, 'stopped');
      // Crash-recovery contract stays intact: closed remains rejected from the earlier timeout.
      await assert.rejects(guardRef!.closed, /未停止/);
    } finally {
      if (alive(lingering.pid!)) lingering.kill('SIGKILL');
      await backend.stop().catch(() => {});
      await rm(directory, removeTreeOptions);
    }
  },
);

test(
  'a task group that exits after the normal-runtime check window does not poison a later quit',
  { skip: process.platform === 'win32', timeout: 15000 },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'pugport-posix-late-'));
    const fixture = join(directory, 'backend.mts');
    const slow = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {
      detached: true,
      stdio: 'ignore',
    });
    await once(slow, 'spawn');
    await writeFile(
      fixture,
      `
import {connect} from 'node:net';
import {waitForPosixContainment} from ${moduleUrl('../src/server/backend-bootstrap.ts')};
await waitForPosixContainment(process);
const socket=connect(process.env.PUGPORT_POSIX_GUARD_SOCKET);
socket.on('error',()=>{});
socket.once('connect',()=>socket.write(JSON.stringify({pid:${slow.pid},token:process.env.PUGPORT_POSIX_GUARD_TOKEN})+'\\n'));
socket.once('data',()=>{socket.end();process.send({type:'registered'});});
setInterval(()=>{},1000);
`,
    );
    const child = fork(fixture, [], {
      execPath: process.execPath,
      execArgv: ['--import', 'tsx'],
      cwd: root,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    });
    const guard = createPosixBackendGuard(child, { stopTimeoutMs: 1000, groupTimeoutMs: 80 });
    try {
      await guard.ready;
      await new Promise<void>((done) =>
        child.on('message', (value) => {
          if ((value as { type?: string }).type === 'registered') done();
        }),
      );
      // Let the normal-runtime waitGroupGone(80ms) expire while the process is still alive.
      await new Promise((done) => setTimeout(done, 200));
      const exited = once(slow, 'exit');
      slow.kill('SIGKILL');
      await exited;
      // Later shutdown re-checks the group, sees ESRCH, and resolves cleanly.
      await guard.terminate();
      await guard.closed;
    } finally {
      child.kill('SIGKILL');
      if (alive(slow.pid!)) slow.kill('SIGKILL');
      await rm(directory, removeTreeOptions);
    }
  },
);

test('parsePosixProcessList filters by PGID and keeps only executable basenames', () => {
  const sample = [
    '  101   101 /sbin/launchd',
    '20726 20726 /opt/homebrew/bin/node',
    '20729 20726 /Applications/PugPort.app/Contents/MacOS/PugPort Helper',
    '30001 30001 /Users/alice/private/tool',
    '40002 99999 /usr/bin/python3',
  ].join('\n');
  assert.deepEqual(parsePosixProcessList(sample, new Set([20726]), 40002), [
    '20726:node(pgid=20726)',
    '20729:PugPort Helper(pgid=20726)',
    '40002:python3(pgid=99999)',
  ]);
});

test(
  'open-socket timeout preserves tracked PGIDs across retry and graceful-exit timeout logs once per attempt',
  { skip: process.platform === 'win32', timeout: 20000 },
  async () => {
    const directory = await mkdtemp(join(tmpdir(), 'pugport-posix-graceful-'));
    const fixture = join(directory, 'backend.mts');
    const lingering = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], {
      detached: true,
      stdio: 'ignore',
    });
    await once(lingering, 'spawn');
    // Fixture exits cleanly on IPC shutdown, or reports the guard socket/token so the test can hold a socket open.
    await writeFile(
      fixture,
      `
import {connect} from 'node:net';
import {waitForPosixContainment} from ${moduleUrl('../src/server/backend-bootstrap.ts')};
import {APP_NAME,APP_VERSION} from ${moduleUrl('../src/shared/identity.ts')};
await waitForPosixContainment(process);
if(process.env.KEEP_OPEN==='1'){
  process.send({type:'guard',path:process.env.PUGPORT_POSIX_GUARD_SOCKET,token:process.env.PUGPORT_POSIX_GUARD_TOKEN});
} else {
  const socket=connect(process.env.PUGPORT_POSIX_GUARD_SOCKET);
  socket.on('error',()=>{});
  socket.once('connect',()=>socket.write(JSON.stringify({pid:${lingering.pid},token:process.env.PUGPORT_POSIX_GUARD_TOKEN})+'\\n'));
  socket.once('data',()=>{
    socket.end();
    process.send({type:'ready',name:APP_NAME,version:APP_VERSION,port:54332,dataDir:process.env.COMBORUNNER_DATA_DIR});
  });
}
process.on('message',value=>{if(value&&value.type==='shutdown')process.exit(0);});
setInterval(()=>{},1000);
`,
    );
    let heldSocket: ReturnType<typeof connect> | undefined;
    let backend: OwnedBackend | undefined;
    let openChild: ChildProcess | undefined;
    try {
      // Case 1: graceful backend exit while group lingers logs once per quit attempt (no back-to-back double timeout).
      const gracefulLogs: string[] = [];
      backend = new OwnedBackend({
        root,
        dataDir: directory,
        port: 54332,
        startupMs: 10000,
        shutdownMs: 5000,
        killMs: 5000,
        restartLimit: 0,
        guard: (child) =>
          createPosixBackendGuard(child, {
            log: (message) => gracefulLogs.push(message),
            stopTimeoutMs: 250,
            groupTimeoutMs: 100,
          }),
        launch: (env) =>
          fork(fixture, [], {
            execPath: process.execPath,
            execArgv: ['--import', 'tsx'],
            cwd: root,
            env,
            detached: true,
            stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
          }),
      });
      await backend.start();
      await assert.rejects(backend.stop(), /未停止/);
      assert.equal(
        gracefulLogs.filter((line) => line.includes('posix guard timeout:')).length,
        1,
        'graceful exit timeout should not trigger a duplicate immediate poll',
      );

      // Case 2: open task socket stays open past stopTimeoutMs (allowHalfOpen ignores stop\n FIN) -> 清理未确认,
      // then .finally() destroys the socket and clears tasks while preserving PGID so retry still blocks until exit.
      openChild = fork(fixture, [], {
        execPath: process.execPath,
        execArgv: ['--import', 'tsx'],
        cwd: root,
        env: { ...process.env, KEEP_OPEN: '1', COMBORUNNER_DATA_DIR: directory },
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      });
      const openGuard = createPosixBackendGuard(openChild, { stopTimeoutMs: 250, groupTimeoutMs: 100 });
      await openGuard.ready;
      const guardInfo = await new Promise<{ path: string; token: string }>((done) =>
        openChild!.on('message', (value) => {
          const message = value as { type?: string; path?: string; token?: string };
          if (message.type === 'guard' && message.path && message.token)
            done({ path: message.path, token: message.token });
        }),
      );
      heldSocket = connect({ path: guardInfo.path, allowHalfOpen: true });
      heldSocket.on('error', () => {});
      await new Promise<void>((done) => {
        heldSocket!.once('connect', () =>
          heldSocket!.write(JSON.stringify({ pid: lingering.pid, token: guardInfo.token }) + '\n'),
        );
        heldSocket!.once('data', () => done());
      });
      await assert.rejects(openGuard.terminate(), /清理未确认/);
      await assert.rejects(openGuard.terminate(), /未停止/);

      const exited = once(lingering, 'exit');
      lingering.kill('SIGKILL');
      await exited;
      await openGuard.terminate();
      await backend.stop();
      assert.equal(backend.state.phase, 'stopped');
    } finally {
      heldSocket?.destroy();
      openChild?.kill('SIGKILL');
      if (alive(lingering.pid!)) lingering.kill('SIGKILL');
      await backend?.stop().catch(() => {});
      await rm(directory, removeTreeOptions);
    }
  },
);
