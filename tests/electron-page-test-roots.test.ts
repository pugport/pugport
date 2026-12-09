import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { build } from 'esbuild';
import electron from 'electron';
import { electronArgs } from './helpers/electron-app.cjs';

// Real Electron, beside tests/electron-frame-guard.test.ts: a local model card's page test loads files only from the
// folders it is given, its frames, pictures and redirects included (tests/helpers/page-test-roots-app.ts).
test('Electron: a local card’s page test never loads a file outside its folders', { timeout: 120000 }, async (t) => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'pugport-page-test-roots-')));
  t.after(async () => {
    assert.equal(dirname(directory).toLowerCase(), (await realpath(tmpdir())).toLowerCase());
    assert.ok(basename(directory).startsWith('pugport-page-test-roots-'));
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  await build({
    entryPoints: [resolve('tests/helpers/page-test-roots-app.ts')],
    outfile: join(directory, 'app.cjs'),
    bundle: true,
    platform: 'node',
    format: 'cjs',
    external: ['electron'],
  });
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const result = await promisify(execFile)(String(electron), electronArgs(join(directory, 'app.cjs'), directory), {
    env,
    timeout: 110000,
    windowsHide: true,
    maxBuffer: 4 * 1024 * 1024,
  }).catch((error) => {
    t.diagnostic(`FAIL PageTestRoots parent: code=${error.code} signal=${error.signal ?? 'none'}`);
    if (error.stdout) t.diagnostic(error.stdout);
    if (error.stderr) t.diagnostic(error.stderr);
    throw error;
  });
  t.diagnostic(result.stdout);
  assert.match(result.stdout, /PAGE_TEST_ROOTS_ACCEPTED/);
  assert.doesNotMatch(result.stdout.split('GUARDED')[1] ?? '', /SYNTHETIC-OUTSIDE-SECRET/);
});
