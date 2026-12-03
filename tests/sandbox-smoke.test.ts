import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { reviewedSdkVersion } from '../src/server/sandbox/helper-sdk.ts';
import {
  captureDenialsStreamingSupported,
  captureDenialsStreamingUnavailableReason,
} from '../src/shared/sandbox-capabilities.ts';
import type { smokeScenarios } from './helpers/mxc-smoke.ts';

const script = join(dirname(fileURLToPath(import.meta.url)), 'helpers', 'mxc-smoke.ts');

/** The app refuses native sandbox processes under the test runner, so each opted-in smoke runs in its own Node
 * process outside it (helpers/mxc-smoke.ts) and reports SMOKE_PASS or SMOKE_SKIP. */
async function realSmoke(scenario: (typeof smokeScenarios)[number]) {
  const env = { ...process.env };
  for (const key of Object.keys(env))
    if (/^(?:NODE_TEST_CONTEXT|PUGPORT_UNDER_TEST|PUGPORT_TEST_DIRECTORY)$/i.test(key)) delete env[key];
  const child = spawn(process.execPath, ['--import', 'tsx', script, scenario], {
    cwd: dirname(dirname(script)),
    env,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let output = '';
  child.stdout.on('data', (chunk) => (output += chunk));
  child.stderr.on('data', (chunk) => (output += chunk));
  const code = await new Promise<number | null>((resolve) => child.once('close', resolve));
  assert.equal(code, 0, output);
  const last = output.trim().split(/\r?\n/).pop() ?? '';
  if (last.startsWith('SMOKE_SKIP ')) return last.slice('SMOKE_SKIP '.length);
  assert.equal(last, 'SMOKE_PASS', output);
  return undefined;
}

test('real MXC plain streaming smoke: full policy without capture echoes MXC_OK', { timeout: 120000 }, async (t) => {
  if (process.env.PUGPORT_MXC_SMOKE !== '1') return t.skip('Opt in with PUGPORT_MXC_SMOKE=1');
  const skip = await realSmoke('plain');
  if (skip) t.skip(skip);
});

test(
  'real MXC capture streaming smoke: unsupported SDK skips before probe or spawn',
  { timeout: 120000 },
  async (t) => {
    if (process.env.PUGPORT_MXC_SMOKE !== '1') return t.skip('Opt in with PUGPORT_MXC_SMOKE=1');
    // The installed-version pin test forces review before changing this pre-probe safety gate.
    if (!captureDenialsStreamingSupported(reviewedSdkVersion))
      return t.skip(captureDenialsStreamingUnavailableReason(reviewedSdkVersion));
    const skip = await realSmoke('capture');
    if (skip) t.skip(skip);
  },
);

test(
  'real MXC learning report folders: no sandboxed run can plant, list or reach its own or a concurrent run report folder (#116)',
  { timeout: 300000 },
  async (t) => {
    if (process.env.PUGPORT_MXC_SMOKE !== '1') return t.skip('Opt in with PUGPORT_MXC_SMOKE=1');
    if (!captureDenialsStreamingSupported(reviewedSdkVersion))
      return t.skip(captureDenialsStreamingUnavailableReason(reviewedSdkVersion));
    const skip = await realSmoke('report-folders');
    if (skip) t.skip(skip);
  },
);
