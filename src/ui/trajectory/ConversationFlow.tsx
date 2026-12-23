import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  ChevronRight,
  FileText,
  MessageCircleQuestion,
  Pencil,
  Search,
  ShieldQuestion,
  Terminal,
  Users,
} from 'lucide-react';
import type { AppState, ConversationMessage, RunRecord, Workflow } from '../../shared/types';
import { recordTitle, type TraceRecord } from '../../shared/conversation-trace';
import {
  activeRun,
  conversationFlow,
  flowFamily,
  flowStretches,
  flowUsage,
  membersByStretch,
  mergeLiveRuns,
  type FlowApproval,
  type FlowChooser,
  type FlowEntry,
  type FlowNote,
  type FlowStretch,
  type FlowTask,
} from '../../shared/conversation-flow';
import { delegationRoleLabels } from '../../shared/delegation';
import { serviceOf, type ServiceId } from '../../shared/service';
import { plainLine } from '../../shared/pinned-messages';
import { taskListProgress, taskListStateLabels } from '../../shared/swarm';
import {
  formatStoryCost,
  formatStoryDuration,
  type StoryStep,
  type StoryStepKind,
} from '../../shared/story-trajectory';
import { safeToolEventText } from '../../shared/tool-event-data';
import { requestExecutionRecord, type ExecutionRecordRequestState } from '../execution-records';
import { executionSelectionLabel } from '../executor-selection';
import { HybridRunNote } from '../HybridMode';
import { pugName } from '../PugHome';
import { ServicePug } from '../ServicePug';
import { WorkflowElapsed, workflowElapsed } from '../WorkflowElapsed';
import { isExecutingWorkflow, workflowDisplayStatus } from '../queue-utils';
import { currentLocale, routeTranslator, shownName, translateInterfaceText, withNames } from '../i18n';
import type { Api } from '../Workspace';
import { flowRecordLoader, type FlowRecordLoader, type FlowRecordState } from './flow-records';

export type LoadedRecord = NonNullable<ExecutionRecordRequestState['record']>;
/** A place in the detailed views of one task. */
export type FlowTarget = {
  workflowId: string;
  runId?: string;
  tab?: 'story' | 'calls' | 'result';
  auditRowKey?: string;
  /** What is already loaded, so the detail opens without reading it again first. */
  record?: LoadedRecord;
};

const safe = (value: string | undefined) => safeToolEventText(value ?? '', value?.length ?? 0);
const kindLabels: Record<StoryStepKind, string> = {
  read: '读取',
  search: '搜索',
  edit: '修改',
  run: '运行',
  ask: '提问',
  delegate: '分派',
  answer: '回复',
};
const kindIcons = {
  read: FileText,
  search: Search,
  edit: Pencil,
  run: Terminal,
  ask: MessageCircleQuestion,
  delegate: Users,
  answer: FileText,
};
const chooserLabels: Record<FlowChooser, string> = {
  you: '你选的',
  rule: '按你的路由规则',
  lead: '领队选的',
  review: '自动审核',
  handoff: '自动接手',
  'local-check': '本地脱敏的分工',
  auto: '自动选的',
};
const handoffLines: Record<NonNullable<RunRecord['relay']>['reason'], string> = {
  quota: '{0} 的额度用完了，{1} 接着做',
  authentication: '{0} 的登录失效了，{1} 接着做',
  content: '{0} 不接这类内容，{1} 接着做',
  technical: '{0} 出了故障，{1} 接着做',
  selection: '你把 {0} 换成了 {1}',
};
const approvalLabels: Record<FlowApproval['status'], string> = {
  waiting: '等你允许',
  approved: '你允许了',
  denied: '没有允许',
  unanswered: '没等到决定',
};
export const planLabels: Record<Workflow['plan'][number]['status'], string> = {
  pending: '还没开始',
  running: '进行中',
  completed: '完成',
  failed: '失败',
  skipped: '跳过',
};
const troubled = new Set<Workflow['status']>([
  'failed',
  'blocked',
  'interrupted',
  'waiting-approval',
  'waiting-confirmation',
]);
const needsAttention = (workflow: Workflow) =>
  !workflow.deletedAt &&
  !workflow.stopped &&
  !workflow.waitingOn &&
  !workflow.followUp &&
  troubled.has(workflow.status);
const stepPage = 60;

const clock = (value: string) => {
  const at = new Date(value);
  return Number.isFinite(at.getTime())
    ? at.toLocaleString(currentLocale(), { month: 'numeric', day: 'numeric', hour: 'numeric', minute: '2-digit' })
    : '';
};
/** Singular sentences have a key of their own, so English and French read correctly. */
const counted = (count: number, one: string, many: string) =>
  count === 1 ? translateInterfaceText(one) : withNames(many, [count.toLocaleString(currentLocale())]);

/** An answer's words without its Markdown marks; list numbers and line breaks stay. */
const plainText = (value: string) =>
  value
    .split('\n')
    .map((line) => (/^\s*(?:[-*+]|\d+[.)])\s/.exec(line)?.[0] ?? '') + plainLine(line))
    .join('\n');

/** Text as written, cut to a few lines with a way to read all of it. */
function Passage({ value, limit, className }: { value: string; limit: number; className: string }) {
  const [open, setOpen] = useState(false);
  const lines = value.split('\n');
  const long = value.length > limit || lines.length > 5;
  const short = lines.slice(0, 5).join('\n').slice(0, limit).trimEnd();
  return (
    <div className={className}>
      <p translate="no">{open || !long ? value : `${short}…`}</p>
      {long && (
        <button type="button" className="flow-more" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? '收起' : '看全文'}
        </button>
      )}
    </div>
  );
}

/** One thing that happened, beside the line that runs through the turn. */
function Node({ mark, className = '', children }: { mark?: ReactNode; className?: string; children: ReactNode }) {
  return (
    <li className={`flow-node ${className}`}>
      <span className="flow-mark" aria-hidden="true">
        {mark ?? <i className="flow-dot" />}
      </span>
      <div className="flow-body">{children}</div>
    </li>
  );
}

function StepRow({ step, onOpen }: { step: StoryStep; onOpen: () => void }) {
  const Icon = kindIcons[step.kind];
  const failed = step.status === 'failed';
  return (
    <li>
      <button type="button" className="flow-step" data-status={step.status} onClick={onOpen}>
        <Icon size={13} aria-hidden="true" />
        <span className="flow-step-title">{step.title}</span>
        <span className="flow-step-meta">
          {failed ? '失败' : step.status === 'running' ? '进行中' : formatStoryDuration(step.durationMs)}
        </span>
        {failed && (
          <span className="flow-step-error" translate={step.outputIsRaw ? 'no' : undefined}>
            {step.outputSummary}
          </span>
        )}
      </button>
    </li>
  );
}

function ApprovalRow({ approval, onOpen }: { approval: FlowApproval; onOpen: () => void }) {
  return (
    <li>
      <button
        type="button"
        className="flow-step"
        data-status={approval.status === 'waiting' ? 'waiting' : 'asked'}
        onClick={onOpen}
      >
        <ShieldQuestion size={13} aria-hidden="true" />
        <span className="flow-step-title" translate="no">
          {withNames('想用 {0}', [safe(approval.tool) || '—'])}
        </span>
        <span className="flow-step-meta">{approval.byRule ? '按本对话规则允许' : approvalLabels[approval.status]}</span>
      </button>
    </li>
  );
}

type FlowContext = {
  state: AppState;
  live: ReadonlyMap<string, RunRecord>;
  service: (run: RunRecord, workflow?: Workflow) => ServiceId;
  name: (runtimeId: string, run?: RunRecord) => string;
  reason: (text: string) => string;
  records: ReadonlyMap<string, FlowRecordState>;
  want: (task: FlowTask) => void;
  skip: (id: string) => void;
  retry: (task: FlowTask) => void;
  /** The turn or member the trace was opened for, and everything above it. */
  focus: ReadonlySet<string>;
  onOpen: (target: FlowTarget) => void;
};

function StretchNodes({
  stretch,
  workflow,
  handedOn,
  focused,
  context,
  onOpen,
}: {
  stretch: FlowStretch;
  workflow: Workflow;
  /** The next AI took over from here, so how this one ended is told there. */
  handedOn: boolean;
  focused: boolean;
  context: FlowContext;
  onOpen: (auditRowKey?: string) => void;
}) {
  const { run, change } = stretch;
  const working = activeRun(run);
  const failed = !handedOn && ['failed', 'interrupted'].includes(run.status) && !workflow.stopped;
  const [chosen, setChosen] = useState<boolean>();
  const [limit, setLimit] = useState(stepPage);
  const open = chosen ?? (working || failed || focused);
  const [why, setWhy] = useState(false);
  const service = context.service(run, workflow);
  const name = context.name(run.route.runtimeId, run);
  const previous = change && change.kind !== 'again' ? context.name(change.fromRuntimeId, change.fromRun) : '';
  const notable = stretch.entries.filter((entry) => entry.kind === 'approval' || entry.step.status === 'failed');
  const listed: FlowEntry[] = open ? stretch.entries.slice(0, limit) : notable.slice(0, 4);
  const error = failed ? safe(run.error) : '';
  return (
    <>
      {change && change.kind !== 'again' && (
        <Node
          className="flow-change"
          mark={
            <ServicePug
              service={
                change.fromRun ? context.service(change.fromRun) : serviceById(context.state, change.fromRuntimeId)
              }
              size={16}
            />
          }
        >
          <p className="flow-handoff" translate="no">
            {change.kind === 'handoff'
              ? withNames(handoffLines[change.reason], [previous, name])
              : withNames('从 {0} 换成 {1}，记录里没有写原因', [previous, name])}
          </p>
        </Node>
      )}
      <Node className="flow-run" mark={<ServicePug service={service} size={32} />}>
        <div className="flow-who">
          <strong translate="no">{name}</strong>
          <code className="conversation-trace-selection">{safe(executionSelectionLabel(run))}</code>
          <span className="flow-chooser">{chooserLabels[stretch.chooser]}</span>
          {change?.kind === 'again' && <span>又试了一次</span>}
          {stretch.duty === 'planning' && <span>先列计划</span>}
          {stretch.duty === 'vision' && <span>帮忙看图</span>}
        </div>
        {stretch.planStep && (
          <p className="flow-plan-step" translate="no">
            {withNames('计划里的「{0}」', [safe(stretch.planStep)])}
          </p>
        )}
        {stretch.reasons.length > 0 && stretch.chooser !== 'you' && (
          <button type="button" className="flow-more" aria-expanded={why} onClick={() => setWhy(!why)}>
            为什么是它
          </button>
        )}
        {[...(why ? stretch.reasons : []), ...stretch.warnings].map((reason, index) => (
          <p className="flow-reason" translate="no" key={index}>
            {context.reason(reason)}
          </p>
        ))}
        {(stretch.stepCount > 0 || stretch.entries.length > 0) && (
          <button
            type="button"
            className="flow-steps-toggle"
            aria-expanded={open}
            onClick={() => (stretch.summaryOnly ? onOpen() : setChosen(!open))}
          >
            <ChevronRight size={13} aria-hidden="true" />
            <span translate="no">{counted(stretch.stepCount, '1 步', '{0} 步')}</span>
            {stretch.counts.map(([kind, count]) => (
              <span className="flow-count" key={kind}>
                <span>{kindLabels[kind]}</span> <span translate="no">{count.toLocaleString(currentLocale())}</span>
              </span>
            ))}
            {stretch.failed.length > 0 && (
              <span className="flow-count flow-red">
                <span>失败</span> <span translate="no">{stretch.failed.length}</span>
              </span>
            )}
          </button>
        )}
        {listed.length > 0 && (
          <ol className="flow-steps">
            {listed.map((entry) =>
              entry.kind === 'step' ? (
                <StepRow key={entry.step.id} step={entry.step} onOpen={() => onOpen(entry.step.auditRowKey)} />
              ) : (
                <ApprovalRow key={entry.id} approval={entry} onOpen={() => onOpen(entry.auditRowKey)} />
              ),
            )}
          </ol>
        )}
        {open && stretch.entries.length > limit && (
          <button type="button" className="flow-more" onClick={() => setLimit(limit + stepPage * 5)}>
            <span translate="no">{withNames('还有 {0} 步', [String(stretch.entries.length - limit)])}</span>
          </button>
        )}
        <HybridRunNote run={run} />
        {stretch.files.length > 0 && (
          <p className="flow-files" translate="no">
            {counted(stretch.files.length, '改了 1 个文件', '改了 {0} 个文件')}
            {' · '}
            {stretch.files
              .slice(0, 4)
              .map((file) => safe(file.displayPath))
              .join(' · ')}
            {stretch.files.length > 4 ? ' …' : ''}
            {stretch.files.some((file) => file.checkpointId) ? ` · ${translateInterfaceText('可以撤销')}` : ''}
          </p>
        )}
        {working && !stretch.stepCount && <p className="flow-quiet">刚开始，还没有步骤</p>}
        {failed && (
          <p className="flow-red">
            <span>{run.status === 'interrupted' ? '执行中断' : '执行失败'}</span>
            {error && <span translate="no"> · {translateInterfaceText(error)}</span>}
          </p>
        )}
        {stretch.incomplete && !working && <p className="flow-quiet">这份记录不完整，有些步骤没有保存下来。</p>}
      </Node>
    </>
  );
}

const serviceById = (state: Pick<AppState, 'targets'>, runtimeId: string): ServiceId => {
  const target = state.targets?.find((item) => item.id === runtimeId);
  return target ? serviceOf(target) : 'other';
};

/** What happened inside one task: plan, each AI in turn, the members it called, and the answer. */
function TaskFlow({ task, inherited, context }: { task: FlowTask; inherited?: LoadedRecord; context: FlowContext }) {
  const { record } = task;
  const own = context.records.get(task.id);
  const loaded = own?.record;
  const workflow = record.workflow;
  const ids = [...new Set([...record.runIds, ...(loaded?.runs.map((run) => run.id) ?? [])])];
  const saved = [
    ...(inherited?.relatedRuns ?? []).filter((run) => run.workflowId === task.id),
    ...(loaded?.runs ?? []),
  ];
  const runs = mergeLiveRuns(ids, saved, context.live);
  const signature = runs
    .map((run) => `${run.id}:${run.status}:${run.events.length}:${run.events.at(-1)?.seq ?? ''}:${run.output.length}`)
    .join('|');
  const stretches = useMemo(() => flowStretches(workflow, runs), [workflow, signature]);
  const groups = membersByStretch(stretches, task.members);
  const usage = useMemo(() => flowUsage(runs), [signature]);
  const missing = own?.status === 'ready' ? ids.length - runs.length : 0;
  const working = isExecutingWorkflow(workflow);
  const reply = plainText(
    safe(
      task.reply?.content ||
        loaded?.finalOutput ||
        (working || needsAttention(workflow) ? '' : stretches.at(-1)?.answer),
    ),
  );
  const images = task.reply?.generatedImages?.length ?? 0;
  const cost = formatStoryCost(usage.costUsd);
  const last = runs.at(-1);
  const checklist = workflow.taskList
    ? taskListProgress(
        workflow.taskList.items,
        task.members.map((member) => ({ workflow: member.record.workflow })),
      ).map((item) => ({
        id: item.id,
        title: item.title,
        // A plan the turn ended on without starting it is not waiting in any queue.
        label: item.state === 'queued' && !working ? '还没开始' : taskListStateLabels[item.state],
        bad: item.state === 'failed',
      }))
    : workflow.plan.length > 1
      ? workflow.plan.map((step) => ({
          id: step.id,
          title: step.title,
          label: planLabels[step.status],
          bad: step.status === 'failed',
        }))
      : [];
  const question = workflow.userQuestion;
  const error = workflow.error && !stretches.some((stretch) => stretch.run.error === workflow.error);
  const notice = task.notice?.systemNotice?.text;
  const root = (runId?: string): FlowTarget => ({
    workflowId: task.id,
    runId,
    record: loaded ?? (saved.length ? { workflow, runs: saved, relatedRuns: [] } : undefined),
  });
  return (
    <>
      <ol className="flow-line">
        {record.removed && <Node>这条任务已移除；消息保留</Node>}
        {record.removed && record.runIds.length > 20 && <Node>仅加载最近 20 次运行；更早记录可在执行记录中查看。</Node>}
        {checklist.length > 0 && (
          <Node>
            <strong className="flow-label">计划</strong>
            <ol className="flow-plan">
              {checklist.map((item) => (
                <li key={item.id}>
                  <span translate="no">{safe(item.title)}</span>
                  <span className={item.bad ? 'flow-red' : 'flow-quiet'}>{item.label}</span>
                </li>
              ))}
            </ol>
          </Node>
        )}
        {stretches.map((stretch, index) => (
          <StretchGroup key={stretch.run.id}>
            <StretchNodes
              stretch={stretch}
              workflow={workflow}
              handedOn={stretches[index + 1]?.change?.kind === 'handoff'}
              focused={context.focus.has(task.id) && index === stretches.length - 1}
              context={context}
              onOpen={(auditRowKey) =>
                context.onOpen({ ...root(stretch.run.id), tab: auditRowKey ? 'calls' : 'story', auditRowKey })
              }
            />
            {groups[index]!.length > 0 && (
              <MemberList members={groups[index]!} inherited={inherited ?? loaded} context={context} />
            )}
          </StretchGroup>
        ))}
        {!stretches.length && task.members.length > 0 && (
          <MemberList members={task.members} inherited={inherited ?? loaded} context={context} />
        )}
        {!ids.length && !task.members.length && !reply && (
          <Node>
            <span>{workflow.status === 'completed' ? '这一轮没有调用 AI' : '没有 AI 开始做这一轮'}</span>
          </Node>
        )}
        {missing > 0 && !record.removed && (
          <Node>
            <span translate="no">{counted(missing, '有 1 次运行的记录找不到了', '有 {0} 次运行的记录找不到了')}</span>
          </Node>
        )}
        {(workflow.delegation?.checkpoints ?? []).map((point, index) => (
          <Node key={`checkpoint:${index}`}>
            <span translate="no">{withNames('进度：{0}', [safe(point.progress)])}</span>
          </Node>
        ))}
        {task.supplements.map((message) => (
          <Node key={message.id}>
            <strong className="flow-label">
              {message.steering?.status === 'failed' ? '你补充了（没有送到）' : '你补充了'}
            </strong>
            <Passage className="flow-passage" value={safe(message.content)} limit={240} />
          </Node>
        ))}
        {question && (
          <Node className={question.answeredMessageId ? '' : 'flow-asking'}>
            <strong className="flow-label">{question.answeredMessageId ? '问过你' : '等你回答'}</strong>
            <Passage className="flow-passage" value={safe(question.text)} limit={240} />
          </Node>
        )}
        {own?.status === 'loading' && !loaded && (
          <Node>
            <span role="status">正在加载记录…</span>
          </Node>
        )}
        {own?.status === 'failed' && (
          <Node className="flow-load-failed">
            <p className="flow-red" role="alert">
              <span>这一轮的记录加载失败</span>
              {own.error && <span translate="no"> · {translateInterfaceText(safe(own.error))}</span>}
            </p>
            <button type="button" className="button secondary tiny" onClick={() => context.retry(task)}>
              重试
            </button>
          </Node>
        )}
        {notice && notice !== workflow.error && (
          <Node>
            <p className="flow-quiet" translate="no">
              {translateInterfaceText(safe(notice))}
            </p>
          </Node>
        )}
        {error && (
          <Node>
            <p className={needsAttention(workflow) ? 'flow-red' : 'flow-quiet'} translate="no">
              {translateInterfaceText(safe(workflow.error))}
            </p>
          </Node>
        )}
        {(reply || images > 0) && (
          <Node
            className="flow-reply"
            mark={last ? <ServicePug service={context.service(last, workflow)} size={16} /> : undefined}
          >
            <strong className="flow-label">{task.members.length ? '汇总后的回复' : '回复'}</strong>
            {reply && <Passage className="flow-passage" value={reply} limit={360} />}
            {images > 0 && (
              <button
                type="button"
                className="flow-more"
                onClick={() => context.onOpen({ ...root(last?.id), tab: 'result' })}
              >
                <span translate="no">{counted(images, '看 1 张图', '看 {0} 张图')}</span>
              </button>
            )}
          </Node>
        )}
      </ol>
      <p className="flow-foot">
        <WorkflowElapsed workflow={workflow} runs={runs} />
        {usage.tokens !== undefined && <span translate="no">{usage.tokens.toLocaleString(currentLocale())} token</span>}
        {cost && <span translate="no">{cost}</span>}
        <button type="button" className="flow-more" onClick={() => context.onOpen({ ...root(last?.id), tab: 'story' })}>
          看细节
        </button>
      </p>
    </>
  );
}

const StretchGroup = ({ children }: { children: ReactNode }) => <>{children}</>;

function MemberList({
  members,
  inherited,
  context,
}: {
  members: FlowTask[];
  inherited?: LoadedRecord;
  context: FlowContext;
}) {
  return (
    <Node className="flow-members">
      <strong className="flow-label" translate="no">
        {counted(members.length, '分给 1 名成员', '分给 {0} 名成员')}
      </strong>
      <ul>
        {members.map((member) => (
          <Member key={member.id} task={member} inherited={inherited} context={context} />
        ))}
      </ul>
    </Node>
  );
}

function Member({ task, inherited, context }: { task: FlowTask; inherited?: LoadedRecord; context: FlowContext }) {
  const { workflow } = task.record;
  const [chosen, setChosen] = useState<boolean>();
  const bad = needsAttention(workflow);
  const open = chosen ?? (isExecutingWorkflow(workflow) || bad || context.focus.has(task.id));
  const runs = mergeLiveRuns(
    task.record.runIds,
    [...(inherited?.relatedRuns ?? []), ...(context.records.get(task.id)?.record?.runs ?? [])],
    context.live,
  );
  const last = runs.filter((run) => !run.visualAssistant).at(-1);
  const agent = workflow.delegation?.agent?.label;
  const role = workflow.delegation?.role ?? 'worker';
  // The family's record normally covers its members; one it left out is read on its own.
  const uncovered = Boolean(inherited) && runs.length < task.record.runIds.length;
  useEffect(() => {
    if (open && uncovered) context.want(task);
  }, [open, uncovered]);
  return (
    <li className="flow-member" data-turn-id={task.id}>
      <button type="button" className="flow-member-head" aria-expanded={open} onClick={() => setChosen(!open)}>
        <ServicePug service={last ? context.service(last, workflow) : 'other'} size={16} />
        <span className="flow-member-name">
          {agent ? <strong translate="no">{safe(agent)}</strong> : <strong>{delegationRoleLabels[role]}</strong>}
          <span className="flow-member-task" translate="no">
            {safe(recordTitle(task.record))}
          </span>
        </span>
        <span className="flow-member-meta">
          {last && <span translate="no">{context.name(last.route.runtimeId, last)}</span>}
          <span className={bad ? 'flow-red' : undefined}>
            {task.record.removed ? '已移除' : workflowDisplayStatus(workflow, runs).label}
          </span>
          <WorkflowElapsed workflow={workflow} runs={runs} />
        </span>
        <ChevronRight size={13} aria-hidden="true" />
      </button>
      {open && <TaskFlow task={task} inherited={inherited} context={context} />}
    </li>
  );
}

/** Tells when a turn comes near the visible part of the flow; without an observer every turn counts as near. */
function useNear(near: () => void, away: () => void) {
  const element = useRef<HTMLElement>(null);
  const latest = useRef({ near, away });
  latest.current = { near, away };
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    if (!element.current || typeof IntersectionObserver === 'undefined') {
      setSeen(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        const visible = entries.at(-1)!.isIntersecting;
        setSeen(visible);
        if (!visible) latest.current.away();
      },
      { rootMargin: '400px 0px' },
    );
    observer.observe(element.current);
    return () => observer.disconnect();
  }, []);
  return { element, seen };
}

function TurnHead({
  number,
  who,
  at,
  text,
  children,
}: {
  number: number;
  who: string;
  at: string;
  text: string;
  children?: ReactNode;
}) {
  return (
    <header className="flow-turn-head">
      <span className="flow-number" translate="no" aria-hidden="true">
        {String(number).padStart(2, '0')}
      </span>
      <div>
        <p className="flow-turn-meta">
          <span>{who}</span>
          <time dateTime={at} translate="no">
            {clock(at)}
          </time>
          {children}
        </p>
        {text && <Passage className="flow-ask" value={text} limit={240} />}
      </div>
    </header>
  );
}

function askedBy(workflow: Workflow): string {
  const kind = workflow.input.backgroundTrigger?.kind;
  return kind === 'schedule' ? '定时任务' : kind === 'peer' ? '另一条对话发来' : kind ? '自动发起' : '你说';
}

function TaskTurn({ task, number, context }: { task: FlowTask; number: number; context: FlowContext }) {
  const { workflow } = task.record;
  const family = useMemo(() => flowFamily(task), [task]);
  const recorded = family.some((member) => member.record.runIds.length > 0);
  const { element, seen } = useNear(
    () => undefined,
    () => context.skip(task.id),
  );
  const version = flowVersion(family, context.live);
  useEffect(() => {
    if (seen && recorded) context.want(task);
  }, [seen, recorded, version]);
  const runs = [...context.live.values()];
  const attempt = workflow.attempt ?? (workflow.supersededBy ? 1 : undefined);
  return (
    <section
      className="flow-turn"
      ref={element}
      data-turn-id={task.id}
      aria-label={withNames('第 {0} 轮', [String(number)])}
      data-names
    >
      <TurnHead
        number={number}
        who={askedBy(workflow)}
        at={task.at}
        text={safe(context.records.get(task.id)?.record?.userInput ?? task.record.text)}
      >
        {attempt && <span translate="no">{withNames('第 {0} 次', [String(attempt)])}</span>}
        {task.record.relation === 'continuation' && <span>接着上一轮做</span>}
        <span className={needsAttention(workflow) ? 'flow-red' : undefined}>
          {task.record.removed ? '已移除' : workflowDisplayStatus(workflow, runs).label}
        </span>
      </TurnHead>
      <TaskFlow task={task} context={context} />
    </section>
  );
}

function NoteTurn({ note, number }: { note: FlowNote; number: number }) {
  const first = note.request ?? note.replies[0];
  const imported = Boolean(first?.importedFrom);
  const search = note.request?.webSearch;
  return (
    <section
      className="flow-turn"
      data-turn-id={note.id}
      aria-label={withNames('第 {0} 轮', [String(number)])}
      data-names
    >
      <TurnHead
        number={number}
        who={note.request ? '你说' : '消息'}
        at={note.at}
        text={note.request ? safe(note.request.content) : ''}
      />
      <ol className="flow-line">
        {search ? (
          <Node>
            <span translate="no">{withNames('搜索网页「{0}」', [safe(search.searchQuery ?? search.query)])}</span>
            {search.status === 'failed' && (
              <span className="flow-red">
                {' · '}
                <span>失败</span>
              </span>
            )}
          </Node>
        ) : (
          <Node>{imported ? '这是导入的历史消息，没有执行过程' : '这一轮没有执行记录'}</Node>
        )}
        {note.replies.map((message) => (
          <Node className="flow-reply" key={message.id}>
            <strong className="flow-label">回复</strong>
            <Passage className="flow-passage" value={safe(message.content)} limit={360} />
          </Node>
        ))}
      </ol>
    </section>
  );
}

/** Changes when a run of the family ends, so its saved record is read again. */
const flowVersion = (family: readonly FlowTask[], live: ReadonlyMap<string, RunRecord>) =>
  family
    .flatMap((member) => member.record.runIds)
    .map((id) => {
      const run = live.get(id);
      return run && !activeRun(run) ? `${id}:${run.status}:${run.endedAt ?? ''}` : id;
    })
    .join('|');

/** The tasks above a turn or member and itself. */
function pathTo(tasks: readonly FlowTask[], id: string | undefined): string[] {
  for (const task of tasks) {
    if (task.id === id) return [task.id];
    const below = pathTo(task.members, id);
    if (below.length) return [task.id, ...below];
  }
  return [];
}

async function loadRecord(api: Api, record: TraceRecord): Promise<LoadedRecord> {
  const { workflow } = record;
  if (!record.removed) {
    let result: ExecutionRecordRequestState | undefined;
    await requestExecutionRecord(api, workflow.id, record.runIds.at(-1) ?? '', (next) => {
      result = next;
    }).promise;
    if (result?.status !== 'ready' || !result.record) throw new Error(result?.error ?? '记录加载失败');
    return result.record;
  }
  const runs: RunRecord[] = [];
  // One after another: a removed task has no joint record, and its turn must not take every connection.
  for (const id of record.runIds.slice(-20)) {
    const run = await api<RunRecord>(`/api/runs/${encodeURIComponent(id)}`, undefined, 'GET');
    if (run.id !== id || (run.workflowId && run.workflowId !== workflow.id))
      throw new Error('返回的执行记录与所选记录不一致。');
    runs.push(run);
  }
  return { workflow, runs, relatedRuns: [] };
}

/** The whole conversation from the first turn to the last, with everything the records say happened in between. */
export function ConversationFlow({
  records,
  messages,
  state,
  api,
  focusId,
  onOpen,
  onRecord,
}: {
  records: readonly TraceRecord[];
  messages: readonly ConversationMessage[];
  state: AppState;
  api: Api;
  /** The task the trace was opened from: it is scrolled to and its steps are open. */
  focusId?: string;
  onOpen: (target: FlowTarget) => void;
  /** Older members and their messages come with a record; the caller keeps them. */
  onRecord?: (record: LoadedRecord) => void;
}) {
  const turns = useMemo(() => conversationFlow(records, messages), [records, messages]);
  const tasks = turns.filter((turn): turn is FlowTask => turn.kind === 'task');
  const live = useMemo(() => new Map(state.runs.map((run) => [run.id, run])), [state.runs]);
  const [loaded, setLoaded] = useState<ReadonlyMap<string, FlowRecordState>>(new Map());
  const latest = useRef({ api, live, onRecord });
  latest.current = { api, live, onRecord };
  const loader = useRef<FlowRecordLoader>(undefined);
  loader.current ??= flowRecordLoader((id, value) => {
    setLoaded((previous) => new Map(previous).set(id, value));
    if (value.status === 'ready' && value.record) latest.current.onRecord?.(value.record);
  });
  useEffect(() => {
    loader.current!.open();
    return () => loader.current!.close();
  }, []);
  const request = (task: FlowTask) => ({
    id: task.id,
    version: flowVersion(flowFamily(task), latest.current.live),
    load: () => loadRecord(latest.current.api, task.record),
  });
  const container = useRef<HTMLDivElement>(null);
  const latestTask = tasks.at(-1);
  const target = focusId ?? (latestTask && isExecutingWorkflow(latestTask.record.workflow) ? latestTask.id : undefined);
  useEffect(() => {
    if (!target) return;
    [...(container.current?.querySelectorAll<HTMLElement>('[data-turn-id]') ?? [])]
      .find((element) => element.dataset.turnId === target)
      ?.scrollIntoView({ block: 'start' });
    // Only where it was opened: later turns arriving must not move what is being read.
  }, [focusId]);
  const translateRoute = routeTranslator(
    // Names people chose stay as written; the ones PugPort gave (Codex · 本机) are interface text.
    new Set(
      [...(state.targets ?? []), ...(state.runtimes ?? [])]
        .map((item) => item.label)
        .filter((label) => shownName(label) === label),
    ),
  );
  const context: FlowContext = {
    state,
    live,
    records: loaded,
    service: (run, workflow) =>
      workflow?.localTurn === run.route.runtimeId
        ? 'local'
        : state.targets?.some((item) => item.id === run.route.runtimeId)
          ? serviceById(state, run.route.runtimeId)
          : run.account
            ? serviceOf({ provider: run.account.provider })
            : 'other',
    name: (runtimeId, run) =>
      safe(
        pugName(
          { targets: state.targets ?? [] },
          state.targets?.find((item) => item.id === runtimeId)?.label ?? run?.account?.label ?? runtimeId,
        ),
      ),
    reason: (text) => translateRoute(text) ?? text,
    want: (task) => loader.current!.want(request(task)),
    skip: (id) => loader.current!.skip(id),
    retry: (task) => loader.current!.retry(request(task)),
    focus: new Set(pathTo(tasks, focusId)),
    onOpen,
  };
  const everyTask = tasks.flatMap(flowFamily);
  const elapsed = tasks.reduce(
    (total, task) => total + (workflowElapsed(task.record.workflow, state.runs, Date.now())?.elapsedMs ?? 0),
    0,
  );
  const trouble = everyTask.filter((task) => needsAttention(task.record.workflow)).length;
  return (
    <div className="conversation-flow" ref={container}>
      <dl className="flow-totals">
        <Total value={String(turns.length)} label="轮对话" />
        {everyTask.length > tasks.length && <Total value={String(everyTask.length - tasks.length)} label="名成员" />}
        {elapsed > 0 && <Total {...workTime(elapsed)} />}
        {trouble > 0 && <Total value={String(trouble)} label="处要处理" bad />}
      </dl>
      {turns.map((turn, index) =>
        turn.kind === 'task' ? (
          <TaskTurn key={turn.id} task={turn} number={index + 1} context={context} />
        ) : (
          <NoteTurn key={turn.id} note={turn} number={index + 1} />
        ),
      )}
    </div>
  );
}

/** One round number with its unit as the label; the exact times stand beside each turn. */
function workTime(elapsedMs: number): { value: string; label: string } {
  const minutes = elapsedMs / 60_000;
  if (minutes < 1) return { value: String(Math.max(1, Math.round(elapsedMs / 1000))), label: '秒用时' };
  if (minutes < 100) return { value: String(Math.round(minutes)), label: '分钟用时' };
  return {
    value: (minutes / 60).toLocaleString(currentLocale(), { maximumFractionDigits: 1 }),
    label: '小时用时',
  };
}

function Total({ value, label, bad }: { value: string; label: string; bad?: boolean }) {
  return (
    <div className={bad ? 'flow-red' : undefined}>
      <dt>{label}</dt>
      <dd translate="no">{value}</dd>
    </div>
  );
}
