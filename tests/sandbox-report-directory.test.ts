import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createRunTemp, reportRootName } from '../src/server/sandbox/run-temp.ts';
import { prepareSandboxExecution } from '../src/server/sandbox/execution.ts';
import { containsPath } from '../src/server/sandbox/policy-builder.ts';
import { mxcRuntime } from '../src/server/sandbox/mxc-runtime.ts';
import type { RunInput, RuntimeTarget, Settings } from '../src/shared/types.ts';

// Issue #116: the denial report lives in a host-only folder under a shared report root that every run denies.

test('a run gets a writable folder and a separate report folder; dispose removes both', async () => {
  const temporary = await createRunTemp('pi');
  const parent = realpathSync.native(tmpdir());
  assert.equal(dirname(temporary.directory), parent);
  assert.equal(temporary.reportRoot, join(parent, reportRootName));
  assert.equal(dirname(temporary.reportDirectory), temporary.reportRoot);
  assert.ok(basename(temporary.directory).startsWith('pugport-pi-'));
  assert.ok(basename(temporary.reportDirectory).startsWith('pi-'));
  assert.equal(containsPath(temporary.directory, temporary.reportRoot), false);
  assert.equal(containsPath(temporary.reportRoot, temporary.directory), false);
  assert.equal(containsPath(temporary.directory, temporary.reportDirectory), false);
  assert.equal(containsPath(temporary.reportDirectory, temporary.directory), false);
  writeFileSync(join(temporary.directory, 'left.txt'), 'synthetic');
  writeFileSync(join(temporary.reportDirectory, 'denials.json'), '{}');
  await temporary.dispose();
  assert.equal(existsSync(temporary.directory), false);
  assert.equal(existsSync(temporary.reportDirectory), false);
});

test('a report folder replaced by a link is refused, its target kept, and the run folder still removed', async (t) => {
  const outside = mkdtempSync(join(tmpdir(), 'sandbox-report-target-'));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  writeFileSync(join(outside, 'keep.txt'), 'synthetic');
  const temporary = await createRunTemp('pi');
  rmSync(temporary.reportDirectory, { recursive: true });
  symlinkSync(outside, temporary.reportDirectory, 'junction');
  // Remove only the link itself, never through it.
  t.after(() => {
    if (!lstatSync(temporary.reportDirectory, { throwIfNoEntry: false })?.isSymbolicLink()) return;
    if (process.platform === 'win32') rmdirSync(temporary.reportDirectory);
    else unlinkSync(temporary.reportDirectory);
  });
  await assert.rejects(temporary.dispose(), /unsafe-sandbox-temp/);
  assert.equal(readFileSync(join(outside, 'keep.txt'), 'utf8'), 'synthetic');
  assert.equal(existsSync(temporary.directory), false);
});

test('prepared learning runs never grant the report folder, even when the project contains it', async (t) => {
  // The policy is built in Windows paths and applied only by the Windows MXC runtime.
  if (process.platform !== 'win32') return t.skip('the MXC sandbox policy is applied only on Windows');
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'sandbox-report-policy-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  mkdirSync(dataDir);
  t.mock.method(mxcRuntime, 'probe', async () => ({
    available: true,
    reason: 'ready',
    message: 'fixture',
    sdkVersion: '1.1.0',
  }));
  const target: RuntimeTarget = {
    id: 'synthetic-pi',
    provider: 'pi',
    label: 'Fixture',
    command: 'unused',
    environment: 'native',
    enabled: true,
  };
  const settings = { sandbox: { pi: 'learn' } } as Settings;
  const temp = realpathSync.native(tmpdir());
  for (const projectPath of [root, temp, temp.toUpperCase() + '\\'])
    for (const permissionMode of ['read-only', 'workspace-write'] as const) {
      const input: RunInput = { prompt: 'synthetic', projectPath, kind: 'general', permissionMode };
      const execution = await prepareSandboxExecution(target, input, settings, root, dataDir);
      assert.ok(execution);
      const { runTemp, reportDirectory, filesystem, containment } = execution.request;
      const label = `${projectPath} ${permissionMode}`;
      try {
        assert.ok(existsSync(reportDirectory), label);
        assert.notEqual(reportDirectory.toLowerCase(), runTemp.toLowerCase(), label);
        assert.equal(containsPath(runTemp, reportDirectory) || containsPath(reportDirectory, runTemp), false, label);
        assert.ok(filesystem?.readwritePaths?.includes(runTemp), label);
        for (const granted of [...(filesystem?.readwritePaths ?? []), ...(filesystem?.readonlyPaths ?? [])])
          assert.equal(containsPath(reportDirectory, granted), false, `${label}: ${granted}`);
        assert.ok(filesystem?.deniedPaths?.includes(reportDirectory), label);
        assert.ok(filesystem?.deniedPaths?.includes(dirname(reportDirectory)), `${label}: the whole report root`);
        assert.ok(containment?.type === 'processcontainer', label);
        assert.equal(
          dirname(containment.config?.captureDenials?.outputPath ?? ''),
          reportDirectory,
          `${label}: the native runtime writes the report into the host-only folder`,
        );
      } finally {
        await execution.dispose();
      }
      assert.equal(existsSync(runTemp), false, label);
      assert.equal(existsSync(reportDirectory), false, label);
    }
});

test('a report root replaced by a link is never used', async (t) => {
  // A private temp folder for this process only, so the shared root other runs use is never touched.
  const privateTemp = realpathSync.native(mkdtempSync(join(tmpdir(), 'sandbox-report-root-')));
  const saved = Object.fromEntries(['TEMP', 'TMP', 'TMPDIR'].map((key) => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of Object.entries(saved))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    rmSync(privateTemp, { recursive: true, force: true });
  });
  for (const key of Object.keys(saved)) process.env[key] = privateTemp;
  assert.equal(realpathSync.native(tmpdir()), privateTemp);
  const outside = join(privateTemp, 'agent-controlled');
  mkdirSync(outside);
  const root = join(privateTemp, reportRootName);
  symlinkSync(outside, root, 'junction');
  t.after(() => {
    if (!lstatSync(root, { throwIfNoEntry: false })?.isSymbolicLink()) return;
    if (process.platform === 'win32') rmdirSync(root);
    else unlinkSync(root);
  });
  await assert.rejects(createRunTemp('pi'), /unsafe-sandbox-report-root/);
  assert.deepEqual(readdirSync(outside), []);
  // No run folder is left behind either.
  assert.deepEqual(
    readdirSync(privateTemp).filter((name) => name.startsWith('pugport-pi-')),
    [],
  );
});

test('two concurrent prepared runs each deny the other run report folder', async (t) => {
  if (process.platform !== 'win32') return t.skip('the MXC sandbox policy is applied only on Windows');
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'sandbox-report-concurrent-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dataDir = join(root, 'data');
  mkdirSync(dataDir);
  t.mock.method(mxcRuntime, 'probe', async () => ({
    available: true,
    reason: 'ready',
    message: 'fixture',
    sdkVersion: '1.1.0',
  }));
  const settings = { sandbox: { pi: 'learn', claude: 'learn' } } as Settings;
  const temp = realpathSync.native(tmpdir());
  const prepare = (provider: 'pi' | 'claude') =>
    prepareSandboxExecution(
      {
        id: `synthetic-${provider}`,
        provider,
        label: 'Fixture',
        command: 'unused',
        environment: 'native',
        enabled: true,
      },
      { prompt: 'synthetic', projectPath: temp, kind: 'general', permissionMode: 'workspace-write' },
      settings,
      root,
      dataDir,
    );
  const [a, b] = await Promise.all([prepare('pi'), prepare('claude')]);
  assert.ok(a && b);
  try {
    for (const [self, other] of [
      [a, b],
      [b, a],
    ] as const) {
      const { filesystem } = self.request;
      assert.ok(
        filesystem?.deniedPaths?.some((denied) => containsPath(denied, other.request.reportDirectory)),
        `${self.request.provider} denies ${other.request.reportDirectory}`,
      );
      for (const granted of [...(filesystem?.readwritePaths ?? []), ...(filesystem?.readonlyPaths ?? [])])
        assert.equal(containsPath(other.request.reportDirectory, granted), false, granted);
    }
  } finally {
    await a.dispose();
    await b.dispose();
  }
});
