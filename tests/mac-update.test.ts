import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { allowTestTool } from '../src/server/platform/under-test.ts';
import { currentHost, type Host } from '../src/server/platform/host.ts';
import {
  downloadMacUpdate,
  fetchMacManifest,
  freeBytes,
  macInstallArgs,
  macInstallTarget,
  macUpdateFeed,
  MacUpdateFailure,
  unpackMacUpdate,
  verifyMacBundle,
  verifyMacManifest,
  type MacInstallJob,
} from '../src/server/platform/mac-update.ts';
import {
  MAC_UPDATE_REQUIREMENT,
  MAC_UPDATE_ROOT,
  isNewerVersion,
  type MacUpdateManifest,
} from '../src/shared/app-update.ts';
import { MacUpdater } from '../src/electron/mac-updater.ts';
import { APP_UPDATE_RETRY, AppUpdateCheck, MAC_APP_UPDATE_INTERVAL } from '../src/server/app-update-check.ts';
import { removeTreeOptions } from './helpers/temp-dir.ts';

const mac = process.platform === 'darwin';
const posix = process.platform !== 'win32';
const keys = generateKeyPairSync('ed25519');
const publicKey = keys.publicKey.export({ type: 'spki', format: 'pem' }).toString();
const otherKey = generateKeyPairSync('ed25519').privateKey;
const feed = { root: MAC_UPDATE_ROOT, arch: 'arm64' as const };
const base = `${MAC_UPDATE_ROOT}/mac/arm64/`;
const darwinHost: Host = { ...currentHost(), platform: 'darwin' };

function manifest(fields: Partial<MacUpdateManifest> & Record<string, unknown> = {}) {
  return {
    version: '0.0.35',
    url: `${base}PugPort-0.0.35-mac-arm64.zip`,
    sha256: 'a'.repeat(64),
    size: 1234,
    releasedAt: '2026-11-14T00:00:00Z',
    ...fields,
  };
}
function signed(value: unknown, key = keys.privateKey) {
  const body = Buffer.from(JSON.stringify(value));
  return { body, signature: sign(null, body, key).toString('base64') + '\n' };
}
function refused(reason: string, run: () => unknown) {
  assert.throws(run, (error) => error instanceof MacUpdateFailure && error.reason === reason);
}
async function rejects(reason: string, run: () => Promise<unknown>) {
  await assert.rejects(run, (error) => error instanceof MacUpdateFailure && error.reason === reason);
}
const verifyAs = (body: Buffer, signature: string, currentVersion = '0.0.34') =>
  verifyMacManifest(body, signature, { feed, currentVersion, publicKey });
function scratch() {
  return fs.mkdtempSync(path.join(tmpdir(), 'pugport-mac-update-'));
}
/** A fetch serving the given files below the feed. */
function serve(files: Record<string, Buffer | string>, seen: string[] = []): typeof fetch {
  return async (input) => {
    const url = String(input);
    seen.push(url);
    const file = files[url] ?? (url.startsWith(base) ? files[url.slice(base.length)] : undefined);
    return file === undefined
      ? new Response('missing', { status: 404 })
      : new Response(typeof file === 'string' ? file : new Uint8Array(file));
  };
}

test('versions compare as plain x.y.z only', () => {
  assert.equal(isNewerVersion('0.0.35', '0.0.34'), true);
  assert.equal(isNewerVersion('0.1.0', '0.0.99'), true);
  assert.equal(isNewerVersion('0.0.34', '0.0.34'), false);
  assert.equal(isNewerVersion('0.0.33', '0.0.34'), false);
  assert.equal(isNewerVersion('0.0.35-beta', '0.0.34'), false);
  assert.equal(isNewerVersion('v0.0.35', '0.0.34'), false);
});

test('a correctly signed manifest for a newer version on the feed is accepted', () => {
  const { body, signature } = signed(manifest({ extra: 'ignored' }));
  assert.deepEqual(verifyAs(body, signature), manifest());
});

test('a signature from another key, a changed byte or a malformed signature is refused', () => {
  const good = signed(manifest());
  refused('manifest', () => verifyAs(good.body, signed(manifest(), otherKey).signature));
  const tampered = Buffer.from(good.body.toString().replace('1234', '1235'));
  refused('manifest', () => verifyAs(tampered, good.signature));
  refused('manifest', () => verifyAs(good.body, ''));
  refused('manifest', () => verifyAs(good.body, 'not base64!'));
  refused('manifest', () => verifyAs(good.body, good.signature.slice(4)));
});

test('the same or an older version is not offered', () => {
  for (const version of ['0.0.34', '0.0.33', '0.0.35.1', 'latest']) {
    const { body, signature } = signed(manifest({ version }));
    refused('not-newer', () => verifyAs(body, signature));
  }
});

test('an archive outside this feed and architecture is refused even when signed', () => {
  for (const url of [
    'https://evil.example/mac/arm64/PugPort-0.0.35-mac-arm64.zip',
    'https://download.pugport.com.evil.example/mac/arm64/PugPort.zip',
    'http://download.pugport.com/mac/arm64/PugPort-0.0.35-mac-arm64.zip',
    `${MAC_UPDATE_ROOT}/mac/x64/PugPort-0.0.35-mac-x64.zip`,
    `${MAC_UPDATE_ROOT}/mac/arm64/../x64/PugPort.zip`,
    `${MAC_UPDATE_ROOT}/mac/arm64/%2e%2e/x64/PugPort.zip`,
    `${MAC_UPDATE_ROOT}/mac/arm64/sub/PugPort.zip`,
    `${MAC_UPDATE_ROOT}/mac/arm64/PugPort.zip?x=1`,
    `${MAC_UPDATE_ROOT}/mac/arm64/PugPort.dmg`,
    `https://user@download.pugport.com/mac/arm64/PugPort.zip`,
  ]) {
    const { body, signature } = signed(manifest({ url }));
    refused('manifest', () => verifyAs(body, signature));
  }
});

test('missing or malformed fields are refused', () => {
  for (const fields of [
    { sha256: 'A'.repeat(64) },
    { sha256: 'a'.repeat(63) },
    { size: 0 },
    { size: 1.5 },
    { size: 2 * 1024 * 1024 * 1024 },
    { size: '1234' },
    { releasedAt: 'soon' },
    { url: undefined },
  ]) {
    const { body, signature } = signed(manifest(fields as Partial<MacUpdateManifest>));
    refused('manifest', () => verifyAs(body, signature));
  }
  const array = signed([manifest()]);
  refused('manifest', () => verifyAs(array.body, array.signature));
});

test('the feed exists only on a Mac, and only a source checkout may point it at a loopback server', () => {
  const env = { PUGPORT_UPDATE_ROOT: 'http://127.0.0.1:8123' };
  assert.equal(macUpdateFeed({ packaged: true, arch: 'arm64' }, { ...darwinHost, platform: 'win32' }), undefined);
  assert.equal(macUpdateFeed({ packaged: true, arch: 'ia32' }, darwinHost), undefined);
  assert.deepEqual(macUpdateFeed({ packaged: true, env, arch: 'x64' }, darwinHost), {
    root: MAC_UPDATE_ROOT,
    arch: 'x64',
  });
  assert.deepEqual(macUpdateFeed({ packaged: false, env, arch: 'arm64' }, darwinHost), {
    root: 'http://127.0.0.1:8123',
    arch: 'arm64',
  });
  for (const root of ['https://evil.example', 'http://localhost:8123', 'http://127.0.0.1:8123/x', 'http://10.0.0.1:80'])
    assert.equal(
      macUpdateFeed({ packaged: false, env: { PUGPORT_UPDATE_ROOT: root }, arch: 'arm64' }, darwinHost)?.root,
      MAC_UPDATE_ROOT,
    );
});

test('the manifest and its signature are read from the architecture folder', async () => {
  const { body, signature } = signed(manifest());
  const named = `signatures/${createHash('sha256').update(body).digest('hex')}.sig`;
  const seen: string[] = [];
  const result = await fetchMacManifest(feed, {
    currentVersion: '0.0.34',
    publicKey,
    fetch: serve({ 'latest.json': body, 'latest.json.sig': signature }, seen),
  });
  assert.equal(result.version, '0.0.35');
  assert.deepEqual(seen, [`${base}latest.json`, `${base}${named}`, `${base}latest.json.sig`]);
  // The signature named after the manifest's hash wins; a mismatched latest.json.sig (a release mid-upload) is not read.
  const next = signed(manifest({ version: '0.0.36', url: `${base}PugPort-0.0.36-mac-arm64.zip` }));
  seen.length = 0;
  const uploading = await fetchMacManifest(feed, {
    currentVersion: '0.0.34',
    publicKey,
    fetch: serve({ 'latest.json': body, [named]: signature, 'latest.json.sig': next.signature }, seen),
  });
  assert.equal(uploading.version, '0.0.35');
  assert.deepEqual(seen, [`${base}latest.json`, `${base}${named}`]);
  // Only a missing copy falls back; any other answer for it is an error.
  await rejects('network', () =>
    fetchMacManifest(feed, {
      currentVersion: '0.0.34',
      publicKey,
      fetch: async (input) =>
        String(input).includes('/signatures/')
          ? new Response('', { status: 503 })
          : serve({ 'latest.json': body, 'latest.json.sig': signature })(input),
    }),
  );
  await rejects('manifest', () =>
    fetchMacManifest(feed, { currentVersion: '0.0.34', publicKey, fetch: serve({ 'latest.json': body }) }),
  );
  await rejects('manifest', () =>
    fetchMacManifest(feed, {
      currentVersion: '0.0.34',
      publicKey,
      fetch: serve({ 'latest.json': Buffer.alloc(70 * 1024, 32), 'latest.json.sig': signature }),
    }),
  );
  await rejects('network', () =>
    fetchMacManifest(feed, {
      currentVersion: '0.0.34',
      publicKey,
      fetch: async () => {
        throw new TypeError('offline');
      },
    }),
  );
});

test('a download must match the declared size and SHA-256', async () => {
  const dir = scratch();
  try {
    const data = Buffer.from('pretend zip archive');
    const sha256 = createHash('sha256').update(data).digest('hex');
    const ok = manifest({ size: data.length, sha256 });
    const progress: number[] = [];
    await downloadMacUpdate(ok, path.join(dir, 'ok.zip'), {
      fetch: serve({ [ok.url]: data }),
      onProgress: (received) => progress.push(received),
    });
    assert.deepEqual(fs.readFileSync(path.join(dir, 'ok.zip')), data);
    assert.equal(progress.at(-1), data.length);
    await rejects('checksum', () =>
      downloadMacUpdate({ ...ok, sha256: 'b'.repeat(64) }, path.join(dir, 'bad-sha.zip'), {
        fetch: serve({ [ok.url]: data }),
      }),
    );
    await rejects('download', () =>
      downloadMacUpdate({ ...ok, size: data.length - 1 }, path.join(dir, 'too-big.zip'), {
        fetch: serve({ [ok.url]: data }),
      }),
    );
    await rejects('download', () =>
      downloadMacUpdate({ ...ok, size: data.length + 1 }, path.join(dir, 'short.zip'), {
        fetch: async () => new Response(new Blob([data]).stream()),
      }),
    );
    await rejects('download', () => downloadMacUpdate(ok, path.join(dir, 'missing.zip'), { fetch: serve({}) }));
    // An existing file is never overwritten.
    await assert.rejects(() => downloadMacUpdate(ok, path.join(dir, 'ok.zip'), { fetch: serve({ [ok.url]: data }) }));
    // A full disk says so instead of blaming the network; other disk errors are an unfinished download.
    for (const [code, reason] of [
      ['ENOSPC', 'space'],
      ['EDQUOT', 'space'],
      ['EIO', 'download'],
    ] as const) {
      const failing = {
        ...darwinHost,
        fs: {
          ...fs,
          promises: {
            ...fs.promises,
            open: async () => ({
              write: async () => {
                throw Object.assign(new Error(code), { code });
              },
              close: async () => {},
            }),
          },
        },
      } as unknown as Host;
      await rejects(reason, () =>
        downloadMacUpdate(ok, path.join(dir, `${code}.zip`), { fetch: serve({ [ok.url]: data }), host: failing }),
      );
    }
  } finally {
    fs.rmSync(dir, removeTreeOptions);
  }
});

/** A host whose ditto lays out `name` with the given Info.plist version; codesign passes unless told otherwise. */
function packageHost(name: string, version: string, codesign = true) {
  const calls: string[][] = [];
  const host: Host = {
    ...darwinHost,
    run: async (file, args) => {
      calls.push([file, ...args]);
      if (file === '/usr/bin/ditto') fs.mkdirSync(path.join(args.at(-1)!, name, 'Contents'), { recursive: true });
      if (file === '/usr/bin/plutil') return { stdout: `${version}\n`, stderr: '' };
      if (file === '/usr/bin/codesign' && !codesign) throw new Error('invalid signature');
      return { stdout: '', stderr: '' };
    },
  };
  return { host, calls };
}

test('the archive must hold exactly PugPort.app with the manifest version and a valid signature', async () => {
  const dir = scratch();
  try {
    const cases: Array<[string, string, boolean, string | undefined]> = [
      ['PugPort.app', '0.0.35', true, undefined],
      ['Other.app', '0.0.35', true, 'package'],
      ['PugPort.app', '0.0.34', true, 'package'],
      ['PugPort.app', '0.0.35', false, 'package'],
    ];
    for (const [index, [name, version, codesign, reason]] of cases.entries()) {
      const target = path.join(dir, String(index));
      fs.mkdirSync(target);
      const { host, calls } = packageHost(name, version, codesign);
      const run = () => unpackMacUpdate(path.join(dir, 'u.zip'), target, '0.0.35', host);
      if (reason) await rejects(reason, run);
      else {
        assert.equal(await run(), path.join(target, 'PugPort.app'));
        assert.deepEqual(calls[0], ['/usr/bin/ditto', '-x', '-k', path.join(dir, 'u.zip'), target]);
        assert.deepEqual(calls.at(-1), [
          '/usr/bin/codesign',
          '--verify',
          '--deep',
          '--strict',
          '-R',
          `=${MAC_UPDATE_REQUIREMENT}`,
          path.join(target, 'PugPort.app'),
        ]);
      }
    }
  } finally {
    fs.rmSync(dir, removeTreeOptions);
  }
});

/** A minimal ad-hoc signed bundle, zipped the way the release script does. */
function bundle(dir: string, name: string, version: string) {
  const app = path.join(dir, name);
  fs.mkdirSync(path.join(app, 'Contents', 'MacOS'), { recursive: true });
  fs.copyFileSync('/usr/bin/true', path.join(app, 'Contents', 'MacOS', 'PugPort'));
  fs.writeFileSync(
    path.join(app, 'Contents', 'Info.plist'),
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>PugPort</string>
<key>CFBundleIdentifier</key><string>com.pugport.test</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleShortVersionString</key><string>${version}</string>
</dict></plist>`,
  );
  execFileSync('/usr/bin/codesign', ['--force', '--sign', '-', app], { stdio: 'ignore' });
  return app;
}

test('real ditto, plutil and codesign accept a signed bundle and refuse a modified one', { skip: !mac }, async () => {
  for (const tool of ['/usr/bin/ditto', '/usr/bin/plutil', '/usr/bin/codesign']) allowTestTool(tool);
  const dir = scratch();
  // These fixtures are ad-hoc signed; the test below holds them to PugPort's real Developer ID requirement.
  const unpack = (zip: string, out: string, version: string) =>
    unpackMacUpdate(path.join(dir, zip), path.join(dir, out), version, currentHost(), false);
  try {
    const app = bundle(path.join(dir), 'PugPort.app', '0.0.35');
    execFileSync('/usr/bin/ditto', ['-c', '-k', '--keepParent', app, path.join(dir, 'good.zip')]);
    fs.mkdirSync(path.join(dir, 'good'));
    assert.equal(await unpack('good.zip', 'good', '0.0.35'), path.join(dir, 'good', 'PugPort.app'));
    fs.mkdirSync(path.join(dir, 'version'));
    await rejects('package', () => unpack('good.zip', 'version', '0.0.36'));
    fs.appendFileSync(path.join(app, 'Contents', 'MacOS', 'PugPort'), 'tampered');
    execFileSync('/usr/bin/ditto', ['-c', '-k', '--keepParent', app, path.join(dir, 'bad.zip')]);
    fs.mkdirSync(path.join(dir, 'bad'));
    await rejects('package', () => unpack('bad.zip', 'bad', '0.0.35'));
    const renamed = bundle(path.join(dir, 'renamed'), 'PugPort Beta.app', '0.0.35');
    execFileSync('/usr/bin/ditto', ['-c', '-k', '--keepParent', renamed, path.join(dir, 'renamed.zip')]);
    fs.mkdirSync(path.join(dir, 'renamed-out'));
    await rejects('package', () => unpack('renamed.zip', 'renamed-out', '0.0.35'));
  } finally {
    fs.rmSync(dir, removeTreeOptions);
  }
});

test('a validly signed app that is not PugPort’s Developer ID build is refused', { skip: !mac }, async () => {
  for (const tool of ['/usr/bin/plutil', '/usr/bin/codesign']) allowTestTool(tool);
  const dir = scratch();
  try {
    const app = bundle(dir, 'PugPort.app', '0.0.35');
    // codesign really tests the requirement: one this ad-hoc bundle meets passes, one naming another app fails …
    await verifyMacBundle(app, '0.0.35', currentHost(), 'identifier "com.pugport.test"');
    await rejects('package', () => verifyMacBundle(app, '0.0.35', currentHost(), 'identifier "com.other.app"'));
    // … and by default nothing passes without Apple's Developer ID chain for team 5WYA8DGB7J.
    assert.match(MAC_UPDATE_REQUIREMENT, /anchor apple generic/);
    assert.match(MAC_UPDATE_REQUIREMENT, /certificate leaf\[subject\.OU\] = "5WYA8DGB7J"$/);
    await rejects('package', () => verifyMacBundle(app, '0.0.35'));
  } finally {
    fs.rmSync(dir, removeTreeOptions);
  }
});

test('free space counts what macOS can purge for important use, and falls back to the plain free count', async () => {
  const host = (answer: () => string) =>
    ({
      ...darwinHost,
      fs: { ...fs, statfsSync: () => ({ bavail: 1000, bsize: 1 }) },
      run: async (file: string) => {
        assert.equal(file, '/usr/bin/osascript');
        return { stdout: answer(), stderr: '' };
      },
    }) as unknown as Host;
  assert.equal(
    await freeBytes(
      '/x',
      host(() => '5000\n'),
    ),
    5000,
  );
  assert.equal(
    await freeBytes(
      '/x',
      host(() => '400'),
    ),
    1000,
    'never below the plain free count',
  );
  for (const answer of ['', 'nope', '-1'])
    assert.equal(
      await freeBytes(
        '/x',
        host(() => answer),
      ),
      1000,
    );
  assert.equal(
    await freeBytes(
      '/x',
      host(() => {
        throw new Error('osascript missing');
      }),
    ),
    1000,
  );
});

test('the real important-usage figure is read for a folder on this Mac', { skip: !mac }, async () => {
  allowTestTool('/usr/bin/osascript');
  const stats = fs.statfsSync(tmpdir());
  const free = await freeBytes(tmpdir());
  assert.ok(Number.isSafeInteger(free) && free! >= Number(stats.bavail) * Number(stats.bsize) * 0.9, String(free));
});

test('one-click install needs the packaged app in a writable folder', { skip: !posix }, () => {
  const dir = scratch();
  try {
    const app = path.join(dir, 'Applications', 'PugPort.app');
    const exec = path.join(app, 'Contents', 'MacOS', 'PugPort');
    fs.mkdirSync(path.dirname(exec), { recursive: true });
    assert.equal(macInstallTarget({ packaged: true, execPath: exec }, darwinHost), app);
    assert.equal(macInstallTarget({ packaged: false, execPath: exec }, darwinHost), undefined);
    assert.equal(macInstallTarget({ packaged: true, execPath: exec }, { ...darwinHost, platform: 'win32' }), undefined);
    assert.equal(
      macInstallTarget(
        { packaged: true, execPath: path.join(dir, 'node_modules', 'electron', 'dist', 'Electron') },
        darwinHost,
      ),
      undefined,
    );
    if (process.getuid?.() !== 0) {
      fs.chmodSync(path.dirname(app), 0o555);
      assert.equal(macInstallTarget({ packaged: true, execPath: exec }, darwinHost), undefined);
      fs.chmodSync(path.dirname(app), 0o755);
      fs.chmodSync(app, 0o555);
      assert.equal(macInstallTarget({ packaged: true, execPath: exec }, darwinHost), undefined);
      fs.chmodSync(app, 0o755);
    }
  } finally {
    fs.rmSync(dir, removeTreeOptions);
  }
});

test('installer arguments are passed as an array and forward only the data-location variables', () => {
  const args = macInstallArgs({
    pid: 42,
    target: '/Applications/PugPort.app',
    staged: '/data/updates/staging/app/PugPort.app',
    work: '/data/updates/staging',
    log: '/data/updates/install.log',
    failed: '/data/updates/install-failed',
    version: '0.0.35',
    env: { COMBORUNNER_DATA_DIR: '/x y/$(evil)', PATH: '/bin', SECRET: 'no' },
  });
  assert.equal(args[0], '-c');
  assert.deepEqual(args.slice(2), [
    'pugport-update',
    '42',
    '/Applications/PugPort.app',
    '/data/updates/staging/app/PugPort.app',
    '/data/updates/staging',
    '/data/updates/install.log',
    '/usr/bin/open',
    '/data/updates/install-failed',
    '0.0.35',
    '600',
    '--env',
    'COMBORUNNER_DATA_DIR=/x y/$(evil)',
  ]);
});

/** Runs the real installer script with `echo` in place of `open`, so the log names the bundle it would open. */
async function runInstaller(job: Omit<MacInstallJob, 'pid' | 'failed' | 'version'>, pid: number) {
  allowTestTool('/bin/sh');
  const failed = path.join(path.dirname(job.log), 'install-failed');
  const child = spawn('/bin/sh', macInstallArgs({ ...job, pid, failed, version: '0.0.35', opener: '/bin/echo' }), {
    stdio: 'ignore',
  });
  const code = await new Promise<number | null>((resolve) => child.on('exit', resolve));
  const marker = fs.existsSync(failed) ? fs.readFileSync(failed, 'utf8') : undefined;
  return { code, log: fs.readFileSync(job.log, 'utf8'), failed: marker };
}
function fakeApp(at: string, marker: string) {
  fs.mkdirSync(path.join(at, 'Contents'), { recursive: true });
  fs.writeFileSync(path.join(at, 'Contents', 'marker'), marker);
}
const marker = (app: string) => fs.readFileSync(path.join(app, 'Contents', 'marker'), 'utf8');

test('the installer waits for the app, swaps the bundle, cleans up and opens the new one', { skip: !mac }, async () => {
  const dir = scratch();
  try {
    const target = path.join(dir, 'Applications', 'PugPort.app');
    const work = path.join(dir, 'data', 'updates', 'staging');
    const staged = path.join(work, 'app', 'PugPort.app');
    fakeApp(target, 'old');
    fakeApp(staged, 'new');
    const app = spawn('/bin/sleep', ['0.6'], { stdio: 'ignore' });
    const exited = new Promise((resolve) => app.on('exit', resolve));
    const started = Date.now();
    const log = path.join(dir, 'data', 'updates', 'install.log');
    // A marker left by an earlier failed attempt goes once this one succeeds.
    fs.writeFileSync(path.join(dir, 'data', 'updates', 'install-failed'), '0.0.35\n');
    const result = await runInstaller({ target, staged, work, log }, app.pid!);
    await exited;
    assert.equal(result.code, 0, result.log);
    assert.equal(result.failed, undefined);
    assert.ok(Date.now() - started >= 500, 'waited for the app to exit');
    assert.equal(marker(target), 'new');
    assert.equal(fs.existsSync(work), false);
    assert.deepEqual(
      fs.readdirSync(path.dirname(target)).filter((name) => name !== 'PugPort.app'),
      [],
    );
    assert.match(result.log, /update: installed\n.*PugPort\.app\n$/);
  } finally {
    fs.rmSync(dir, removeTreeOptions);
  }
});

test(
  'the installer keeps or restores the current app when a step fails',
  { skip: !mac || process.getuid?.() === 0 },
  async () => {
    const dir = scratch();
    try {
      const apps = path.join(dir, 'Applications');
      const target = path.join(apps, 'PugPort.app');
      const work = path.join(dir, 'updates', 'staging');
      const log = path.join(dir, 'install.log');
      fs.mkdirSync(path.dirname(log), { recursive: true });
      fakeApp(target, 'old');
      // The staged copy is gone: nothing changes and the current app reopens.
      let result = await runInstaller({ target, staged: path.join(work, 'missing.app'), work, log }, 999_999);
      assert.equal(result.code, 1);
      assert.equal(marker(target), 'old');
      assert.match(result.log, /copy failed; keeping the current app\n.*PugPort\.app\n$/);
      assert.equal(result.failed, '0.0.35\n', 'the next launch learns which version failed');
      assert.deepEqual(fs.readdirSync(apps), ['PugPort.app']);
      // The folder turns read-only after the check: the old bundle cannot move, so it stays and reopens.
      const staged = path.join(work, 'app', 'PugPort.app');
      fakeApp(staged, 'new');
      fs.chmodSync(target, 0o555);
      fs.chmodSync(apps, 0o555);
      result = await runInstaller({ target, staged, work, log }, 999_999);
      fs.chmodSync(apps, 0o755);
      fs.chmodSync(target, 0o755);
      assert.equal(result.code, 1);
      assert.equal(marker(target), 'old');
      assert.equal(result.failed, '0.0.35\n');
      assert.deepEqual(fs.readdirSync(apps), ['PugPort.app']);
      // An app that never exits: nothing changes, the failure is recorded, and the app is opened again.
      fs.rmSync(path.join(path.dirname(log), 'install-failed'));
      const hung = spawn('/bin/sleep', ['30'], { stdio: 'ignore' });
      try {
        result = await runInstaller({ target, staged, work, log, wait: 1 }, hung.pid!);
      } finally {
        hung.kill();
      }
      assert.equal(result.code, 1);
      assert.equal(marker(target), 'old');
      assert.match(result.log, /the app did not exit; nothing changed\n.*PugPort\.app\n$/);
      assert.equal(result.failed, '0.0.35\n');
    } finally {
      fs.chmodSync(path.join(dir, 'Applications'), 0o755);
      fs.rmSync(dir, removeTreeOptions);
    }
  },
);

/**
 * A Mac updater over `dir` (a fresh one unless given, so a second call is the next launch). `published` is the feed's
 * version, `version` the bundle's, `current` the running app's; `free` answers the free-space question per folder.
 */
function updater(
  options: {
    dir?: string;
    installable?: boolean;
    quit?: boolean;
    data?: Buffer;
    sha256?: string;
    version?: string;
    published?: string;
    current?: string;
    codesign?: boolean;
    free?: (at: string) => number;
    /** The feed cannot be reached (the archive URL still answers). */
    offline?: boolean;
  } = {},
) {
  const dir = options.dir ?? scratch();
  const data = options.data ?? Buffer.from('zip bytes');
  const published = options.published ?? '0.0.35';
  const value = manifest({
    version: published,
    url: `${base}PugPort-${published}-mac-arm64.zip`,
    size: data.length,
    sha256: options.sha256 ?? createHash('sha256').update(data).digest('hex'),
  });
  const { body, signature } = signed(value);
  const statuses: string[] = [];
  const launched: MacInstallJob[] = [];
  const seen: string[] = [];
  let quits = 0;
  const packaged = packageHost('PugPort.app', options.version ?? published, options.codesign ?? true);
  const free = options.free;
  const host: Host = free
    ? {
        ...packaged.host,
        fs: {
          ...packaged.host.fs,
          statfsSync: ((at: string) => ({ bavail: free(at), bsize: 1 })) as unknown as typeof fs.statfsSync,
        },
      }
    : packaged.host;
  const target = path.join(dir, 'Applications', 'PugPort.app');
  const instance = new MacUpdater({
    feed,
    currentVersion: options.current ?? '0.0.34',
    updatesDir: path.join(dir, 'updates'),
    target: () => (options.installable === false ? undefined : target),
    quit: async () => {
      quits++;
      return options.quit !== false;
    },
    launch: (job) => launched.push(job),
    changed: (status) => statuses.push(status.phase + (status.error ? `:${status.error}` : '')),
    fetch: async (input, init) => {
      if (options.offline && String(input).includes('latest.json')) throw new TypeError('offline');
      return serve({ 'latest.json': body, 'latest.json.sig': signature, [value.url]: data }, seen)(input, init);
    },
    host,
    publicKey,
    pid: 4321,
    env: {},
  });
  const archives = () => seen.filter((url) => url.endsWith('.zip')).length;
  return { dir, instance, statuses, launched, seen, target, archives, calls: packaged.calls, quits: () => quits };
}

test('the updater downloads, verifies and installs only after the normal quit goes ahead', async () => {
  const f = updater({});
  try {
    assert.equal(await f.instance.install(), false, 'nothing to install yet');
    await f.instance.download();
    assert.equal(f.instance.state.phase, 'ready');
    assert.equal(f.instance.state.version, '0.0.35');
    assert.deepEqual([...new Set(f.statuses)], ['downloading', 'verifying', 'ready']);
    assert.equal(await f.instance.install(), true);
    assert.equal(f.quits(), 1);
    assert.equal(f.launched.length, 1);
    assert.deepEqual(f.launched[0], {
      pid: 4321,
      target: f.target,
      staged: path.join(f.dir, 'updates', 'staging', 'app', 'PugPort.app'),
      work: path.join(f.dir, 'updates', 'staging'),
      log: path.join(f.dir, 'updates', 'install.log'),
      failed: path.join(f.dir, 'updates', 'install-failed'),
      version: '0.0.35',
      env: {},
    });
  } finally {
    fs.rmSync(f.dir, removeTreeOptions);
  }
});

test('a cancelled quit keeps the update ready and starts no installer', async () => {
  const f = updater({ quit: false });
  try {
    await f.instance.download();
    assert.equal(await f.instance.install(), false);
    assert.equal(f.instance.state.phase, 'ready');
    assert.equal(f.launched.length, 0);
    // Without a writable app to replace, the next start discards the unused download.
    const staging = path.join(f.dir, 'updates', 'staging');
    assert.equal(fs.existsSync(staging), true);
    new MacUpdater({
      feed,
      currentVersion: '0.0.34',
      updatesDir: path.join(f.dir, 'updates'),
      target: () => undefined,
      quit: async () => false,
      launch: () => {},
      changed: () => {},
    });
    assert.equal(fs.existsSync(staging), false);
  } finally {
    fs.rmSync(f.dir, removeTreeOptions);
  }
});

test('a verified download survives a restart and passes the same checks again before it is offered', async () => {
  const f = updater();
  const staging = path.join(f.dir, 'updates', 'staging');
  const kept = () => fs.existsSync(staging);
  try {
    await f.instance.download();
    assert.equal(f.instance.state.phase, 'ready');
    assert.deepEqual(fs.readdirSync(staging).sort(), ['app', 'latest.json', 'latest.json.sig', 'update.zip']);
    // A normal quit does not install. The next launch asks the feed, checks the kept archive against the signed
    // manifest, unpacks it again and verifies the app (codesign with PugPort's Developer ID requirement).
    const next = updater({ dir: f.dir });
    assert.equal(next.instance.state.phase, 'verifying');
    await next.instance.download();
    assert.deepEqual(next.instance.state, { installable: true, phase: 'ready', version: '0.0.35' });
    assert.equal(next.archives(), 0, 'not downloaded again');
    assert.deepEqual(
      next.calls.map((call) => call[0]),
      ['/usr/bin/ditto', '/usr/bin/plutil', '/usr/bin/codesign'],
    );
    assert.deepEqual(next.calls.at(-1)?.slice(-3, -1), ['-R', `=${MAC_UPDATE_REQUIREMENT}`]);
    assert.equal(await next.instance.install(), true);
    assert.equal(next.launched[0]?.staged, path.join(staging, 'app', 'PugPort.app'));
    // Offline, the kept release cannot be compared with the feed, so it stays.
    const offline = updater({ dir: f.dir, offline: true });
    await offline.instance.download();
    assert.equal(offline.instance.state.phase, 'ready');
    // A newer release was published meanwhile: the old download goes, and the page offers the new one.
    // (The kept bundle itself would still pass: only the feed's answer removes it.)
    const newer = updater({ dir: f.dir, published: '0.0.36', version: '0.0.35' });
    await newer.instance.download();
    assert.equal(newer.instance.state.phase, 'idle');
    assert.equal(newer.calls.length, 0, 'not unpacked or verified');
    assert.equal(kept(), false);
    // The release was withdrawn (the feed has nothing newer than this app): it goes too.
    await updater({ dir: f.dir }).instance.download();
    const feedBack = updater({ dir: f.dir, published: '0.0.34', version: '0.0.35' });
    await feedBack.instance.download();
    assert.equal(feedBack.instance.state.phase, 'idle');
    assert.equal(feedBack.calls.length, 0);
    assert.equal(kept(), false);
    // An archive changed on disk no longer matches the signed manifest.
    await updater({ dir: f.dir }).instance.download();
    fs.writeFileSync(path.join(staging, 'update.zip'), 'zip byteZ');
    const tampered = updater({ dir: f.dir });
    await tampered.instance.download();
    assert.equal(tampered.instance.state.phase, 'idle');
    assert.equal(kept(), false);
    // A kept app that no longer passes codesign is discarded.
    await updater({ dir: f.dir }).instance.download();
    const broken = updater({ dir: f.dir, codesign: false });
    await broken.instance.download();
    assert.equal(broken.instance.state.phase, 'idle');
    assert.equal(kept(), false);
    // So is one this app has already caught up with, and a signed manifest that was altered.
    await updater({ dir: f.dir }).instance.download();
    assert.equal(updater({ dir: f.dir, current: '0.0.35' }).instance.state.phase, 'idle');
    assert.equal(kept(), false);
    await updater({ dir: f.dir }).instance.download();
    fs.appendFileSync(path.join(staging, 'latest.json'), ' ');
    assert.equal(updater({ dir: f.dir }).instance.state.phase, 'idle');
    assert.equal(kept(), false);
  } finally {
    fs.rmSync(f.dir, removeTreeOptions);
  }
});

test('a failed install is reported at the next launch, and only the user retries it', async () => {
  const dir = scratch();
  try {
    const marker = path.join(dir, 'updates', 'install-failed');
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(marker, '0.0.35\n');
    const f = updater({ dir });
    assert.deepEqual(f.instance.state, { installable: true, phase: 'error', version: '0.0.35', error: 'install' });
    assert.equal(f.archives(), 0, 'nothing is downloaded on its own');
    // A failed install leaves nothing to reuse: the next launch starts from an empty staging folder.
    assert.equal(fs.existsSync(path.join(dir, 'updates', 'staging')), false);
    // The user's retry clears the record and downloads that version again.
    await f.instance.download();
    assert.deepEqual(f.instance.state, { installable: true, phase: 'ready', version: '0.0.35' });
    assert.equal(f.archives(), 1);
    assert.equal(fs.existsSync(marker), false);
    // The installer fails again: the next launch says so again, and again waits for the user.
    fs.writeFileSync(marker, '0.0.35\n');
    const again = updater({ dir });
    assert.equal(again.instance.state.error, 'install');
    // A newer release is offered as usual (the page shows it as available; see the notice tests).
    const newer = updater({ dir, published: '0.0.36' });
    await newer.instance.download();
    assert.deepEqual(newer.instance.state, { installable: true, phase: 'ready', version: '0.0.36' });
    // Once this app has caught up (installed by hand), the record and the kept download go.
    fs.writeFileSync(marker, '0.0.35\n');
    const updated = updater({ dir, current: '0.0.36' });
    assert.equal(updated.instance.state.phase, 'idle');
    assert.equal(fs.existsSync(marker), false);
  } finally {
    fs.rmSync(dir, removeTreeOptions);
  }
});

test('without room the download does not start, and the app does not quit for an install that cannot fit', async () => {
  let room = 0;
  // `zip bytes` is 9 bytes: a download needs 4 times that; the swap needs the app's size plus the margin.
  const f = updater({ free: (at) => (at.endsWith('Applications') ? room : 9 * 4) });
  const tight = updater({ free: () => 9 * 4 - 1 });
  try {
    await tight.instance.download();
    assert.equal(tight.instance.state.error, 'space');
    assert.equal(tight.archives(), 0);
    await f.instance.download();
    assert.equal(f.instance.state.phase, 'ready');
    assert.equal(await f.instance.install(), false);
    assert.deepEqual(f.instance.state, { installable: true, phase: 'error', version: '0.0.35', error: 'space' });
    assert.equal(f.quits(), 0);
    assert.equal(f.launched.length, 0);
    // After room is made, “retry” offers the verified download again without fetching it.
    room = 200 * 1024 * 1024;
    await f.instance.download();
    assert.equal(f.instance.state.phase, 'ready');
    assert.equal(f.archives(), 1);
    assert.equal(await f.instance.install(), true);
    assert.equal(f.launched.length, 1);
  } finally {
    for (const x of [f, tight]) fs.rmSync(x.dir, removeTreeOptions);
  }
});

test('the updater refuses without a writable packaged app, a wrong checksum or a wrong bundle version', async () => {
  const unwritable = updater({ installable: false });
  const checksum = updater({ sha256: 'c'.repeat(64) });
  const version = updater({ version: '0.0.36' });
  try {
    await unwritable.instance.download();
    assert.deepEqual(unwritable.instance.state, { installable: false, phase: 'error', error: 'install' });
    assert.deepEqual(unwritable.seen, [], 'nothing is fetched');
    await checksum.instance.download();
    assert.equal(checksum.instance.state.error, 'checksum');
    assert.equal(fs.existsSync(path.join(checksum.dir, 'updates', 'staging')), false);
    await version.instance.download();
    assert.equal(version.instance.state.error, 'package');
    for (const f of [unwritable, checksum, version]) {
      assert.equal(await f.instance.install(), false);
      assert.equal(f.launched.length, 0);
    }
  } finally {
    for (const f of [unwritable, checksum, version]) fs.rmSync(f.dir, removeTreeOptions);
  }
});

test('the Mac update check offers only a verified newer manifest', async () => {
  const run = async (fetcher: typeof fetch, version = '0.0.34') => {
    const db = new DatabaseSync(':memory:');
    let changes = 0;
    const check = new AppUpdateCheck(
      { db, enabled: () => true, changed: () => changes++ },
      { now: () => 1, version, fetch: fetcher, mac: feed, publicKey },
    );
    await check.tick();
    db.close();
    return { update: check.update, changes };
  };
  const good = signed(manifest());
  assert.deepEqual(await run(serve({ 'latest.json': good.body, 'latest.json.sig': good.signature })), {
    update: { version: '0.0.35', url: manifest().url, mac: true },
    changes: 1,
  });
  const forged = signed(manifest(), otherKey);
  for (const fetcher of [
    serve({ 'latest.json': good.body, 'latest.json.sig': forged.signature }),
    serve({ 'latest.json': good.body }),
    serve({}),
  ])
    assert.deepEqual(await run(fetcher), { update: undefined, changes: 0 });
  assert.deepEqual(await run(serve({ 'latest.json': good.body, 'latest.json.sig': good.signature }), '0.0.35'), {
    update: undefined,
    changes: 0,
  });
});

test('a Mac checks at every launch, then hourly, so a waiting update is never hidden for hours', async () => {
  const db = new DatabaseSync(':memory:');
  const good = signed(manifest());
  const seen: string[] = [];
  let now = 1_000;
  let enabled = true;
  const launch = () =>
    new AppUpdateCheck(
      { db, enabled: () => enabled, changed() {} },
      {
        now: () => now,
        version: '0.0.34',
        fetch: serve({ 'latest.json': good.body, 'latest.json.sig': good.signature }, seen),
        mac: feed,
        publicKey,
      },
    );
  const checks = () => seen.filter((url) => url.endsWith('latest.json')).length;
  try {
    const first = launch();
    assert.equal(first.checksHourly(), true);
    await first.tick();
    assert.equal(first.update?.version, '0.0.35');
    now += 60_000;
    assert.equal(first.tick(), undefined, 'the same run waits for the interval');
    const relaunched = launch();
    await relaunched.tick();
    assert.equal(relaunched.update?.version, '0.0.35', 'a relaunch finds the waiting update at once');
    assert.equal(checks(), 2);
    now += MAC_APP_UPDATE_INTERVAL - 1;
    assert.equal(relaunched.tick(), undefined);
    now++;
    await relaunched.tick();
    assert.equal(checks(), 3);
    enabled = false;
    assert.equal(launch().tick(), undefined, 'automatic checks off means no launch check either');
    assert.equal(checks(), 3);
  } finally {
    db.close();
  }
});

test('a Mac check that fails at launch tries again after 5 minutes, not an hour', async () => {
  const db = new DatabaseSync(':memory:');
  const good = signed(manifest());
  let files: Record<string, Buffer | string> = {};
  let now = 1_000;
  const check = new AppUpdateCheck(
    { db, enabled: () => true, changed() {} },
    { now: () => now, version: '0.0.34', fetch: (input) => serve(files)(input), mac: feed, publicKey },
  );
  try {
    await check.tick();
    assert.equal(check.update, undefined);
    now += APP_UPDATE_RETRY - 1;
    assert.equal(check.tick(), undefined);
    now++;
    files = { 'latest.json': good.body, 'latest.json.sig': good.signature };
    await check.tick();
    assert.equal((check as AppUpdateCheck).update?.version, '0.0.35');
  } finally {
    db.close();
  }
});

test('a manual Mac check tells a newer release, an up-to-date app and a refused feed apart', async () => {
  const check = async (fetcher: typeof fetch, version = '0.0.34') => {
    const db = new DatabaseSync(':memory:');
    const result = await new AppUpdateCheck(
      { db, enabled: () => false, changed() {} },
      { now: () => 1, version, fetch: fetcher, mac: feed, publicKey },
    ).checkNow();
    db.close();
    return result;
  };
  const good = signed(manifest());
  const files = { 'latest.json': good.body, 'latest.json.sig': good.signature };
  assert.deepEqual(await check(serve(files)), { status: 'available', version: '0.0.35' });
  assert.deepEqual(await check(serve(files), '0.0.35'), { status: 'latest' });
  const forged = signed(manifest(), otherKey);
  assert.deepEqual(await check(serve({ ...files, 'latest.json.sig': forged.signature })), { status: 'error' });
  assert.deepEqual(await check(serve({})), { status: 'error' });
});
