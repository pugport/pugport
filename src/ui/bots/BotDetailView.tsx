import { ExternalLink, Lock, MessageSquare, Play, Square } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { builtinAgentPresets } from '../../shared/agent-presets';
import {
  botLimits,
  botStatusLabels,
  findBotTemplate,
  type BotDelivery,
  type BotRecentRun,
  type BotUpdateInput,
  type BotView,
} from '../../shared/bots';
import type { RoutineSchedule } from '../../shared/scheduled-tasks';
import type { SlackConnectionStatus } from '../../shared/slack-gateway';
import { confirmDialog } from '../confirm-dialog';
import { currentLocale, shownName } from '../i18n';
import {
  BotProjectPicker,
  BotScheduleFields,
  type BotCreateProjectOption,
  type BotPresetOption,
  type ProjectChoice,
} from './BotCreateDialog';
import { BotAvatarIcon, BotStatusDot, BotSwitch, shownBotName } from './BotsSidebarSection';

export type BotDetailViewProps = {
  bot: BotView;
  presets?: readonly BotPresetOption[];
  projects?: readonly BotCreateProjectOption[];
  runtimes?: readonly { id: string; label: string }[];
  busy?: boolean;
  error?: string;
  onPatch: (patch: BotUpdateInput) => Promise<void> | void;
  onRunNow?: () => Promise<void> | void;
  onStop?: () => Promise<void> | void;
  onDelete: () => Promise<void> | void;
  onOpenConversation?: (conversationId: string) => void;
  onOpenSlackSettings?: () => void;
  onOpenExternalSettings?: () => void;
};

const runStatusLabels: Record<string, string> = {
  starting: '准备中',
  queued: '排队中',
  'waiting-resource': '等待资源',
  'waiting-confirmation': '等待确认',
  planning: '规划中',
  running: '运行中',
  'waiting-approval': '等待批准',
  'needs-user': '需要你',
  blocked: '受阻',
  completed: '已完成',
  done: '已完成',
  failed: '失败',
  cancelled: '已取消',
  interrupted: '已中断',
  skipped: '已跳过',
};

function runTone(status: BotRecentRun['status']) {
  if (status === 'completed' || status === 'done') return 'success';
  if (status === 'failed' || status === 'interrupted') return 'danger';
  if (status === 'waiting-approval' || status === 'waiting-confirmation' || status === 'needs-user') return 'warning';
  if (status === 'cancelled' || status === 'skipped') return 'muted';
  return 'accent';
}

const slackStatusLabels: Record<SlackConnectionStatus, string> = {
  connected: '已连接',
  connecting: '连接中',
  off: '未连接',
  error: '出错',
};
const slackStatusTone: Record<SlackConnectionStatus, string> = {
  connected: 'success',
  connecting: 'accent',
  off: 'muted',
  error: 'danger',
};

const displayDate = (value: string) =>
  new Date(value).toLocaleString(currentLocale(), {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
const sameSchedule = (a?: RoutineSchedule, b?: RoutineSchedule) => JSON.stringify(a) === JSON.stringify(b);
const defaultSchedule: RoutineSchedule = { type: 'daily', time: '09:00' };

function projectChoiceOf(bot: BotView, projects: readonly BotCreateProjectOption[]): ProjectChoice {
  if (bot.projectId && projects.some((project) => project.id === bot.projectId)) {
    return { projectId: bot.projectId, path: '' };
  }
  return { projectId: '', path: bot.projectPath ?? '' };
}

function Group({ id, title, children }: { id: string; title: string; children: ReactNode }) {
  return (
    <section className="bot-group" aria-labelledby={id}>
      <h3 id={id}>{title}</h3>
      {children}
    </section>
  );
}

export function BotDetailView({
  bot,
  presets,
  projects = [],
  runtimes = [],
  busy,
  error,
  onPatch,
  onRunNow,
  onStop,
  onDelete,
  onOpenConversation,
  onOpenSlackSettings,
  onOpenExternalSettings,
}: BotDetailViewProps) {
  const roles = presets ?? builtinAgentPresets;
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
  const [localError, setLocalError] = useState('');
  const locked = !!busy || pending;

  const [name, setName] = useState(bot.name);
  const [schedule, setSchedule] = useState<RoutineSchedule>(bot.schedule ?? defaultSchedule);
  const [prompt, setPrompt] = useState(bot.prompt ?? '');
  const [channel, setChannel] = useState(bot.slackChannel ?? '');
  const [project, setProject] = useState<ProjectChoice>(() => projectChoiceOf(bot, projects));
  const [permissionDraft, setPermissionDraft] = useState<'read-only' | 'workspace-write'>(bot.permissionMode);
  const [deliveryChannel, setDeliveryChannel] = useState(bot.delivery.kind === 'slack' ? bot.delivery.channel : '');
  const [deliveryKind, setDeliveryKind] = useState<BotDelivery['kind']>(bot.delivery.kind);

  // Server updates (or switching to another Bot) replace every draft.
  useEffect(() => setName(bot.name), [bot.id, bot.name]);
  useEffect(() => setPermissionDraft(bot.permissionMode), [bot.id, bot.permissionMode]);
  useEffect(() => {
    setSchedule(bot.schedule ?? defaultSchedule);
    setPrompt(bot.prompt ?? '');
  }, [bot.id, bot.schedule, bot.prompt]);
  useEffect(() => setChannel(bot.slackChannel ?? ''), [bot.id, bot.slackChannel]);
  // Keyed on ids, not the array, so a parent that rebuilds `projects` every render does not wipe the draft.
  const projectIds = projects.map((item) => item.id).join('\n');
  useEffect(() => setProject(projectChoiceOf(bot, projects)), [bot.id, bot.projectId, bot.projectPath, projectIds]);
  useEffect(() => {
    setDeliveryKind(bot.delivery.kind);
    setDeliveryChannel(bot.delivery.kind === 'slack' ? bot.delivery.channel : '');
  }, [bot.id, bot.delivery]);
  useEffect(() => setLocalError(''), [bot.id]);

  async function act(work: () => Promise<void> | void) {
    if (pendingRef.current || busy) return;
    pendingRef.current = true;
    setPending(true);
    setLocalError('');
    try {
      await work();
    } catch (failure) {
      setLocalError(errorText(failure));
    } finally {
      pendingRef.current = false;
      setPending(false);
    }
  }
  const patch = (value: BotUpdateInput) => act(() => onPatch(value));

  function saveName() {
    const next = name.trim();
    if (!next) return setName(bot.name);
    if (next !== bot.name) void patch({ name: next });
  }

  const template = findBotTemplate(bot.templateId);
  const role = roles.find((preset) => preset.id === bot.presetId);
  const lockReason =
    bot.trigger === 'slack'
      ? 'Slack 触发始终只读运行。'
      : bot.trigger === 'external'
        ? '外部智能体按自己的权限运行，这里只读。'
        : template?.access === 'read-only'
          ? '此模板只读运行。'
          : role?.permissionMode === 'read-only'
            ? '所选角色只能只读运行。'
            : '';
  const writable = !lockReason && permissionDraft === 'workspace-write';
  const projectDirty =
    writable &&
    (permissionDraft !== bot.permissionMode ||
      JSON.stringify(project) !== JSON.stringify(projectChoiceOf(bot, projects)));
  const scheduleDirty = !sameSchedule(schedule, bot.schedule ?? defaultSchedule) || prompt !== (bot.prompt ?? '');
  const channelDirty = channel.trim() !== (bot.slackChannel ?? '');
  const savedDeliveryChannel = bot.delivery.kind === 'slack' ? bot.delivery.channel : '';
  const deliveryDirty =
    deliveryKind !== bot.delivery.kind || (deliveryKind === 'slack' && deliveryChannel.trim() !== savedDeliveryChannel);
  const shownError = localError || error;
  const displayName = shownBotName(bot);
  const executorLabel = (id?: string) => (id ? shownName(runtimes.find((item) => item.id === id)?.label ?? id) : '');

  let trigger: ReactNode;
  if (bot.trigger === 'schedule') {
    trigger = (
      <form
        className="bot-group-body"
        onSubmit={(event) => {
          event.preventDefault();
          void patch({ schedule, prompt });
        }}
      >
        <BotScheduleFields value={schedule} disabled={locked} onChange={setSchedule} />
        <p className="bot-meta-line">
          <span>下次运行</span>
          <span>{bot.enabled && bot.nextRunAt ? displayDate(bot.nextRunAt) : '—'}</span>
        </p>
        <label className="bot-field">
          <span>任务说明</span>
          <textarea
            rows={5}
            required
            maxLength={botLimits.prompt}
            value={prompt}
            disabled={locked}
            onChange={(event) => setPrompt(event.target.value)}
          />
        </label>
        {scheduleDirty && (
          <div className="bot-panel-actions">
            <button
              type="button"
              className="bot-btn bot-btn-ghost"
              disabled={locked}
              onClick={() => {
                setSchedule(bot.schedule ?? defaultSchedule);
                setPrompt(bot.prompt ?? '');
              }}
            >
              还原
            </button>
            <button type="submit" className="bot-btn bot-btn-primary" disabled={locked}>
              保存
            </button>
          </div>
        )}
      </form>
    );
  } else if (bot.trigger === 'slack') {
    const status = bot.slackStatus ?? 'off';
    trigger = (
      <div className="bot-group-body">
        <form
          className="bot-inline-form"
          onSubmit={(event) => {
            event.preventDefault();
            void patch({ slackChannel: channel.trim() || null });
          }}
        >
          <label className="bot-field">
            <span>Slack 频道 ID（可选）</span>
            <input
              value={channel}
              maxLength={botLimits.slackChannel}
              disabled={locked}
              placeholder="留空则响应所有已配对的 @提及"
              translate="no"
              spellCheck={false}
              onChange={(event) => setChannel(event.target.value)}
            />
          </label>
          {channelDirty && (
            <button type="submit" className="bot-btn bot-btn-primary" disabled={locked}>
              保存
            </button>
          )}
        </form>
        <div className="bot-meta-line">
          <span className={`bot-status-chip bot-tone-${slackStatusTone[status]}`}>
            <span className="bot-chip-dot" aria-hidden="true" />
            Slack {slackStatusLabels[status]}
          </span>
          {onOpenSlackSettings && (
            <button type="button" className="bot-btn bot-btn-ghost" onClick={onOpenSlackSettings}>
              管理 Slack 连接
            </button>
          )}
        </div>
        <p className="bot-note">
          <Lock size={13} aria-hidden="true" />
          始终只读运行，并自动隔离第三方消息内容。
        </p>
      </div>
    );
  } else if (bot.trigger === 'external') {
    const external = bot.externalAgent;
    trigger = (
      <div className="bot-group-body">
        <p className="bot-meta-line">
          <span>外部智能体</span>
          <span translate="no">{external?.name ?? bot.external ?? '—'}</span>
        </p>
        {external && (
          <p className={external.available ? 'bot-note' : 'bot-hint'}>
            {external.available ? '可用' : external.reason || '暂不可用'}
          </p>
        )}
        {onOpenExternalSettings && (
          <div>
            <button type="button" className="bot-btn bot-btn-secondary" onClick={onOpenExternalSettings}>
              <ExternalLink size={14} aria-hidden="true" />
              打开外部智能体设置
            </button>
          </div>
        )}
      </div>
    );
  } else {
    trigger = <p className="bot-note">按需手动调用，没有后台定时触发。</p>;
  }

  return (
    <article className="bot-detail" aria-busy={locked || undefined}>
      <header className="bot-detail-header">
        <span className="bot-tile bot-tile-lg">
          <BotAvatarIcon avatar={bot.avatar ?? template?.avatar} size={20} />
        </span>
        <div className="bot-detail-heading">
          <input
            className="bot-name-input"
            aria-label="Bot 名称"
            value={name === bot.name ? displayName : name}
            maxLength={botLimits.name}
            disabled={locked}
            translate="no"
            onChange={(event) => setName(event.target.value)}
            onBlur={saveName}
            onKeyDown={(event) => {
              if (event.key === 'Enter') event.currentTarget.blur();
              if (event.key === 'Escape') {
                setName(bot.name);
                event.currentTarget.blur();
              }
            }}
          />
          <p className="bot-detail-status">
            <BotStatusDot status={bot.status} />
            <span>{botStatusLabels[bot.status]}</span>
            {bot.statusReason && <span className="bot-detail-reason">· {bot.statusReason}</span>}
          </p>
        </div>
        <div className="bot-detail-actions">
          <label className="bot-switch-row bot-switch-compact">
            <span>{bot.enabled ? '已启用' : '已暂停'}</span>
            <BotSwitch
              checked={bot.enabled}
              label="启用 {0}"
              names={[displayName]}
              disabled={locked}
              onChange={(enabled) => void patch({ enabled })}
            />
          </label>
          {bot.trigger === 'schedule' &&
            (bot.running
              ? onStop && (
                  <button
                    type="button"
                    className="bot-btn bot-btn-secondary"
                    disabled={locked}
                    onClick={() => void act(onStop)}
                  >
                    <Square size={13} aria-hidden="true" />
                    停止运行
                  </button>
                )
              : onRunNow && (
                  <button
                    type="button"
                    className="bot-btn bot-btn-primary"
                    disabled={locked}
                    onClick={() => void act(onRunNow)}
                  >
                    <Play size={13} aria-hidden="true" />
                    立即运行
                  </button>
                ))}
        </div>
      </header>

      {shownError && (
        <div className="bot-alert" role="alert">
          {shownError}
        </div>
      )}

      <Group id="bot-group-trigger" title="触发与日程">
        {trigger}
      </Group>

      <Group id="bot-group-role" title="角色、权限与投递">
        <div className="bot-group-body">
          <label className="bot-field">
            <span>角色</span>
            <select
              value={bot.presetId}
              disabled={locked}
              onChange={(event) => {
                const next = roles.find((preset) => preset.id === event.target.value);
                void patch(
                  next?.permissionMode === 'read-only' && bot.permissionMode !== 'read-only'
                    ? { presetId: event.target.value, permissionMode: 'read-only' }
                    : { presetId: event.target.value },
                );
              }}
            >
              {!role && (
                <option value={bot.presetId} translate="no">
                  {bot.presetId}
                </option>
              )}
              {roles.map((preset) => (
                <option key={preset.id} value={preset.id}>
                  {preset.name}
                </option>
              ))}
            </select>
          </label>
          {bot.executor && (
            <p className="bot-meta-line">
              <span>执行器</span>
              <span translate="no">
                {executorLabel(bot.executor)}
                {bot.model ? ` · ${bot.model}` : ''}
              </span>
            </p>
          )}

          <div className="bot-field">
            <span>权限</span>
            {lockReason ? (
              <p className="bot-locked">
                <span className="bot-pill">
                  <Lock size={11} aria-hidden="true" />
                  只读
                </span>
                <span className="bot-note">{lockReason}</span>
              </p>
            ) : (
              <div className="bot-segmented" role="radiogroup" aria-label="权限">
                {(['read-only', 'workspace-write'] as const).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    role="radio"
                    aria-checked={permissionDraft === mode}
                    disabled={locked}
                    onClick={() => {
                      if (mode === permissionDraft) return;
                      setPermissionDraft(mode);
                      if (mode === 'read-only') {
                        if (bot.permissionMode !== 'read-only') void patch({ permissionMode: 'read-only' });
                        return;
                      }
                      if (bot.projectId || bot.projectPath) {
                        void patch({ permissionMode: 'workspace-write' });
                      }
                    }}
                  >
                    {mode === 'read-only' ? '只读' : '可写入'}
                  </button>
                ))}
              </div>
            )}
          </div>

          {writable && (
            <>
              <form
                className="bot-inline-form"
                onSubmit={(event) => {
                  event.preventDefault();
                  void patch({
                    permissionMode: 'workspace-write',
                    ...(project.projectId
                      ? { projectId: project.projectId, projectPath: null }
                      : { projectId: null, projectPath: project.path.trim() }),
                  });
                }}
              >
                <BotProjectPicker projects={projects} value={project} disabled={locked} onChange={setProject} />
                {projectDirty && (
                  <button type="submit" className="bot-btn bot-btn-primary" disabled={locked}>
                    保存
                  </button>
                )}
              </form>
              <div className="bot-switch-row">
                <span>写入前每次确认</span>
                <BotSwitch
                  checked={bot.requireConfirmation ?? true}
                  label="写入前每次确认"
                  disabled={locked}
                  onChange={(requireConfirmation) => void patch({ requireConfirmation })}
                />
              </div>
            </>
          )}

          <div className="bot-field">
            <span>投递</span>
            {bot.trigger === 'slack' ? (
              <p className="bot-note">回复到 Slack 原消息所在位置。</p>
            ) : (
              <>
                <div className="bot-segmented" role="radiogroup" aria-label="投递">
                  {(['conversation', 'slack'] as const).map((kind) => (
                    <button
                      key={kind}
                      type="button"
                      role="radio"
                      aria-checked={deliveryKind === kind}
                      disabled={locked}
                      onClick={() => {
                        setDeliveryKind(kind);
                        if (kind === 'conversation' && bot.delivery.kind !== 'conversation') {
                          void patch({ delivery: { kind: 'conversation' } });
                        }
                      }}
                    >
                      {kind === 'conversation' ? '对话' : 'Slack'}
                    </button>
                  ))}
                </div>
                {deliveryKind === 'slack' && (
                  <form
                    className="bot-inline-form"
                    onSubmit={(event) => {
                      event.preventDefault();
                      void patch({ delivery: { kind: 'slack', channel: deliveryChannel.trim() } });
                    }}
                  >
                    <label className="bot-field">
                      <span>Slack 频道 ID</span>
                      <input
                        required
                        value={deliveryChannel}
                        maxLength={botLimits.slackChannel}
                        disabled={locked}
                        translate="no"
                        spellCheck={false}
                        onChange={(event) => setDeliveryChannel(event.target.value)}
                      />
                    </label>
                    {deliveryDirty && (
                      <button type="submit" className="bot-btn bot-btn-primary" disabled={locked}>
                        保存
                      </button>
                    )}
                  </form>
                )}
              </>
            )}
          </div>
        </div>
      </Group>

      <Group id="bot-group-runs" title="最近运行">
        {bot.recentRuns.length === 0 ? (
          <p className="bot-empty-note">暂无运行记录</p>
        ) : (
          <ul className="bot-runs">
            {bot.recentRuns.slice(0, 20).map((run, index) => {
              const executor = [executorLabel(run.executor), run.model].filter(Boolean).join(' · ');
              return (
                <li key={`${run.at}-${run.workflowId ?? index}`} className="bot-run">
                  <div className="bot-run-main">
                    <time dateTime={run.at}>{displayDate(run.at)}</time>
                    <span className={`bot-status-chip bot-tone-${runTone(run.status)}`}>
                      {runStatusLabels[run.status] ?? run.status}
                    </span>
                    {executor && (
                      <span className="bot-run-executor" translate="no">
                        {executor}
                      </span>
                    )}
                  </div>
                  {run.reason && <p className="bot-run-reason">{run.reason}</p>}
                  {run.conversationId && onOpenConversation && (
                    <button
                      type="button"
                      className="bot-btn bot-btn-ghost bot-run-open"
                      onClick={() => onOpenConversation(run.conversationId!)}
                    >
                      <MessageSquare size={13} aria-hidden="true" />
                      查看对话
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </Group>

      <footer className="bot-detail-footer">
        <button
          type="button"
          className="bot-btn bot-btn-danger"
          disabled={locked}
          onClick={() =>
            void act(async () => {
              const confirmed = await confirmDialog({
                title: '删除这个 Bot？',
                summary: '会移除此 Bot 的触发绑定；已有对话和运行记录会保留。',
                action: '删除',
                tone: 'danger',
              });
              if (confirmed) await onDelete();
            })
          }
        >
          删除 Bot
        </button>
      </footer>
    </article>
  );
}
