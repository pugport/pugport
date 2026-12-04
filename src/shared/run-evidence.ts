import type { RunRecord, RuntimeTarget } from './types.ts';

/** The host runs the check only inside this sandbox; a receipt without one ran unsandboxed. */
export type VerificationSandbox = {
  kind: 'macos-seatbelt';
  /** Loopback is always allowed; other hosts only when the task may use the network. */
  network: 'loopback' | 'all';
  /** Writable only in a disposable managed child checkout; the live checkout stays read-only. */
  checkout: 'writable' | 'read-only';
};

export type VerificationEvidenceReceipt = {
  id: string;
  source: 'host-verification';
  checkedAt: string;
  snapshot?: string;
  revision?: string;
  reused: boolean;
  stable: boolean;
  snapshotDurationMs?: number;
  scope: {
    projectPath: string;
    environment: RuntimeTarget['environment'];
    permissionMode: 'read-only' | 'workspace-write';
    command: string;
    sandbox?: VerificationSandbox;
  };
  /** A live-checkout path the sandbox refused to write; the check failed because of the sandbox, not a test. */
  refusedWrite?: string;
};

/** Execution, executor claims, and a bounded host check are separate evidence. */
export function projectRunEvidence(run: Pick<RunRecord, 'status' | 'taskOutcome' | 'verification'>) {
  const verification = run.verification;
  const receipt = verification?.receipt;
  const reported: 'reported' | 'unverified' | 'failed' = ['completed', 'dropped'].includes(
    run.taskOutcome?.status ?? '',
  )
    ? 'reported'
    : ['partial', 'blocked', 'failed'].includes(run.taskOutcome?.status ?? '')
      ? 'failed'
      : 'unverified';
  const check: 'verified' | 'unverified' | 'failed' | 'skipped' | 'cancelled' =
    verification?.status === 'passed'
      ? receipt?.source === 'host-verification' &&
        receipt.scope.command === verification.command &&
        receipt.stable &&
        !!receipt.snapshot
        ? 'verified'
        : 'unverified'
      : (verification?.status ?? 'unverified');
  return { execution: run.status, reported, verification: check, receipt };
}
