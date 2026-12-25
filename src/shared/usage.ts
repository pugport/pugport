import type { Provider, RunRecord } from './types.ts';

export type AccountingMode = 'subscription' | 'usage' | 'unknown';
export type UsageProvider = Provider | 'unknown';
export const usageMetricKeys = [
  'inputTokens',
  'outputTokens',
  'cacheReadTokens',
  'cacheWriteTokens',
  'reasoningOutputTokens',
  'totalTokens',
  'estimatedCostUsd',
] as const;
export type UsageMetric = (typeof usageMetricKeys)[number];
/** Null means not reported. A reported zero is retained as zero. Costs are runtime estimates, not invoices. */
export type UsageMeasures = Record<UsageMetric, number | null>;
export type UsageAggregate = UsageMeasures & {
  runs: number;
  reportedRuns: number;
  tokenReportedRuns: number;
  costReportedRuns: number;
  historyImportedRuns: number;
  uncertainRuns: number;
  accountingRuns: Record<AccountingMode, number>;
  metricReportedRuns: Record<UsageMetric, number>;
};
export type UsageRun = UsageMeasures & {
  runId: string;
  projectPath: string;
  runtimeId: string;
  runtimeLabel: string;
  provider: UsageProvider;
  model: string;
  /** Launch snapshots; absent on older clients, null when historical evidence is unavailable. */
  executionKind?: 'cli' | 'api' | null;
  apiProvider?: string | null;
  effort?: string | null;
  errorCode?: string | null;
  parentRunId?: string | null;
  relay?: RunRecord['relay'] | null;
  adapterStartedAt?: string | null;
  firstTextAt?: string | null;
  adapterEndedAt?: string | null;
  accountingMode: AccountingMode;
  status: RunRecord['status'];
  startedAt: string;
  endedAt?: string;
  nativeSessionId?: string;
  /**
   * Set on the first run of each native session: its first model request, which starts without a cache. Null when
   * the executor does not report single requests. Absent on runs that continue a session.
   */
  coldStart?: Pick<UsageMeasures, 'inputTokens' | 'cacheReadTokens' | 'cacheWriteTokens'> | null;
  workflowId?: string;
  eventCount: number;
  historyImported: boolean;
  uncertain: boolean;
  sources: string[];
  notes: string[];
};
export type UsageFilters = { projectPath?: string; runtimeId?: string; from?: string; to?: string };
export type UsageReport = {
  generatedAt: string;
  filters: UsageFilters;
  totals: UsageAggregate;
  byProject: Array<UsageAggregate & { projectPath: string }>;
  byRuntime: Array<UsageAggregate & { runtimeId: string; label: string; provider: UsageProvider }>;
  byModel: Array<UsageAggregate & { runtimeId: string; model: string }>;
  perRun: UsageRun[];
  note: string;
};

/** What a whole task cost (server/task-costs.ts): the task, its subtasks, reviews, fixes and retries. */
export type TaskCost = UsageMeasures & {
  taskId: string;
  conversationId: string;
  title: string;
  startedAt: string;
  status: string;
  /** Runs in all, and how they split: subtasks, reviews, automatic fixes and continuations, retries. */
  runs: number;
  subtasks: number;
  reviews: number;
  fixes: number;
  retries: number;
  executors: string[];
};

/** Canonical inputTokens are uncached input; cache writes are separate where the vendor reports them. */
export function hasCacheReuseUsage(row: UsageMeasures): boolean {
  return [row.inputTokens, row.cacheReadTokens].every(
    (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0,
  );
}
type CacheInput = Pick<UsageMeasures, 'inputTokens' | 'cacheReadTokens' | 'cacheWriteTokens'>;
const cacheShare = (rows: CacheInput[]): number | null => {
  if (!rows.length) return null;
  const read = rows.reduce((sum, row) => sum + row.cacheReadTokens!, 0);
  const sent = rows.reduce(
    (sum, row) => sum + row.inputTokens! + row.cacheReadTokens! + (row.cacheWriteTokens ?? 0),
    0,
  );
  return sent > 0 ? read / sent : 0;
};

/**
 * Share of everything sent that came from a prompt cache: read ÷ (uncached + written + read). Written tokens were
 * not in the cache, so leaving them out would show 99% for a chat that had just paid to fill it.
 */
export function cacheHitRate(rows: UsageMeasures[]): number | null {
  return cacheShare(rows.filter(hasCacheReuseUsage));
}

/**
 * The same share without the first request of each session, which has little or no cache to hit whoever serves it. It
 * falls when a cache expires or is written again. A chat that moves to another account opens a session there, so what
 * the move cost is counted apart (`cacheSwitches`). A session's first run whose first request was not reported on its
 * own is left out whole.
 */
export function followUpCacheRate(rows: Array<UsageMeasures & Pick<UsageRun, 'coldStart'>>): number | null {
  return cacheShare(
    rows.filter(hasCacheReuseUsage).flatMap((row): CacheInput[] => {
      if (row.coldStart === undefined) return [row];
      if (!row.coldStart) return [];
      const rest = {
        inputTokens: Math.max(0, row.inputTokens! - (row.coldStart.inputTokens ?? 0)),
        cacheReadTokens: Math.max(0, row.cacheReadTokens! - (row.coldStart.cacheReadTokens ?? 0)),
        cacheWriteTokens: Math.max(0, (row.cacheWriteTokens ?? 0) - (row.coldStart.cacheWriteTokens ?? 0)),
      };
      return rest.inputTokens + rest.cacheReadTokens + rest.cacheWriteTokens > 0 ? [rest] : [];
    }),
  );
}
