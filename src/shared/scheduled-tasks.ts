import type { Workflow } from './types.ts';

export type RoutineSchedule =
  | { type: 'daily' | 'weekdays'; time: string }
  | { type: 'weekly'; time: string; weekday: number }
  | { type: 'interval'; hours: number };
/** A run more than this many hours past its time is skipped, not caught up, unless the routine sets its own limit. */
export const DEFAULT_ROUTINE_LATE_HOURS = 6;
/** A run that nobody approves or that waits for the machine is cancelled after this long, or when the next run is due. */
export const ROUTINE_WAIT_HOURS = 12;
export type RoutineInput = {
  name: string;
  prompt: string;
  schedule: RoutineSchedule;
  permissionMode: 'read-only' | 'workspace-write';
  projectPath?: string;
  executor?: string;
  model?: string;
  effort?: string;
  /** Hours late after which a missed run is skipped; absent = DEFAULT_ROUTINE_LATE_HOURS. */
  lateLimitHours?: number;
  /** Optional AgentPreset ID applied on launch; roles can only narrow permissions, never widen them. */
  agentPresetId?: string;
  /** Narrow-only tool approval override; only 'ask' is permitted so global 'ask' can never be weakened. */
  toolApprovalMode?: 'ask';
};
export type RoutineRun = {
  at: string;
  workflowId: string;
  conversationId?: string;
  status: Workflow['status'] | 'starting' | 'skipped';
  reason?: string;
  /** The executor and model that actually ran, which failover may have changed from the routine's own. */
  executor?: string;
  model?: string;
  /** When the run began its current wait; the wait limit counts from here, not from the start. */
  waitingSince?: string;
  /** The opening of a one-off request the user started from the Bot workspace; absent for plain runs. */
  request?: string;
};
/** A one-off request added to a manual run: it gets its own conversation and replies in the given interface language. */
export type RoutineRunRequest = {
  text: string;
  /** A short summary shown in the recent-runs list and the conversation title; defaults to the text. */
  label?: string;
  uiLocale?: import('./i18n/index.ts').Locale;
};
/** How much of a request the run history keeps for the recent-runs list. */
export const ROUTINE_REQUEST_SUMMARY = 160;
export type Routine = RoutineInput & {
  id: string;
  /** Optional Bot record attached outward via ScheduledTasks.attachBot() (service-owned; never in public RoutineInput). */
  botId?: string;
  enabled: boolean;
  createdAt: string;
  lastRunAt?: string;
  projectId?: string;
  lastConversationId?: string;
  lastConversationDate?: string;
  nextRunAt: string;
  /** The time zone nextRunAt was computed in; a calendar time is recomputed when the zone changes. */
  timeZone?: string;
  history: RoutineRun[];
};
