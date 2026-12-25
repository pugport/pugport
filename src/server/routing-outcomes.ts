import type { DatabaseSync } from 'node:sqlite';
import type { LayaChoices, LayaInference, LayaPolicy } from '../shared/laya.ts';
import type { Delegation, RouteDecision, RunRecord, Workflow } from '../shared/types.ts';
import type { UsageRun } from '../shared/usage.ts';
import { rootOf } from './task-costs.ts';

// Offline report, see docs/ROUTING-OUTCOMES.md. Inputs are text-free subsets of the stored records, so the
// full Workflow, RunRecord and UsageRun objects fit as well.
export type OutcomeWorkflow = Pick<
  Workflow,
  'id' | 'status' | 'createdAt' | 'startedAt' | 'endedAt' | 'deletedAt' | 'parentWorkflowId' | 'failedChecks'
> & {
  delegation?: Pick<Delegation, 'parentId' | 'role'>;
  laya?: {
    inference: Pick<LayaInference, 'status'> & { choices?: Pick<LayaChoices, 'difficulty' | 'task_type'> };
    policy: Pick<LayaPolicy, 'suggestedTier' | 'suggestedEffort'>;
  };
  review?: Pick<NonNullable<Workflow['review']>, 'status' | 'verdict'>;
};
export type OutcomeRun = Pick<RunRecord, 'id' | 'workflowId' | 'stepId' | 'startedAt' | 'visualAssistant'> & {
  route: Pick<RouteDecision, 'runtimeId' | 'model' | 'effort' | 'targetTier'>;
  account?: Pick<NonNullable<RunRecord['account']>, 'provider'>;
  relay?: Pick<NonNullable<RunRecord['relay']>, 'reason' | 'fromRuntimeId'>;
  verification?: Pick<NonNullable<RunRecord['verification']>, 'status'>;
};
export type OutcomeUsage = Pick<UsageRun, 'runId' | 'provider' | 'estimatedCostUsd'>;
export type OutcomeInputs = { workflows: OutcomeWorkflow[]; runs: OutcomeRun[]; usage: OutcomeUsage[] };

export const outcomeKeys = [
  'provider',
  'runtime',
  'model',
  'tier',
  'effort',
  'difficulty',
  'taskType',
  'advice',
] as const;
export type OutcomeKey = (typeof outcomeKeys)[number];
export type OutcomeTask = Record<Exclude<OutcomeKey, 'advice'>, string> & {
  advice: 'followed' | 'overridden' | 'none' | 'unrecorded';
  startedAt: string;
  success: boolean;
  verification: 'passed' | 'failed' | 'unchecked';
  relayed: boolean;
  retried: boolean;
  costUsd: number | null;
  wallMs: number | null;
};
export type OutcomeSpread = { p50: number | null; p90: number | null; n: number };
export type OutcomeMetrics = {
  n: number;
  success: number;
  successRate: number | null;
  verified: number;
  checkFailed: number;
  relayRate: number | null;
  retryRate: number | null;
  costUsd: OutcomeSpread;
  wallMs: OutcomeSpread;
  smallSample: boolean;
};
export type OutcomeTable = {
  keys: OutcomeKey[];
  groups: Array<{ key: Partial<Record<OutcomeKey, string>> } & OutcomeMetrics>;
};
export type RoutingOutcomeReport = {
  version: 1;
  generatedAt: string;
  minN: number;
  period: { from: string; to: string } | null;
  coverage: {
    workflows: number;
    tasks: number;
    open: number;
    unrouted: number;
    tier: number;
    advice: number;
    cost: number;
    wallTime: number;
    verification: number;
  };
  overall: OutcomeMetrics;
  byRoute: OutcomeTable;
  byAdvice: OutcomeTable;
};

export const defaultOutcomeKeys: OutcomeKey[] = ['provider', 'tier', 'effort'];
// A task whose last step failed ends `blocked`.
const terminal = new Set<Workflow['status']>(['completed', 'blocked', 'failed', 'cancelled', 'interrupted']);
const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const ratio = (count: number, total: number) => (total > 0 ? count / total : null);
const byStart = (a: OutcomeRun, b: OutcomeRun) =>
  (a.startedAt ?? '').localeCompare(b.startedAt ?? '') || a.id.localeCompare(b.id);
// The parallel route assessment (laya-route-assessment.ts) and image helpers run beside the answer, not as it.
const answering = (run: OutcomeRun) => !run.visualAssistant && run.stepId !== 'route-assessment';

function verificationOf(final: OutcomeWorkflow, runs: OutcomeRun[]): OutcomeTask['verification'] {
  const check = runs
    .filter((run) => run.verification?.status === 'passed' || run.verification?.status === 'failed')
    .sort(byStart)
    .at(-1)?.verification?.status;
  const review = final.review;
  if (
    (final.failedChecks?.length ?? 0) > 0 ||
    check === 'failed' ||
    (review?.status === 'stopped' && (review.verdict === 'redo' || review.verdict === 'stronger'))
  )
    return 'failed';
  return check === 'passed' || review?.status === 'passed' ? 'passed' : 'unchecked';
}

function adviceOf(root: OutcomeWorkflow, routed: OutcomeRun): OutcomeTask['advice'] {
  // Without an answer of its own, the policy holds the built-in judgment.
  const policy = root.laya?.inference.status === 'ok' ? root.laya.policy : undefined;
  const tier = policy?.suggestedTier;
  const effort = policy?.suggestedEffort;
  if (!tier && !effort) return 'none';
  if (tier && !routed.route.targetTier) return 'unrecorded';
  return (tier && routed.route.targetTier !== tier) || (effort && routed.route.effort !== effort)
    ? 'overridden'
    : 'followed';
}

/** One row per finished request: its first answering run is the routed choice, the whole chain is the outcome. */
export function routingOutcomeTasks({ workflows, runs, usage }: OutcomeInputs) {
  const live = workflows.filter((workflow) => !workflow.deletedAt);
  const byId = new Map(live.map((workflow) => [workflow.id, workflow]));
  const chains = new Map<string, OutcomeWorkflow[]>();
  for (const workflow of live) {
    const id = rootOf(workflow, byId).id;
    const chain = chains.get(id);
    if (chain) chain.push(workflow);
    else chains.set(id, [workflow]);
  }
  const runsOf = new Map<string, OutcomeRun[]>();
  for (const run of runs) {
    if (!run.workflowId) continue;
    const list = runsOf.get(run.workflowId);
    if (list) list.push(run);
    else runsOf.set(run.workflowId, [run]);
  }
  const ledger = new Map(usage.map((row) => [row.runId, row]));
  const tasks: OutcomeTask[] = [];
  let open = 0;
  let unrouted = 0;
  for (const [rootId, members] of chains) {
    const root = byId.get(rootId)!;
    // A subtask whose caller was deleted is not a request of its own.
    if (root.delegation) continue;
    const final = members
      .filter((member) => !member.delegation)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]!;
    if (!terminal.has(final.status)) {
      open++;
      continue;
    }
    const own = (runsOf.get(root.id) ?? []).filter(answering).sort(byStart);
    const routed = own.find((run) => run.stepId) ?? own[0];
    if (!routed) {
      unrouted++;
      continue;
    }
    const all = members.flatMap((member) => runsOf.get(member.id) ?? []);
    const costs = all.map((run) => ledger.get(run.id)?.estimatedCostUsd);
    const started = Date.parse(root.startedAt ?? root.createdAt);
    const wallMs = Date.parse(final.endedAt ?? '') - started;
    const choices = root.laya?.inference.status === 'ok' ? root.laya.inference.choices : undefined;
    tasks.push({
      provider:
        [ledger.get(routed.id)?.provider, routed.account?.provider].find((value) => value && value !== 'unknown') ??
        'unknown',
      runtime: routed.route.runtimeId ?? 'unknown',
      model: routed.route.model ?? 'unknown',
      tier: routed.route.targetTier ?? 'unknown',
      effort: routed.route.effort ?? 'unknown',
      difficulty: choices ? (choices.difficulty ?? 'unclear') : 'unjudged',
      taskType: choices ? (choices.task_type ?? 'unclear') : 'unjudged',
      advice: adviceOf(root, routed),
      startedAt: root.createdAt,
      success: final.status === 'completed',
      verification: verificationOf(final, runsOf.get(final.id) ?? []),
      relayed: all.some(
        (run) => run.relay && run.relay.reason !== 'selection' && run.relay.fromRuntimeId !== run.route.runtimeId,
      ),
      retried: members.some((member) => {
        const steps = (runsOf.get(member.id) ?? []).filter((run) => answering(run) && run.stepId);
        return steps.length > new Set(steps.map((run) => run.stepId)).size;
      }),
      costUsd: costs.every(finite) ? costs.reduce((sum, value) => sum + value, 0) : null,
      wallMs: finite(wallMs) ? wallMs : null,
    });
  }
  return { tasks, open, unrouted };
}

function spread(values: Array<number | null>): OutcomeSpread {
  const sorted = values.filter(finite).sort((a, b) => a - b);
  const quantile = (p: number) => {
    if (!sorted.length) return null;
    const position = (sorted.length - 1) * p;
    const lower = Math.floor(position);
    return sorted[lower]! + (sorted[Math.ceil(position)]! - sorted[lower]!) * (position - lower);
  };
  return { p50: quantile(0.5), p90: quantile(0.9), n: sorted.length };
}

export function outcomeMetrics(tasks: OutcomeTask[], minN: number): OutcomeMetrics {
  const count = (test: (task: OutcomeTask) => boolean) => tasks.filter(test).length;
  const success = count((task) => task.success);
  return {
    n: tasks.length,
    success,
    successRate: ratio(success, tasks.length),
    verified: count((task) => task.verification === 'passed'),
    checkFailed: count((task) => task.verification === 'failed'),
    relayRate: ratio(
      count((task) => task.relayed),
      tasks.length,
    ),
    retryRate: ratio(
      count((task) => task.retried),
      tasks.length,
    ),
    costUsd: spread(tasks.map((task) => task.costUsd)),
    wallMs: spread(tasks.map((task) => task.wallMs)),
    smallSample: tasks.length < minN,
  };
}

export function groupOutcomes(tasks: OutcomeTask[], keys: OutcomeKey[], minN: number): OutcomeTable {
  const groups = new Map<string, OutcomeTask[]>();
  for (const task of tasks) {
    const id = JSON.stringify(keys.map((key) => task[key]));
    const group = groups.get(id);
    if (group) group.push(task);
    else groups.set(id, [task]);
  }
  return {
    keys,
    groups: [...groups.values()]
      .map((members) => ({
        key: Object.fromEntries(keys.map((key) => [key, members[0]![key]])),
        ...outcomeMetrics(members, minN),
      }))
      .sort((a, b) => b.n - a.n || JSON.stringify(a.key).localeCompare(JSON.stringify(b.key))),
  };
}

export function routingOutcomeReport(
  inputs: OutcomeInputs,
  options: { keys?: OutcomeKey[]; minN?: number; now?: Date } = {},
): RoutingOutcomeReport {
  const minN = options.minN ?? 5;
  const { tasks, open, unrouted } = routingOutcomeTasks(inputs);
  const starts = tasks.map((task) => task.startedAt).sort();
  return {
    version: 1,
    generatedAt: (options.now ?? new Date()).toISOString(),
    minN,
    period: starts.length ? { from: starts[0]!, to: starts.at(-1)! } : null,
    coverage: {
      workflows: inputs.workflows.length,
      tasks: tasks.length,
      open,
      unrouted,
      tier: tasks.filter((task) => task.tier !== 'unknown').length,
      advice: tasks.filter((task) => task.advice !== 'none').length,
      cost: tasks.filter((task) => task.costUsd !== null).length,
      wallTime: tasks.filter((task) => task.wallMs !== null).length,
      verification: tasks.filter((task) => task.verification !== 'unchecked').length,
    },
    overall: outcomeMetrics(tasks, minN),
    byRoute: groupOutcomes(tasks, options.keys ?? defaultOutcomeKeys, minN),
    byAdvice: groupOutcomes(tasks, ['advice', 'difficulty'], minN),
  };
}

const labels: Record<OutcomeKey, string> = {
  provider: 'executor',
  runtime: 'account card',
  model: 'model',
  tier: 'target tier',
  effort: 'effort',
  difficulty: 'difficulty',
  taskType: 'task type',
  advice: 'Task Router advice',
};
const cell = (value: string) =>
  value
    .slice(0, 80)
    .replace(/[\r\n]+/g, ' ')
    .replaceAll('|', '\\|');
const share = (count: number, total: number) => (total ? `${count} (${Math.round((100 * count) / total)}%)` : '0');
const usd = (value: number | null) => (value === null ? '-' : `$${value.toFixed(value < 1 ? 3 : 2)}`);
const duration = (ms: number | null) =>
  ms === null
    ? '-'
    : ms < 60_000
      ? `${Math.round(ms / 1000)}s`
      : ms < 3_600_000
        ? `${(ms / 60_000).toFixed(1)}m`
        : `${(ms / 3_600_000).toFixed(1)}h`;
const metricHeader = [
  'n',
  'success',
  'verified',
  'check failed',
  'handed off',
  'retried',
  'cost p50',
  'cost p90',
  'with cost',
  'time p50',
  'time p90',
];
const metricCells = (m: OutcomeMetrics) => [
  `${m.n}${m.smallSample ? '*' : ''}`,
  share(m.success, m.n),
  share(m.verified, m.n),
  share(m.checkFailed, m.n),
  m.relayRate === null ? '-' : `${Math.round(m.relayRate * 100)}%`,
  m.retryRate === null ? '-' : `${Math.round(m.retryRate * 100)}%`,
  usd(m.costUsd.p50),
  usd(m.costUsd.p90),
  String(m.costUsd.n),
  duration(m.wallMs.p50),
  duration(m.wallMs.p90),
];
const tableLines = (header: string[], rows: string[][]) => [
  `| ${header.join(' | ')} |`,
  `| ${header.map(() => '---').join(' | ')} |`,
  ...rows.map((row) => `| ${row.join(' | ')} |`),
];
const groupSection = (title: string, table: OutcomeTable) => [
  `## ${title}`,
  '',
  ...(table.groups.length
    ? tableLines(
        [...table.keys.map((key) => labels[key]), ...metricHeader],
        table.groups.map((group) => [
          ...table.keys.map((key) => cell(group.key[key] ?? 'unknown')),
          ...metricCells(group),
        ]),
      )
    : ['No finished tasks.']),
  '',
];

export function routingOutcomeMarkdown(report: RoutingOutcomeReport): string {
  const c = report.coverage;
  return [
    '# Routing outcomes',
    '',
    `Generated ${report.generatedAt} from ${c.tasks} finished tasks${
      report.period ? ` created ${report.period.from} to ${report.period.to}` : ''
    }.`,
    '',
    'Association, not causation: routing is not random, so each group also reflects which tasks were sent there. ' +
      'See docs/ROUTING-OUTCOMES.md for definitions and limits.',
    `Rows marked * have fewer than ${report.minN} tasks; do not compare them.`,
    '',
    '## All tasks',
    '',
    ...tableLines(metricHeader, [metricCells(report.overall)]),
    '',
    ...groupSection(`By ${report.byRoute.keys.map((key) => labels[key]).join(', ')}`, report.byRoute),
    ...groupSection('By Task Router advice and difficulty', report.byAdvice),
    '## Coverage',
    '',
    `- Workflows read: ${c.workflows}. Finished tasks: ${c.tasks}. Still open: ${c.open}. Without a routed run: ${c.unrouted}.`,
    `- Recorded target tier: ${c.tier} of ${c.tasks}. Task Router advice: ${c.advice}. Complete cost: ${c.cost}. ` +
      `Wall time: ${c.wallTime}. Verification evidence: ${c.verification}.`,
    '',
  ].join('\n');
}

/** Selects only whitelisted scalar fields in SQL, so message text, prompts and outputs never enter the process. */
export function readRoutingOutcomeInputs(db: DatabaseSync): OutcomeInputs {
  const exists = (table: string) =>
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table) !== undefined;
  const rows = <T>(table: string, sql: string): T[] =>
    exists(table)
      ? (db.prepare(sql).all() as { value: string }[]).map(
          (row) => JSON.parse(row.value, (_key, value) => (value === null ? undefined : value)) as T,
        )
      : [];
  const runTable = exists('run_summaries') ? 'run_summaries' : 'runs';
  return {
    workflows: rows<OutcomeWorkflow>(
      'workspace_records',
      `SELECT json_object(
        'id', w.id,
        'status', w.value->>'$.status',
        'createdAt', w.value->>'$.createdAt',
        'startedAt', w.value->>'$.startedAt',
        'endedAt', w.value->>'$.endedAt',
        'deletedAt', w.value->>'$.deletedAt',
        'parentWorkflowId', w.value->>'$.parentWorkflowId',
        'failedChecks', json((SELECT json_group_array('') FROM json_each(w.value, '$.failedChecks'))),
        'delegation', CASE WHEN json_type(w.value, '$.delegation') = 'object' THEN json_object(
          'parentId', w.value->>'$.delegation.parentId',
          'role', w.value->>'$.delegation.role') END,
        'laya', CASE WHEN json_type(w.value, '$.laya') = 'object' THEN json_object(
          'inference', json_object(
            'status', w.value->>'$.laya.inference.status',
            'choices', CASE WHEN json_type(w.value, '$.laya.inference.choices') = 'object' THEN json_object(
              'difficulty', w.value->>'$.laya.inference.choices.difficulty',
              'task_type', w.value->>'$.laya.inference.choices.task_type') END),
          'policy', json_object(
            'suggestedTier', w.value->>'$.laya.policy.suggestedTier',
            'suggestedEffort', w.value->>'$.laya.policy.suggestedEffort')) END,
        'review', CASE WHEN json_type(w.value, '$.review') = 'object' THEN json_object(
          'status', w.value->>'$.review.status',
          'verdict', w.value->>'$.review.verdict') END
      ) AS value FROM workspace_records w WHERE w.kind = 'workflow'`,
    ),
    runs: rows<OutcomeRun>(
      runTable,
      `SELECT json_object(
        'id', r.id,
        'workflowId', r.value->>'$.workflowId',
        'stepId', r.value->>'$.stepId',
        'startedAt', r.value->>'$.startedAt',
        'visualAssistant', r.value->'$.visualAssistant',
        'route', json_object(
          'runtimeId', r.value->>'$.route.runtimeId',
          'model', r.value->>'$.route.model',
          'effort', r.value->>'$.route.effort',
          'targetTier', r.value->>'$.route.targetTier'),
        'account', CASE WHEN json_type(r.value, '$.account') = 'object' THEN json_object(
          'provider', r.value->>'$.account.provider') END,
        'relay', CASE WHEN json_type(r.value, '$.relay') = 'object' THEN json_object(
          'reason', r.value->>'$.relay.reason',
          'fromRuntimeId', r.value->>'$.relay.fromRuntimeId') END,
        'verification', CASE WHEN json_type(r.value, '$.verification') = 'object' THEN json_object(
          'status', r.value->>'$.verification.status') END
      ) AS value FROM ${runTable} r`,
    ),
    usage: rows<OutcomeUsage>(
      'usage_runs',
      `SELECT json_object(
        'runId', u.id,
        'provider', u.value->>'$.provider',
        'estimatedCostUsd', u.value->'$.estimatedCostUsd'
      ) AS value FROM usage_runs u`,
    ),
  };
}
