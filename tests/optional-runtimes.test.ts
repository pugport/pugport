import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import express from 'express';
import {
  checkRuntimePath,
  runtimeFolderName,
  runtimeObjectKey,
  sha256,
  tarArchive,
  tarEntries,
  type RuntimePinTable,
} from '../scripts/optional-runtimes.mjs';
import {
  configureRuntimes,
  ensureRuntime,
  loadRuntime,
  removeRuntime,
  requireRuntime,
  RuntimeDamaged,
  RuntimeLoadFailed,
  RuntimeMissing,
  runtimeRoutes,
  runtimeState,
  RuntimeUnavailable,
} from '../src/server/optional-runtimes.ts';
import { runToolInstaller } from '../src/server/tool-installer.ts';
import { removeTreeOptions } from './helpers/temp-dir.ts';

const target = { platform: 'darwin', arch: 'arm64' };

/** A stand-in for @techstark/opencv-js: loading it returns which copy was loaded. */
function opencvArchive(marker: string) {
  return tarArchive([
    {
      path: 'node_modules/@techstark/opencv-js/package.json',
      bytes: Buffer.from(
        JSON.stringify({ name: '@techstark/opencv-js', version: '4.12.0-release.1', main: 'index.js' }),
      ),
    },
    {
      path: 'node_modules/@techstark/opencv-js/index.js',
      bytes: Buffer.from(`module.exports = { marker: '${marker}' };`),
    },
    { path: 'node_modules/@techstark/opencv-js/LICENSE', bytes: Buffer.from('Apache License 2.0 text') },
    { path: 'NOTICE.txt', bytes: Buffer.from('OpenCV runtime for PugPort') },
  ]);
}

const pinsFor = (tar: Buffer, version = '4.12.0-release.1'): RuntimePinTable => ({
  opencv: {
    packages: { '@techstark/opencv-js': version },
    targets: { 'darwin-arm64': { sha256: sha256(tar), bytes: tar.length, downloadBytes: 1234 } },
  },
});

type Served = { status?: number; body?: Buffer; truncateAt?: number; throws?: Error };

function setup(t: TestContext, tar = opencvArchive('downloaded'), pins = pinsFor(tar)) {
  const appRoot = realpathSync.native(mkdtempSync(join(tmpdir(), 'pugport-runtimes-')));
  t.after(() => rmSync(appRoot, removeTreeOptions));
  const requests: string[] = [];
  let serve: (url: string) => Served = () => ({ body: gzipSync(tar) });
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    requests.push(url);
    const served = serve(url);
    if (served.throws) throw served.throws;
    const body = served.body ?? Buffer.alloc(0);
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        if (served.truncateAt !== undefined) {
          controller.enqueue(new Uint8Array(body.subarray(0, served.truncateAt)));
          controller.error(new TypeError('terminated'));
          return;
        }
        controller.enqueue(new Uint8Array(body));
        controller.close();
      },
    });
    return new Response(stream, {
      status: served.status ?? 200,
      headers: { 'content-length': String(body.length) },
    });
  }) as typeof fetch;
  const restore = configureRuntimes({
    appRoot,
    target,
    bundled: () => undefined,
    fetch: fetchImpl,
    downloadRoot: 'https://download.example.test',
    pins,
    staleLockMs: 400,
    pollMs: 10,
    verifyCacheMs: 0,
  });
  t.after(restore);
  const engines = join(appRoot, '.runtime', 'engines', 'opencv');
  return {
    appRoot,
    engines,
    requests,
    tar,
    pins,
    serve: (next: (url: string) => Served) => (serve = next),
    folder: () =>
      join(
        engines,
        runtimeFolderName({
          ...pins.opencv.targets['darwin-arm64'],
          id: 'opencv',
          target: 'darwin-arm64',
          version: '4.12.0-release.1',
          packages: {},
        }),
      ),
    leftovers: () =>
      existsSync(engines) ? readdirSync(engines).filter((name) => /^\.(?:download|staging)-/.test(name)) : [],
  };
}

test('runtime archives round-trip regular files with fixed metadata and reject anything else', () => {
  const long = `node_modules/${'a'.repeat(60)}/${'b'.repeat(60)}/${'c'.repeat(60)}/addon.node`;
  const files = [
    { path: 'node_modules/x/index.js', bytes: Buffer.from('js') },
    { path: long, bytes: Buffer.alloc(700, 1) },
    { path: 'NOTICE.txt', bytes: Buffer.alloc(0) },
  ];
  const tar = tarArchive(files);
  assert.deepEqual(tarArchive([...files].reverse()), tar, 'the order of the input does not matter');
  const entries = tarEntries(tar);
  assert.deepEqual(
    entries.map((entry) => [entry.path, entry.mode, entry.bytes.length]),
    [
      ['NOTICE.txt', 0o644, 0],
      [long, 0o755, 700],
      ['node_modules/x/index.js', 0o644, 2],
    ],
  );
  for (const path of ['../x', '/abs', 'a/./b', 'a//b', 'C:/x', 'a\\b', 'a\nb', ''])
    assert.throws(() => checkRuntimePath(path), /Unsafe path/, JSON.stringify(path));
  assert.throws(() => tarArchive([files[0]!, files[0]!]), /Duplicate path/);
  const damaged = Buffer.from(tar);
  damaged[10] ^= 1;
  assert.throws(() => tarEntries(damaged), /header is damaged/);
  const link = Buffer.from(tar);
  link[156] = '2'.charCodeAt(0);
  let sum = 0;
  for (let index = 0; index < 512; index++) sum += index >= 148 && index < 156 ? 32 : link[index]!;
  link.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  assert.throws(() => tarEntries(link), /regular files only/);
  assert.throws(() => tarEntries(tar.subarray(0, 700)), /truncated/);
});

test('the first use downloads the pinned archive, checks it and loads the package by absolute path', async (t) => {
  const f = setup(t);
  assert.deepEqual(
    {
      ready: runtimeState('opencv').ready,
      phase: runtimeState('opencv').phase,
      available: runtimeState('opencv').available,
    },
    { ready: false, phase: 'idle', available: true },
  );
  assert.equal(runtimeState('opencv').downloadBytes, 1234);
  assert.throws(() => requireRuntime('opencv'), RuntimeMissing);
  const phases: string[] = [];
  await ensureRuntime('opencv', { progress: ({ phase }) => phases.push(phase) });
  assert.deepEqual(f.requests, [
    `https://download.example.test/${runtimeObjectKey({ id: 'opencv', version: '4.12.0-release.1', sha256: sha256(f.tar) } as never)}`,
  ]);
  assert.ok(
    phases.includes('downloading') && phases.includes('verifying') && phases.includes('installing'),
    phases.join(),
  );
  assert.deepEqual(requireRuntime<{ marker: string }>('opencv'), { marker: 'downloaded' });
  assert.deepEqual(
    { ready: runtimeState('opencv').ready, source: runtimeState('opencv').source, phase: runtimeState('opencv').phase },
    { ready: true, source: 'downloaded', phase: 'idle' },
  );
  assert.ok(existsSync(join(f.folder(), 'NOTICE.txt')));
  assert.deepEqual(f.leftovers(), []);
  await ensureRuntime('opencv');
  assert.equal(f.requests.length, 1, 'a ready runtime is not downloaded again');
});

test('concurrent first uses share one download', async (t) => {
  const f = setup(t);
  const seen: number[] = [];
  await Promise.all([
    ensureRuntime('opencv', { progress: () => seen.push(1) }),
    ensureRuntime('opencv', { progress: () => seen.push(2) }),
    ensureRuntime('opencv', { automatic: true }),
  ]);
  assert.equal(f.requests.length, 1);
  assert.ok(seen.includes(1) && seen.includes(2), 'every waiter hears the progress');
});

test('another thread or process holding the lock is followed, not raced; a dead or silent holder is replaced', async (t) => {
  const f = setup(t);
  mkdirSync(f.engines, { recursive: true });
  const lock = join(f.engines, '.lock');
  // A live holder in this process (another worker thread): wait for its result.
  writeFileSync(lock, JSON.stringify({ pid: process.pid, thread: 7 }));
  const waiting = ensureRuntime('opencv');
  await new Promise((done) => setTimeout(done, 50));
  assert.equal(f.requests.length, 0, 'no second download while the holder works');
  // The holder finishes: the folder appears and the lock goes.
  mkdirSync(join(f.folder(), 'node_modules', '@techstark', 'opencv-js'), { recursive: true });
  for (const entry of tarEntries(f.tar)) {
    mkdirSync(join(f.folder(), ...entry.path.split('/').slice(0, -1)), { recursive: true });
    writeFileSync(join(f.folder(), ...entry.path.split('/')), entry.bytes);
  }
  writeFileSync(
    join(f.folder(), '.pugport-runtime.json'),
    JSON.stringify({
      sha256: sha256(f.tar),
      files: tarEntries(f.tar).map((entry) => [entry.path, entry.bytes.length]),
    }),
  );
  rmSync(lock);
  await waiting;
  assert.equal(f.requests.length, 0);
  rmSync(f.folder(), { recursive: true });

  // A lock nobody touches any more (its thread was stopped) is taken over after the quiet period.
  writeFileSync(lock, JSON.stringify({ pid: process.pid, thread: 8 }));
  const old = new Date(Date.now() - 10_000);
  utimesSync(lock, old, old);
  await ensureRuntime('opencv');
  assert.equal(f.requests.length, 1);
  rmSync(f.folder(), { recursive: true });

  // A lock left by a process that is gone is free at once.
  writeFileSync(lock, JSON.stringify({ pid: 2 ** 22 + 12_345, thread: 0 }));
  const started = Date.now();
  await ensureRuntime('opencv');
  assert.equal(f.requests.length, 2);
  assert.ok(Date.now() - started < 300, 'did not wait for the quiet period');
});

test('offline: a plain error, nothing left behind, no automatic retry for a while, a person can retry', async (t) => {
  const f = setup(t);
  f.serve(() => ({ throws: Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }) }));
  await assert.rejects(ensureRuntime('opencv'), (error: unknown) => {
    assert.ok(error instanceof RuntimeUnavailable);
    assert.equal(error.runtime, 'opencv');
    assert.match(
      error.message,
      /^OpenCV 运行库（约 0\.0 MB）下载失败：连不上 download\.example\.test，请检查网络后重试。$/,
    );
    return true;
  });
  assert.equal(existsSync(f.folder()), false);
  assert.deepEqual(f.leftovers(), []);
  const state = runtimeState('opencv');
  assert.equal(state.phase, 'failed');
  assert.match(state.error ?? '', /连不上/);
  // A feature using it on its own reports the failure again instead of hammering the network.
  await assert.rejects(ensureRuntime('opencv', { automatic: true }), /连不上/);
  assert.equal(f.requests.length, 1);
  f.serve(() => ({ body: gzipSync(f.tar) }));
  await ensureRuntime('opencv');
  assert.equal(f.requests.length, 2);
  assert.equal(runtimeState('opencv').ready, true);
});

test('a damaged, truncated, oversized or missing download is refused and never loaded', async (t) => {
  const f = setup(t);
  const corrupt = gzipSync(f.tar);
  corrupt[corrupt.length >> 1] ^= 0xff;
  const other = gzipSync(opencvArchive('someone else'));
  const bomb = gzipSync(Buffer.alloc(f.tar.length * 4));
  for (const [served, message] of [
    [{ body: corrupt }, /校验未通过：下载的文件不完整或已损坏/],
    [{ body: other }, /校验未通过：下载的文件和这个版本的 PugPort 要求的不一致/],
    [{ body: bomb }, /校验未通过/],
    [{ body: gzipSync(f.tar), truncateAt: 100 }, /下载失败：连不上/],
    [{ status: 404, body: Buffer.from('missing') }, /下载服务器上没有这个版本（HTTP 404）/],
    [{ status: 503, body: Buffer.from('busy') }, /HTTP 503，请稍后重试/],
    [{ body: Buffer.alloc(f.tar.length + 2 * 1024 * 1024) }, /文件比预期大，已丢弃/],
  ] as const) {
    f.serve(() => served);
    await assert.rejects(ensureRuntime('opencv'), message);
    assert.equal(existsSync(f.folder()), false, String(message));
    assert.deepEqual(f.leftovers(), [], String(message));
    assert.throws(() => requireRuntime('opencv'), RuntimeMissing);
  }
});

test('a folder without the matching record is not loaded and is replaced by a verified copy', async (t) => {
  const f = setup(t);
  mkdirSync(join(f.folder(), 'node_modules', '@techstark', 'opencv-js'), { recursive: true });
  writeFileSync(join(f.folder(), 'node_modules', '@techstark', 'opencv-js', 'index.js'), 'module.exports = 1;');
  assert.throws(() => requireRuntime('opencv'), RuntimeMissing);
  // A record for some other archive does not make it this one.
  writeFileSync(join(f.folder(), '.pugport-runtime.json'), JSON.stringify({ sha256: '0'.repeat(64) }));
  assert.throws(() => requireRuntime('opencv'), RuntimeMissing);
  // Left over by a download that was cut off: cleared once the next download holds the lock.
  writeFileSync(join(f.engines, '.download-old.part'), 'partial');
  mkdirSync(join(f.engines, '.staging-old'));
  const quiet = new Date(Date.now() - 10_000);
  for (const name of ['.download-old.part', '.staging-old']) utimesSync(join(f.engines, name), quiet, quiet);
  // One still being written by a download that is merely slow stays.
  writeFileSync(join(f.engines, '.download-live.part'), 'partial');
  await ensureRuntime('opencv');
  assert.deepEqual(requireRuntime<{ marker: string }>('opencv'), { marker: 'downloaded' });
  assert.deepEqual(f.leftovers(), ['.download-live.part']);
});

test('an update that changes the pin downloads the new version and removes the old one', async (t) => {
  const f = setup(t);
  await ensureRuntime('opencv');
  const old = f.folder();
  const next = opencvArchive('next version');
  const restore = configureRuntimes({
    pins: pinsFor(next, '4.13.0'),
    fetch: (async () => new Response(gzipSync(next))) as typeof fetch,
  });
  t.after(restore);
  assert.equal(runtimeState('opencv').ready, false);
  await ensureRuntime('opencv');
  assert.deepEqual(requireRuntime<{ marker: string }>('opencv'), { marker: 'next version' });
  // The old version goes in the background; give a slow disk a moment.
  for (let tries = 0; existsSync(old) && tries < 100; tries++) await new Promise((done) => setTimeout(done, 20));
  assert.equal(existsSync(old), false);
});

test('a runtime the app carries itself is used first, and an unpublished platform says so', async (t) => {
  const f = setup(t);
  const bundled = join(f.appRoot, 'node_modules', '@techstark', 'opencv-js');
  mkdirSync(bundled, { recursive: true });
  writeFileSync(join(bundled, 'package.json'), JSON.stringify({ main: 'index.js' }));
  writeFileSync(join(bundled, 'index.js'), "module.exports = { marker: 'bundled' };");
  const restore = configureRuntimes({ bundled: (entry) => (entry === '@techstark/opencv-js' ? bundled : undefined) });
  await ensureRuntime('opencv');
  assert.deepEqual(requireRuntime<{ marker: string }>('opencv'), { marker: 'bundled' });
  assert.equal(runtimeState('opencv').source, 'bundled');
  assert.equal(f.requests.length, 0);
  restore();
  const intel = configureRuntimes({ target: { platform: 'darwin', arch: 'x64' } });
  t.after(intel);
  assert.equal(runtimeState('opencv').available, false);
  await assert.rejects(ensureRuntime('opencv'), /OpenCV 运行库没有为这台电脑的系统（darwin-x64）发布。/);
  assert.equal(f.requests.length, 0);
});

test('the runtime routes list states and start a download for a person', async (t) => {
  const f = setup(t);
  const app = express();
  app.use(express.json());
  runtimeRoutes(app);
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise((done) => server.once('listening', done));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const list = (await (await fetch(`${base}/api/runtimes`)).json()) as { runtimes: Array<{ id: string }> };
  assert.deepEqual(
    list.runtimes.map((runtime) => runtime.id),
    ['onnxruntime', 'sherpa-onnx', 'opencv'],
  );
  assert.equal((await fetch(`${base}/api/runtimes/nope`, { method: 'POST' })).status, 400);
  assert.equal((await fetch(`${base}/api/runtimes/onnxruntime`, { method: 'POST' })).status, 409, 'not pinned here');
  const started = await fetch(`${base}/api/runtimes/opencv`, { method: 'POST' });
  assert.equal(started.status, 202);
  assert.equal(((await started.json()) as { runtime: { phase: string } }).runtime.phase, 'downloading');
  await ensureRuntime('opencv');
  assert.equal(f.requests.length, 1);
});

test('installing a component downloads its engine first; an engine not published here fails it plainly', async (t) => {
  const appRoot = realpathSync.native(mkdtempSync(join(tmpdir(), 'pugport-runtime-install-')));
  t.after(() => rmSync(appRoot, removeTreeOptions));
  const engine = tarArchive([
    {
      path: 'node_modules/sherpa-onnx-node/package.json',
      bytes: Buffer.from(JSON.stringify({ name: 'sherpa-onnx-node', version: '1.13.8', main: 'index.js' })),
    },
    { path: 'node_modules/sherpa-onnx-node/index.js', bytes: Buffer.from('module.exports = {};') },
  ]);
  let fetched = 0;
  const restore = configureRuntimes({
    appRoot,
    target,
    bundled: () => undefined,
    fetch: (async () => {
      fetched++;
      return new Response(gzipSync(engine));
    }) as typeof fetch,
    pins: {
      'sherpa-onnx': {
        packages: { 'sherpa-onnx-node': '1.13.8' },
        targets: { 'darwin-arm64': { sha256: sha256(engine), bytes: engine.length, downloadBytes: 9_738_363 } },
      },
    },
    staleLockMs: 400,
    pollMs: 10,
    verifyCacheMs: 0,
  });
  t.after(restore);
  mkdirSync(join(appRoot, 'scripts'));
  writeFileSync(
    join(appRoot, 'scripts', 'setup-voice.mjs'),
    "import{mkdirSync,writeFileSync}from'node:fs';import{join}from'node:path';const p=join(process.env.PUGPORT_RUNTIME_DIR,'voice','sense-voice');mkdirSync(p,{recursive:true});writeFileSync(join(p,'model.int8.onnx'),'model');writeFileSync(join(p,'tokens.txt'),'tokens');",
  );
  const messages: string[] = [];
  assert.equal(
    await runToolInstaller(appRoot, 'voice', (progress) => messages.push(progress.message)),
    '组件已安装并验证。',
  );
  assert.equal(fetched, 1);
  assert.ok(
    messages.some((message) => /^正在下载 sherpa-onnx 运行库（.+ \/ .+）。$/.test(message)),
    messages.join('\n'),
  );
  assert.equal(runtimeState('sherpa-onnx').ready, true);
  // An engine that stopped loading (blocked, then unblocked by the person) gets another chance when they reinstall.
  configureRuntimes({
    load: () => {
      throw new Error('blocked');
    },
  });
  for (let use = 0; use < 3; use++) await loadRuntime('sherpa-onnx', { automatic: true }).catch(() => undefined);
  assert.equal(runtimeState('sherpa-onnx').phase, 'failed');
  configureRuntimes({ load: () => ({}) });
  assert.equal(await runToolInstaller(appRoot, 'voice'), '组件已安装并验证。');
  assert.equal(runtimeState('sherpa-onnx').ready, true);
  writeFileSync(join(appRoot, 'scripts', 'setup-memory-search.mjs'), "console.log('never runs');");
  await assert.rejects(
    runToolInstaller(appRoot, 'memory-search'),
    /ONNX Runtime 运行库没有为这台电脑的系统（darwin-arm64）发布。/,
  );
});

test('a downloaded copy that lost a file, or will not load, is downloaded again', async (t) => {
  const f = setup(t);
  await ensureRuntime('opencv');
  // An antivirus quarantined a file: the copy is incomplete, so it is not ready and the next use replaces it.
  rmSync(join(f.folder(), 'NOTICE.txt'));
  assert.equal(runtimeState('opencv').ready, false);
  await ensureRuntime('opencv');
  assert.equal(f.requests.length, 2);
  assert.ok(existsSync(join(f.folder(), 'NOTICE.txt')));
  // Every file there but the package will not load: its record goes, and the next use downloads it once more.
  let failures = 1;
  const restore = configureRuntimes({
    load: (_id, folder) => {
      if (failures-- > 0) throw new Error('dlopen failed');
      return { loadedFrom: folder };
    },
  });
  t.after(restore);
  assert.throws(() => requireRuntime('opencv'), RuntimeDamaged);
  assert.equal(runtimeState('opencv').ready, false, 'the record is gone');
  const loaded = await loadRuntime<{ loadedFrom: string }>('opencv');
  assert.match(loaded.loadedFrom, /opencv-js$/);
  assert.equal(f.requests.length, 3);
  // A copy that loads again earns a fresh repair for some later damage.
  failures = 1;
  assert.deepEqual(await loadRuntime<{ loadedFrom: string }>('opencv'), loaded);
  assert.equal(f.requests.length, 4);
});

test('a runtime that never loads is downloaded at most twice, then stays failed until a person retries', async (t) => {
  const f = setup(t);
  configureRuntimes({
    load: () => {
      throw Object.assign(new Error('blocked by group policy'), { code: 'ERR_DLOPEN_FAILED' });
    },
  });
  // An image search job, an indexing batch, a voice attempt, another job: AppLocker blocks the DLL every time.
  for (let use = 0; use < 4; use++) await loadRuntime('opencv', { automatic: true }).catch(() => undefined);
  assert.equal(f.requests.length, 2, 'the first download and its one repair');
  const state = runtimeState('opencv');
  assert.deepEqual(
    { ready: state.ready, phase: state.phase, available: state.available },
    { ready: false, phase: 'failed', available: true },
  );
  assert.match(
    state.error ?? '',
    /^OpenCV 运行库无法加载（ERR_DLOPEN_FAILED blocked by group policy）。重新下载一次后仍然如此，不会再自动下载；可在设置 › 组件里重试。$/,
  );
  await assert.rejects(ensureRuntime('opencv', { automatic: true }), RuntimeLoadFailed);
  await assert.rejects(loadRuntime('opencv'), RuntimeLoadFailed);
  assert.throws(() => requireRuntime('opencv'), RuntimeLoadFailed);
  assert.equal(f.requests.length, 2);
  assert.ok(existsSync(join(f.folder(), '.pugport-runtime.json')), 'the folder and its record stay');
  // A retry from Settings forgets the failure: the copy is tried again, with one more repair at most.
  await ensureRuntime('opencv', { fresh: true });
  assert.equal(runtimeState('opencv').ready, true);
  for (let use = 0; use < 3; use++) await loadRuntime('opencv', { automatic: true }).catch(() => undefined);
  assert.equal(f.requests.length, 3);
  assert.equal(runtimeState('opencv').phase, 'failed');
});

test('a complete folder’s file check is trusted briefly, while removing its record counts at once', async (t) => {
  const f = setup(t);
  configureRuntimes({ verifyCacheMs: 60_000 });
  await ensureRuntime('opencv');
  assert.equal(runtimeState('opencv').ready, true);
  rmSync(join(f.folder(), 'NOTICE.txt'));
  assert.equal(runtimeState('opencv').ready, true, 'not checked again within the moment');
  // A record rewritten for another archive is checked again at once.
  writeFileSync(join(f.folder(), '.pugport-runtime.json'), JSON.stringify({ sha256: '0'.repeat(64) }));
  assert.equal(runtimeState('opencv').ready, false);
  await ensureRuntime('opencv');
  assert.equal(runtimeState('opencv').ready, true);
  rmSync(join(f.folder(), '.pugport-runtime.json'));
  assert.equal(runtimeState('opencv').ready, false);
});

test('a holder that lost its lock to a newer download keeps that lock and reports success when it finished', async (t) => {
  const f = setup(t);
  let release!: () => void;
  const gate = new Promise<void>((done) => (release = done));
  configureRuntimes({
    fetch: (async () =>
      new Response(
        new ReadableStream<Uint8Array>({
          async start(controller) {
            await gate;
            controller.enqueue(new Uint8Array(gzipSync(Buffer.from('cut off'))));
            controller.close();
          },
        }),
      )) as typeof fetch,
  });
  const stalled = ensureRuntime('opencv');
  await new Promise((done) => setTimeout(done, 30));
  // Meanwhile another download took the lock over and finished the job.
  const lock = join(f.engines, '.lock');
  writeFileSync(lock, JSON.stringify({ pid: process.pid, thread: 99, token: 'theirs' }));
  for (const entry of tarEntries(f.tar)) {
    mkdirSync(join(f.folder(), ...entry.path.split('/').slice(0, -1)), { recursive: true });
    writeFileSync(join(f.folder(), ...entry.path.split('/')), entry.bytes);
  }
  writeFileSync(
    join(f.folder(), '.pugport-runtime.json'),
    JSON.stringify({
      sha256: sha256(f.tar),
      files: tarEntries(f.tar).map((entry) => [entry.path, entry.bytes.length]),
    }),
  );
  release();
  await stalled;
  assert.equal(runtimeState('opencv').ready, true);
  assert.ok(existsSync(lock), 'the other download’s lock stays');
});

test('a download that receives nothing for a while gives up; other errors are named', async (t) => {
  const f = setup(t);
  configureRuntimes({
    stallMs: 50,
    fetch: (async (_url: string, init?: RequestInit) =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            init?.signal?.addEventListener('abort', () => controller.error(init.signal!.reason));
          },
        }),
      )) as typeof fetch,
  });
  await assert.rejects(ensureRuntime('opencv'), /OpenCV 运行库（约 0\.0 MB）下载超时，请检查网络后重试。/);
  // A slow link that keeps sending finishes, however long the whole download takes.
  const body = gzipSync(f.tar);
  configureRuntimes({
    fetch: (async (_url: string, init?: RequestInit) =>
      new Response(
        new ReadableStream<Uint8Array>({
          async start(controller) {
            init?.signal?.addEventListener('abort', () => controller.error(init.signal!.reason));
            for (let at = 0; at < body.length; at += Math.ceil(body.length / 6)) {
              if (init?.signal?.aborted) return;
              await new Promise((done) => setTimeout(done, 30));
              controller.enqueue(new Uint8Array(body.subarray(at, at + Math.ceil(body.length / 6))));
            }
            controller.close();
          },
        }),
      )) as typeof fetch,
  });
  await ensureRuntime('opencv');
  assert.equal(runtimeState('opencv').ready, true);
  rmSync(f.folder(), { recursive: true });
  configureRuntimes({
    fetch: (async () => {
      throw new Error('certificate has expired');
    }) as typeof fetch,
  });
  await assert.rejects(ensureRuntime('opencv'), /下载失败：certificate has expired$/);
  assert.deepEqual(f.leftovers(), []);
});

test('the final rename waits out a briefly busy folder (Windows antivirus) and gives up after that', async (t) => {
  const f = setup(t);
  let busy = 2;
  configureRuntimes({
    rename: (from, to) => {
      if (busy-- > 0) throw Object.assign(new Error('busy'), { code: 'EPERM' });
      renameSync(from, to);
    },
  });
  await ensureRuntime('opencv');
  assert.equal(runtimeState('opencv').ready, true);
  rmSync(f.folder(), { recursive: true });
  configureRuntimes({
    renameAttempts: 1,
    rename: () => {
      throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    },
  });
  await assert.rejects(ensureRuntime('opencv'), /下载失败：EBUSY busy/);
  assert.equal(existsSync(f.folder()), false);
});

test('uninstalling the last component that needs a runtime removes it; the app’s own copy stays', async (t) => {
  const f = setup(t);
  await ensureRuntime('opencv');
  await removeRuntime('opencv');
  assert.equal(existsSync(f.engines), false);
  const bundled = join(f.appRoot, 'node_modules', '@techstark', 'opencv-js');
  mkdirSync(bundled, { recursive: true });
  configureRuntimes({ bundled: () => bundled });
  await removeRuntime('opencv');
  assert.ok(existsSync(bundled));
});
