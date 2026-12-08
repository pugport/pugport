import assert from 'node:assert/strict';
import test from 'node:test';
import {
  captureDenialsStreamingSupported,
  captureDenialsStreamingUnavailableReason,
} from '../src/shared/sandbox-capabilities.ts';
import {
  installedMxcSdkVersion,
  prepareMxcRequest,
  reviewedSdkVersion,
  spawnMxcProcess,
} from '../src/server/sandbox/helper-sdk.ts';
import { buildSandboxRequest } from '../src/server/sandbox/policy-builder.ts';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const crashReason = '学习模式暂不可用：当前 MXC SDK（1.0.0）在记录拒绝时会崩溃，SDK 修复后自动恢复';

test('streaming capture is gated for the crashing SDK and unconfirmed versions', () => {
  for (const version of [undefined, '', 'unknown', '0.9.9', '1.0.0', '1.0', '1.0.1-beta.1', 'v1.0.1'])
    assert.equal(captureDenialsStreamingSupported(version), false, String(version));
  assert.equal(captureDenialsStreamingUnavailableReason('1.0.0'), crashReason);
  assert.match(captureDenialsStreamingUnavailableReason(undefined), /尚未确认/);
});

test('fixed stable SDK versions automatically restore streaming capture support', () => {
  for (const version of ['1.0.1', '1.0.2', '1.1.0', '2.0.0'])
    assert.equal(captureDenialsStreamingSupported(version), true, version);
});

test('installed SDK matches the reviewed private mapper version; upgrades require review', async () => {
  const first = installedMxcSdkVersion();
  assert.equal(installedMxcSdkVersion(), first, 'Package metadata is cached once per helper module');
  assert.equal(await first, reviewedSdkVersion);
  assert.equal(reviewedSdkVersion, '1.2.0');
});

test('reviewed private SDK modules still exist', async () => {
  // helper-sdk imports these private files by path; a moved file or renamed export must fail here, not at spawn.
  const entry = import.meta.resolve('@microsoft/mxc-sdk/v1');
  const mapper = await import(new URL('./container.js', entry).href);
  const streaming = await import(new URL('../bindings/streaming.js', entry).href);
  assert.equal(typeof mapper.prepareContainerRequest, 'function');
  assert.equal(typeof streaming.spawnBindingSandboxProcess, 'function');
});

test('every prepared request forbids DACL mutation', async (t) => {
  // buildSandboxRequest canonicalises with Windows path rules, which the host-path checks cannot stat elsewhere.
  if (process.platform !== 'win32') return t.skip('Requires Windows sandbox paths');
  const directory = await mkdtemp(join(tmpdir(), 'sandbox-sdk-review-'));
  const reportRoot = await mkdtemp(join(tmpdir(), 'sandbox-sdk-report-'));
  const reportDirectory = await mkdtemp(join(reportRoot, 'pi-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  t.after(() => rm(reportRoot, { recursive: true, force: true }));
  for (const taskKind of ['tool-less', 'read-only', 'write'] as const) {
    const sandbox = buildSandboxRequest(
      { provider: 'pi', taskKind, projectPath: directory, runTemp: directory, reportDirectory, reportRoot },
      {
        home: join(directory, 'synthetic-home'),
        dataDir: join(directory, 'synthetic-data'),
        secrets: join(directory, 'synthetic-secrets'),
        environment: { SystemRoot: 'C:\\Windows', PATH: 'C:\\Windows\\System32' },
        readExecutePaths: [directory],
        protectedDataPaths: [],
        realpath: (p) => p,
      },
    );
    const { provider: _provider, runTemp: _temp, reportDirectory: _report, fallback: _fallback, ...request } = sandbox;
    assert.equal(request.containment?.type, 'processcontainer');
    if (request.containment?.type !== 'processcontainer') continue;
    for (const capture of [true, false]) {
      const config = { ...request.containment.config };
      if (!capture) delete config.captureDenials;
      const wire = await prepareMxcRequest({
        ...request,
        command: 'synthetic-never-executed',
        containment: { type: 'processcontainer', config },
      });
      const label = `${taskKind} capture=${capture}`;
      // The 1.0.0 wire contract honours fallback; the 1.1.0-alpha contract ignores it. A switch needs review.
      assert.equal(wire.version, '1.0.0', label);
      assert.deepEqual(wire.fallback, { allowDaclMutation: false }, label);
      // What reaches the native library is the JSON text of this object.
      assert.deepEqual(JSON.parse(JSON.stringify(wire)).fallback, { allowDaclMutation: false }, label);
      assert.equal(wire.processContainer?.captureDenials !== undefined, capture, label);
    }
  }
});

test('known-bad capture is rejected before metadata validation, SDK imports or native spawn', async (t) => {
  if ((await installedMxcSdkVersion()) !== '1.0.0') return t.skip('Known-bad SDK guard applies to 1.0.0');
  // An invalid required path also prevents native entry if the capability guard regresses.
  await assert.rejects(
    spawnMxcProcess({
      command: 'synthetic-never-executed',
      workingDirectory: '',
      containment: { type: 'processcontainer', config: { captureDenials: { mode: 'allow' } } },
    }),
    (error: unknown) => {
      assert.equal((error as NodeJS.ErrnoException).code, 'sandbox-learning-unavailable');
      assert.equal((error as Error).message, crashReason);
      return true;
    },
  );
});
