import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import {
  DEFAULT_ROUTINE_LATE_HOURS,
  ROUTINE_REQUEST_SUMMARY,
  ROUTINE_WAIT_HOURS,
  type Routine,
  type RoutineInput,
  type RoutineRun,
  type RoutineRunRequest,
  type RoutineSchedule,
} from '../shared/scheduled-tasks.ts';
import { inboxText } from '../shared/inbox.ts';
import type { Conversation, MessageInput, Project, Workflow } from '../shared/types.ts';
import { fill } from './inbox.ts';
import type { Workspace } from './workspace.ts';
import { isUnstartedQueueItem } from './task-queue.ts';

const hour = 3_600_000;

const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const optionalText = z.string().trim().max(1000).optional();
export const routineScheduleSchema: z.ZodType<RoutineSchedule> = z.discriminatedUnion('type', [
  z.object({ type: z.literal('daily'), time }).strict(),
  z.object({ type: z.literal('weekdays'), time }).strict(),
  z.object({ type: z.literal('weekly'), time, weekday: z.number().int().min(0).max(6) }).strict(),
  z.object({ type: z.literal('interval'), hours: z.number().int().min(1).max(8760) }).strict(),
]);

export const routineSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    prompt: z.string().trim().min(1).max(50000),
    schedule: routineScheduleSchema,
    permissionMode: z.enum(['read-only', 'workspace-write']),
    projectPath: optionalText,
    executor: optionalText,
    model: optionalText,
    effort: optionalText,
    lateLimitHours: z.number().int().min(1).max(168).optional(),
    agentPresetId: z.string().trim().min(1).max(80).optional(),
    toolApprovalMode: z.literal('ask').optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (
      (value.permissionMode === 'workspace-write' && !value.projectPath) ||
      (value.projectPath && !isAbsolute(value.projectPath))
    )
      ctx.addIssue({ code: 'custom', path: ['projectPath'], message: '请填写项目的绝对路径。' });
  });

/** Calendar schedules use local wall time. A spring gap moves forward by the gap;
 * an autumn fold uses its first occurrence only. Intervals measure elapsed hours. */
export function nextRunAt(schedule: RoutineSchedule, after: Date, anchor?: string): string {
  if (schedule.type === 'interval') {
    const period = schedule.hours * 3600000;
    const start = anchor ? Date.parse(anchor) : after.getTime();
    if (start > after.getTime()) return new Date(start).toISOString();
    return new Date(start + Math.max(1, Math.floor((after.getTime() - start) / period) + 1) * period).toISOString();
  }
  const [hour, minute] = schedule.time.split(':').map(Number);
  for (let offset = 0; offset <= 7; offset++) {
    const candidate = new Date(after.getFullYear(), after.getMonth(), after.getDate() + offset, hour, minute);
    const day = candidate.getDay();
    if (schedule.type === 'weekdays' && (day === 0 || day === 6)) continue;
    if (schedule.type === 'weekly' && day !== schedule.weekday) continue;
    if (candidate > after) return candidate.toISOString();
  }
  throw new Error('无法计算下次运行时间。');
}

/** The latest scheduled time at or before now, counting from a due time that was missed. */
function latestSlot(schedule: RoutineSchedule, due: number, now: number): number {
  if (schedule.type === 'interval') {
    const period = schedule.hours * hour;
    return due + Math.floor((now - due) / period) * period;
  }
  let slot = due;
  // Every calendar schedule repeats within a week, so the last eight days hold the latest time.
  for (
    let next = Date.parse(nextRunAt(schedule, new Date(Math.max(due, now - 8 * 24 * hour))));
    next <= now;
    next = Date.parse(nextRunAt(schedule, new Date(next)))
  )
    slot = next;
  return slot;
}

const active = new Set([
  'starting',
  'queued',
  'planning',
  'running',
  'waiting-resource',
  'waiting-approval',
  'waiting-confirmation',
]);
/** Waiting for a person or for the machine. Only some of these may be ended: see endable(). */
const waiting = new Set(['queued', 'waiting-resource', 'waiting-approval', 'waiting-confirmation']);
const forOwner = new Set(['waiting-approval', 'waiting-confirmation']);
const waitReasons: Record<string, string> = {
  queued: '一直没轮到它开始，已取消；下次按时运行。',
  'waiting-resource': '一直等不到空闲的资源，已取消；下次按时运行。',
  'waiting-approval': '一直没人批准，已取消；下次按时运行。',
  'waiting-confirmation': '一直没人确认，已取消；下次按时运行。',
};
const outcomeTitles: Partial<Record<RoutineRun['status'], string>> = {
  failed: inboxText.routineFailedTitle,
  interrupted: inboxText.routineInterruptedTitle,
  blocked: inboxText.routineBlockedTitle,
};
/** Inbox keys: a run's outcome, a run waiting for the owner, and skipped times. */
const noticeKeys = (id: string) => ({ outcome: id, waiting: `${id}:waiting`, skipped: `${id}:skipped` });
/** The run the routine is on. A skipped time started nothing. */
function current(routine: Routine): RoutineRun | undefined {
  for (let index = routine.history.length - 1; index >= 0; index--)
    if (routine.history[index].status !== 'skipped') return routine.history[index];
}
type RoutineWorkspace = Pick<
  Workspace,
  'store' | 'controller' | 'createProject' | 'createConversation' | 'createGeneralConversation' | 'send' | 'cancel'
>;

export type BotLaunchPolicy = {
  agentPresetId?: string;
  permissionMode?: 'read-only' | 'workspace-write';
  toolApprovalMode?: 'ask';
  untrustedContent?: boolean;
};

export class ScheduledTasks {
  private launching = new Map<string, Promise<Routine>>();
  private cancelled = new Set<string>();
  /** Stop asked during dispatch: unlike pause or delete, it also ends a run that already started. */
  private stopped = new Set<string>();
  private timer?: ReturnType<typeof setInterval>;
  private closed = false;
  constructor(
    private workspace: RoutineWorkspace,
    private now = () => new Date(),
    private zone = () => Intl.DateTimeFormat().resolvedOptions().timeZone,
  ) {}

  backgroundTick?: () => Promise<void>;
  /** Optional policy hook supplied by BotsService; may only keep or narrow permissions, never widen them. */
  botLaunchPolicy?: (routine: Routine) => BotLaunchPolicy | undefined;
  /** Optional hook notified after a routine is saved by create(), so BotsService attaches 1-to-1 immediately. */
  onCreated?: (routine: Routine) => void;
  start() {
    if (this.timer || this.closed) return;
    const tick = () => void this.tick().catch((error) => console.error('Scheduled tasks:', error));
    this.timer = setInterval(tick, 60000);
    this.timer.unref();
    tick();
  }
  async close() {
    this.closed = true;
    clearInterval(this.timer);
    await Promise.allSettled(this.launching.values());
  }
  private save(routine: Routine) {
    this.workspace.store.save('routine', routine.id, routine.id, routine);
    return routine;
  }
  get(id: string) {
    const routine = this.workspace.store.get<Routine>('routine', id);
    if (!routine) throw new Error('定时任务不存在。');
    return this.refresh(routine);
  }
  list() {
    return this.workspace.store.list<Routine>('routine', undefined, 10000).map((routine) => this.refresh(routine));
  }
  private refresh(routine: Routine) {
    if (this.launching.has(routine.id)) return routine;
    const run = current(routine);
    if (!run || !active.has(run.status)) return routine;
    const before = run.status;
    const workflow = run.workflowId
      ? this.workspace.store.get<Workflow>('workflow', run.workflowId)
      : run.conversationId
        ? this.workspace.store
            .workflows(run.conversationId)
            .filter((workflow) => workflow.createdAt >= run.at)
            .sort((a, b) => a.createdAt.localeCompare(b.createdAt))[0]
        : undefined;
    if (workflow) {
      const status = workflow.status;
      // A wait begins on entering it from work, or on asking the owner; queued then waiting for resources is one wait.
      const begins = status !== run.status && (!waiting.has(run.status) || forOwner.has(status));
      const update: Partial<RoutineRun> = {
        workflowId: workflow.id,
        status,
        reason: workflow.error || workflow.scheduling?.reason,
        ...this.ranOn(workflow),
        waitingSince: !waiting.has(status)
          ? undefined
          : begins || !run.waitingSince
            ? this.now().toISOString()
            : run.waitingSince,
      };
      if (Object.entries(update).every(([key, value]) => run[key as keyof RoutineRun] === value)) return routine;
      Object.assign(run, update);
    } else run.status = 'interrupted';
    this.save(routine);
    if (run.status !== before) this.report(routine, run);
    return routine;
  }
  /** What actually ran: the last step's executor and model, which failover may have changed. */
  private ranOn(workflow: Workflow): Pick<RoutineRun, 'executor' | 'model'> {
    for (const id of [...(workflow.runIds ?? [])].reverse()) {
      const run = this.workspace.controller.run(id);
      if (run?.stepId && run.route.runtimeId && !run.visualAssistant)
        return { executor: run.route.runtimeId, model: run.route.model || undefined };
    }
    return {};
  }
  /** Inbox notices for a routine: its latest outcome, a run waiting for the owner, and skipped times. */
  private report(routine: Routine, run: RoutineRun, timedOut = false) {
    const inbox = this.workspace.controller.inbox;
    const keys = noticeKeys(routine.id);
    if (run.status === 'skipped') {
      inbox.raise({
        kind: 'routine',
        key: keys.skipped,
        severity: 'warning',
        title: fill(inboxText.routineSkippedTitle, routine.name),
        body: run.reason,
        action: { kind: 'open-routines' },
      });
      return;
    }
    if (run.status === 'waiting-approval' || run.status === 'waiting-confirmation') {
      inbox.raise({
        kind: 'routine',
        key: keys.waiting,
        severity: 'action',
        title: fill(inboxText.routineWaitingTitle, routine.name),
        body: fill(inboxText.routineWaitingBody, String(ROUTINE_WAIT_HOURS)),
        action: { kind: 'open-routines' },
      });
      return;
    }
    inbox.resolve('routine', keys.waiting);
    // However the current run ended, its outcome supersedes the times skipped meanwhile.
    if (!active.has(run.status)) inbox.resolve('routine', keys.skipped);
    if (run.status === 'completed') return inbox.resolve('routine', keys.outcome);
    const title = timedOut ? inboxText.routineTimedOutTitle : outcomeTitles[run.status];
    if (!title) return;
    inbox.raise({
      kind: 'routine',
      key: keys.outcome,
      severity: 'warning',
      title: fill(title, routine.name),
      body:
        [run.reason, run.status === 'interrupted' ? inboxText.routineInterruptedBody : undefined]
          .filter(Boolean)
          .join('\n\n') || undefined,
      action: { kind: 'open-routines' },
    });
  }
  /** Sets the next run from the schedule, in the time zone it is computed in. */
  private plan(routine: Routine, after: Date, anchor?: string) {
    routine.nextRunAt = nextRunAt(routine.schedule, after, anchor);
    routine.timeZone = this.zone();
  }
  create(input: RoutineInput) {
    const value = routineSchema.parse(input);
    const now = this.now();
    const saved = this.save({
      ...value,
      id: randomUUID(),
      enabled: false,
      createdAt: now.toISOString(),
      nextRunAt: nextRunAt(value.schedule, now),
      timeZone: this.zone(),
      history: [],
    });
    this.onCreated?.(saved);
    return this.workspace.store.get<Routine>('routine', saved.id) ?? saved;
  }
  update(id: string, input: RoutineInput) {
    const value = routineSchema.parse(input);
    const routine = this.get(id);
    const changed = JSON.stringify(value.schedule) !== JSON.stringify(routine.schedule);
    const projectChanged = value.projectPath !== routine.projectPath;
    return this.save({
      ...routine,
      ...value,
      projectPath: value.projectPath,
      projectId: projectChanged ? undefined : routine.projectId,
      executor: value.executor,
      model: value.model,
      effort: value.effort,
      lateLimitHours: value.lateLimitHours,
      // botId is strictly service-owned via attachBot(); public routine edits always preserve it.
      botId: routine.botId,
      agentPresetId: Object.prototype.hasOwnProperty.call(input, 'agentPresetId')
        ? value.agentPresetId
        : routine.agentPresetId,
      toolApprovalMode: Object.prototype.hasOwnProperty.call(input, 'toolApprovalMode')
        ? value.toolApprovalMode
        : routine.toolApprovalMode,
      nextRunAt: changed ? nextRunAt(value.schedule, this.now()) : routine.nextRunAt,
      timeZone: changed ? this.zone() : routine.timeZone,
    });
  }
  /** Links or detaches an outward Bot ID (strictly 1-to-1) without altering schedule, history, or enabled state. */
  attachBot(id: string, botId: string | undefined) {
    const routine = this.get(id);
    if (routine.botId === botId) return routine;
    if (botId !== undefined) {
      const conflict = this.workspace.store
        .list<Routine>('routine', undefined, 10000)
        .find((other) => other.id !== id && other.botId === botId);
      if (conflict) throw new Error('该 Bot 已绑定其他定时任务。');
      routine.botId = botId;
    } else {
      delete routine.botId;
    }
    return this.save(routine);
  }
  setEnabled(id: string, enabled: boolean) {
    const routine = this.get(id);
    // Time deliberately paused is not a missed run.
    if (enabled && !routine.enabled) this.plan(routine, this.now());
    routine.enabled = enabled;
    if (enabled) this.cancelled.delete(id);
    if (!enabled) this.cancelPending(routine);
    return this.save(routine);
  }
  remove(id: string) {
    const routine = this.get(id);
    this.cancelPending(routine);
    // With the routine gone nothing would end a wait for an approval nobody gives; a run that executes still finishes.
    const run = current(routine);
    if (run && forOwner.has(run.status))
      try {
        this.workspace.cancel(run.workflowId);
      } catch {
        /* It has moved on; it finishes like any started run. */
      }
    this.workspace.store.db.prepare("DELETE FROM workspace_records WHERE kind='routine' AND id=?").run(id);
    for (const key of Object.values(noticeKeys(id))) this.workspace.controller.inbox.resolve('routine', key);
  }
  /** Stops the routine's current run, started or not. The next run still starts on time. */
  stop(id: string) {
    const routine = this.get(id);
    const run = current(routine);
    if (this.launching.has(id)) this.stopped.add(id);
    else if (run?.workflowId && active.has(run.status)) this.workspace.cancel(run.workflowId);
    return this.get(id);
  }
  private cancelPending(routine: Routine) {
    if (this.launching.has(routine.id)) this.cancelled.add(routine.id);
    const run = current(routine);
    const workflow = run?.workflowId ? this.workspace.store.get<Workflow>('workflow', run.workflowId) : undefined;
    if (workflow && isUnstartedQueueItem(workflow)) {
      this.workspace.cancel(workflow.id);
      run!.status = 'cancelled';
    }
  }
  async tick() {
    if (this.closed) return;
    // The digest runs beside the routines: a delivery that never returns must not hold them up.
    const digest = Promise.resolve()
      .then(() => this.backgroundTick?.())
      .catch((error) => console.error('Scheduled digest:', error));
    try {
      for (const item of this.workspace.store.list<Routine>('routine', undefined, 10000)) {
        if (this.closed) return;
        const stored = this.workspace.store.get<Routine>('routine', item.id);
        if (stored) await this.due(this.refresh(stored));
      }
    } finally {
      await digest;
    }
  }
  private async due(routine: Routine) {
    const now = this.now();
    this.followZone(routine, now);
    const period = routine.schedule.type === 'interval' ? routine.schedule.hours * hour : 8 * 24 * hour;
    if (Date.parse(routine.nextRunAt) - now.getTime() > period) {
      this.plan(routine, now);
      this.save(routine);
    }
    const dueAt = Date.parse(routine.nextRunAt);
    const isDue = routine.enabled && dueAt <= now.getTime();
    const last = current(routine);
    // Nobody is there to approve an unattended run: a waiting run ends when the next one is due, or after a while.
    if (
      last &&
      waiting.has(last.status) &&
      !this.launching.has(routine.id) &&
      (isDue || now.getTime() - Date.parse(last.waitingSince ?? last.at) >= ROUTINE_WAIT_HOURS * hour) &&
      this.endable(last)
    )
      this.endWait(routine, last);
    if (!isDue || this.launching.has(routine.id)) return;
    const slot = latestSlot(routine.schedule, dueAt, now.getTime());
    const limit = routine.lateLimitHours ?? DEFAULT_ROUTINE_LATE_HOURS;
    if (now.getTime() - slot > limit * hour)
      return this.skip(routine, slot, `应用没在运行或电脑在睡眠，这次晚了超过 ${limit} 小时，已跳过；下次按时运行。`);
    if (last && active.has(last.status)) return this.skip(routine, slot, '上一次运行还没结束，这次跳过。');
    try {
      await this.run(routine);
    } catch {
      /* Failure is retained in history; other routines still run. */
    }
  }
  /** A calendar time follows the computer's time zone: a run planned in the old zone moves to the new one. */
  private followZone(routine: Routine, now: Date) {
    const zone = this.zone();
    if (routine.timeZone === zone) return;
    if (routine.timeZone && routine.schedule.type !== 'interval' && Date.parse(routine.nextRunAt) > now.getTime())
      routine.nextRunAt = nextRunAt(routine.schedule, now);
    routine.timeZone = zone;
    this.save(routine);
  }
  /**
   * A run that waits for the absent owner, or that has not started. A started run that waits to retry (a rate or
   * resource limit) has work in progress and resumes by itself: it is left alone and the due time is skipped.
   */
  private endable(run: RoutineRun) {
    if (forOwner.has(run.status)) return true;
    const workflow = run.workflowId ? this.workspace.store.get<Workflow>('workflow', run.workflowId) : undefined;
    return !!workflow && isUnstartedQueueItem(workflow);
  }
  /** Ends a run that is still waiting. One that cannot be cancelled stays, and later times are skipped. */
  private endWait(routine: Routine, run: RoutineRun) {
    try {
      this.workspace.cancel(run.workflowId);
    } catch {
      return;
    }
    Object.assign(run, { status: 'cancelled', reason: waitReasons[run.status], waitingSince: undefined });
    this.save(routine);
    this.report(routine, run, true);
  }
  /** Records a scheduled time that did not run. Repeats of the same reason replace each other. */
  private skip(routine: Routine, slot: number, reason: string) {
    const run: RoutineRun = { at: new Date(slot).toISOString(), workflowId: '', status: 'skipped', reason };
    const last = routine.history.at(-1);
    this.plan(routine, this.now(), routine.nextRunAt);
    routine.history = [
      ...(last?.status === 'skipped' && last.reason === reason ? routine.history.slice(0, -1) : routine.history),
      run,
    ].slice(-50);
    this.save(routine);
    this.report(routine, run);
  }
  runNow(id: string, request?: RoutineRunRequest): Promise<Routine> {
    if (this.closed) return Promise.reject(new Error('应用正在关闭。'));
    return this.run(this.get(id), request?.text.trim() ? request : undefined);
  }
  private run(routine: Routine, request?: RoutineRunRequest): Promise<Routine> {
    const id = routine.id;
    if (this.launching.has(id) || active.has(current(routine)?.status ?? ''))
      return Promise.reject(new Error('上一次运行还没结束'));
    // Reserve before the first await and before dispatch. Restart cannot replay the missed window.
    const now = this.now();
    routine.lastRunAt = now.toISOString();
    this.plan(routine, now, routine.nextRunAt);
    const summary = (request?.label?.trim() || request?.text.trim())
      ?.replace(/\s+/g, ' ')
      .slice(0, ROUTINE_REQUEST_SUMMARY);
    routine.history = [
      ...routine.history,
      { at: now.toISOString(), workflowId: '', status: 'starting' as const, ...(summary ? { request: summary } : {}) },
    ].slice(-50);
    this.workspace.controller.store.durable(() => this.save(routine));
    const promise = this.launch(routine, request).finally(() => {
      this.launching.delete(id);
      this.cancelled.delete(id);
      this.stopped.delete(id);
    });
    this.launching.set(id, promise);
    return promise;
  }
  private async launch(routine: Routine, request?: RoutineRunRequest) {
    const halted = () => this.cancelled.has(routine.id) || this.stopped.has(routine.id);
    const at = routine.lastRunAt!;
    const record = routine.history.at(-1)!;
    const persist = () => {
      // Editing, pausing or deleting during dispatch must not be undone by an old snapshot.
      const current = this.workspace.store.get<Routine>('routine', routine.id);
      if (!current) return routine;
      const index = current.history.length - 1;
      if (current.history[index]?.at === at) current.history[index] = record;
      if (current.projectPath === routine.projectPath) {
        current.projectId = routine.projectId;
        current.lastConversationId = routine.lastConversationId;
        current.lastConversationDate = routine.lastConversationDate;
      }
      return this.save(current);
    };
    try {
      // Snapshot initial Bot policy before any async project/conversation awaits so mid-launch widening cannot escalate.
      const initialPolicy = routine.botId ? this.botLaunchPolicy?.(routine) : undefined;
      if (routine.projectId) {
        const bound = this.workspace.store.get<Project>('project', routine.projectId);
        if (!bound || bound.removedAt || this.workspace.store.get('project-purge', routine.projectId))
          throw new Error('已关联的项目已移除或清空，请重新选择项目后再运行。');
      }
      const date = this.now();
      const day = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
      const topic = record.request && record.request.length > 40 ? `${record.request.slice(0, 40)}…` : record.request;
      const title = `${routine.name} · ${topic || day}`;
      const project = routine.projectPath
        ? await this.workspace.createProject(routine.projectPath)
        : routine.projectId
          ? this.workspace.store.get<Project>('project', routine.projectId)
          : undefined;
      if (routine.projectId) {
        const owner = this.workspace.store.get<Project>('project', routine.projectId);
        if (!owner || owner.removedAt || this.workspace.store.get('project-purge', routine.projectId))
          throw new Error('已关联的项目已移除或清空，请重新选择项目后再运行。');
      }
      const latest = this.workspace.store.get<Routine>('routine', routine.id);
      if (!latest || (routine.enabled && !latest.enabled)) {
        record.status = 'cancelled';
        return persist();
      }
      if (project?.removedAt) throw new Error('项目已从列表移除');
      if (halted()) {
        record.status = 'cancelled';
        return persist();
      }
      // A one-off request is its own topic, so it never joins the day's scheduled conversation.
      const previous =
        !request && routine.lastConversationDate === day && routine.lastConversationId
          ? this.workspace.store.get<Conversation>('conversation', routine.lastConversationId)
          : undefined;
      // A chat switched to another mode (Hybrid, group, …) would run the routine on that mode's terms.
      const conversation =
        previous && !previous.deletedAt && !previous.workMode && previous.projectId === project?.id
          ? previous
          : project
            ? this.workspace.createConversation(project.id, title)
            : await this.workspace.createGeneralConversation(title);
      routine.projectId = conversation.projectId;
      // Nor does it become the day's conversation: the next scheduled run goes back to the day chat.
      if (!request) {
        routine.lastConversationId = conversation.id;
        routine.lastConversationDate = day;
      }
      record.conversationId = conversation.id;
      persist();
      if (halted()) {
        record.status = 'cancelled';
        return persist();
      }
      // Re-read the stored routine immediately before dispatch so concurrent downgrades, pauses, or project edits apply.
      const fresh = this.workspace.store.get<Routine>('routine', routine.id);
      if (
        !fresh ||
        (routine.enabled && !fresh.enabled) ||
        fresh.projectPath !== routine.projectPath ||
        fresh.botId !== routine.botId
      ) {
        record.status = 'cancelled';
        return persist();
      }
      const freshPolicy = fresh.botId ? this.botLaunchPolicy?.(fresh) : undefined;
      const untrusted = initialPolicy?.untrustedContent === true || freshPolicy?.untrustedContent === true;
      const effectivePermission: 'read-only' | 'workspace-write' =
        untrusted ||
        routine.permissionMode === 'read-only' ||
        fresh.permissionMode === 'read-only' ||
        initialPolicy?.permissionMode === 'read-only' ||
        freshPolicy?.permissionMode === 'read-only'
          ? 'read-only'
          : 'workspace-write';
      // When freshPolicy explicitly supplies agentPresetId (including undefined for a deleted custom preset),
      // respect it instead of falling back to a stale deleted routine.agentPresetId.
      const effectivePresetId =
        freshPolicy !== undefined && Object.prototype.hasOwnProperty.call(freshPolicy, 'agentPresetId')
          ? freshPolicy.agentPresetId
          : (fresh.agentPresetId ?? routine.agentPresetId);
      const effectiveApproval: 'ask' | undefined =
        routine.toolApprovalMode === 'ask' ||
        fresh.toolApprovalMode === 'ask' ||
        initialPolicy?.toolApprovalMode === 'ask' ||
        freshPolicy?.toolApprovalMode === 'ask'
          ? 'ask'
          : undefined;
      const input: MessageInput = {
        content: request ? `${fresh.prompt}\n\n本次请求：\n${request.text.trim()}` : fresh.prompt,
        ...(request?.uiLocale ? { uiLocale: request.uiLocale } : {}),
        mode: 'chat',
        permissionMode: effectivePermission,
        explicitWrite: effectivePermission === 'workspace-write',
        executionPolicy: 'cli-first',
        runtimeId: fresh.executor || undefined,
        model: fresh.model || undefined,
        effort: fresh.effort || undefined,
        ...(effectivePresetId ? { agentPresetId: effectivePresetId } : {}),
        ...(effectiveApproval ? { toolApprovalMode: effectiveApproval } : {}),
        ...(untrusted ? { untrustedContent: true } : {}),
        // Bot-wired scheduled runs carry backgroundTrigger so AGENTS.md's non-recursion rule always applies.
        ...(fresh.botId || this.botLaunchPolicy
          ? { backgroundTrigger: { kind: 'schedule' as const, id: routine.id } }
          : {}),
        routineId: routine.id,
        queue: true,
      };
      const { workflow } = await this.workspace.send(conversation.id, input, undefined, undefined, {
        unattended: true,
      });
      Object.assign(record, {
        workflowId: workflow.id,
        status: workflow.status,
        reason: workflow.scheduling?.reason,
        ...(waiting.has(workflow.status) ? { waitingSince: this.now().toISOString() } : {}),
      });
      if (this.stopped.has(routine.id)) {
        try {
          this.workspace.cancel(workflow.id);
          record.status = 'cancelled';
        } catch {
          /* It has ended already; the next refresh records how. */
        }
      } else if (this.cancelled.has(routine.id)) this.cancelPending(routine);
    } catch (error) {
      record.status = 'failed';
      record.reason = error instanceof Error ? error.message : '请求失败';
    }
    const saved = persist();
    // A routine deleted meanwhile has no page to point to, and its notices were resolved with it.
    if (record.status === 'failed' && this.workspace.store.get('routine', routine.id)) this.report(saved, record);
    return saved;
  }
}
