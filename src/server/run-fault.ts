import { providerRefusedCode } from './content-refusal.ts';
import { authenticationRecoveryCodes } from './recovery-policy.ts';
import type { RunRecord } from '../shared/types.ts';

const accountCodes = new Set([
  ...authenticationRecoveryCodes,
  'quota-or-rate-limit',
  'runtime-model-unavailable',
  'api-budget-exhausted',
  'api-budget-expired',
  'api-budget-usage-unknown',
]);

/** Whose fault it is that a run did not do its task, from its record alone; only `work` calls for a better model. */
export function runFault(
  run: Pick<RunRecord, 'status' | 'errorCode' | 'taskOutcome' | 'verification'>,
): 'work' | 'account' | 'host' | 'policy' | 'user' | 'none' {
  if (run.status === 'cancelled' || run.errorCode === 'operation-cancelled') return 'user';
  if (run.status === 'interrupted') return 'host';
  if (run.status !== 'failed') return 'none';
  if (run.errorCode === providerRefusedCode) return 'policy';
  if (run.errorCode) return accountCodes.has(run.errorCode) ? 'account' : 'host';
  // Without a code the executor ran to its end. Refused tools or a check the sandbox stopped are still not its work.
  if (run.taskOutcome?.source === 'native-permission' || run.verification?.receipt?.refusedWrite) return 'host';
  if (run.verification?.status === 'failed') return 'work';
  // Unverified: PugPort could not confirm the files. Blocked: the executor waits for the user's answer.
  if (run.taskOutcome?.status === 'unverified') return 'host';
  return run.taskOutcome?.status === 'blocked' ? 'user' : 'work';
}
