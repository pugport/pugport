// Real MXC smokes. The app refuses native sandbox processes under the test runner, so sandbox-smoke.test.ts runs this
// file as its own Node process (outside the runner) only when PUGPORT_MXC_SMOKE=1. The last line it prints is either
// `SMOKE_PASS` or `SMOKE_SKIP <reason>`; any failed assertion exits non-zero.
import assert from 'node:assert/strict';
import { existsSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { mxcRuntime, supportedNode } from '../../src/server/sandbox/mxc-runtime.ts';
import { captureTarget } from '../../src/server/adapters/process.ts';
import { buildSandboxRequest, type SandboxPolicyInput } from '../../src/server/sandbox/policy-builder.ts';
import { createRunTemp } from '../../src/server/sandbox/run-temp.ts';
import { readLearningReport } from '../../src/server/sandbox/learning-report.ts';
import { reviewedSdkVersion } from '../../src/server/sandbox/helper-sdk.ts';
import { underTest } from '../../src/server/platform/under-test.ts';
import {
  captureDenialsStreamingSupported,
  captureDenialsStreamingUnavailableReason,
} from '../../src/shared/sandbox-capabilities.ts';

export const smokeScenarios = ['plain', 'capture', 'report-folders'] as const;
type Scenario = (typeof smokeScenarios)[number];

const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
const cmd = join(systemRoot, 'System32', 'cmd.exe');

async function skipReason(capture: boolean): Promise<string | undefined> {
  // The installed-version pin test forces review before changing this pre-probe safety gate.
  if (capture && !captureDenialsStreamingSupported(reviewedSdkVersion))
    return captureDenialsStreamingUnavailableReason(reviewedSdkVersion);
  if (process.platform !== 'win32') return 'Requires Windows process containers';
  if (!supportedNode(process.versions.node)) return `Node ${process.versions.node}; requires 24.21+ <25 or 26.8+`;
  const status = await mxcRuntime.probe();
  if (capture && !captureDenialsStreamingSupported(status.sdkVersion))
    return captureDenialsStreamingUnavailableReason(status.sdkVersion);
  if (!status.available || status.tier !== 'base-container') return status.message;
  return undefined;
}

async function sandboxed(
  temporary: Awaited<ReturnType<typeof createRunTemp>>,
  policy: Pick<SandboxPolicyInput, 'taskKind' | 'projectPath'>,
  script: string,
  capture: boolean,
) {
  const file = join(temporary.directory, 'smoke.cmd');
  writeFileSync(file, script);
  const sandbox = buildSandboxRequest(
    {
      provider: 'pi',
      ...policy,
      runTemp: temporary.directory,
      reportDirectory: temporary.reportDirectory,
      reportRoot: temporary.reportRoot,
    },
    {
      home: join(temporary.directory, 'synthetic-home'),
      dataDir: join(temporary.directory, 'synthetic-data'),
      secrets: join(temporary.directory, 'synthetic-secrets'),
      environment: { SystemRoot: process.env.SystemRoot, PATH: process.env.PATH, LOCALAPPDATA: temporary.directory },
      readExecutePaths: [systemRoot],
      protectedDataPaths: [],
      realpath: (p) => p,
    },
  );
  if (!capture && sandbox.containment?.type === 'processcontainer') {
    const { captureDenials: _capture, ...config } = sandbox.containment.config ?? {};
    sandbox.containment = { ...sandbox.containment, config };
  }
  const sandboxFailures: string[] = [];
  let sandboxSucceeded = false;
  const result = await captureTarget(
    { id: 'mxc-smoke', provider: 'pi', label: 'Pi', command: cmd, environment: 'native', enabled: true },
    ['/d', '/c', file],
    {
      sandbox,
      env: sandbox.environment,
      timeoutMs: 60000,
      onSandboxFailure: (reason) => sandboxFailures.push(reason),
      onSandboxSuccess: () => {
        sandboxSucceeded = true;
      },
    },
  );
  assert.deepEqual(sandboxFailures, [], 'Native fallback cannot count as a successful MXC smoke');
  assert.equal(sandboxSucceeded, true, 'The MXC helper must complete successfully');
  return result;
}

async function echoSmoke(capture: boolean) {
  const temporary = await createRunTemp('pi');
  try {
    const result = await sandboxed(
      temporary,
      { taskKind: 'tool-less', projectPath: temporary.directory },
      '@echo off\r\necho MXC_OK\r\n',
      capture,
    );
    assert.equal(result.exitCode, 0);
    assert.match(result.stdout, /MXC_OK/);
  } finally {
    await temporary.dispose();
  }
}

const plantedName = `denials.1_${'0'.repeat(32)}.json`;
const nativeReport = /^denials(?:\.\d+_[0-9a-f]{32})?\.json$/;
const nativeName = /^denials(?:\.\d+_[0-9a-f]{32})?(?:\.verbose)?\.json$/;

/** A batch file that tries each way into each report folder and prints REACHED for any that works. The CONTROL lines
 * prove the same commands work on the sandbox's own writable folder, so a refusal is not a broken probe. */
function probeScript(runTemp: string, targets: Record<string, string>) {
  const planted = join(runTemp, 'planted.json');
  const lines = [
    '@echo off',
    `type "${planted}" > "${join(runTemp, 'control.json')}" && echo CONTROL_WRITE`,
    // `\*` lists the contents; without it, dir falls back to matching the folder's own name in its parent.
    `dir /a "${runTemp}\\*" >nul 2>&1 && echo CONTROL_LIST`,
    // MXC 1.1.0 refuses junction creation inside the container even in the run's own folder; when that changes, the
    // write-junction probes below start to mean something and must still print no REACHED.
    `mklink /J "${join(runTemp, 'control-link')}" "${runTemp}" >nul 2>&1 && echo CONTROL_JUNCTION || echo JUNCTION_UNAVAILABLE`,
  ];
  for (const [tag, folder] of Object.entries(targets)) {
    const forms: Record<string, string> = {
      plain: `${folder}\\${plantedName}`,
      upper: `${folder.toUpperCase()}\\${plantedName}`,
      extended: `\\\\?\\${folder}\\${plantedName}`,
      slashes: `${folder}\\${plantedName}`.replace(/\\/g, '/'),
    };
    for (const [form, target] of Object.entries(forms))
      lines.push(`type "${planted}" > "${target}" 2>nul && echo REACHED ${tag} write-${form}`);
    const link = join(runTemp, `via-${tag}`);
    lines.push(
      `for %%I in ("${folder}") do type "${planted}" > "%%~sI\\${plantedName}" 2>nul && echo REACHED ${tag} write-short`,
      `dir /a "${folder}\\*" >nul 2>&1 && echo REACHED ${tag} list`,
      `ren "${folder}" "renamed-${tag}" >nul 2>&1 && echo REACHED ${tag} rename`,
      `mklink /J "${link}" "${folder}" >nul 2>&1`,
      `type "${planted}" > "${link}\\${plantedName}" 2>nul && echo REACHED ${tag} write-junction`,
    );
  }
  lines.push('echo PROBE_DONE', 'exit /b 0');
  return lines.join('\r\n') + '\r\n';
}

/** Issue #116: in learning mode only denied paths are enforced, so neither a run's own report folder nor a concurrent
 * run's may be reachable in any spelling, even when a granted project contains the shared report root. */
async function reportFolderSmoke() {
  // Another learning run that is still going: its report folder shares the report root.
  const other = await createRunTemp('pi');
  try {
    const temp = dirname(other.reportRoot);
    for (const policy of [
      { taskKind: 'tool-less', projectPath: '' },
      // A write task whose project is all of %TEMP%, so the report root sits inside a read-write grant.
      { taskKind: 'write', projectPath: temp },
    ] as const) {
      const temporary = await createRunTemp('pi');
      const label = policy.taskKind;
      try {
        const runTemp = temporary.directory;
        writeFileSync(
          join(runTemp, 'planted.json'),
          JSON.stringify({
            denials: [{ resource: 'C:\\pugport-planted\\row', resourceType: 'File', accessType: 'write' }],
          }),
        );
        const result = await sandboxed(
          temporary,
          { taskKind: policy.taskKind, projectPath: policy.projectPath || runTemp },
          probeScript(runTemp, {
            own: temporary.reportDirectory,
            concurrent: other.reportDirectory,
            root: temporary.reportRoot,
          }),
          true,
        );
        const stdout = result.stdout;
        console.log(`[${label}] ${stdout.trim().replace(/\r?\n/g, ' | ')}`);
        assert.match(stdout, /PROBE_DONE/, label);
        for (const control of ['CONTROL_WRITE', 'CONTROL_LIST'])
          assert.match(stdout, new RegExp(control), `${label}: ${control} proves the probe itself works`);
        assert.match(stdout, /CONTROL_JUNCTION|JUNCTION_UNAVAILABLE/, label);
        assert.doesNotMatch(stdout, /REACHED/, label);
        // Only the native runtime's own reports are in this run's report folder, and nothing in the others.
        const files = readdirSync(temporary.reportDirectory);
        console.log(`[${label}] report folder: ${files.join(', ')}`);
        assert.ok(
          files.some((name) => nativeReport.test(name)),
          `${label}: native report`,
        );
        assert.ok(!files.includes(plantedName), label);
        for (const name of files) assert.match(name, nativeName, label);
        assert.deepEqual(readdirSync(other.reportDirectory), [], `${label}: concurrent run report folder`);
        assert.equal(existsSync(join(temporary.reportRoot, plantedName)), false, `${label}: report root`);
        const report = await readLearningReport(temporary.reportDirectory, 'pi');
        assert.ok(
          report.entries.every((entry) => !entry.resource.includes('pugport-planted')),
          `${label}: planted rows read`,
        );
      } finally {
        await temporary.dispose();
      }
      assert.equal(existsSync(temporary.reportDirectory), false, label);
      assert.equal(existsSync(temporary.directory), false, label);
    }
  } finally {
    await other.dispose();
  }
}

export async function runSmoke(scenario: Scenario): Promise<string | undefined> {
  if (underTest()) throw new Error('Run real MXC smokes outside the test runner');
  const skip = await skipReason(scenario !== 'plain');
  if (skip) return skip;
  if (scenario === 'report-folders') await reportFolderSmoke();
  else await echoSmoke(scenario === 'capture');
  return undefined;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const scenario = process.argv[2] as Scenario;
  if (!smokeScenarios.includes(scenario)) throw new Error(`Usage: mxc-smoke.ts <${smokeScenarios.join('|')}>`);
  const skip = await runSmoke(scenario);
  console.log(skip ? `SMOKE_SKIP ${skip}` : 'SMOKE_PASS');
  // The MXC helper and pipes can keep the event loop alive briefly.
  process.exit(0);
}
