import type { TraceRecord } from './conversation-trace.ts';
import { mergeRunEventSnapshots } from './run-events.ts';
import {
  deriveStoryTrajectory,
  type StoryFileChange,
  type StoryStep,
  type StoryStepKind,
  type StoryTrajectory,
} from './story-trajectory.ts';
import { trajectoryUsage } from './trajectory.ts';
import type { ConversationMessage, RunRecord, Workflow } from './types.ts';

/*
 * The whole conversation as one flow: every turn in the order it was asked, with what each AI did inside it.
 * Everything here is read from the records; a gap in them is reported, never filled in.
 */

/** A task: one request, the AIs that worked on it, and the members it handed parts to. */
export type FlowTask = {
  kind: 'task';
  id: string;
  at: string;
  record: TraceRecord;
  /** What the user added while it was running. */
  supplements: ConversationMessage[];
  /** The answer shown in the chat. */
  reply?: ConversationMessage;
  /** PugPort's own note about how the turn ended. */
  notice?: ConversationMessage;
  members: FlowTask[];
};
/** Messages no task belongs to: imported history, a web search, an old outside agent. */
export type FlowNote = {
  kind: 'message';
  id: string;
  at: string;
  request?: ConversationMessage;
  replies: ConversationMessage[];
};
export type FlowTurn = FlowTask | FlowNote;

export const activeRun = (run: Pick<RunRecord, 'status'>) =>
  ['queued', 'running', 'waiting-approval'].includes(run.status);

/** The member's parent task when it is here and the chain above it ends; a damaged chain stays readable on its own. */
function delegator(record: TraceRecord, byId: ReadonlyMap<string, TraceRecord>): string | undefined {
  const parent = record.workflow.delegation?.parentId;
  const seen = new Set([record.id]);
  for (let id = parent; id; id = byId.get(id)?.workflow.delegation?.parentId) {
    if (seen.has(id)) return undefined;
    seen.add(id);
  }
  return parent && byId.has(parent) ? parent : undefined;
}

export function conversationFlow(
  records: readonly TraceRecord[],
  messages: readonly ConversationMessage[],
): FlowTurn[] {
  const byId = new Map(records.map((record) => [record.id, record]));
  const owners = new Map<string, string>();
  const runOwners = new Map<string, string>();
  for (const record of records) {
    // A resend shares its question with the earlier attempt; the answer always belongs to one task.
    owners.set(record.workflow.userMessageId, record.id);
    if (record.workflow.finalMessageId) owners.set(record.workflow.finalMessageId, record.id);
    for (const id of record.runIds) runOwners.set(id, record.id);
  }
  const ordered = [...messages].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  const own = new Map<string, ConversationMessage[]>();
  const loose: ConversationMessage[] = [];
  for (const message of ordered) {
    const owner =
      owners.get(message.id) ??
      (message.workflowId && byId.has(message.workflowId) ? message.workflowId : undefined) ??
      (message.steering ? runOwners.get(message.steering.runId) : undefined);
    if (owner) own.set(owner, [...(own.get(owner) ?? []), message]);
    else loose.push(message);
  }
  const tasks = new Map(
    records.map((record): [string, FlowTask] => {
      const mine = own.get(record.id) ?? [];
      const answers = mine.filter((message) => message.role === 'assistant');
      const spoken = answers.filter((message) => !message.systemNotice);
      return [
        record.id,
        {
          kind: 'task',
          id: record.id,
          at: record.workflow.createdAt,
          record,
          supplements: mine.filter((message) => message.role === 'user' && message.steering),
          reply: spoken.find((message) => message.id === record.workflow.finalMessageId) ?? spoken.at(-1),
          notice: answers.filter((message) => message.systemNotice).at(-1),
          members: [],
        },
      ];
    }),
  );
  const turns: FlowTurn[] = [];
  for (const record of records) {
    const parent = delegator(record, byId);
    if (parent) tasks.get(parent)!.members.push(tasks.get(record.id)!);
    else turns.push(tasks.get(record.id)!);
  }
  for (const task of tasks.values()) task.members.sort((a, b) => a.at.localeCompare(b.at));
  const starts = turns.map((turn) => turn.at).sort();
  let open: FlowNote | undefined;
  for (const message of loose) {
    const since = open?.at;
    const interrupted = since !== undefined && starts.some((at) => at > since && at <= message.createdAt);
    if (message.role === 'assistant' && open && !interrupted) {
      open.replies.push(message);
      continue;
    }
    open = {
      kind: 'message',
      id: message.id,
      at: message.createdAt,
      ...(message.role === 'user' ? { request: message } : {}),
      replies: message.role === 'user' ? [] : [message],
    };
    turns.push(open);
  }
  return turns.sort((a, b) => a.at.localeCompare(b.at));
}

/** Every task below this one, itself first. */
export const flowFamily = (task: FlowTask): FlowTask[] => [task, ...task.members.flatMap(flowFamily)];

/** The saved copy of each run brought up to date with the live one; live copies may come without their events. */
export function mergeLiveRuns(
  runIds: readonly string[],
  stored: readonly RunRecord[],
  live: ReadonlyMap<string, RunRecord>,
): RunRecord[] {
  const saved = new Map(stored.map((run) => [run.id, run]));
  return [...new Set(runIds)]
    .flatMap((id): RunRecord[] => {
      const before = saved.get(id);
      const now = live.get(id);
      if (!before) return now ? [now] : [];
      if (!now) return [before];
      return [
        {
          ...before,
          ...now,
          prompt: now.prompt || before.prompt,
          output: now.summary ? before.output : now.output,
          reasoning: now.reasoning ?? before.reasoning,
          summary: before.summary,
          events: mergeRunEventSnapshots(before.events, now.events),
        },
      ];
    })
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt));
}

export type FlowApproval = {
  kind: 'approval';
  id: string;
  tool: string;
  /** `unanswered`: the run ended before anyone decided. */
  status: 'waiting' | 'approved' | 'denied' | 'unanswered';
  /** Allowed by a rule the user saved for this chat. */
  byRule: boolean;
  at: string;
  /** Its row in the detailed record. */
  auditRowKey?: string;
};

const text = (value: unknown) => (typeof value === 'string' ? value : '');

export function flowApprovals(run: Pick<RunRecord, 'events' | 'status'>): FlowApproval[] {
  const byId = new Map<string, FlowApproval>();
  for (const event of run.events) {
    if (event.type !== 'approval') continue;
    const id = text(event.data?.approvalId) || `${event.seq ?? event.at}`;
    const status = text(event.data?.status);
    const before = byId.get(id);
    byId.set(id, {
      kind: 'approval',
      id,
      tool: text(event.data?.tool) || before?.tool || '',
      status:
        status === 'approved'
          ? 'approved'
          : status === 'requested'
            ? activeRun(run)
              ? 'waiting'
              : 'unanswered'
            : status === 'denied'
              ? 'denied'
              : 'unanswered',
      byRule: Boolean(event.data?.ruleId),
      at: before?.at ?? event.at,
    });
  }
  return [...byId.values()];
}

/** Who decided that this AI takes the work. */
export type FlowChooser = 'you' | 'rule' | 'lead' | 'review' | 'handoff' | 'local-check' | 'auto';

export function flowChooser(
  workflow: Workflow,
  run: RunRecord,
  source: StoryTrajectory['routeDecision']['source'],
): FlowChooser {
  if (run.relay) return run.relay.reason === 'selection' ? 'you' : 'handoff';
  if (run.hybrid) return 'local-check';
  if (run.route.routeRule) return 'rule';
  const delegation = workflow.delegation;
  if (delegation) {
    if (delegation.review) return 'review';
    if (delegation.groupTurn) return 'you';
    // The user set up who a pack member runs on; only a seat on automatic is routed.
    if (delegation.agent?.runtimeId || delegation.agent?.provider) return delegation.agent.member ? 'you' : 'lead';
    return 'auto';
  }
  if (workflow.input.runtimeIdFromMode && run.route.runtimeId === workflow.input.runtimeId) return 'you';
  if (workflow.replyRouting) return workflow.replyRouting === 'manual' ? 'you' : 'auto';
  return source === 'pinned' ? 'you' : 'auto';
}

export type FlowEntry = { kind: 'step'; step: StoryStep } | FlowApproval;

/** One AI's uninterrupted share of a task: one run. */
export type FlowStretch = {
  run: RunRecord;
  chooser: FlowChooser;
  reasons: string[];
  warnings: string[];
  /** The plan step it worked on, when the task has more than one. */
  planStep?: string;
  /** `planning` wrote the plan, `vision` only read the pictures. */
  duty?: 'planning' | 'vision';
  /** What changed since the stretch before it. `unrecorded`: another AI took over and no reason was saved. */
  change?:
    | {
        kind: 'handoff';
        fromRuntimeId: string;
        fromRun?: RunRecord;
        reason: NonNullable<RunRecord['relay']>['reason'];
      }
    | { kind: 'unrecorded'; fromRuntimeId: string; fromRun: RunRecord }
    | { kind: 'again' };
  /** Steps and permission questions in the order they happened; the answer itself is not a step. */
  entries: FlowEntry[];
  counts: [StoryStepKind, number][];
  stepCount: number;
  failed: StoryStep[];
  approvals: FlowApproval[];
  files: Pick<StoryFileChange, 'path' | 'displayPath' | 'checkpointId'>[];
  answer: string;
  /** Only the counts are here; the steps are in the full record. */
  summaryOnly: boolean;
  /** The full record itself has gaps. */
  incomplete: boolean;
};

const kindOrder: StoryStepKind[] = ['read', 'search', 'edit', 'run', 'ask', 'delegate'];

export function flowStretch(run: RunRecord, workflow: Workflow, previous?: RunRecord, from?: RunRecord): FlowStretch {
  const story = deriveStoryTrajectory({ run, workflow });
  const steps = story.steps.filter((step) => step.kind !== 'answer' && !step.permission);
  const approvals = flowApprovals(run).map((approval) => ({
    ...approval,
    auditRowKey: story.steps.find((step) => step.permission && step.startedAt === approval.at)?.auditRowKey,
  }));
  const entries: FlowEntry[] = steps.map((step) => ({ kind: 'step', step }));
  for (const approval of approvals) {
    // Steps without a time keep their place; a question goes before the first step known to start after it.
    const index = entries.findIndex(
      (entry) =>
        entry.kind === 'step' &&
        entry.step.startedAt !== undefined &&
        Date.parse(entry.step.startedAt) > Date.parse(approval.at),
    );
    entries.splice(index < 0 ? entries.length : index, 0, approval);
  }
  const summaryOnly = !run.events.length && Boolean(run.summary || run.storySummary);
  const planStep = workflow.plan.length > 1 ? workflow.plan.find((step) => step.id === run.stepId)?.title : undefined;
  const duty = run.visualAssistant ? 'vision' : workflow.plan.length > 1 && !run.stepId ? 'planning' : undefined;
  const sameWork = previous && previous.stepId === run.stepId && !previous.visualAssistant && !run.visualAssistant;
  const change: FlowStretch['change'] = run.relay
    ? {
        kind: 'handoff',
        fromRuntimeId: run.relay.fromRuntimeId,
        ...(from ? { fromRun: from } : {}),
        reason: run.relay.reason,
      }
    : sameWork
      ? previous.route.runtimeId === run.route.runtimeId
        ? { kind: 'again' }
        : { kind: 'unrecorded', fromRuntimeId: previous.route.runtimeId, fromRun: previous }
      : undefined;
  return {
    run,
    chooser: flowChooser(workflow, run, story.routeDecision.source),
    reasons: story.routeDecision.reasons,
    warnings: story.routeDecision.warnings,
    ...(planStep ? { planStep } : {}),
    ...(duty ? { duty } : {}),
    ...(change ? { change } : {}),
    entries,
    counts: kindOrder.flatMap((kind): [StoryStepKind, number][] => {
      const count = steps.filter((step) => step.kind === kind).length;
      return count ? [[kind, count]] : [];
    }),
    stepCount: summaryOnly ? (run.storySummary?.toolCallCount ?? 0) : steps.length,
    failed: steps.filter((step) => step.status === 'failed'),
    approvals,
    files: story.fileChanges.length
      ? story.fileChanges
      : (run.measuredFileChanges?.paths ?? []).map((path) => ({ path, displayPath: path })),
    answer: story.finalAnswer,
    summaryOnly,
    incomplete: !summaryOnly && story.incomplete,
  };
}

export function flowStretches(workflow: Workflow, runs: readonly RunRecord[]): FlowStretch[] {
  return runs.map((run, index) =>
    flowStretch(
      run,
      workflow,
      runs[index - 1],
      run.relay && runs.find((candidate) => candidate.id === run.relay!.fromRunId),
    ),
  );
}

/** Members listed under the stretch that was at work when they were called; without one, under the last. */
export function membersByStretch(stretches: readonly FlowStretch[], members: readonly FlowTask[]): FlowTask[][] {
  const groups: FlowTask[][] = stretches.map(() => []);
  for (const member of members) {
    let index = 0;
    stretches.forEach((stretch, at) => {
      if (stretch.run.startedAt <= member.at) index = at;
    });
    groups[index]?.push(member);
  }
  return groups;
}

export type FlowUsage = { tokens?: number; costUsd?: number };

/** Added up from what the services reported; a service that reported nothing adds nothing. */
export function flowUsage(runs: readonly RunRecord[]): FlowUsage {
  const total: FlowUsage = {};
  for (const run of runs) {
    const usage = trajectoryUsage(run);
    const tokens =
      usage.totalTokens ??
      (usage.inputTokens !== null || usage.outputTokens !== null
        ? (usage.inputTokens ?? 0) + (usage.outputTokens ?? 0)
        : null);
    const cost = usage.estimatedCostUsd ?? run.storySummary?.estimatedCostUsd ?? null;
    if (tokens !== null) total.tokens = (total.tokens ?? 0) + tokens;
    if (cost !== null) total.costUsd = (total.costUsd ?? 0) + cost;
  }
  return total;
}
