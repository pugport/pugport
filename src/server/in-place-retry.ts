import { redactError } from './adapters/process.ts';
import { providerRefused } from './content-refusal.ts';
import { retryAfterSeconds } from './free-sources.ts';

export type InPlaceRetryPolicy = { retries: number; baseDelayMs: number; maxDelayMs: number };
export const inPlaceRetryPolicy: InPlaceRetryPolicy = { retries: 2, baseDelayMs: 1000, maxDelayMs: 10_000 };

export type TransientFailure = {
  reason: 'network' | 'server-error' | 'rate-limit';
  errorCode: string;
  retryAfterMs?: number;
};
export const inPlaceRetryReasons: Record<TransientFailure['reason'], string> = {
  network: '网络中断',
  'server-error': '服务端错误',
  'rate-limit': '限流',
};

const candidates = new Set([
  'runtime-network-error',
  'runtime-timeout',
  'runtime-request-failed',
  'runtime-process-closed',
]);
const network =
  /\b(?:ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|ENETUNREACH|EHOSTUNREACH|UND_ERR_[A-Z_]+)\b|socket hang up|fetch failed|network error|connection (?:error|reset|refused|closed|lost)|stream disconnected|error sending request|timed out/i;
const serverError =
  /\b(?:status|code|http|error)\D{0,3}(?:500|502|503|504|529)\b|\b(?:500|502|503|504|529)\s+(?:internal|bad gateway|service unavailable|gateway time-?out|overloaded)|internal server error|bad gateway|service (?:temporarily )?unavailable|gateway time-?out|\boverloaded/i;
const allowanceSpent = /usage.?limit|quota|insufficient|billing|credits?\b|balance|exhausted|\bresets?\b/i;

/**
 * Only the provider's own words or a socket error count as evidence: a bare code is PugPort's guess from a keyword.
 * A spent allowance also reads as a rate limit but resets in hours, so it stays with quota relay.
 */
export function transientFailure(
  error: unknown,
  policy: InPlaceRetryPolicy = inPlaceRetryPolicy,
): TransientFailure | undefined {
  const errorCode = redactError(error);
  const message = error instanceof Error ? error.message : String(error);
  const detail = (error as { detail?: unknown } | null)?.detail;
  const errno = (error as NodeJS.ErrnoException | null)?.code;
  const text = [errno, message === errorCode ? '' : message, detail]
    .filter((part) => typeof part === 'string')
    .join('\n');
  if (providerRefused(text)) return;
  const stated = (error as { retryAfterSeconds?: unknown } | null)?.retryAfterSeconds;
  const seconds =
    typeof stated === 'number' ? stated : /retry[-_ ]after/i.test(text) ? retryAfterSeconds(text) : undefined;
  const retryAfterMs =
    seconds !== undefined && Number.isFinite(seconds) && seconds >= 0 ? Math.ceil(seconds * 1000) : undefined;
  if (retryAfterMs !== undefined && retryAfterMs > policy.maxDelayMs) return;
  let reason: TransientFailure['reason'] | undefined;
  if (errorCode === 'quota-or-rate-limit') {
    if (retryAfterMs !== undefined && !allowanceSpent.test(text)) reason = 'rate-limit';
  } else if (candidates.has(errorCode)) {
    if (network.test(text)) reason = 'network';
    else if (serverError.test(text)) reason = 'server-error';
  }
  return reason && { reason, errorCode, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) };
}

export function retryDelayMs(
  attempt: number,
  retryAfterMs: number | undefined,
  policy: InPlaceRetryPolicy = inPlaceRetryPolicy,
  random: () => number = Math.random,
): number {
  const step = Math.min(policy.maxDelayMs, policy.baseDelayMs * 2 ** (attempt - 1));
  // Half fixed, half random, so runs that failed together do not all retry at the same moment.
  const jittered = Math.round(step / 2 + (random() * step) / 2);
  return Math.min(policy.maxDelayMs, Math.max(retryAfterMs ?? 0, jittered));
}
