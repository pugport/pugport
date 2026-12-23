import type { AppState, Provider, RunRecord, RuntimeTarget, Workflow } from '../../shared/types';
import { memberState, type SwarmMemberView } from '../SwarmWorkspace';

/** The services with a colour of their own (`--svc-*`); anything else is drawn neutral under its own name. */
export const packServices = ['claude', 'codex', 'grok', 'cursor', 'antigravity', 'api', 'local'] as const;
export type PackService = (typeof packServices)[number];

export type PackHandoff = {
  /** Who left; absent when that run is no longer in the records. */
  from?: PackBarSource;
  reason: NonNullable<RunRecord['relay']>['reason'];
};
export type PackBarSource = { service?: PackService; provider?: Provider };

/** One stretch of work by one service, from recorded run times only. */
export type PackBar = PackBarSource & {
  id: string;
  workflowId?: string;
  runIds: string[];
  start: number;
  /** `now` while running; absent when the records do not say when it ended. */
  end?: number;
  state: 'running' | 'done' | 'failed' | 'stopped';
  /** The plan step it worked on, when the task had more than one. */
  step?: string;
  /** Recorded relay into this stretch from another service. */
  handoff?: PackHandoff;
};

export type PackLaneStatus =
  | 'working'
  | 'needs-you'
  | 'waiting-on'
  | 'queued'
  | 'background'
  | 'done'
  | 'failed'
  | 'blocked'
  | 'interrupted'
  | 'stopped';

export type PackLane = {
  id: string;
  member: SwarmMemberView;
  status: PackLaneStatus;
  bars: PackBar[];
  /** Service of the newest stretch: the pug wears its colour. */
  service?: PackService;
  /** Members whose result this one was told to wait for. */
  dependsOn: string[];
  /** The part of `dependsOn` that is still unfinished while this member has not started. */
  waitsOn: string[];
};

export type PackTimelineData = {
  lanes: PackLane[];
  /** Absent until someone has started. `end` is the edge of the chart, `now` the red line of a pack still at work. */
  axis?: { start: number; end: number; now?: number };
  /** First start to now, or to the last recorded end. */
  elapsedMs?: number;
  /** Services and providers in the chart, in order of appearance. */
  sources: PackBarSource[];
};

export type PackTimelineInput = {
  members: readonly SwarmMemberView[];
  runs: readonly RunRecord[];
  /** Every task of the pack, so earlier attempts of a continued member keep their own end time. */
  workflows?: readonly Workflow[];
  targets?: readonly RuntimeTarget[];
  /** Cards whose model runs on this computer. */
  localTargetIds?: ReadonlySet<string>;
  now: number;
};

/** Shortest axis, so a pack that began seconds ago does not fill the chart. */
export const PACK_MIN_SPAN_MS = 60_000;
/** A pause shorter than this share of the chart is not drawn as a gap within one stretch. */
const INVISIBLE_GAP = 0.004;
/** Free room to the right of "now". */
const AHEAD = 0.08;

const time = (value?: string) => {
  const at = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(at) ? at : undefined;
};
export const packSourceKey = (source: PackBarSource) => source.service ?? source.provider ?? '';

/** Cards that answer from this computer, from the live app state. */
export function packLocalTargets(state?: Pick<AppState, 'apiProviders'>): Set<string> {
  return new Set((state?.apiProviders ?? []).filter((card) => card.onThisComputer).map((card) => card.targetId));
}

export function packRunSource(
  run: Pick<RunRecord, 'route' | 'account' | 'executionKind'>,
  targets: readonly RuntimeTarget[] = [],
  localTargetIds: ReadonlySet<string> = new Set(),
): PackBarSource {
  const target = targets.find((item) => item.id === run.route.runtimeId);
  const provider = run.account?.provider ?? target?.provider;
  if (localTargetIds.has(run.route.runtimeId)) return { service: 'local' };
  if (run.executionKind === 'api' || target?.gateway === 'api' || provider === 'pi') return { service: 'api' };
  const service = packServices.find((item) => item === provider);
  return service ? { service } : provider ? { provider } : {};
}

function laneStatus(workflow: Workflow, waits: boolean): PackLaneStatus {
  switch (workflow.status) {
    case 'planning':
    case 'running':
      return 'working';
    case 'waiting-approval':
    case 'waiting-confirmation':
      return 'needs-you';
    case 'queued':
    case 'waiting-resource':
      return waits ? 'waiting-on' : 'queued';
    case 'completed':
      return 'done';
    case 'cancelled':
      return 'stopped';
    case 'blocked':
      return workflow.waitingOn ? 'background' : workflow.stopped ? 'stopped' : 'blocked';
    case 'interrupted':
      return workflow.stopped ? 'stopped' : 'interrupted';
    case 'failed':
      return workflow.stopped ? 'stopped' : 'failed';
  }
}

const activeRun = new Set<RunRecord['status']>(['running', 'waiting-approval']);
const activeTask = new Set<Workflow['status']>(['planning', 'running', 'waiting-approval']);

/**
 * Turns the pack's records into one lane per member. Everything drawn is recorded: a member without a start gets no
 * bar, a stretch without an end says so, and only a recorded relay counts as a handoff.
 */
export function buildPackTimeline(input: PackTimelineInput): PackTimelineData {
  const { members, runs, targets, localTargetIds, now } = input;
  const tasks = new Map(
    [...(input.workflows ?? []), ...members.map((member) => member.workflow)].map((w) => [w.id, w]),
  );
  const owner = new Map(members.flatMap((member) => member.workflowIds.map((id) => [id, member.id] as const)));
  const sourceOf = (run: RunRecord): PackBarSource =>
    run.workflowId && tasks.get(run.workflowId)?.localTurn === run.route.runtimeId
      ? { service: 'local' }
      : packRunSource(run, targets, localTargetIds);
  const byRun = new Map(runs.map((run) => [run.id, run]));

  const stretches = (member: SwarmMemberView): PackBar[] => {
    const ids = new Set(member.workflowIds);
    const own = runs.filter(
      (run) =>
        !run.visualAssistant &&
        run.status !== 'queued' &&
        time(run.startedAt) !== undefined &&
        (run.workflowId ? ids.has(run.workflowId) : member.workflow.runIds.includes(run.id)),
    );
    const bars = own.map((run): PackBar => {
      const start = time(run.startedAt)!;
      const workflow = tasks.get(run.workflowId ?? member.workflow.id);
      const running = activeRun.has(run.status) && !run.endedAt && !!workflow && activeTask.has(workflow.status);
      // A run cut off with its task may have no end of its own; the task's recorded end then closes it.
      const end = running ? Math.max(now, start) : (time(run.endedAt) ?? time(workflow?.endedAt));
      const plan = workflow?.plan ?? [];
      const step = plan.length > 1 ? plan.find((item) => item.id === run.stepId)?.title : undefined;
      const from = run.relay && byRun.get(run.relay.fromRunId);
      const source = sourceOf(run);
      const before = from
        ? sourceOf(from)
        : run.relay &&
          packRunSource({ route: { ...run.route, runtimeId: run.relay.fromRuntimeId } }, targets, localTargetIds);
      return {
        id: run.id,
        ...source,
        ...(workflow ? { workflowId: workflow.id } : {}),
        runIds: [run.id],
        start,
        ...(end !== undefined && end >= start ? { end } : {}),
        state: running
          ? 'running'
          : run.status === 'completed'
            ? 'done'
            : run.status === 'cancelled'
              ? 'stopped'
              : 'failed',
        ...(step ? { step } : {}),
        ...(run.relay && before && packSourceKey(before) !== packSourceKey(source)
          ? { handoff: { ...(packSourceKey(before) ? { from: before } : {}), reason: run.relay.reason } }
          : {}),
      };
    });
    // Runs not read yet (or no longer kept): the task's own start still says it was at work, just not with whom.
    const seen = new Set(bars.map((bar) => bar.workflowId));
    for (const id of member.workflowIds) {
      const workflow = tasks.get(id);
      const start = time(workflow?.startedAt);
      if (!workflow || seen.has(id) || start === undefined) continue;
      const running = activeTask.has(workflow.status);
      const end = running ? Math.max(now, start) : time(workflow.endedAt);
      bars.push({
        id,
        workflowId: id,
        runIds: [],
        start,
        ...(end !== undefined && end >= start ? { end } : {}),
        state: running
          ? 'running'
          : workflow.status === 'completed'
            ? 'done'
            : workflow.status === 'cancelled'
              ? 'stopped'
              : 'failed',
      });
    }
    return bars.sort((a, b) => a.start - b.start || a.id.localeCompare(b.id));
  };

  const raw = members.map((member) => ({ member, bars: stretches(member) }));
  const all = raw.flatMap((lane) => lane.bars);
  const atWork = members.some((member) => ['running', 'waiting'].includes(memberState(member)));
  const start = all.length ? Math.min(...all.map((bar) => bar.start)) : undefined;
  const last = atWork ? now : Math.max(...all.map((bar) => bar.end ?? bar.start));
  const span = start === undefined ? 0 : Math.max(PACK_MIN_SPAN_MS, last - start);

  const lanes = raw.map(({ member, bars }): PackLane => {
    const merged: PackBar[] = [];
    for (const bar of bars) {
      const before = merged.at(-1);
      if (
        before?.end !== undefined &&
        before.workflowId === bar.workflowId &&
        before.step === bar.step &&
        packSourceKey(before) === packSourceKey(bar) &&
        !bar.handoff &&
        bar.start - before.end <= span * INVISIBLE_GAP
      ) {
        merged[merged.length - 1] = {
          ...before,
          runIds: [...before.runIds, ...bar.runIds],
          state: bar.state,
          ...(bar.end === undefined ? { end: undefined } : { end: Math.max(before.end, bar.end) }),
        };
      } else merged.push(bar);
    }
    const dependencies = (member.workflow.delegation?.dependsOn ?? []).flatMap((id) => {
      const on = owner.get(id);
      return on && on !== member.id ? [{ on, done: tasks.get(id)?.status === 'completed' }] : [];
    });
    const dependsOn = [...new Set(dependencies.map((item) => item.on))];
    const unstarted = ['queued', 'waiting-resource'].includes(member.workflow.status);
    const waitsOn = unstarted ? dependsOn.filter((id) => dependencies.some((d) => d.on === id && !d.done)) : [];
    const service = merged.at(-1)?.service;
    return {
      id: member.id,
      member,
      status: laneStatus(member.workflow, waitsOn.length > 0),
      bars: merged,
      ...(service ? { service } : {}),
      dependsOn,
      waitsOn,
    };
  });

  const sources = new Map<string, PackBarSource>();
  for (const bar of lanes.flatMap((lane) => lane.bars).sort((a, b) => a.start - b.start)) {
    const key = packSourceKey(bar);
    if (key && !sources.has(key)) sources.set(key, bar.service ? { service: bar.service } : { provider: bar.provider });
  }
  return {
    lanes,
    ...(start === undefined
      ? {}
      : {
          axis: {
            start,
            end: start + span * (atWork ? 1 + AHEAD : 1),
            ...(atWork ? { now: Math.max(now, start) } : {}),
          },
          elapsedMs: Math.max(0, last - start),
        }),
    sources: [...sources.values()],
  };
}

export type PlacedBar = { bar: PackBar; left: number; width: number };

/**
 * Bar positions in percent of the chart. A run of a few seconds in an hours-long pack would be thinner than a pixel,
 * so every bar keeps a visible minimum and its neighbours move over by that much instead of being covered.
 */
export function placePackBars(
  bars: readonly PackBar[],
  axis: { start: number; end: number },
  minimum = 1.4,
): PlacedBar[] {
  const least = Math.min(minimum, 100 / Math.max(1, bars.length));
  const share = (at: number) => ((at - axis.start) / (axis.end - axis.start)) * 100;
  let edge = 0;
  const placed = bars.map((bar) => {
    const left = Math.max(edge, share(bar.start));
    const width = Math.max(least, share(bar.end ?? bar.start) - left);
    edge = left + width;
    return { bar, left, width };
  });
  let limit = 100;
  for (let at = placed.length - 1; at >= 0; at--) {
    const item = placed[at]!;
    if (item.left + item.width <= limit) break;
    const right = limit;
    item.width = Math.max(least, Math.min(item.width, right - item.left));
    item.left = Math.max(0, right - item.width);
    limit = item.left;
  }
  return placed;
}

const second = 1000,
  minute = 60 * second,
  hour = 60 * minute,
  day = 24 * hour;
const tickSteps = [
  ...[10, 15, 30].map((n) => n * second),
  ...[1, 2, 5, 10, 15, 30].map((n) => n * minute),
  ...[1, 2, 3, 6, 12].map((n) => n * hour),
  ...[1, 2, 7, 14, 30].map((n) => n * day),
];

/** The start, then round clock times inside the axis, leaving room for each label. */
export function packTicks(
  axis: { start: number; end: number },
  most = 6,
  offsetMs = -new Date(axis.start).getTimezoneOffset() * minute,
): { step: number; ticks: number[] } {
  const span = axis.end - axis.start;
  const step = tickSteps.find((size) => span / size <= most) ?? Math.ceil(span / most / day) * day;
  const ticks = [axis.start];
  for (let at = Math.ceil((axis.start + offsetMs) / step) * step - offsetMs; at <= axis.start + span * 0.92; at += step)
    if (at >= axis.start + span * 0.1) ticks.push(at);
  return { step, ticks };
}
