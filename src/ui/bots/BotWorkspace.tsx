import './bots.css';
import {
  AlertCircle,
  BookOpen,
  Briefcase,
  Check,
  Clock,
  Coffee,
  Copy,
  Download,
  ExternalLink,
  Languages,
  List,
  Loader2,
  Mail,
  MessageSquare,
  PenLine,
  Play,
  Plus,
  RotateCcw,
  Scale,
  Search,
  Settings2,
  Sparkles,
  Square,
  TrendingUp,
  X,
  type LucideIcon,
} from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type DragEvent, type ReactNode } from 'react';
import {
  botWorkflowFor,
  canRunWorkflow,
  composeBotRequest,
  defaultPicks,
  followUpRequest,
  groupVisible,
  requestLabel,
  starterPicks,
  togglePick,
  type BotWorkflow,
  type BotWorkflowFollowUp,
  type BotWorkflowIcon,
} from '../../shared/bot-workflows';
import {
  botStatusLabels,
  findBotTemplate,
  type BotRecentRun,
  type BotRunInput,
  type BotRunResponse,
  type BotView,
} from '../../shared/bots';
import type { ConversationModesView } from '../../shared/conversation-modes';
import type { RoutineSchedule } from '../../shared/scheduled-tasks';
import type { ConversationMessage, Workflow } from '../../shared/types';
import { currentLocale, translateInterfaceText, withNames } from '../i18n';
import { renderMarkdown } from '../markdown';
import { BotPugAvatar } from './BotAvatar';
import { BotStatusDot, BotSwitch, shownBotName } from './BotsSidebarSection';
import { reportFileName, reportOutline, reportSources } from './bot-report';

type Api = <T>(path: string, body?: unknown, method?: string) => Promise<T>;
type ModRef = { id: string; version: string; title: string };

export type BotWorkspaceProps = {
  bot: BotView;
  /** Live tasks from the app state; a run's progress follows its task without polling. */
  workflows?: readonly Workflow[];
  api: Api;
  busy?: boolean;
  /** The full Bot settings (schedule, instructions, role, avatar, delete), shown in the ⚙ drawer. */
  settings: ReactNode;
  onRun: (input: BotRunInput) => Promise<BotRunResponse | undefined>;
  onStop?: () => Promise<void> | void;
  onToggleSchedule?: (enabled: boolean) => Promise<void> | void;
  onOpenConversation: (conversationId: string) => void;
  onOpenConnections?: () => void;
  onOpenMod?: (mode: ModRef) => void;
};

/** The run shown in the main area; null shows the composer. */
type Viewing = { at: string; conversationId?: string; workflowId?: string; label?: string };
type Draft = { text: string; picks: Record<string, string[]> };

// Kept per Bot while the app runs, so switching to a chat or another Bot and back keeps what was typed and shown.
const drafts = new Map<string, Draft>();
const viewing = new Map<string, Viewing | null>();

const icons: Record<BotWorkflowIcon, LucideIcon> = {
  search: Search,
  scale: Scale,
  clock: Clock,
  trending: TrendingUp,
  mail: Mail,
  pen: PenLine,
  languages: Languages,
  list: List,
  message: MessageSquare,
  book: BookOpen,
  briefcase: Briefcase,
  coffee: Coffee,
  sparkles: Sparkles,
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
const finished = new Set(['completed', 'done']);
const ended = new Set(['completed', 'done', 'failed', 'cancelled', 'interrupted', 'blocked', 'skipped']);
const needsYou = new Set(['waiting-approval', 'waiting-confirmation', 'needs-user']);

export function runTone(status: string) {
  if (finished.has(status)) return 'success';
  if (status === 'failed' || status === 'interrupted' || status === 'blocked') return 'danger';
  if (needsYou.has(status)) return 'warning';
  if (status === 'cancelled' || status === 'skipped') return 'muted';
  return 'accent';
}

/** Which of the three progress stages a run is in; 3 means all done. */
export function runStage(status: string, phase?: Workflow['phase']): number {
  if (finished.has(status)) return 3;
  if (status === 'running' || status === 'waiting-approval') {
    return phase === 'verify' || phase === 'summarize' ? 2 : 1;
  }
  return 0;
}

const weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
/** "工作日 08:00" — the schedule in one short phrase for the header. */
export function scheduleSummary(schedule: RoutineSchedule): string {
  if (schedule.type === 'interval') return withNames('每 {0} 小时', [String(schedule.hours)]);
  if (schedule.type === 'weekly')
    return withNames('{0} {1}', [translateInterfaceText(weekdays[schedule.weekday] ?? ''), schedule.time]);
  return withNames(schedule.type === 'weekdays' ? '工作日 {0}' : '每天 {0}', [schedule.time]);
}

/** The reply a run produced: its task's final message, else the last assistant message of that task or chat. */
export function pickResult(
  data: { messages?: readonly ConversationMessage[]; workflows?: readonly Workflow[] },
  workflowId?: string,
): string | undefined {
  const messages = data.messages ?? [];
  const workflow = workflowId ? data.workflows?.find((item) => item.id === workflowId) : undefined;
  const final = workflow?.finalMessageId ? messages.find((item) => item.id === workflow.finalMessageId) : undefined;
  if (final?.content.trim()) return final.content;
  const replies = messages.filter(
    (item) => item.role === 'assistant' && item.content.trim() && (!workflowId || item.workflowId === workflowId),
  );
  return replies.at(-1)?.content;
}

/** Run labels built from option names are translated part by part; the user's own words stay as written. */
const shownLabel = (label: string) =>
  label
    .split(' · ')
    .map((part) => translateInterfaceText(part))
    .join(' · ');

const displayTime = (value: string) =>
  new Date(value).toLocaleString(currentLocale(), {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

function Pills({
  workflow,
  picks,
  disabled,
  onPick,
}: {
  workflow: BotWorkflow;
  picks: Record<string, string[]>;
  disabled?: boolean;
  onPick: (group: string, choice: string) => void;
}) {
  return (
    <div className="bot-ws-groups">
      {workflow.groups
        .filter((group) => groupVisible(group, picks))
        .map((group) => {
          const picked = picks[group.id] ?? [];
          return (
            <div key={group.id} className="bot-ws-group" data-group={group.id}>
              <span className="bot-ws-group-label" id={`bot-ws-group-${group.id}`}>
                {group.label}
              </span>
              <div
                className="bot-ws-pills"
                role={group.multiple ? 'group' : 'radiogroup'}
                aria-labelledby={`bot-ws-group-${group.id}`}
              >
                {group.choices.map((choice) => {
                  const on = picked.includes(choice.id);
                  return (
                    <button
                      key={choice.id}
                      type="button"
                      className={`bot-ws-pill${on ? ' is-on' : ''}${group.multiple ? ' is-chip' : ''}`}
                      role={group.multiple ? undefined : 'radio'}
                      aria-checked={group.multiple ? undefined : on}
                      aria-pressed={group.multiple ? on : undefined}
                      data-choice={choice.id}
                      title={choice.hint}
                      disabled={disabled}
                      onClick={() => onPick(group.id, choice.id)}
                    >
                      {group.multiple && on && <Check size={12} aria-hidden="true" />}
                      {choice.label}
                    </button>
                  );
                })}
              </div>
            </div>
          );
        })}
    </div>
  );
}

function Progress({ workflow, status, phase }: { workflow: BotWorkflow; status: string; phase?: Workflow['phase'] }) {
  const stage = runStage(status, phase);
  const failed = ended.has(status) && !finished.has(status);
  return (
    <ol className={`bot-progress${failed ? ' is-failed' : ''}`} aria-label="进度">
      {workflow.stages.map((label, index) => {
        const state =
          index < stage
            ? 'done'
            : index === stage && !failed
              ? 'current'
              : failed && index === stage
                ? 'failed'
                : 'pending';
        return (
          <li
            key={label}
            className={`bot-progress-step is-${state}`}
            aria-current={state === 'current' ? 'step' : undefined}
          >
            <span className="bot-progress-mark" aria-hidden="true">
              {state === 'done' ? (
                <Check size={12} />
              ) : state === 'current' ? (
                <Loader2 size={12} className="bot-spin" />
              ) : state === 'failed' ? (
                <X size={12} />
              ) : (
                index + 1
              )}
            </span>
            <span>{label}</span>
          </li>
        );
      })}
    </ol>
  );
}

function Report({
  content,
  botName,
  at,
  conversationId,
  followUps,
  busy,
  onFollowUp,
  onOpenConversation,
}: {
  content: string;
  botName: string;
  at: string;
  conversationId?: string;
  followUps: readonly BotWorkflowFollowUp[];
  busy?: boolean;
  onFollowUp: (followUp: BotWorkflowFollowUp) => void;
  onOpenConversation: (conversationId: string) => void;
}) {
  const body = useRef<HTMLDivElement>(null);
  const outline = useMemo(() => reportOutline(content), [content]);
  const sources = useMemo(() => reportSources(content), [content]);
  const [copied, setCopied] = useState(false);
  const rendered = useMemo(() => renderMarkdown(content), [content]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(content);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      setCopied(false);
    }
  };
  const exportMarkdown = () => {
    const url = URL.createObjectURL(new Blob([content], { type: 'text/markdown;charset=utf-8' }));
    const link = document.createElement('a');
    link.href = url;
    link.download = reportFileName(botName, at);
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };
  const jump = (index: number) =>
    body.current?.querySelectorAll('h2, h3, h4')[index]?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  return (
    <section className="bot-report" aria-label="结果">
      <div className="bot-report-toolbar">
        {outline.length > 1 && (
          <nav className="bot-report-outline" aria-label="目录">
            {outline
              .filter((heading) => heading.level <= 2)
              .slice(0, 8)
              .map((heading) => (
                <button
                  key={heading.index}
                  type="button"
                  className="bot-report-jump"
                  onClick={() => jump(heading.index)}
                >
                  {heading.text}
                </button>
              ))}
          </nav>
        )}
        <div className="bot-report-actions">
          <button type="button" className="bot-btn bot-btn-ghost" onClick={() => void copy()}>
            {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
            {copied ? '已复制' : '复制'}
          </button>
          <button type="button" className="bot-btn bot-btn-ghost" onClick={exportMarkdown}>
            <Download size={14} aria-hidden="true" />
            导出 Markdown
          </button>
          {conversationId && (
            <button type="button" className="bot-btn bot-btn-ghost" onClick={() => onOpenConversation(conversationId)}>
              <MessageSquare size={14} aria-hidden="true" />
              在对话中继续
            </button>
          )}
        </div>
      </div>
      <div ref={body} className="markdown bot-report-body">
        {rendered}
      </div>
      {sources.length > 0 && (
        <details className="bot-report-sources">
          <summary translate="no">{withNames('引用来源 · {0}', [String(sources.length)])}</summary>
          <ul>
            {sources.map((source) => (
              <li key={source.url}>
                <a href={source.url} target="_blank" rel="noreferrer" title={source.url}>
                  <span className="bot-source-host" translate="no">
                    {source.host}
                  </span>
                  {source.label !== source.host && <span className="bot-source-label">{source.label}</span>}
                </a>
              </li>
            ))}
          </ul>
        </details>
      )}
      {followUps.length > 0 && (
        <div className="bot-followups" aria-label="接着做">
          {followUps.map((followUp) => (
            <button
              key={followUp.id}
              type="button"
              className="bot-ws-pill"
              data-follow-up={followUp.id}
              disabled={busy}
              onClick={() => onFollowUp(followUp)}
            >
              <Sparkles size={12} aria-hidden="true" />
              {followUp.label}
            </button>
          ))}
        </div>
      )}
    </section>
  );
}

/**
 * A Bot opens straight into its own workspace: purpose-built controls to start a run in one click, the live
 * progress and formatted result in place, recent runs on the side, and settings tucked behind ⚙.
 */
export function BotWorkspace({
  bot,
  workflows = [],
  api,
  busy,
  settings,
  onRun,
  onStop,
  onToggleSchedule,
  onOpenConversation,
  onOpenConnections,
  onOpenMod,
}: BotWorkspaceProps) {
  const workflow = botWorkflowFor(bot);
  const template = findBotTemplate(bot.templateId);
  const name = shownBotName(bot);
  const [draft, setDraftState] = useState<Draft>(
    () => drafts.get(bot.id) ?? { text: '', picks: defaultPicks(workflow) },
  );
  /** Functional, so quick successive edits (or a file read finishing later) never overwrite each other. */
  const updateDraft = (change: (current: Draft) => Draft) =>
    setDraftState((current) => {
      const next = change(current);
      drafts.set(bot.id, next);
      return next;
    });
  const [view, setViewState] = useState<Viewing | null>(() => viewing.get(bot.id) ?? null);
  const setView = (next: Viewing | null) => {
    viewing.set(bot.id, next);
    setViewState(next);
  };
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [result, setResult] = useState<{ key: string; content?: string; failed?: string }>();
  const [englishMod, setEnglishMod] = useState<ModRef>();
  const input = useRef<HTMLTextAreaElement>(null);
  const locked = !!busy || submitting;

  const run = view
    ? bot.recentRuns.find((item) => (view.workflowId ? item.workflowId === view.workflowId : item.at === view.at))
    : undefined;
  const task = view?.workflowId ? workflows.find((item) => item.id === view.workflowId) : undefined;
  const status = task?.status ?? run?.status ?? 'starting';
  const conversationId = view?.conversationId ?? run?.conversationId ?? task?.conversationId;
  const resultKey = `${conversationId ?? ''}:${view?.workflowId ?? view?.at ?? ''}`;
  const done = ended.has(status);

  // A finished run's reply is read once from its chat and shown as a formatted report.
  useEffect(() => {
    if (!view || !conversationId || !done || result?.key === resultKey) return;
    let live = true;
    api<{ messages?: ConversationMessage[]; workflows?: Workflow[] }>(
      `/api/conversations/${encodeURIComponent(conversationId)}`,
      undefined,
      'GET',
    )
      .then((data) => live && setResult({ key: resultKey, content: pickResult(data, view.workflowId) }))
      .catch((failure) => live && setResult({ key: resultKey, failed: errorText(failure) }));
    return () => {
      live = false;
    };
  }, [resultKey, done]);

  // English practice can hand over to an installed English Mod with its own interface.
  useEffect(() => {
    if (workflow.kind !== 'coach' || !onOpenMod) return;
    let live = true;
    api<ConversationModesView>('/api/modes', undefined, 'GET')
      .then((data) => {
        const installed = new Set((data.installed ?? []).map((item) => item.modeId));
        const mod = (data.catalog ?? []).find(
          (entry) => installed.has(entry.id) && /english|英语|anglais/i.test(`${entry.id} ${entry.title}`),
        );
        if (live && mod) setEnglishMod({ id: mod.id, version: mod.version, title: mod.title });
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [bot.id]);

  useEffect(() => {
    if (!settingsOpen) return;
    const close = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setSettingsOpen(false);
    };
    document.addEventListener('keydown', close);
    return () => document.removeEventListener('keydown', close);
  }, [settingsOpen]);

  async function start(request: string, label: string) {
    if (locked) return;
    setSubmitting(true);
    setError('');
    try {
      const response = await onRun(request ? { request, label } : {});
      if (!response) return;
      const latest =
        response.bot.recentRuns.find((item) => response.workflowId && item.workflowId === response.workflowId) ??
        response.bot.recentRuns[0];
      setView({
        at: latest?.at ?? new Date().toISOString(),
        conversationId: response.conversationId,
        workflowId: response.workflowId,
        label,
      });
    } catch (failure) {
      setError(errorText(failure));
    } finally {
      setSubmitting(false);
    }
  }

  const runFromComposer = () => {
    if (!canRunWorkflow(workflow, draft.text)) {
      input.current?.focus();
      return;
    }
    void start(composeBotRequest(workflow, draft.picks, draft.text), requestLabel(workflow, draft.picks, draft.text));
  };

  const loadDroppedFile = (event: DragEvent<HTMLTextAreaElement>) => {
    const file = event.dataTransfer.files[0];
    if (!file) return;
    // Every dropped file is handled here: one this box cannot read must not open in place of the app.
    event.preventDefault();
    if (!/\.(txt|md|markdown|csv)$/i.test(file.name) || file.size > 400_000) return;
    void file
      .text()
      .then((text) =>
        updateDraft((current) => ({ ...current, text: current.text ? `${current.text}\n\n${text}` : text })),
      );
  };

  const scheduled = bot.trigger === 'schedule';
  const onDemand = !!template?.onDemand;
  const runs = bot.recentRuns.filter((item) => item.status !== 'skipped' || item === bot.recentRuns[0]);
  const isSelected = (item: BotRecentRun) =>
    !!view && (view.workflowId ? item.workflowId === view.workflowId : item.at === view.at);

  let main: ReactNode;
  if (view) {
    const shownResult = result?.key === resultKey ? result : undefined;
    main = (
      <div className="bot-ws-run">
        <div className="bot-ws-run-head">
          <button type="button" className="bot-btn bot-btn-ghost bot-ws-back" onClick={() => setView(null)}>
            <Plus size={14} aria-hidden="true" />
            新的一次
          </button>
          <div className="bot-ws-run-title">
            {view.label || run?.request ? (
              <strong translate="no">{shownLabel(view.label || run?.request || '')}</strong>
            ) : (
              <strong>按任务说明运行</strong>
            )}
            <span>
              <time dateTime={run?.at ?? view.at}>{displayTime(run?.at ?? view.at)}</time>
              <span className={`bot-status-chip bot-tone-${runTone(status)}`}>{runStatusLabels[status] ?? status}</span>
            </span>
          </div>
          {!done && bot.running && onStop && (
            <button type="button" className="bot-btn bot-btn-secondary" disabled={locked} onClick={() => void onStop()}>
              <Square size={13} aria-hidden="true" />
              停止运行
            </button>
          )}
        </div>
        <Progress workflow={workflow} status={status} phase={task?.phase} />
        {needsYou.has(status) && conversationId && (
          <div className="bot-ws-callout bot-tone-warning">
            <AlertCircle size={15} aria-hidden="true" />
            <span>这次运行在等你确认。</span>
            <button
              type="button"
              className="bot-btn bot-btn-secondary"
              onClick={() => onOpenConversation(conversationId)}
            >
              去处理
            </button>
          </div>
        )}
        {!done && !needsYou.has(status) && (
          <div className="bot-report-skeleton" aria-live="polite">
            <p translate="no">
              {withNames('{0}正在{1}…', [
                name,
                translateInterfaceText(workflow.stages[Math.min(runStage(status, task?.phase), 2)]!),
              ])}
            </p>
            <span />
            <span />
            <span />
            {conversationId && (
              <button
                type="button"
                className="bot-btn bot-btn-ghost"
                onClick={() => onOpenConversation(conversationId)}
              >
                <ExternalLink size={14} aria-hidden="true" />
                查看实时过程
              </button>
            )}
          </div>
        )}
        {done && !finished.has(status) && (
          <div className="bot-ws-callout bot-tone-danger">
            <AlertCircle size={15} aria-hidden="true" />
            <span>{run?.reason || task?.error || '这次运行没有完成。'}</span>
            {workflow.input && (
              <button
                type="button"
                className="bot-btn bot-btn-secondary"
                disabled={locked}
                onClick={() => setView(null)}
              >
                <RotateCcw size={14} aria-hidden="true" />
                重新开始
              </button>
            )}
          </div>
        )}
        {finished.has(status) &&
          (shownResult?.content ? (
            <Report
              content={shownResult.content}
              botName={name}
              at={run?.at ?? view.at}
              conversationId={conversationId}
              followUps={workflow.followUps}
              busy={locked}
              onFollowUp={(followUp) => void start(followUpRequest(followUp, shownResult.content!), followUp.label)}
              onOpenConversation={onOpenConversation}
            />
          ) : shownResult ? (
            <div className="bot-ws-callout">
              <span>{shownResult.failed || '没有读到这次的结果。'}</span>
              {conversationId && (
                <button
                  type="button"
                  className="bot-btn bot-btn-secondary"
                  onClick={() => onOpenConversation(conversationId)}
                >
                  打开对话
                </button>
              )}
            </div>
          ) : (
            <div className="bot-report-skeleton" aria-busy="true">
              <span />
              <span />
            </div>
          ))}
      </div>
    );
  } else if (!workflow.input) {
    main = (
      <div className="bot-ws-passive">
        <BotPugAvatar avatar={bot.avatar} templateId={bot.templateId} scale={3} />
        <p>{workflow.tagline}</p>
        {workflow.kind === 'slack' && (
          <span className={`bot-status-chip bot-tone-${bot.slackStatus === 'connected' ? 'success' : 'muted'}`}>
            <span className="bot-chip-dot" aria-hidden="true" />
            {bot.slackStatus === 'connected' ? 'Slack 已连接' : 'Slack 未连接'}
          </span>
        )}
        {workflow.kind === 'external' && bot.externalAgent && (
          <p className={bot.externalAgent.available ? 'bot-note' : 'bot-hint'}>
            {bot.externalAgent.available ? '可用' : bot.externalAgent.reason || '暂不可用'}
          </p>
        )}
        {onOpenConnections && (
          <button type="button" className="bot-btn bot-btn-secondary" onClick={onOpenConnections}>
            <ExternalLink size={14} aria-hidden="true" />
            {workflow.kind === 'slack'
              ? '管理 Slack 连接'
              : workflow.kind === 'connector'
                ? '去连接'
                : '打开外部智能体设置'}
          </button>
        )}
      </div>
    );
  } else {
    const field = workflow.input;
    main = (
      <form
        className="bot-ws-compose"
        onSubmit={(event) => {
          event.preventDefault();
          runFromComposer();
        }}
      >
        {workflow.starters.length > 0 && (
          <div className="bot-ws-starters" role="list" aria-label="快速开始">
            {workflow.starters.map((starter) => {
              const Icon = icons[starter.icon];
              return (
                <div role="listitem" key={starter.id}>
                  <button
                    type="button"
                    className="bot-ws-starter"
                    data-starter={starter.id}
                    disabled={locked}
                    onClick={() => {
                      const text = starter.text ? translateInterfaceText(starter.text) : '';
                      updateDraft((current) => ({
                        picks: starterPicks(workflow, starter),
                        text: text || current.text,
                      }));
                      requestAnimationFrame(() => {
                        const box = input.current;
                        if (!box) return;
                        box.focus();
                        box.setSelectionRange(box.value.length, box.value.length);
                      });
                    }}
                  >
                    <span className="bot-ws-starter-icon" aria-hidden="true">
                      <Icon size={16} />
                    </span>
                    <span>{starter.title}</span>
                  </button>
                </div>
              );
            })}
          </div>
        )}
        <Pills
          workflow={workflow}
          picks={draft.picks}
          disabled={locked}
          onPick={(group, choice) =>
            updateDraft((current) => ({ ...current, picks: togglePick(workflow, current.picks, group, choice) }))
          }
        />
        <label className="bot-ws-input">
          <span className="bot-ws-group-label">{field.label}</span>
          <textarea
            ref={input}
            rows={field.large ? 9 : 2}
            value={draft.text}
            placeholder={field.placeholder}
            disabled={locked}
            onChange={(event) => {
              const text = event.target.value;
              updateDraft((current) => ({ ...current, text }));
            }}
            onDragOver={(event) => event.dataTransfer.types.includes('Files') && event.preventDefault()}
            onDrop={loadDroppedFile}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
                event.preventDefault();
                runFromComposer();
              }
            }}
          />
        </label>
        {error && (
          <div className="bot-alert" role="alert">
            {error}
          </div>
        )}
        <div className="bot-ws-compose-actions">
          {englishMod && onOpenMod && (
            <button type="button" className="bot-btn bot-btn-secondary" onClick={() => onOpenMod(englishMod)}>
              <BookOpen size={14} aria-hidden="true" />
              <span>
                打开 <span translate="no">{englishMod.title}</span>
              </span>
            </button>
          )}
          <span className="bot-ws-hint" aria-hidden="true">
            ⌘/Ctrl + Enter
          </span>
          <button
            type="submit"
            className="bot-btn bot-btn-primary bot-ws-run-btn"
            disabled={locked || bot.running || !canRunWorkflow(workflow, draft.text)}
            aria-busy={submitting || undefined}
          >
            {submitting ? (
              <Loader2 size={14} className="bot-spin" aria-hidden="true" />
            ) : (
              <Play size={14} aria-hidden="true" />
            )}
            {workflow.runLabel}
          </button>
        </div>
        {bot.running && <p className="bot-note">上一次运行还没结束，结束后就能开始新的一次。</p>}
      </form>
    );
  }

  return (
    <article className={`bot-ws bot-ws-${workflow.kind}`} data-bot-kind={workflow.kind} aria-busy={locked || undefined}>
      <header className="bot-ws-header">
        <span className="bot-ws-avatar">
          <BotPugAvatar avatar={bot.avatar} templateId={bot.templateId} scale={2} />
        </span>
        <div className="bot-ws-heading">
          <h1 translate="no">{name}</h1>
          <p className="bot-ws-tagline">{workflow.tagline}</p>
        </div>
        <div className="bot-ws-header-actions">
          <span className="bot-ws-state">
            <BotStatusDot status={bot.status} />
            {bot.status === 'paused' && onDemand ? '随叫随到' : botStatusLabels[bot.status]}
          </span>
          {scheduled && !onDemand && onToggleSchedule && (
            <label className="bot-switch-row bot-switch-compact bot-ws-schedule">
              <Clock size={13} aria-hidden="true" />
              {bot.schedule ? <span translate="no">{scheduleSummary(bot.schedule)}</span> : <span>定时运行</span>}
              <BotSwitch
                checked={bot.enabled}
                label="定时运行 {0}"
                names={[name]}
                disabled={locked}
                onChange={(enabled) => void onToggleSchedule(enabled)}
              />
            </label>
          )}
          <button
            type="button"
            className={`bot-icon-btn bot-ws-gear${settingsOpen ? ' is-open' : ''}`}
            aria-label="Bot 设置"
            title="Bot 设置"
            aria-expanded={settingsOpen}
            aria-controls="bot-ws-drawer"
            onClick={() => setSettingsOpen((open) => !open)}
          >
            <Settings2 size={16} aria-hidden="true" />
          </button>
        </div>
      </header>
      <div className="bot-ws-body">
        <section className="bot-ws-main" aria-label="工作区">
          {main}
        </section>
        <aside className="bot-ws-rail" aria-labelledby="bot-ws-rail-title">
          {workflow.input && (
            <button
              type="button"
              className={`bot-ws-new${view ? '' : ' is-current'}`}
              aria-current={view ? undefined : 'true'}
              onClick={() => setView(null)}
            >
              <Plus size={14} aria-hidden="true" />
              新的一次
            </button>
          )}
          <h2 id="bot-ws-rail-title">最近运行</h2>
          {runs.length === 0 ? (
            <p className="bot-empty-note">还没有运行过</p>
          ) : (
            <ul className="bot-ws-runs">
              {runs.slice(0, 20).map((item, index) => (
                <li key={`${item.at}-${item.workflowId ?? index}`}>
                  <button
                    type="button"
                    className={`bot-ws-run-row${isSelected(item) ? ' is-selected' : ''}`}
                    aria-current={isSelected(item) ? 'true' : undefined}
                    onClick={() =>
                      setView({
                        at: item.at,
                        conversationId: item.conversationId,
                        workflowId: item.workflowId,
                        label: item.request,
                      })
                    }
                  >
                    <span className={`bot-ws-run-dot bot-tone-${runTone(item.status)}`} aria-hidden="true" />
                    <span className="bot-ws-run-text">
                      <span className="bot-ws-run-label" translate={item.request ? 'no' : undefined}>
                        {item.request
                          ? shownLabel(item.request)
                          : item.source === 'slack'
                            ? 'Slack 提问'
                            : item.source === 'external'
                              ? '外部消息'
                              : '定时运行'}
                      </span>
                      <span className="bot-ws-run-meta">
                        <time dateTime={item.at}>{displayTime(item.at)}</time>
                        {' · '}
                        {runStatusLabels[item.status] ?? item.status}
                      </span>
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </aside>
      </div>
      {settingsOpen && (
        <>
          <div className="bot-ws-scrim" aria-hidden="true" onClick={() => setSettingsOpen(false)} />
          <aside id="bot-ws-drawer" className="bot-ws-drawer" aria-label="Bot 设置">
            <div className="bot-ws-drawer-head">
              <h2>Bot 设置</h2>
              <button type="button" className="bot-icon-btn" aria-label="关闭" onClick={() => setSettingsOpen(false)}>
                <X size={16} aria-hidden="true" />
              </button>
            </div>
            <div className="bot-ws-drawer-body">{settings}</div>
          </aside>
        </>
      )}
    </article>
  );
}
