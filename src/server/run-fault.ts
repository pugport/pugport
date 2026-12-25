import type { RunRecord } from '../shared/types.ts';

/** Whether a run that did not do its task did it badly or was kept from it, from its record alone; only `work` calls for a better model. */
export function runFault(
  run: Pick<RunRecord, 'status' | 'errorCode' | 'taskOutcome' | 'verification'>,
): 'work' | 'other' | undefined {
  if (run.status === 'cancelled' || run.status === 'interrupted') return 'other';
  if (run.status !== 'failed') return;
  // A code names what stopped it: the account, the network, this computer, a provider's policy or the user.
  if (run.errorCode) return 'other';
  // Without one the executor ran to its end. Refused tools or a check the sandbox stopped are still not its work.
  if (run.taskOutcome?.source === 'native-permission' || run.verification?.receipt?.refusedWrite) return 'other';
  if (run.verification?.status === 'failed') return 'work';
  // Unverified: PugPort could not confirm the files. Blocked: the executor waits for the user's answer.
  const outcome = run.taskOutcome?.status;
  return outcome === 'unverified' || outcome === 'blocked' ? 'other' : 'work';
}
