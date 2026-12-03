import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { allowTestTool } from '../src/server/platform/under-test.ts';
import {
  prepareVerificationLaunch,
  sandboxExec,
  verificationLaunch,
  verificationSandbox,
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
    assert.equal(verificationSandbox(true, host), undefined);
  }
  assert.deepEqual(verificationSandbox(false, fakeHost('darwin')), { kind: 'macos-seatbelt', network: false });
});

test('macOS wraps the command in a deny-by-default profile that writes only the temporary folder', () => {
  const app = '/Users/fixture/work/app';
  const main = '/Users/fixture/work/main';
  const temp = '/private/var/folders/fx/fixture/T/pugport-verify-1';
  const host = fakeHost('darwin', {
    fs: macFs(
      {
        [app]: app,
        [`${app}/node_modules`]: `${app}/node_modules`,
        [`${app}/node_modules/left-pad`]: `${main}/node_modules/left-pad`,
        [`${app}/node_modules/.bin`]: `${main}/node_modules/.bin`,
        [`${app}/node_modules/@scope/pkg`]: `${main}/node_modules/@scope/pkg`,
        [`${app}/node_modules/workspace-package`]: `${app}/packages/workspace-package`,
        [`${main}/.git/worktrees/app`]: `${main}/.git/worktrees/app`,
        [`${main}/.git`]: `${main}/.git`,
        '/private/var/db/xcode_select_link': '/Library/Developer/CommandLineTools',
        '/Users/fixture/.nvm': '/Users/fixture/.nvm',
        [temp]: temp,
      },
      {
        [`${app}/.git`]: `gitdir: ${main}/.git/worktrees/app\n`,
        [`${main}/.git/worktrees/app/commondir`]: '../..\n',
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
    if (network) assert.match(profile, /^\(allow network\* system-socket\)$/m);
    else assert.doesNotMatch(profile, /network/);
  }
  assert.throws(() => verificationLaunch(command, scope, host), /temporary folder/);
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
    process.platform === 'darwin' ? { kind: 'macos-seatbelt', network } : undefined;
  assert.deepEqual((await service.verify(request(true))).receipt?.scope.sandbox, expected(true));
  assert.deepEqual((await service.verify(request(false))).receipt?.scope.sandbox, expected(false));
  assert.deepEqual((await service.verify(request())).receipt?.scope.sandbox, expected(false));
  assert.deepEqual((await service.verify(request(true, false))).receipt?.scope.sandbox, expected(true));
});

async function shell(
  t: TestContext,
  script: string,
  options: { project: string; network?: boolean; env?: NodeJS.ProcessEnv },
) {
  const prepared = await prepareVerificationLaunch(script, {
    cwd: options.project,
    projectPath: options.project,
    network: options.network === true,
    native: true,
  });
  t.after(() => prepared.dispose());
  const child = spawn(prepared.file, prepared.args, {
    cwd: options.project,
    env: { ...process.env, ...options.env, TMPDIR: prepared.tempDir },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  child.stderr.on('data', (chunk) => (output += chunk));
  const code = await new Promise<number | null>((resolve) => child.once('close', resolve));
  return { code, output, tempDir: prepared.tempDir! };
}

test(
  'macOS sandbox: reads the project, writes only its temporary folder, and has no network unless allowed',
  { skip: process.platform !== 'darwin' && 'macOS only (sandbox-exec)', timeout: 60_000 },
  async (t) => {
    allowTestTool(sandboxExec);
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'pugport-verify-sandbox-')));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const project = join(root, 'project');
    const outside = join(root, 'outside');
    mkdirSync(project);
    mkdirSync(outside);
    writeFileSync(join(project, 'data.txt'), 'synthetic project file');
    const server = createServer((socket) => socket.destroy());
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    t.after(() => server.close());
    const port = String((server.address() as AddressInfo).port);
    const env = { OUTSIDE: outside, PORT: port };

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

    const connect = '/usr/bin/nc -z -G 5 127.0.0.1 "$PORT"';
    const offline = await shell(t, connect, { project, env });
    assert.notEqual(offline.code, 0, `a connection without network must fail: ${offline.output}`);
    const online = await shell(t, connect, { project, env, network: true });
    assert.equal(online.code, 0, `the same connection with network allowed succeeds: ${online.output}`);
  },
);
