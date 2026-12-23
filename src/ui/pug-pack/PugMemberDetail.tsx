import { useState, type ReactNode } from 'react';
import { Activity, ArrowUp, GitBranch } from 'lucide-react';
import type { AppState, ConversationMessage, RunRecord } from '../../shared/types';
import { taskListStateLabels, type SwarmMessage } from '../../shared/swarm';
import {
  swarmContentPreview,
  swarmIneligibleReasonText,
  swarmMemberHistoryItems,
  swarmMemberMessages,
  swarmMessageIneligibleReason,
  type HistoryItem,
  type SwarmCommunication,
  type SwarmMemberView,
  type SwarmPlanView,
} from '../SwarmWorkspace';
import { DelegationProgress } from '../DelegationProgress';
import { ChildWorkspaceStatus } from '../ChildWorkspaceStatus';
import { TrajectoryDetailDialog } from '../Trajectory';
import { WorkflowElapsed, workflowElapsed } from '../WorkflowElapsed';
import { renderMarkdown } from '../markdown';
import { canCancelWorkflow } from '../queue-utils';
import { currentLocale, withNames } from '../i18n';
import { PackPug, PackSource, packBarTime, packMemberNames, packSourceName } from './PackTimeline';
import type { PackHandoff, PackLane } from './pack-timeline';
import type { PugAssignment } from './pug-roster';
import { pugMemberTone } from './pug-pack-types';

const handoffText: Record<PackHandoff['reason'], string> = {
  quota: '{0} 额度用完，换它接着做',
  authentication: '{0} 登录失效，换它接着做',
  content: '{0} 不能处理这部分内容，换它接着做',
  technical: '{0} 出了故障，换它接着做',
  selection: '按你的选择从 {0} 换过来',
};

/**
 * Counts active/waiting descendants that cancelling `memberId` will also cancel recursively,
 * matching server `workspace.ts` exact workflow-ID parent linkage (`delegation.parentId === workflow.id`).
 */
export function countActiveDescendants(memberId: string, members: readonly SwarmMemberView[]): number {
  const root = members.find((member) => member.id === memberId);
  if (!root) return 0;
  const visitedWorkflows = new Set<string>([root.workflow.id]);
  const queue = [root.workflow.id];
  let active = 0;
  while (queue.length) {
    const parentWorkflowId = queue.shift()!;
    for (const member of members) {
      if (member.workflow.delegation?.parentId !== parentWorkflowId || visitedWorkflows.has(member.workflow.id))
        continue;
      visitedWorkflows.add(member.workflow.id);
      queue.push(member.workflow.id);
      const tone = pugMemberTone(member);
      if (tone === 'running' || tone === 'waiting') active++;
    }
  }
  return active;
}

function HistoryBody({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  if (text.length <= 320 && text.split(/\r?\n/).length <= 6)
    return (
      <div className="swarm-complete-text" translate="no">
        {renderMarkdown(text)}
      </div>
    );
  return (
    <details className="swarm-message-content" open={open} onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>
        <span className="swarm-message-preview" translate="no">
          {swarmContentPreview(text)}
        </span>
        <small>
          {open ? '收起详情' : '展开详情'} · {text.length.toLocaleString()} 字
        </small>
      </summary>
      {open && (
        <div className="swarm-complete-text" translate="no">
          {renderMarkdown(text)}
        </div>
      )}
    </details>
  );
}

/**
 * One member's details as plain content for any side panel: its latest result, each stretch of work, its messages and
 * the actions it offers. The host shows the name, status and close button.
 */
export function PugMemberDetail({
  member: selected,
  lane,
  plan,
  members,
  roster,
  state,
  runs,
  messages,
  memberMessages,
  communications,
  loading,
  sending,
  draft,
  delivery,
  cancelling = false,
  memberActionPending = false,
  onSelect,
  onDraft,
  onSendMember,
  onInspect,
  onCreateChild,
  onCancel,
  onContinue,
  onDeliver,
}: {
  member: SwarmMemberView;
  /** The member's lane, for what it waits on and who worked when. */
  lane?: PackLane;
  /** The pack's checklist, shown with the member that leads it. */
  plan?: SwarmPlanView;
  members: readonly SwarmMemberView[];
  roster: ReadonlyMap<string, PugAssignment>;
  /** Live app state, for a member's progress while it works. */
  state?: AppState;
  runs: readonly RunRecord[];
  /** Every conversation message of the pack; the member's own are picked out here. */
  messages: readonly ConversationMessage[];
  memberMessages: readonly SwarmMessage[];
  communications: readonly SwarmCommunication[];
  loading: boolean;
  sending: boolean;
  draft: string;
  delivery?: string;
  cancelling?: boolean;
  memberActionPending?: boolean;
  onSelect: (id: string) => void;
  onDraft: (text: string) => void;
  onSendMember: (member: SwarmMemberView, text: string) => void;
  onInspect: (runId: string) => void;
  onCreateChild?: (member: SwarmMemberView) => void;
  onCancel?: (member: SwarmMemberView) => void;
  onContinue?: (member: SwarmMemberView) => void;
  onDeliver?: (member: SwarmMemberView) => void;
}) {
  const [detail, setDetail] = useState<{ title: ReactNode; text: string }>();
  const names = packMemberNames(members);
  const roleOf = (id: string) => names.get(id) ?? id;
  const selectedMessages = swarmMemberMessages(selected, [...messages]);
  const selectedHumanMessages = memberMessages.filter(
    (message) => message.source === 'human' && selected.workflowIds.includes(message.toWorkflowId),
  );
  const firstInput = selectedMessages.find((message) => message.role === 'user')?.id;
  const latestReply = selectedMessages.filter((message) => message.role === 'assistant').at(-1);
  // The latest reply is the result at the top, so the messages below leave it out.
  const history = swarmMemberHistoryItems(
    selected,
    selectedMessages.filter((message) => message.id !== latestReply?.id),
    selectedHumanMessages,
    communications,
  );
  const recruits = members.filter((member) => member.parentId === selected.id);
  const dependencies = members.filter((member) => lane?.dependsOn.includes(member.id));
  const activeDescendants = countActiveDescendants(selected.id, members);
  const workflow = selected.workflow;
  const started = Boolean(workflowElapsed(workflow, runs, Date.now()));
  const canCreateChild =
    onCreateChild &&
    !workflow.stopped &&
    !workflow.archivedAt &&
    workflow.status !== 'cancelled' &&
    !workflow.deletedAt;
  const ineligibleReason = swarmMessageIneligibleReason(selected, members);
  const others = (list: readonly SwarmMemberView[]) => (
    <ul className="pack-detail-people">
      {list.map((member) => (
        <li key={member.id}>
          <button type="button" onClick={() => onSelect(member.id)}>
            <PackPug assignment={roster.get(member.id)} scale={1} />
            <span translate="no">{roleOf(member.id)}</span>
          </button>
        </li>
      ))}
    </ul>
  );

  const article = (item: HistoryItem) => {
    const { title, text, tone } =
      item.kind === 'message'
        ? {
            title:
              item.message.role === 'user' ? (item.message.id === firstInput ? '分到的任务' : '用户消息') : '成员答复',
            text: item.message.content,
            tone: item.message.role,
          }
        : item.kind === 'member'
          ? {
              title: `你的留言 · ${item.message.status === 'queued' ? '已排队' : '已送达'}`,
              text: item.message.text,
              tone: 'user',
            }
          : item.message.to === selected.id
            ? { title: withNames('来自 {0}', [roleOf(item.message.from)]), text: item.message.text, tone: 'peer' }
            : {
                title: withNames('发给 {0}', [roleOf(item.message.to)]),
                text: item.message.text,
                tone: 'peer outgoing',
              };
    // A message between members names one of them; the other headings are interface text.
    const heading = item.kind === 'peer' ? <span translate="no">{title}</span> : title;
    return (
      <article key={item.key} data-swarm-message={item.key} className={`swarm-history-message ${tone}`}>
        <header>
          <strong>{heading}</strong>
          <time dateTime={item.at}>
            {new Date(item.at).toLocaleTimeString(currentLocale(), { hour: '2-digit', minute: '2-digit' })}
          </time>
          <button type="button" className="swarm-full-text" onClick={() => setDetail({ title: heading, text })}>
            查看全文
          </button>
        </header>
        <HistoryBody text={text} />
      </article>
    );
  };

  const send = () => {
    if (!sending && !ineligibleReason && draft.trim()) onSendMember(selected, draft);
  };

  return (
    <div className="pack-detail" data-member-detail={selected.id}>
      <div className="pack-detail-actions">
        {selected.run && (
          <button type="button" className="pack-button" onClick={() => onInspect(selected.run!.id)}>
            <Activity size={14} aria-hidden="true" />
            轨迹
          </button>
        )}
        {canCreateChild && (
          <button type="button" className="pack-button" onClick={() => onCreateChild(selected)}>
            <GitBranch size={14} aria-hidden="true" />
            创建子代理
          </button>
        )}
        {onCancel && canCancelWorkflow(workflow) && (
          <button
            type="button"
            className="pack-button"
            disabled={cancelling}
            title={activeDescendants > 0 ? '停止此成员会同时停止仍在运行的下级成员' : undefined}
            onClick={() => onCancel(selected)}
          >
            {activeDescendants > 0 ? `停止此成员及 ${activeDescendants} 位下级` : '停止此成员'}
          </button>
        )}
      </div>
      {latestReply && (
        <section>
          <h4>最新结果</h4>
          <HistoryBody text={latestReply.content} />
        </section>
      )}
      {state && workflow.delegation ? (
        <section>
          <h4>进展</h4>
          <DelegationProgress
            workflow={workflow}
            state={state}
            sequence={members.filter((member) => member.parentId === selected.parentId).indexOf(selected) + 1}
            messages={selectedMessages}
          />
        </section>
      ) : (
        <>
          <section>
            <h4>任务</h4>
            <p translate="no">{swarmContentPreview(selected.task)}</p>
          </section>
          <dl>
            <div>
              <dt>执行器/模型</dt>
              <dd translate="no">{selected.executor}</dd>
            </div>
            <div>
              <dt>运行时长</dt>
              <dd>{started ? <WorkflowElapsed workflow={workflow} runs={runs} /> : '尚未启动'}</dd>
            </div>
          </dl>
        </>
      )}
      {plan && !selected.parentId && (
        <section>
          <h4>任务清单</h4>
          <ol className="pack-detail-plan">
            {plan.rows.map((row) => (
              <li key={row.id}>
                <span translate="no">{row.title}</span>
                <small>{taskListStateLabels[row.state]}</small>
              </li>
            ))}
          </ol>
        </section>
      )}
      {lane && lane.bars.length > 0 && (
        <section>
          <h4>经过</h4>
          <ol className="pack-detail-stretches">
            {lane.bars.map((bar) => (
              <li key={bar.id}>
                <span>
                  {packSourceName(bar) ? <PackSource source={bar} /> : <span>没有记录是谁做的</span>}
                  <time translate="no">{packBarTime(bar)}</time>
                </span>
                {bar.step && <p translate="no">{bar.step}</p>}
                {bar.handoff?.from && (
                  <p translate="no">{withNames(handoffText[bar.handoff.reason], [packSourceName(bar.handoff.from)])}</p>
                )}
              </li>
            ))}
          </ol>
        </section>
      )}
      {dependencies.length > 0 && (
        <section>
          <h4>要等谁先做完</h4>
          {others(dependencies)}
        </section>
      )}
      {recruits.length > 0 && (
        <section>
          <h4>它拉来的成员</h4>
          {others(recruits)}
        </section>
      )}
      <ChildWorkspaceStatus
        workflow={workflow}
        onContinue={workflow.archivedAt || !onContinue ? undefined : () => onContinue(selected)}
        onDeliver={workflow.archivedAt || !onDeliver ? undefined : () => onDeliver(selected)}
        pending={memberActionPending}
      />
      <section className="pack-detail-thread" aria-label="所选成员对话">
        <h4>消息</h4>
        <div className="swarm-member-history">
          {history.map(article)}
          {!history.length && (
            <p className="quiet-text">
              {loading ? '正在读取成员对话…' : '它的答复、和其他成员互发的消息都会按时间出现在这里。'}
            </p>
          )}
        </div>
        {ineligibleReason === 'external' ? (
          <form className="swarm-member-composer" onSubmit={(event) => event.preventDefault()}>
            <textarea
              aria-label={withNames('给 {0} 留言', [roleOf(selected.id)])}
              data-names
              value=""
              disabled
              readOnly
            />
            <button type="submit" className="send-button" disabled aria-label="发送成员消息">
              <ArrowUp size={17} />
            </button>
            <p className="pack-say-note" role="status">
              {swarmIneligibleReasonText('external')}
            </p>
          </form>
        ) : ineligibleReason ? (
          <p className="pack-say-note" role="status">
            {swarmIneligibleReasonText(ineligibleReason)}
          </p>
        ) : (
          <form
            className="swarm-member-composer"
            onSubmit={(event) => {
              event.preventDefault();
              send();
            }}
          >
            <textarea
              aria-label={withNames('给 {0} 留言', [roleOf(selected.id)])}
              placeholder={withNames(
                pugMemberTone(selected) === 'running'
                  ? '单独跟 {0} 说…它正在干活，会在当前任务里收到'
                  : '单独跟 {0} 说…它下次开始干活时会收到',
                [roleOf(selected.id)],
              )}
              data-names
              value={draft}
              maxLength={8000}
              onChange={(event) => onDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault();
                  send();
                }
              }}
            />
            <button type="submit" className="send-button" disabled={sending || !draft.trim()} aria-label="发送成员消息">
              <ArrowUp size={17} />
            </button>
            {delivery && <p role="status">{delivery}</p>}
          </form>
        )}
      </section>
      {detail && (
        <TrajectoryDetailDialog title={detail.title} text={detail.text} onClose={() => setDetail(undefined)} />
      )}
    </div>
  );
}
