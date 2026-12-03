import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { allowTestTool } from '../src/server/platform/under-test.ts';
import {
  prepareVerificationLaunch,
  refusedCheckoutWrite,
  refusedWriteNote,
  sandboxExec,
  verificationLaunch,
  verificationSandbox,
  withVerificationEnvironment,
  type ManagedCheckout,
} from '../src/server/platform/verification-sandbox.ts';
import { VerificationReceipts } from '../src/server/verification-receipts.ts';
import { fakeFs, fakeHost, recordingRun } from './helpers/fake-host.ts';

const command = 'npm test -- --grep "synthetic case"';
const scope = { cwd: '/Users/fixture/work/app', projectPath: '/Users/fixture/work/app', network: false, native: true };
const enoent = (file: string) => Object.assign(new Error(`ENOENT: ${file}`), { code: 'ENOENT' });

/** A macOS file system: `real` maps every existing path to its real path (itself unless it is a link). */
function macFs(
  real: Record<string, string>,
  files: Record<string, string> = {},
  dirs: Record<string, { name: string; link?: boolean; dir?: boolean }[]> = {},
  extra: Record<string, unknown> = {},
) {
  return fakeFs({
    realpathSync: (file: string) => {
      if (file in real) return real[file];
      throw enoent(file);
    },
    lstatSync: (file: string) => {
      if (!(file in real)) throw enoent(file);
      return { isSymbolicLink: () => real[file] !== file };
    },
    readFileSync: (file: string) => {
      if (file in files) return files[file];
      throw enoent(file);
    },
    readdirSync: (file: string) => {
      if (!(file in dirs)) throw enoent(file);
      return dirs[file]!.map(({ name, link, dir }) => ({
        name,
        isSymbolicLink: () => !!link,
        isDirectory: () => !!dir,
      }));
    },
    ...extra,
  });
}

const profileOf = (args: string[]) => {
  assert.equal(args[0], '-p');
  return args[1]!;
};
const params = (args: string[]) =>
  Object.fromEntries(
    args.flatMap((arg, index) =>
      args[index - 1] === '-D' ? [arg.split(/=(.*)/s).slice(0, 2) as [string, string]] : [],
    ),
  );

test('Windows and Linux launch verification exactly as before, with no sandbox and no temporary folder', async () => {
  const windows = fakeHost('win32');
  assert.deepEqual(verificationLaunch(command, scope, windows), {
    file: 'powershell.exe',
    args: ['-NoProfile', '-NonInteractive', '-Command', command],
  });
  assert.deepEqual(verificationLaunch(command, { ...scope, native: false }, windows), {
    file: '/bin/sh',
    args: ['-c', command],
  });
  assert.deepEqual(verificationLaunch(command, { ...scope, network: true }, fakeHost('linux')), {
    file: '/bin/sh',
    args: ['-c', command],
  });
  // The fake hosts have no file system and no programs: preparing touches neither.
  for (const host of [windows, fakeHost('linux')]) {
    const prepared = await prepareVerificationLaunch(command, scope, host);
    assert.equal(prepared.tempDir, undefined);
    assert.deepEqual({ file: prepared.file, args: prepared.args }, verificationLaunch(command, scope, host));
    prepared.dispose();
    assert.equal(prepared.env, undefined);
    assert.equal(prepared.refusedWrite('/bin/sh: out.txt: Operation not permitted'), undefined);
    assert.equal(verificationSandbox({ ...scope, network: true }, host), undefined);
  }
  assert.deepEqual(verificationSandbox(scope, fakeHost('darwin')), {
    kind: 'macos-seatbelt',
    network: 'loopback',
    checkout: 'read-only',
  });
});

const app = '/Users/fixture/work/app';
const main = '/Users/fixture/work/main';
const gitdir = `${main}/.git/worktrees/app`;
const temp = '/private/var/folders/fx/fixture/T/pugport-verify-1';
const loopback = [
  '(allow network-bind network-inbound (local ip "localhost:*"))',
  '(allow network-outbound (remote ip "localhost:*"))',
];
/** `app` is a linked worktree of `main`; `backPointer` is what the worktree's Git folder says its checkout is. */
const worktreeHost = (backPointer = `${app}/.git`) =>
  fakeHost('darwin', {
    fs: macFs(
      {
        [app]: app,
        [`${app}/node_modules`]: `${app}/node_modules`,
        [`${app}/node_modules/left-pad`]: `${main}/node_modules/left-pad`,
        [`${app}/node_modules/.bin`]: `${main}/node_modules/.bin`,
        [`${app}/node_modules/@scope/pkg`]: `${main}/node_modules/@scope/pkg`,
        [`${app}/node_modules/workspace-package`]: `${app}/packages/workspace-package`,
        [gitdir]: gitdir,
        [`${main}/.git/worktrees`]: `${main}/.git/worktrees`,
        [`${main}/.git`]: `${main}/.git`,
        [main]: main,
        '/private/var/db/xcode_select_link': '/Library/Developer/CommandLineTools',
        '/Users/fixture/.nvm': '/Users/fixture/.nvm',
        [temp]: temp,
      },
      {
        [`${app}/.git`]: `gitdir: ${gitdir}\n`,
        [`${gitdir}/commondir`]: '../..\n',
        [`${gitdir}/gitdir`]: `${backPointer}\n`,
      },
      {
        [`${app}/node_modules`]: [
          { name: 'left-pad', link: true },
          { name: '.bin', link: true },
          { name: '@scope', dir: true },
          { name: 'workspace-package', link: true },
        ],
        [`${app}/node_modules/@scope`]: [{ name: 'pkg', link: true }],
      },
    ),
  });
const valuesOf = (values: Record<string, string>, prefix: string) =>
  new Set(
    Object.entries(values)
      .filter(([key]) => key.startsWith(prefix))
      .map(([, value]) => value),
  );

test('macOS wraps the command in a deny-by-default profile that writes only the temporary folder', () => {
  const host = worktreeHost();
  for (const network of [false, true]) {
    const launch = verificationLaunch(command, { ...scope, network, tempDir: temp }, host);
    assert.equal(launch.file, sandboxExec);
    assert.deepEqual(launch.args.slice(-3), ['/bin/sh', '-c', command]);
    const profile = profileOf(launch.args);
    const values = params(launch.args);
    assert.match(profile, /^\(version 1\)\n\(deny default\)\n/);
    assert.equal(values.TEMP, temp);
    const writes = profile.split('\n').filter((line) => /file-write/.test(line));
    assert.deepEqual(writes, [
      '(allow file-read* file-write* (subpath (param "TEMP")))',
      '(allow file-write-data file-ioctl (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (literal "/dev/dtracehelper") (literal "/dev/stdout") (literal "/dev/stderr") (subpath "/dev/fd"))',
    ]);
    const reads = Object.entries(values)
      .filter(([key]) => key.startsWith('READ'))
      .map(([key, value]) => {
        assert.ok(profile.includes(`(subpath (param "${key}"))`), key);
        return value;
      });
    assert.deepEqual(
      new Set(reads),
      new Set([
        app,
        `${main}/.git/worktrees/app`,
        `${main}/.git`,
        `${main}/node_modules`,
        '/Library/Developer/CommandLineTools',
        '/Users/fixture/.nvm',
      ]),
    );
    assert.doesNotMatch(profile, /\/Users\/fixture(?:\/|")/, 'paths arrive as -D parameters, never inside the profile');
    const networkRules = profile.split('\n').filter((line) => /network/.test(line));
    assert.deepEqual(networkRules.slice(0, 2), loopback);
    assert.equal(networkRules.length, network ? 4 : 2);
    if (network) assert.match(profile, /^\(allow network\* system-socket\)$/m);
    assert.deepEqual(launch.env, {
      npm_config_cache: `${temp}/.npm`,
      npm_config_logs_dir: `${temp}/.npm/_logs`,
      XDG_CACHE_HOME: `${temp}/.cache`,
      COREPACK_HOME: `${temp}/.cache/node/corepack`,
      YARN_CACHE_FOLDER: `${temp}/.cache/yarn`,
      PIP_CACHE_DIR: `${temp}/.cache/pip`,
    });
  }
  assert.throws(() => verificationLaunch(command, scope, host), /temporary folder/);
});

test('macOS makes a managed child checkout and its own Git folder writable, never the shared repository', () => {
  const managedCheckout = { directory: app, repositoryCommonDirectory: `${main}/.git` };
  const writes = (host = worktreeHost(), cwd = app) => {
    const launch = verificationLaunch(command, { ...scope, cwd, tempDir: temp, managedCheckout }, host);
    const values = params(launch.args);
    for (const key of Object.keys(values).filter((name) => name.startsWith('WRITE')))
      assert.ok(profileOf(launch.args).includes(`(subpath (param "${key}"))`), key);
    return valuesOf(values, 'WRITE');
  };
  assert.deepEqual(writes(), new Set([app, gitdir]));
  assert.deepEqual(verificationSandbox({ ...scope, managedCheckout }, worktreeHost()), {
    kind: 'macos-seatbelt',
    network: 'loopback',
    checkout: 'writable',
  });
  // The checkout's .git file can be edited by the executor; a Git folder that does not point back is not trusted.
  assert.deepEqual(writes(worktreeHost(`${main}/.git`)), new Set([app]));
  // A folder other than the bound checkout stays read-only.
  assert.deepEqual(writes(worktreeHost(), main), new Set());
  assert.deepEqual(
    valuesOf(params(verificationLaunch(command, { ...scope, tempDir: temp }, worktreeHost()).args), 'WRITE'),
    new Set(),
  );
});

test('a refused write in the live checkout is found in the command output and named', () => {
  const root = '/private/var/folders/fx/project';
  const host = fakeHost('darwin', {
    fs: macFs({ [root]: root, '/var/folders/fx/project': root, [`${root}/.git`]: `${root}/.git` }),
  });
  const found = (output: string) => refusedCheckoutWrite(output, root, host);
  assert.equal(found('/bin/sh: dist/out.txt: Operation not permitted'), `${root}/dist/out.txt`);
  assert.equal(found('mkdir: coverage: Operation not permitted'), `${root}/coverage`);
  assert.equal(
    found("Error: EPERM: operation not permitted, open '/var/folders/fx/project/build/report.json'"),
    `${root}/build/report.json`,
  );
  assert.equal(
    found(`fatal: Unable to create '${root}/.git/index.lock': Operation not permitted`),
    `${root}/.git/index.lock`,
  );
  assert.equal(
    found(`npm error code EPERM\nnpm error syscall mkdir\nnpm error path ${root}/node_modules/.cache`),
    `${root}/node_modules/.cache`,
  );
  assert.equal(found('cat: /Users/fixture/.ssh/id_ed25519: Operation not permitted'), undefined);
  assert.equal(found("Error: EACCES: permission denied, open 'dist/out.txt'"), undefined);
  assert.equal(found('AssertionError: expected 1 to equal 2\n1 failing'), undefined);
  const note = refusedWriteNote(`${root}/dist/out.txt`);
  assert.ok(note.includes(`${root}/dist/out.txt`));
  assert.match(note, /不是测试失败/);
  assert.match(note, /托管子工作区/);
  assert.deepEqual(
    withVerificationEnvironment({ NPM_CONFIG_CACHE: '/home-cache', PATH: '/bin' }, { npm_config_cache: '/t' }),
    {
      PATH: '/bin',
      npm_config_cache: '/t',
    },
  );
});

test('macOS checks the sandbox before running anything and returns a private temporary folder', async () => {
  const removed: string[] = [];
  const { calls, run } = recordingRun();
  const temp = '/private/var/folders/fx/fixture/T/pugport-verify-2';
  const host = fakeHost('darwin', {
    run,
    fs: macFs(
      { '/var/folders/fx/fixture/T': '/private/var/folders/fx/fixture/T', [temp]: temp },
      {},
      {},
      {
        accessSync: () => {},
        mkdtempSync: (prefix: string) => {
          assert.equal(prefix, '/private/var/folders/fx/fixture/T/pugport-verify-');
          return temp;
        },
        rmSync: (file: string) => removed.push(file),
      },
    ),
  });
  const prepared = await prepareVerificationLaunch(command, scope, host);
  assert.equal(prepared.tempDir, temp);
  assert.equal(prepared.file, sandboxExec);
  assert.deepEqual(prepared.args.slice(-3), ['/bin/sh', '-c', command]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.file, sandboxExec);
  assert.deepEqual(calls[0]!.args, [...prepared.args.slice(0, -3), '/bin/sh', '-c', 'exit 0']);
  assert.deepEqual(removed, []);
  prepared.dispose();
  assert.deepEqual(removed, [temp]);
});

test('macOS refuses the verification instead of running it unsandboxed', async (t) => {
  const refused = (reason: RegExp) => (error: Error) => {
    assert.match(error.message, reason);
    assert.ok(error.message.includes(`没有运行验收命令：${command}`), error.message);
    assert.match(error.message, /不会在沙箱外运行/);
    return true;
  };
  await t.test('sandbox-exec is missing', async () => {
    const { calls, run } = recordingRun();
    const host = fakeHost('darwin', { run });
    await assert.rejects(prepareVerificationLaunch(command, scope, host), refused(/找不到 \/usr\/bin\/sandbox-exec/));
    assert.equal(calls.length, 0);
  });
  await t.test('the temporary folder cannot be created', async () => {
    const { calls, run } = recordingRun();
    const fs = macFs({}, {}, {}, { accessSync: () => {} });
    await assert.rejects(
      prepareVerificationLaunch(command, scope, fakeHost('darwin', { run, fs })),
      refused(/无法创建临时文件夹/),
    );
    assert.equal(calls.length, 0);
  });
  await t.test('the profile cannot start a shell', async () => {
    const removed: string[] = [];
    const temp = '/private/var/folders/fx/fixture/T/pugport-verify-3';
    const { calls, run } = recordingRun(() =>
      Object.assign(new Error('Command failed'), { stderr: 'sandbox-exec: sandbox_apply: Operation not permitted\n' }),
    );
    const fs = macFs(
      { '/var/folders/fx/fixture/T': '/private/var/folders/fx/fixture/T', [temp]: temp },
      {},
      {},
      { accessSync: () => {}, mkdtempSync: () => temp, rmSync: (file: string) => removed.push(file) },
    );
    await assert.rejects(
      prepareVerificationLaunch(command, scope, fakeHost('darwin', { run, fs })),
      refused(/sandbox_apply: Operation not permitted/),
    );
    assert.equal(calls.length, 1, 'only the probe ran');
    assert.deepEqual(calls[0]!.args.slice(-3), ['/bin/sh', '-c', 'exit 0']);
    assert.deepEqual(removed, [temp]);
  });
});

test('receipts say whether the check ran sandboxed and with which network setting', async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'pugport-verify-receipt-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const service = new VerificationReceipts(async (request) => ({
    command: request.command,
    status: 'passed',
    exitCode: 0,
    output: '',
  }));
  t.after(() => service.close());
  const request = (network?: boolean, approved = true) => ({
    command: 'synthetic-check',
    cwd,
    environment: 'native' as const,
    permissionMode: 'read-only' as const,
    authorizationScope: 'synthetic-project',
    approved: () => approved,
    signal: new AbortController().signal,
    ...(network === undefined ? {} : { network }),
  });
  const expected = (network: boolean) =>
    process.platform === 'darwin'
      ? { kind: 'macos-seatbelt', network: network ? 'all' : 'loopback', checkout: 'read-only' }
      : undefined;
  assert.deepEqual((await service.verify(request(true))).receipt?.scope.sandbox, expected(true));
  assert.deepEqual((await service.verify(request(false))).receipt?.scope.sandbox, expected(false));
  assert.deepEqual((await service.verify(request())).receipt?.scope.sandbox, expected(false));
  assert.deepEqual((await service.verify(request(true, false))).receipt?.scope.sandbox, expected(true));
});

async function shell(
  t: TestContext,
  script: string,
  options: { project: string; network?: boolean; env?: NodeJS.ProcessEnv; managedCheckout?: ManagedCheckout },
) {
  const prepared = await prepareVerificationLaunch(script, {
    cwd: options.project,
    projectPath: options.project,
    network: options.network === true,
    native: true,
    managedCheckout: options.managedCheckout,
  });
  t.after(() => prepared.dispose());
  // The same environment the controller gives the command (runTemp sets the temporary folder names).
  const env = withVerificationEnvironment(
    { ...process.env, ...options.env, TMPDIR: prepared.tempDir, TMP: prepared.tempDir, TEMP: prepared.tempDir },
    prepared.env,
  );
  const child = spawn(prepared.file, prepared.args, { cwd: options.project, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  child.stderr.on('data', (chunk) => (output += chunk));
  const code = await new Promise<number | null>((resolve) => child.once('close', resolve));
  return { code, output, tempDir: prepared.tempDir!, refusedWrite: prepared.refusedWrite(output) };
}

const mac = { skip: process.platform !== 'darwin' && 'macOS only (sandbox-exec)', timeout: 60_000 } as const;

function scratch(t: TestContext) {
  allowTestTool(sandboxExec);
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'pugport-verify-sandbox-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test(
  'macOS sandbox: the live checkout is read-only, refused writes are named, caches go to the temporary folder',
  mac,
  async (t) => {
    const root = scratch(t);
    const project = join(root, 'project');
    const outside = join(root, 'outside');
    mkdirSync(project);
    mkdirSync(outside);
    writeFileSync(join(project, 'data.txt'), 'synthetic project file');
    const env = { OUTSIDE: outside };

    const read = await shell(t, 'cat data.txt && printf ok > "$TMPDIR/out.txt" && cat "$TMPDIR/out.txt"', {
      project,
      env,
    });
    assert.equal(read.code, 0, read.output);
    assert.equal(read.output, 'synthetic project fileok');
    assert.equal(readFileSync(join(read.tempDir, 'out.txt'), 'utf8'), 'ok');

    for (const script of [
      'printf x > "$OUTSIDE/escape.txt"',
      'printf x > written.txt',
      'printf x >> data.txt',
      'ln data.txt "$TMPDIR/hard-link"',
    ]) {
      const denied = await shell(t, script, { project, env });
      assert.notEqual(denied.code, 0, `${script} must fail: ${denied.output}`);
      assert.match(denied.output, /Operation not permitted/, script);
    }
    assert.equal(existsSync(join(outside, 'escape.txt')), false);
    assert.equal(existsSync(join(project, 'written.txt')), false);
    assert.equal(readFileSync(join(project, 'data.txt'), 'utf8'), 'synthetic project file');

    const build = await shell(t, 'mkdir -p dist && printf x > dist/out.txt', { project });
    assert.notEqual(build.code, 0);
    assert.equal(build.refusedWrite, join(project, 'dist'));
    assert.ok(refusedWriteNote(build.refusedWrite!).includes(join(project, 'dist')));

    const caches = await shell(
      t,
      'for name in npm_config_cache npm_config_logs_dir XDG_CACHE_HOME COREPACK_HOME YARN_CACHE_FOLDER PIP_CACHE_DIR; do eval "dir=\\$$name"; mkdir -p "$dir" && printf x > "$dir/probe" && echo "$dir"; done',
      { project, env: { NPM_CONFIG_CACHE: join(outside, 'npm') } },
    );
    assert.equal(caches.code, 0, caches.output);
    const dirs = caches.output.trim().split('\n');
    assert.equal(dirs.length, 6);
    for (const dir of dirs) assert.ok(dir.startsWith(caches.tempDir + '/'), dir);
  },
);

test(
  'macOS sandbox: loopback works without network; other hosts only when the task may use the network',
  mac,
  async (t) => {
    const project = scratch(t);
    const server = createServer((socket) => socket.destroy());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    const spare = createServer();
    await new Promise<void>((resolve) => spare.listen(0, '127.0.0.1', resolve));
    const free = String((spare.address() as AddressInfo).port);
    await new Promise((resolve) => spare.close(resolve));
    const env = { PORT: String((server.address() as AddressInfo).port), FREE: free };

    const loopback = await shell(t, '/usr/bin/nc -z -G 5 127.0.0.1 "$PORT"', { project, env });
    assert.equal(loopback.code, 0, `a loopback connection works without network: ${loopback.output}`);
    const own = await shell(
      t,
      '/usr/bin/nc -l 127.0.0.1 "$FREE" >/dev/null & sleep 0.5; /usr/bin/nc -z -G 5 127.0.0.1 "$FREE"; code=$?; kill $! 2>/dev/null; exit $code',
      { project, env },
    );
    assert.equal(own.code, 0, `a test may start its own loopback server: ${own.output}`);
    // Reserved documentation addresses: refused before any packet leaves, and never routed if this check is broken.
    for (const address of ['192.0.2.1', '2001:db8::1']) {
      const remote = await shell(t, `/usr/bin/nc -v -z -G 2 ${address} 9`, { project });
      assert.notEqual(remote.code, 0);
      assert.match(remote.output, /Operation not permitted/, remote.output);
    }
    const online = await shell(t, '/usr/bin/nc -z -G 5 127.0.0.1 "$PORT"', { project, env, network: true });
    assert.equal(online.code, 0, online.output);
  },
);

test(
  'macOS sandbox: a managed child checkout and its Git index are writable; the source stays read-only',
  mac,
  async (t) => {
    const root = scratch(t);
    const source = join(root, 'source');
    const checkout = join(root, 'checkout');
    const git = (cwd: string, ...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=fixture', '-c', 'user.email=fixture@example.test', ...args], {
        cwd,
        env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' },
        stdio: 'pipe',
      });
    mkdirSync(source);
    writeFileSync(join(source, 'data.txt'), 'synthetic');
    git(source, 'init', '-q');
    git(source, 'add', 'data.txt');
    git(source, 'commit', '-q', '-m', 'synthetic');
    git(source, 'worktree', 'add', '-q', '--detach', checkout);
    const managedCheckout = { directory: checkout, repositoryCommonDirectory: join(source, '.git') };

    const writes = await shell(
      t,
      'mkdir -p dist coverage node_modules/.cache && printf x > dist/out.txt && printf x > coverage/c.json && printf x > node_modules/.cache/c && printf x > data.txt && git status --short > /dev/null && printf x > "$(git rev-parse --git-dir)/pugport-probe"',
      { project: checkout, managedCheckout },
    );
    assert.equal(writes.code, 0, writes.output);
    assert.equal(readFileSync(join(checkout, 'dist', 'out.txt'), 'utf8'), 'x');
    assert.equal(writes.refusedWrite, undefined);
    for (const script of [
      'printf x > "$(git rev-parse --git-common-dir)/pugport-probe"',
      `printf x > "${source}/data.txt"`,
    ]) {
      const denied = await shell(t, script, { project: checkout, managedCheckout });
      assert.notEqual(denied.code, 0, `${script} must fail: ${denied.output}`);
      assert.match(denied.output, /Operation not permitted/, script);
    }
    assert.equal(readFileSync(join(source, 'data.txt'), 'utf8'), 'synthetic');
    assert.equal(existsSync(join(source, '.git', 'pugport-probe')), false);
    // The same binding does not make the source checkout writable.
    const live = await shell(t, 'printf x > data.txt', { project: source, managedCheckout });
    assert.notEqual(live.code, 0);
    assert.equal(live.refusedWrite, join(source, 'data.txt'));
  },
);
