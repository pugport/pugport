import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { listAgentPresets, type AgentPreset } from '../shared/agent-presets.ts';
import {
  botLimits,
  builtinBotTemplates,
  deriveBotStatus,
  findBotTemplate,
  isAcceptedBotAvatar,
  normalizeBotAvatar,
  resolveBotAvatar,
  type Bot,
  type BotCreateInput,
  type BotDelivery,
  type BotErrorCode,
  type BotRecentRun,
  type BotRunResponse,
  type BotTemplateId,
  type BotTrigger,
  type BotUpdateInput,
  type BotView,
} from '../shared/bots.ts';
import { externalAgentIds, type ExternalAgentId, type ExternalAgentView } from '../shared/external-agents.ts';
import { isLocale, type Locale } from '../shared/i18n/index.ts';
import type { Routine, RoutineInput } from '../shared/scheduled-tasks.ts';
import type { SlackBotBinding, SlackGatewayView } from '../shared/slack-gateway.ts';
import type { ConversationMessage, Project, Workflow } from '../shared/types.ts';
import { invalidExternalAgentConfigMessage } from './external-agents/config.ts';
import type { ExternalAgents } from './external-agents/service.ts';
import type { ExternalEvent, ExternalEvents } from './external-events.ts';
import { routineScheduleSchema, type BotLaunchPolicy, type ScheduledTasks } from './scheduled-tasks.ts';
import type {
  SlackBotDispatchRecord,
  SlackBotMatch,
  SlackBotResolver,
  SlackEventBotRecord,
  SlackGateway,
} from './slack-gateway.ts';
import type { WorkspaceStore } from './workspace-store.ts';

const BOT_KIND = 'bot';
const TOMBSTONE_KIND = 'bot-tombstone';
const BOT_RUN_KIND = 'bot-run';
const SLACK_EVENT_BOT_KIND = 'slack-event-bot';

const deliverySchema: z.ZodType<BotDelivery> = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('conversation') }).strict(),
  z.object({ kind: z.literal('slack'), channel: z.string().trim().max(botLimits.slackChannel) }).strict(),
]);

const templateIds = builtinBotTemplates.map((template) => template.id) as [BotTemplateId, ...BotTemplateId[]];
/** Accepts the 10 Pug ids plus known legacy ids from older clients, and stores only the Pug id. */
const avatarEnum = z
  .string()
  .trim()
  .refine((value) => isAcceptedBotAvatar(value), { message: 'Unknown Bot avatar' })
  .transform((value) => normalizeBotAvatar(value)!);

const optionalShortText = (max: number) => z.string().trim().max(max).optional();
const nullableShortText = (max: number) => z.string().trim().max(max).nullable().optional();

export const botCreateSchema = z
  .object({
    templateId: z.enum(templateIds).optional(),
    name: optionalShortText(botLimits.name),
    avatar: avatarEnum.optional(),
    description: optionalShortText(botLimits.description),
    enabled: z.boolean().optional(),
    presetId: optionalShortText(80),
    projectId: optionalShortText(200),
    projectPath: optionalShortText(1000),
    external: z.enum(externalAgentIds).optional(),
    trigger: z.enum(['schedule', 'slack', 'external']).optional(),
    delivery: deliverySchema.optional(),
    slackChannel: optionalShortText(botLimits.slackChannel),
    schedule: routineScheduleSchema.optional(),
    prompt: optionalShortText(botLimits.prompt),
    permissionMode: z.enum(['read-only', 'workspace-write']).optional(),
    requireConfirmation: z.boolean().optional(),
    executor: optionalShortText(1000),
    model: optionalShortText(1000),
    effort: optionalShortText(1000),
  })
  .strict();

export const botUpdateSchema = z
  .object({
    name: z.string().trim().min(1).max(botLimits.name).optional(),
    avatar: avatarEnum.optional(),
    description: nullableShortText(botLimits.description),
    enabled: z.boolean().optional(),
    presetId: z.string().trim().min(1).max(80).optional(),
    projectId: nullableShortText(200),
    projectPath: nullableShortText(1000),
    delivery: deliverySchema.optional(),
    slackChannel: nullableShortText(botLimits.slackChannel),
    schedule: routineScheduleSchema.optional(),
    prompt: z.string().trim().min(1).max(botLimits.prompt).optional(),
    permissionMode: z.enum(['read-only', 'workspace-write']).optional(),
    requireConfirmation: z.boolean().optional(),
    executor: nullableShortText(1000),
    model: nullableShortText(1000),
    effort: nullableShortText(1000),
  })
  .strict();

/** A manual run may carry a one-off request from the Bot workspace; an empty body keeps the plain run. */
export const botRunRequestSchema = z
  .object({
    request: z.string().trim().max(botLimits.prompt).optional(),
    label: z.string().trim().max(botLimits.name).optional(),
    uiLocale: z.custom<Locale>(isLocale).optional(),
  })
  .strict();

export class BotError extends Error {
  constructor(
    readonly status: number,
    readonly code: BotErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'BotError';
  }
}

type BotTombstone = {
  id: string;
  deletedAt: string;
};

type BotRunLink = SlackBotDispatchRecord;

const activeStatuses = new Set([
  'starting',
  'queued',
  'planning',
  'running',
  'waiting-resource',
  'waiting-approval',
  'waiting-confirmation',
]);

export interface BotsDependencies {
  store: WorkspaceStore;
  scheduledTasks: ScheduledTasks;
  customPresets?: () => readonly AgentPreset[];
  externalAgents?: Pick<ExternalAgents, 'list' | 'view' | 'update'>;
  slackGateway?: Pick<SlackGateway, 'view'> & Partial<Pick<SlackGateway, 'setBots'>>;
  externalEvents?: Pick<ExternalEvents, 'list'>;
  /** Called after a Slack Bot binding is created, changed, toggled or deleted, e.g. to re-send it to the Slack node. */
  onSlackBindingsChanged?: (bindings: SlackHandoverBinding[]) => void;
  now?: () => Date;
}

export type SlackHandoverBinding = { botId: string; channel?: string; enabled: boolean; presetId?: string };

const invalidExternalConfigReason = invalidExternalAgentConfigMessage.replace(/。$/, '');

function isKnownExternalValidationError(error: unknown): error is Error {
  if (!(error instanceof Error)) return false;
  return error.message === invalidExternalAgentConfigMessage || error.message === '开启前要先确认风险提示。';
}

/**
 * Thin Bot binding service (zero parallel scheduler or gateway).
 * Owns Bot CRUD, idempotent 1-to-1 auto-migration of Routines and ExternalAgents,
 * outward botId policy/resolver hooks, and live status derivation from workflows.
 */
export class BotsService {
  private readonly now: () => Date;
  private creatingRoutineForBot = false;
  private slackSignature?: string;

  constructor(private readonly deps: BotsDependencies) {
    this.now = deps.now ?? (() => new Date());
    // Attach outward hooks once so ScheduledTasks and SlackGateway enforce Bot ceilings automatically.
    deps.scheduledTasks.botLaunchPolicy = this.launchPolicy();
    deps.scheduledTasks.onCreated = () => {
      if (!this.creatingRoutineForBot) this.reconcile();
    };
    deps.slackGateway?.setBots?.(this.slackResolver());
    this.reconcile();
    this.slackSignature = JSON.stringify(this.slackHandoverBindings());
  }

  private presets(): AgentPreset[] {
    return listAgentPresets(this.deps.customPresets?.() ?? []);
  }

  private requirePreset(id: string): AgentPreset {
    const preset = this.presets().find((item) => item.id === id);
    if (!preset) throw new BotError(422, 'invalid_preset', '所选角色不存在，请重新选择。');
    return preset;
  }

  private storedBots(): Bot[] {
    return this.deps.store.list<Bot>(BOT_KIND, undefined, 10_000);
  }

  private saveBot(bot: Bot): Bot {
    this.deps.store.save(BOT_KIND, bot.id, bot.id, bot);
    if (bot.trigger === 'slack') this.slackBindingsChanged();
    return bot;
  }

  private deleteBot(bot: Pick<Bot, 'id' | 'trigger'>) {
    this.deps.store.deleteRecord(BOT_KIND, bot.id);
    if (bot.trigger === 'slack') this.slackBindingsChanged();
  }

  /** Tells the observer only when what a Slack node would apply actually changed (not on name or avatar edits). */
  private slackBindingsChanged() {
    if (!this.deps.onSlackBindingsChanged) return;
    const bindings = this.slackHandoverBindings();
    const signature = JSON.stringify(bindings);
    if (signature === this.slackSignature) return;
    this.slackSignature = signature;
    this.deps.onSlackBindingsChanged(bindings);
  }

  private hasTombstone(id: string): boolean {
    return !!this.deps.store.get<BotTombstone>(TOMBSTONE_KIND, id);
  }

  private writeTombstone(id: string) {
    this.deps.store.save(TOMBSTONE_KIND, id, id, { id, deletedAt: this.now().toISOString() } satisfies BotTombstone);
  }

  private clearTombstone(id: string) {
    this.deps.store.deleteRecord(TOMBSTONE_KIND, id);
  }

  private routineForBot(botId: string, routines = this.deps.scheduledTasks.list()): Routine | undefined {
    return routines.find((routine) => routine.botId === botId);
  }

  private projectIdForPath(projectPath: string): string | undefined {
    return this.deps.store
      .list<Project>('project', undefined, 10_000)
      .find((project) => !project.removedAt && project.path === projectPath)?.id;
  }

  private resolveProject(projectId?: string, projectPath?: string): { projectId?: string; projectPath?: string } {
    const trimmedId = projectId?.trim() || undefined;
    const trimmedPath = projectPath?.trim() || undefined;
    if (trimmedPath && !isAbsolute(trimmedPath)) {
      throw new BotError(422, 'project_required', '请填写项目文件夹的绝对路径。');
    }
    if (trimmedId) {
      const project = this.deps.store.get<Project>('project', trimmedId);
      if (project && !project.removedAt && project.path) {
        if (!trimmedPath || trimmedPath === project.path) {
          return { projectId: project.id, projectPath: project.path };
        }
      } else if (!trimmedPath) {
        throw new BotError(422, 'project_required', '所选项目不存在或已移除，请重新选择。');
      }
    }
    if (trimmedPath) {
      return { projectId: this.projectIdForPath(trimmedPath), projectPath: trimmedPath };
    }
    return {};
  }

  private validateDelivery(trigger: BotTrigger, delivery: BotDelivery) {
    if (trigger === 'slack' && delivery.kind !== 'slack') {
      throw new BotError(422, 'invalid_input', 'Slack Bot 只能回复到 Slack。');
    }
    if (trigger !== 'slack' && delivery.kind === 'slack') {
      throw new BotError(422, 'invalid_input', '定时与外部 Bot 仅支持投递到对话。');
    }
  }

  private syncProjectIdFromRoutine(bot: Bot, routine: Routine): boolean {
    if (routine.projectId) {
      if (bot.projectId !== routine.projectId) {
        bot.projectId = routine.projectId;
        return true;
      }
      return false;
    }
    if (!routine.projectPath) {
      if (bot.projectId !== undefined) {
        bot.projectId = undefined;
        return true;
      }
      return false;
    }
    const current = bot.projectId ? this.deps.store.get<Project>('project', bot.projectId) : undefined;
    if (current && !current.removedAt && current.path === routine.projectPath) return false;
    const matched = this.projectIdForPath(routine.projectPath);
    if (bot.projectId !== matched) {
      bot.projectId = matched;
      return true;
    }
    return false;
  }

  /**
   * Idempotent 1-to-1 auto-migration from existing Routines and added/enabled ExternalAgents.
   * Respects tombstones so deleted Bots are never resurrected, and never overwrites user edits.
   */
  reconcile() {
    const routines = this.deps.scheduledTasks.list();
    const routineByBotId = new Map<string, Routine>();
    const nowIso = this.now().toISOString();

    for (const routine of routines) {
      const botId = routine.botId || `bot:routine:${routine.id}`;
      if (!routineByBotId.has(botId)) routineByBotId.set(botId, routine);
      if (this.hasTombstone(botId)) continue;
      const existing = this.deps.store.get<Bot>(BOT_KIND, botId);
      if (!existing) {
        const syncedProjectId =
          routine.projectId ?? (routine.projectPath ? this.projectIdForPath(routine.projectPath) : undefined);
        const bot: Bot = {
          id: botId,
          name: routine.name,
          avatar: 'planner',
          enabled: routine.enabled,
          presetId: routine.agentPresetId ?? (routine.permissionMode === 'read-only' ? 'investigation' : 'standard'),
          ...(syncedProjectId ? { projectId: syncedProjectId } : {}),
          delivery: { kind: 'conversation' },
          trigger: 'schedule',
          origin: 'migrated-routine',
          ...(routine.toolApprovalMode === 'ask' ? { requireConfirmation: true } : {}),
          createdAt: routine.createdAt || nowIso,
          updatedAt: routine.createdAt || nowIso,
        };
        this.saveBot(bot);
      } else {
        // Routine is the enabled and project-binding source of truth for scheduled Bots.
        let changed = false;
        if (existing.enabled !== routine.enabled) {
          existing.enabled = routine.enabled;
          changed = true;
        }
        if (this.syncProjectIdFromRoutine(existing, routine)) {
          changed = true;
        }
        if (changed) {
          existing.updatedAt = nowIso;
          this.saveBot(existing);
        }
      }
      if (routine.botId !== botId) {
        this.deps.scheduledTasks.attachBot(routine.id, botId);
      }
    }

    const externalViews = this.deps.externalAgents?.list() ?? [];
    const externalById = new Map<ExternalAgentId, ExternalAgentView>(externalViews.map((agent) => [agent.id, agent]));

    for (const agent of externalViews) {
      if (!agent.added && !agent.enabled) continue;
      const botId = `bot:external:${agent.id}`;
      if (this.hasTombstone(botId)) continue;
      const existing = this.deps.store.get<Bot>(BOT_KIND, botId);
      if (!existing) {
        this.saveBot({
          id: botId,
          name: agent.name,
          avatar: agent.id === 'grok-bot' ? 'researcher' : 'scout',
          enabled: agent.enabled,
          presetId: 'investigation',
          external: agent.id,
          delivery: { kind: 'conversation' },
          trigger: 'external',
          origin: 'migrated-external',
          description: agent.description,
          createdAt: nowIso,
          updatedAt: nowIso,
        });
      } else if (existing.enabled !== agent.enabled) {
        existing.enabled = agent.enabled;
        existing.updatedAt = nowIso;
        this.saveBot(existing);
      }
    }

    // Remove orphaned Bots whose underlying Routine or ExternalAgent was removed outside BotsService.
    for (const bot of this.storedBots()) {
      if (bot.trigger === 'schedule' && !routineByBotId.has(bot.id)) {
        this.deps.store.deleteRecord(BOT_KIND, bot.id);
        continue;
      }
      if (bot.trigger === 'external' && bot.external && this.deps.externalAgents) {
        const agent = externalById.get(bot.external);
        const configInvalid = !!agent?.reason && agent.reason === invalidExternalConfigReason;
        if (!configInvalid && (!agent || (!agent.added && !agent.enabled))) {
          this.deps.store.deleteRecord(BOT_KIND, bot.id);
        }
      }
    }
  }

  /** Policy hook for ScheduledTasks: narrows (never widens) permissions and enforces confirmation mode. */
  launchPolicy(): (routine: Routine) => BotLaunchPolicy | undefined {
    return (routine) => {
      if (!routine.botId) return undefined;
      const bot = this.deps.store.get<Bot>(BOT_KIND, routine.botId);
      if (!bot) return undefined;
      const template = findBotTemplate(bot.templateId);
      const preset = this.presets().find((item) => item.id === bot.presetId);
      const routinePreset = routine.agentPresetId
        ? this.presets().find((item) => item.id === routine.agentPresetId)
        : undefined;
      // Missing deleted custom preset or read-only routine preset falls back conservatively to read-only.
      const readOnly =
        routine.permissionMode === 'read-only' ||
        !preset ||
        preset.permissionMode === 'read-only' ||
        routinePreset?.permissionMode === 'read-only' ||
        template?.access === 'read-only' ||
        template?.access === 'draft-only';
      const requireConfirmation = bot.requireConfirmation ?? template?.requireConfirmation ?? false;
      return {
        agentPresetId: preset ? preset.id : undefined,
        permissionMode: readOnly ? 'read-only' : 'workspace-write',
        ...(requireConfirmation ? { toolApprovalMode: 'ask' as const } : {}),
      };
    };
  }

  /** Slack Bot bindings with their roles, handed to the device node chosen to run Slack. */
  slackHandoverBindings(): SlackHandoverBinding[] {
    return this.storedBots()
      .filter((bot) => bot.trigger === 'slack')
      .map((bot) => ({
        botId: bot.id,
        ...(bot.slackChannel?.trim() ? { channel: bot.slackChannel.trim() } : {}),
        enabled: bot.enabled,
        ...(bot.presetId ? { presetId: bot.presetId } : {}),
      }));
  }

  /** Outward resolver for SlackGateway: matches channel-specific Bot first, else channel-mention default Bot. */
  slackResolver(): SlackBotResolver {
    return {
      resolve: ({ channel, dm }) => {
        const slackBots = this.storedBots().filter((bot) => bot.trigger === 'slack');
        const exact = slackBots.find((bot) => (bot.slackChannel ?? '').trim() === channel);
        // Never let a workspace-wide default Slack Q&A Bot hijack or drop owner DMs.
        if (dm && !exact) return undefined;
        const fallback = slackBots.find((bot) => !(bot.slackChannel ?? '').trim());
        const matched = exact ?? fallback;
        if (!matched) return undefined;
        return {
          botId: matched.id,
          enabled: matched.enabled,
          presetId: matched.presetId,
          // Slack Q&A Bots always run read-only and tool-less/untrusted so they never read local files.
          forceReadOnly: true,
          forceUntrusted: true,
        };
      },
      bindings: (): SlackBotBinding[] =>
        this.storedBots()
          .filter((bot) => bot.trigger === 'slack')
          .map((bot) => ({
            botId: bot.id,
            ...(bot.slackChannel?.trim() ? { channel: bot.slackChannel.trim() } : {}),
            enabled: bot.enabled,
          })),
      onDispatch: (record: SlackBotDispatchRecord) => {
        this.deps.store.save(BOT_RUN_KIND, `${record.botId}:${record.workflowId}`, record.botId, record);
      },
    };
  }

  private externalMessagesFor(agentId: ExternalAgentId): ConversationMessage[] {
    try {
      const rows = this.deps.store.db
        .prepare(
          `SELECT m.value FROM workspace_records m
           JOIN workspace_records c
             ON c.kind = 'conversation' AND c.id = m.owner
           WHERE m.kind = 'message'
             AND json_extract(m.value, '$.externalAgent.agentId') = ?
             AND json_extract(c.value, '$.deletedAt') IS NULL
             AND json_extract(c.value, '$.archivedAt') IS NULL
             AND json_extract(c.value, '$.closedAt') IS NULL
             AND COALESCE(json_extract(c.value, '$.incognito'), 0) = 0
           ORDER BY m.updated_at DESC
           LIMIT 20`,
        )
        .all(agentId) as Array<{ value: string }>;
      return rows.map((row) => JSON.parse(row.value) as ConversationMessage);
    } catch {
      return [];
    }
  }

  private buildView(
    bot: Bot,
    context: {
      routinesByBotId: Map<string, Routine>;
      externalById: Map<ExternalAgentId, ExternalAgentView>;
      slackView?: SlackGatewayView;
      slackChannelOwners: Map<string, string>;
      slackEvents: readonly ExternalEvent[];
      slackEventBotIds: Map<string, string | null>;
    },
  ): BotView {
    const routine = context.routinesByBotId.get(bot.id);
    const externalAgent = bot.external ? context.externalById.get(bot.external) : undefined;
    const preset = this.presets().find((item) => item.id === bot.presetId);
    const template = findBotTemplate(bot.templateId);
    const workflows: Workflow[] = [];
    const recentRuns: BotRecentRun[] = [];
    let pendingSlackApprovals = 0;
    let externalNeedsUser = false;

    if (routine) {
      const historyReversed = [...routine.history].reverse().slice(0, 20);
      for (const run of historyReversed) {
        const workflow = run.workflowId ? this.deps.store.get<Workflow>('workflow', run.workflowId) : undefined;
        if (workflow) workflows.push(workflow);
        recentRuns.push({
          at: run.at,
          workflowId: run.workflowId || undefined,
          conversationId: run.conversationId ?? workflow?.conversationId,
          status: workflow?.status ?? run.status,
          reason: workflow?.error ?? workflow?.scheduling?.reason ?? run.reason,
          executor: run.executor,
          model: run.model,
          ...(run.request ? { request: run.request } : {}),
          source: 'routine',
        });
      }
    }

    if (bot.trigger === 'slack') {
      const links = this.deps.store.list<BotRunLink>(BOT_RUN_KIND, bot.id, 20);
      const seenWorkflows = new Set<string>();
      for (const link of links) {
        const workflow = this.deps.store.get<Workflow>('workflow', link.workflowId);
        if (workflow) workflows.push(workflow);
        seenWorkflows.add(link.workflowId);
        recentRuns.push({
          at: link.at,
          workflowId: link.workflowId,
          conversationId: link.conversationId,
          // Missing/purged workflows are terminal ('interrupted'), never permanently active ('queued').
          status: workflow?.status ?? 'interrupted',
          reason: workflow?.error ?? workflow?.scheduling?.reason,
          source: 'slack',
        });
      }
      const normalizedChannel = (bot.slackChannel ?? '').trim();
      for (const event of context.slackEvents) {
        let belongs = false;
        if (context.slackEventBotIds.has(event.id)) {
          const recordedBotId = context.slackEventBotIds.get(event.id);
          belongs = recordedBotId !== null && recordedBotId === bot.id;
        } else if (normalizedChannel) {
          belongs = event.channel === normalizedChannel;
        } else if (event.scope !== 'dm') {
          const specificOwner = context.slackChannelOwners.get(event.channel);
          belongs = !specificOwner || specificOwner === bot.id;
        }
        if (!belongs) continue;
        if (event.verdict === 'ask-owner' && !event.decision) pendingSlackApprovals++;
        if (event.workflowId && !seenWorkflows.has(event.workflowId)) {
          const workflow = this.deps.store.get<Workflow>('workflow', event.workflowId);
          if (workflow) workflows.push(workflow);
          recentRuns.push({
            at: event.createdAt,
            workflowId: event.workflowId,
            conversationId: event.conversationId,
            status:
              workflow?.status ??
              (event.receipt?.state === 'done'
                ? 'completed'
                : event.receipt?.state === 'failed' || event.receipt?.state === 'rejected'
                  ? 'failed'
                  : 'interrupted'),
            reason: workflow?.error ?? event.reason,
            source: 'slack',
          });
        }
      }
    }

    if (bot.external) {
      const messages = this.externalMessagesFor(bot.external);
      for (const message of messages) {
        const ext = message.externalAgent;
        if (!ext) continue;
        if (ext.status === 'needs-user') externalNeedsUser = true;
        recentRuns.push({
          at: ext.updatedAt || message.createdAt,
          conversationId: message.conversationId,
          status:
            ext.status === 'done'
              ? 'completed'
              : ext.status === 'working'
                ? 'running'
                : ext.status === 'needs-user'
                  ? 'needs-user'
                  : ext.status,
          reason: ext.note,
          source: 'external',
        });
      }
    }

    recentRuns.sort((a, b) => b.at.localeCompare(a.at));
    const boundedRuns = recentRuns.slice(0, 20);
    const effectiveEnabled = routine ? routine.enabled : externalAgent ? externalAgent.enabled : bot.enabled;

    const derived = deriveBotStatus({
      enabled: effectiveEnabled,
      workflows,
      recentRuns: boundedRuns,
      pendingSlackApprovals,
      slackStatus: context.slackView?.status,
      trigger: bot.trigger,
      externalAgent,
      externalNeedsUser,
      now: this.now().getTime(),
    });

    const latestNonSkipped = boundedRuns.find((run) => run.status !== 'skipped');
    const running =
      (latestNonSkipped ? activeStatuses.has(latestNonSkipped.status) : false) || (externalAgent?.queued ?? 0) > 0;

    const effectivePermission: 'read-only' | 'workspace-write' =
      bot.trigger === 'slack' ||
      bot.trigger === 'external' ||
      !preset ||
      template?.access === 'read-only' ||
      template?.access === 'draft-only' ||
      preset.permissionMode === 'read-only'
        ? 'read-only'
        : (routine?.permissionMode ?? 'read-only');

    const project = bot.projectId ? this.deps.store.get<Project>('project', bot.projectId) : undefined;

    return {
      ...bot,
      // Legacy stored avatar ids render as their mapped Pug without rewriting storage.
      avatar: resolveBotAvatar(bot),
      enabled: effectiveEnabled,
      status: derived.status,
      ...(derived.reason ? { statusReason: derived.reason } : {}),
      ...(routine ? { routineId: routine.id, schedule: routine.schedule, prompt: routine.prompt } : {}),
      permissionMode: effectivePermission,
      ...(routine?.projectPath || project?.path ? { projectPath: routine?.projectPath ?? project?.path } : {}),
      ...(routine?.executor ? { executor: routine.executor } : {}),
      ...(routine?.model ? { model: routine.model } : {}),
      ...(routine?.effort ? { effort: routine.effort } : {}),
      ...(routine?.nextRunAt ? { nextRunAt: routine.nextRunAt } : {}),
      ...(routine?.lastRunAt || boundedRuns[0]?.at ? { lastRunAt: routine?.lastRunAt ?? boundedRuns[0]?.at } : {}),
      ...(routine?.lastConversationId || boundedRuns.find((run) => run.conversationId)?.conversationId
        ? {
            lastConversationId:
              routine?.lastConversationId ?? boundedRuns.find((run) => run.conversationId)?.conversationId,
          }
        : {}),
      running,
      ...(externalAgent
        ? {
            externalAgent: {
              id: externalAgent.id,
              name: externalAgent.name,
              kind: externalAgent.kind,
              enabled: externalAgent.enabled,
              available: externalAgent.available,
              ...(externalAgent.reason ? { reason: externalAgent.reason } : {}),
              ...(externalAgent.queued !== undefined ? { queued: externalAgent.queued } : {}),
            },
          }
        : {}),
      ...(bot.trigger === 'slack' || bot.delivery.kind === 'slack'
        ? { slackStatus: context.slackView?.status ?? 'off' }
        : {}),
      recentRuns: boundedRuns,
    };
  }

  private async viewContext() {
    const routines = this.deps.scheduledTasks.list();
    const routinesByBotId = new Map<string, Routine>();
    for (const routine of routines) {
      if (routine.botId && !routinesByBotId.has(routine.botId)) routinesByBotId.set(routine.botId, routine);
    }
    const externalById = new Map<ExternalAgentId, ExternalAgentView>(
      (this.deps.externalAgents?.list() ?? []).map((agent) => [agent.id, agent]),
    );
    const slackView = this.deps.slackGateway ? await this.deps.slackGateway.view().catch(() => undefined) : undefined;
    const slackChannelOwners = new Map<string, string>();
    for (const bot of this.storedBots()) {
      if (bot.trigger === 'slack' && bot.slackChannel?.trim()) {
        slackChannelOwners.set(bot.slackChannel.trim(), bot.id);
      }
    }
    const slackEvents = (this.deps.externalEvents?.list() ?? []).filter((event) => event.source === 'slack');
    const slackEventBotIds = new Map<string, string | null>();
    for (const event of slackEvents) {
      const saved = this.deps.store.get<SlackEventBotRecord | SlackBotMatch>(SLACK_EVENT_BOT_KIND, event.id);
      if (saved) slackEventBotIds.set(event.id, saved.botId ?? null);
    }
    return { routinesByBotId, externalById, slackView, slackChannelOwners, slackEvents, slackEventBotIds };
  }

  async list(): Promise<BotView[]> {
    this.reconcile();
    const context = await this.viewContext();
    const statusOrder = { 'needs-you': 0, working: 1, idle: 2, paused: 3 } as const;
    return this.storedBots()
      .map((bot) => this.buildView(bot, context))
      .sort(
        (a, b) =>
          statusOrder[a.status] - statusOrder[b.status] ||
          a.name.localeCompare(b.name, 'zh-Hans-CN') ||
          a.createdAt.localeCompare(b.createdAt),
      );
  }

  async get(id: string): Promise<BotView> {
    this.reconcile();
    const bot = this.deps.store.get<Bot>(BOT_KIND, id);
    if (!bot) throw new BotError(404, 'not_found', 'Bot 不存在。');
    return this.buildView(bot, await this.viewContext());
  }

  async create(raw: BotCreateInput): Promise<BotView> {
    this.reconcile();
    let parsed: z.infer<typeof botCreateSchema>;
    try {
      parsed = botCreateSchema.parse(raw);
    } catch (error) {
      throw new BotError(422, 'invalid_input', error instanceof Error ? error.message : 'Bot 参数无效。');
    }

    if (this.storedBots().length >= botLimits.count) {
      throw new BotError(422, 'invalid_input', `最多创建 ${botLimits.count} 个 Bot。`);
    }

    const template = parsed.templateId ? findBotTemplate(parsed.templateId) : undefined;
    if (template?.availability === 'connector-required') {
      throw new BotError(
        422,
        'connector_required',
        template.connectorRequired === 'mail'
          ? '此模板需要先连接邮箱连接器，接入后即可启用。'
          : '此模板需要先连接日历连接器，接入后即可启用。',
      );
    }

    const trigger: BotTrigger = parsed.external ? 'external' : (parsed.trigger ?? template?.trigger ?? 'schedule');

    const name = (parsed.name?.trim() || template?.name || '').trim();
    if (!name) throw new BotError(422, 'invalid_input', '请填写 Bot 名称。');

    const presetId = parsed.presetId?.trim() || template?.presetId || 'investigation';
    const preset = this.requirePreset(presetId);

    const requestedPermission = parsed.permissionMode ?? template?.permissionMode ?? 'read-only';
    const templateReadOnly = template?.access === 'read-only' || template?.access === 'draft-only';
    const effectivePermission: 'read-only' | 'workspace-write' =
      trigger === 'slack' || trigger === 'external' || templateReadOnly || preset.permissionMode === 'read-only'
        ? 'read-only'
        : requestedPermission;

    const requireConfirmation =
      parsed.requireConfirmation ?? template?.requireConfirmation ?? effectivePermission === 'workspace-write';

    const { projectId, projectPath } = this.resolveProject(parsed.projectId, parsed.projectPath);
    const slackChannel = (
      parsed.slackChannel ?? (parsed.delivery?.kind === 'slack' ? parsed.delivery.channel : '')
    ).trim();
    const delivery: BotDelivery =
      parsed.delivery ??
      (trigger === 'slack'
        ? { kind: 'slack', channel: slackChannel }
        : (template?.defaultDelivery ?? { kind: 'conversation' }));
    this.validateDelivery(trigger, delivery);
    const nowIso = this.now().toISOString();

    if (trigger === 'slack') {
      const conflict = this.storedBots().find(
        (existing) => existing.trigger === 'slack' && (existing.slackChannel ?? '').trim() === slackChannel,
      );
      if (conflict) {
        throw new BotError(
          409,
          'channel_taken',
          slackChannel ? `频道 ${slackChannel} 已绑定其他 Slack Bot。` : '已有默认 Slack 答疑 Bot，请指定具体频道。',
        );
      }
      const bot: Bot = {
        id: `bot:${randomUUID()}`,
        name,
        avatar: parsed.avatar ?? template?.avatar ?? 'lead',
        description: parsed.description?.trim() || template?.description,
        enabled: parsed.enabled === true,
        presetId: preset.id,
        ...(projectId ? { projectId } : {}),
        delivery: { kind: 'slack', channel: slackChannel },
        trigger: 'slack',
        ...(template ? { templateId: template.id } : {}),
        origin: 'user',
        ...(slackChannel ? { slackChannel } : {}),
        requireConfirmation: false,
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      this.saveBot(bot);
      return this.buildView(bot, await this.viewContext());
    }

    if (trigger === 'external') {
      const external = parsed.external;
      if (!external) throw new BotError(422, 'invalid_input', '请选择要绑定的外部智能体。');
      if (!this.deps.externalAgents) {
        throw new BotError(422, 'invalid_input', '外部智能体暂不可用。');
      }
      const existing = this.storedBots().find((bot) => bot.external === external);
      if (existing) throw new BotError(409, 'external_already_bound', '该外部智能体已存在对应的 Bot。');
      const botId = `bot:external:${external}`;
      const enable = parsed.enabled ?? false;
      try {
        this.deps.externalAgents.update(external, { added: true, enabled: enable });
      } catch (error) {
        if (isKnownExternalValidationError(error)) throw new BotError(422, 'invalid_input', error.message);
        throw error;
      }
      // Clear tombstone only after backing external agent update succeeds.
      this.clearTombstone(botId);
      const bot: Bot = {
        id: botId,
        name,
        avatar: parsed.avatar ?? (external === 'grok-bot' ? 'researcher' : 'scout'),
        description: parsed.description?.trim() || template?.description,
        enabled: enable,
        presetId: preset.id,
        ...(projectId ? { projectId } : {}),
        delivery: { kind: 'conversation' },
        external,
        trigger: 'external',
        origin: 'user',
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      this.saveBot(bot);
      return this.buildView(bot, await this.viewContext());
    }

    const schedule = parsed.schedule ?? template?.defaultSchedule;
    const prompt = (parsed.prompt?.trim() || template?.defaultPrompt || '').trim();
    if (!schedule) throw new BotError(422, 'invalid_input', '定时 Bot 需要设置运行频率。');
    if (!prompt) throw new BotError(422, 'invalid_input', '定时 Bot 需要填写任务说明。');
    if (effectivePermission === 'workspace-write' && !projectPath) {
      throw new BotError(422, 'project_required', '可写入的 Bot 需要选择本地项目文件夹。');
    }
    const botId = `bot:${randomUUID()}`;
    const bot: Bot = {
      id: botId,
      name,
      avatar: parsed.avatar ?? template?.avatar ?? 'planner',
      description: parsed.description?.trim() || template?.description,
      enabled: false,
      presetId: preset.id,
      ...(projectId ? { projectId } : {}),
      delivery: { kind: 'conversation' },
      trigger: 'schedule',
      ...(template ? { templateId: template.id } : {}),
      origin: 'user',
      requireConfirmation,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    this.saveBot(bot);
    let createdRoutineId: string | undefined;
    try {
      const routineInput: RoutineInput = {
        name,
        prompt,
        schedule,
        permissionMode: effectivePermission,
        ...(projectPath ? { projectPath } : {}),
        ...(parsed.executor ? { executor: parsed.executor } : {}),
        ...(parsed.model ? { model: parsed.model } : {}),
        ...(parsed.effort ? { effort: parsed.effort } : {}),
        agentPresetId: preset.id,
        ...(requireConfirmation ? { toolApprovalMode: 'ask' } : {}),
      };
      this.creatingRoutineForBot = true;
      let routine: Routine;
      try {
        routine = this.deps.scheduledTasks.create(routineInput);
      } finally {
        this.creatingRoutineForBot = false;
      }
      createdRoutineId = routine.id;
      this.deps.scheduledTasks.attachBot(routine.id, botId);
      if (parsed.enabled === true) {
        this.deps.scheduledTasks.setEnabled(routine.id, true);
        bot.enabled = true;
        this.saveBot(bot);
      }
    } catch (error) {
      // Roll back both Bot and Routine if creation/attachment fails so no orphan stays behind.
      if (createdRoutineId) {
        try {
          this.deps.scheduledTasks.remove(createdRoutineId);
        } catch {
          /* Routine may already be absent. */
        }
      }
      this.deps.store.deleteRecord(BOT_KIND, botId);
      throw new BotError(422, 'invalid_input', error instanceof Error ? error.message : '无法创建定时任务。');
    }
    return this.buildView(bot, await this.viewContext());
  }

  async update(id: string, raw: BotUpdateInput): Promise<BotView> {
    this.reconcile();
    const existing = this.deps.store.get<Bot>(BOT_KIND, id);
    if (!existing) throw new BotError(404, 'not_found', 'Bot 不存在。');
    let parsed: z.infer<typeof botUpdateSchema>;
    try {
      parsed = botUpdateSchema.parse(raw);
    } catch (error) {
      throw new BotError(422, 'invalid_input', error instanceof Error ? error.message : 'Bot 更新参数无效。');
    }

    const next: Bot = { ...existing };
    if (parsed.name !== undefined) next.name = parsed.name;
    if (parsed.avatar !== undefined) next.avatar = parsed.avatar;
    if (parsed.description !== undefined) next.description = parsed.description || undefined;
    if (parsed.presetId !== undefined) {
      next.presetId = this.requirePreset(parsed.presetId).id;
    }
    // Allow pausing or repairing a Bot whose previously assigned custom preset was deleted;
    // a missing preset conservatively enforces read-only.
    const preset = this.presets().find((item) => item.id === next.presetId);
    const template = findBotTemplate(next.templateId);
    const templateReadOnly = template?.access === 'read-only' || template?.access === 'draft-only';

    if (parsed.requireConfirmation !== undefined) {
      next.requireConfirmation = parsed.requireConfirmation;
    }

    let resolvedProject: { projectId?: string; projectPath?: string } | undefined;
    if (parsed.projectId !== undefined || parsed.projectPath !== undefined) {
      const nextId = parsed.projectId || undefined;
      const nextPath = parsed.projectPath || undefined;
      if (!nextId && !nextPath) {
        next.projectId = undefined;
        resolvedProject = { projectId: undefined, projectPath: undefined };
      } else {
        resolvedProject = this.resolveProject(nextId, nextPath);
        next.projectId = resolvedProject.projectId;
      }
    }

    if (parsed.delivery !== undefined) {
      this.validateDelivery(next.trigger, parsed.delivery);
      next.delivery = parsed.delivery;
    }

    if (next.trigger === 'slack') {
      const nextChannel =
        parsed.slackChannel !== undefined
          ? (parsed.slackChannel ?? '').trim()
          : parsed.delivery?.kind === 'slack'
            ? parsed.delivery.channel.trim()
            : (next.slackChannel ?? '').trim();
      const conflict = this.storedBots().find(
        (other) => other.id !== id && other.trigger === 'slack' && (other.slackChannel ?? '').trim() === nextChannel,
      );
      if (conflict) {
        throw new BotError(
          409,
          'channel_taken',
          nextChannel ? `频道 ${nextChannel} 已绑定其他 Slack Bot。` : '已有默认 Slack 答疑 Bot，请指定具体频道。',
        );
      }
      next.slackChannel = nextChannel || undefined;
      next.delivery = { kind: 'slack', channel: nextChannel };
    }

    const routine = this.routineForBot(id);
    if (routine) {
      const requestedPermission = parsed.permissionMode ?? routine.permissionMode;
      const effectivePermission: 'read-only' | 'workspace-write' =
        templateReadOnly || !preset || preset.permissionMode === 'read-only' ? 'read-only' : requestedPermission;
      const nextProjectPath = resolvedProject !== undefined ? resolvedProject.projectPath : routine.projectPath;
      if (effectivePermission === 'workspace-write' && !nextProjectPath) {
        throw new BotError(422, 'project_required', '可写入的 Bot 需要选择本地项目文件夹。');
      }
      const needsRoutineUpdate =
        parsed.name !== undefined ||
        parsed.schedule !== undefined ||
        parsed.prompt !== undefined ||
        parsed.permissionMode !== undefined ||
        parsed.presetId !== undefined ||
        parsed.requireConfirmation !== undefined ||
        resolvedProject !== undefined ||
        parsed.executor !== undefined ||
        parsed.model !== undefined ||
        parsed.effort !== undefined;
      if (needsRoutineUpdate) {
        try {
          this.deps.scheduledTasks.update(routine.id, {
            name: next.name,
            prompt: parsed.prompt ?? routine.prompt,
            schedule: parsed.schedule ?? routine.schedule,
            permissionMode: effectivePermission,
            projectPath: nextProjectPath || undefined,
            executor: parsed.executor === null ? undefined : (parsed.executor ?? routine.executor),
            model: parsed.model === null ? undefined : (parsed.model ?? routine.model),
            effort: parsed.effort === null ? undefined : (parsed.effort ?? routine.effort),
            lateLimitHours: routine.lateLimitHours,
            agentPresetId: preset ? preset.id : undefined,
            // Only overwrite routine.toolApprovalMode when requireConfirmation was explicitly patched.
            ...(parsed.requireConfirmation !== undefined
              ? { toolApprovalMode: next.requireConfirmation ? ('ask' as const) : undefined }
              : {}),
          });
        } catch (error) {
          throw new BotError(422, 'invalid_input', error instanceof Error ? error.message : '无法更新定时任务。');
        }
      }
      if (parsed.enabled !== undefined && parsed.enabled !== routine.enabled) {
        this.deps.scheduledTasks.setEnabled(routine.id, parsed.enabled);
      }
      next.enabled = parsed.enabled ?? routine.enabled;
    } else if (next.external) {
      if (parsed.enabled !== undefined && parsed.enabled !== next.enabled) {
        if (!this.deps.externalAgents) {
          throw new BotError(422, 'invalid_input', '外部智能体暂不可用。');
        }
        try {
          this.deps.externalAgents.update(next.external, { enabled: parsed.enabled });
        } catch (error) {
          if (isKnownExternalValidationError(error)) throw new BotError(422, 'invalid_input', error.message);
          throw error;
        }
      }
      if (parsed.enabled !== undefined) next.enabled = parsed.enabled;
    } else if (parsed.enabled !== undefined) {
      next.enabled = parsed.enabled;
    }

    next.updatedAt = this.now().toISOString();
    this.saveBot(next);
    return this.buildView(next, await this.viewContext());
  }

  async setEnabled(id: string, enabled: boolean): Promise<BotView> {
    return this.update(id, { enabled });
  }

  async remove(id: string): Promise<void> {
    this.reconcile();
    const bot = this.deps.store.get<Bot>(BOT_KIND, id);
    if (!bot) throw new BotError(404, 'not_found', 'Bot 不存在。');
    if (bot.external) {
      if (!this.deps.externalAgents) {
        throw new BotError(422, 'invalid_input', '外部智能体暂不可用。');
      }
      // Disable the backing external agent before writing tombstone or deleting the Bot;
      // if disabling fails, keep the Bot visible rather than leaving a hidden active agent.
      try {
        this.deps.externalAgents.update(bot.external, { enabled: false });
      } catch (error) {
        if (isKnownExternalValidationError(error)) throw new BotError(422, 'invalid_input', error.message);
        throw error;
      }
    }
    this.writeTombstone(id);
    const routine = this.routineForBot(id);
    if (routine) {
      this.deps.scheduledTasks.remove(routine.id);
    }
    this.deleteBot(bot);
  }

  async runNow(id: string, raw?: unknown): Promise<BotRunResponse> {
    const parsed = raw === undefined ? undefined : botRunRequestSchema.safeParse(raw);
    if (parsed && !parsed.success) throw new BotError(422, 'invalid_input', parsed.error.message);
    const request = parsed?.data;
    this.reconcile();
    const bot = this.deps.store.get<Bot>(BOT_KIND, id);
    if (!bot) throw new BotError(404, 'not_found', 'Bot 不存在。');
    const routine = this.routineForBot(id);
    if (!routine) {
      throw new BotError(422, 'run_unsupported', '此类型的 Bot 由外部消息触发，不能手动立即运行。');
    }
    let updated: Routine;
    try {
      updated = await this.deps.scheduledTasks.runNow(
        routine.id,
        request?.request ? { text: request.request, label: request.label, uiLocale: request.uiLocale } : undefined,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : '';
      if (message.includes('上一次运行还没结束')) {
        throw new BotError(409, 'run_conflict', '上一次运行还没结束，请稍后再试。');
      }
      throw error;
    }
    const latest = updated.history.at(-1);
    const view = this.buildView(bot, await this.viewContext());
    return {
      bot: view,
      ...(latest?.conversationId ? { conversationId: latest.conversationId } : {}),
      ...(latest?.workflowId ? { workflowId: latest.workflowId } : {}),
    };
  }

  async stop(id: string): Promise<BotView> {
    this.reconcile();
    const bot = this.deps.store.get<Bot>(BOT_KIND, id);
    if (!bot) throw new BotError(404, 'not_found', 'Bot 不存在。');
    const routine = this.routineForBot(id);
    if (!routine) {
      throw new BotError(422, 'run_unsupported', '此类型的 Bot 没有可停止的定时运行。');
    }
    this.deps.scheduledTasks.stop(routine.id);
    return this.buildView(bot, await this.viewContext());
  }
}
