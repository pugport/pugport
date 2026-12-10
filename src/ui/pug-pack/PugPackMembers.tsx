import { useState, type ReactNode } from 'react';
import { Activity, ArrowUp, GitBranch } from 'lucide-react';
import type { AppState, ConversationMessage, RunRecord } from '../../shared/types';
import type { SwarmMessage } from '../../shared/swarm';
import {
  swarmContentPreview,
  swarmIneligibleReasonText,
  swarmMemberHistoryItems,
  swarmMemberMessages,
  swarmMessageIneligibleReason,
  type HistoryItem,
  type SwarmCommunication,
  type SwarmMemberView,
} from '../SwarmWorkspace';
import { DelegationProgress } from '../DelegationProgress';
import { ChildWorkspaceStatus } from '../ChildWorkspaceStatus';
import { TrajectoryDetailDialog } from '../Trajectory';
import { WorkflowElapsed, workflowElapsed } from '../WorkflowElapsed';
import { renderMarkdown } from '../markdown';
import { canCancelWorkflow } from '../queue-utils';
import { currentLocale, translateInterfaceText, withNames } from '../i18n';
import { PugAvatarTile, PugPixelSprite } from './PugPixelAvatars';
import { PUG_ARCHETYPES, type PugAssignment } from './pug-roster';
import { pugMemberTone } from './pug-pack-types';

const assignmentOf = (roster: ReadonlyMap<string, PugAssignment>, id: string) =>
  roster.get(id) ?? {
    archetype: 'helper' as const,
    collar: undefined,
    tileLight: undefined,
    tileDark: undefined,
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

/** Tab 3: the team strip on top, the chosen member's details on the left and its message history on the right. */
export function PugPackMembers({
  members,
  roster,
  selectedId,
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
  members: readonly SwarmMemberView[];
  roster: ReadonlyMap<string, PugAssignment>;
  /** Falls back to the first member when nothing (or a member no longer here) is chosen. */
  selectedId?: string;
  /** Live app state, for a member's progress while it works. */
  state?: AppState;
  runs: readonly RunRecord[];
  /** Every conversation message of the pack; the chosen member's own are picked out here. */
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
  const selected = members.find((member) => member.id === selectedId) ?? members[0];

  if (!selected)
    return (
      <div className="pug-members-view">
        <p className="pug-empty-note">{loading ? '正在读取成员…' : '狗群里还没有成员'}</p>
      </div>
    );

  const roleOf = (id: string) => members.find((member) => member.id === id)?.role ?? id;
  const selectedMessages = swarmMemberMessages(selected, [...messages]);
  const selectedHumanMessages = memberMessages.filter(
    (message) => message.source === 'human' && selected.workflowIds.includes(message.toWorkflowId),
  );
  const history = swarmMemberHistoryItems(selected, selectedMessages, selectedHumanMessages, communications);
  const firstInput = selectedMessages.find((message) => message.role === 'user')?.id;
  const latestReply = selectedMessages.filter((message) => message.role === 'assistant').at(-1)?.id;
  const recruits = members.filter((member) => member.parentId === selected.id);
  const activeDescendants = countActiveDescendants(selected.id, members);
  const assignment = assignmentOf(roster, selected.id);
  const workflow = selected.workflow;
  const started = Boolean(workflowElapsed(workflow, runs, Date.now()));
  const canCreateChild =
    onCreateChild &&
    !workflow.stopped &&
    !workflow.archivedAt &&
    workflow.status !== 'cancelled' &&
    !workflow.deletedAt;
  const ineligibleReason = swarmMessageIneligibleReason(selected, members);

  const article = (item: HistoryItem) => {
    const { title, text, tone } =
      item.kind === 'message'
        ? {
            title:
              item.message.role === 'user'
                ? item.message.id === firstInput
                  ? '分到的任务'
                  : '用户消息'
                : item.message.id === latestReply
                  ? '成员答复 · 最新'
                  : '成员答复',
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
    <div className="pug-members-view">
      <section className="pug-team-section" aria-label="团队成员">
        <div className="pug-section-head">
          <h3>团队成员</h3>
          <span>{members.length === 1 ? '1 位成员' : `${members.length} 位成员`}</span>
        </div>
        <div className="pug-team-strip">
          {members.map((member) => {
            const pug = assignmentOf(roster, member.id);
            const isSelected = selected?.id === member.id;
            return (
              <button
                key={member.id}
                type="button"
                className="pug-team-item"
                aria-pressed={isSelected}
                aria-label={withNames('{0} · {1}', [member.role, translateInterfaceText(member.status)])}
                title={`${member.role}\n${swarmContentPreview(member.task)}`}
                data-names
                onClick={() => onSelect(member.id)}
              >
                <PugAvatarTile
                  archetype={pug.archetype}
                  collar={pug.collar}
                  tileLight={pug.tileLight}
                  tileDark={pug.tileDark}
                  scale={3}
                  status={pugMemberTone(member)}
                  selected={isSelected}
                />
                <span className="pug-team-item-name" translate="no">
                  {member.role}
                </span>
              </button>
            );
          })}
        </div>
      </section>
      <div className="pug-members-split">
        <aside className="pug-member-meta-pane" aria-label="成员详情">
          <div className="pug-member-meta-head">
            <PugAvatarTile
              archetype={assignment.archetype}
              collar={assignment.collar}
              tileLight={assignment.tileLight}
              tileDark={assignment.tileDark}
              scale={3}
              status={pugMemberTone(selected)}
            />
            <div className="pug-member-meta-title">
              <strong translate="no">{selected.role}</strong>
              <span>{PUG_ARCHETYPES[assignment.archetype].label}</span>
            </div>
          </div>
          <dl className="pug-member-kv">
            <div className="pug-member-kv-row">
              <dt>状态</dt>
              <dd>{selected.status}</dd>
            </div>
            <div className="pug-member-kv-row">
              <dt>执行器/模型</dt>
              <dd translate="no">{selected.executor}</dd>
            </div>
            <div className="pug-member-kv-row">
              <dt>运行时长</dt>
              <dd>{started ? <WorkflowElapsed workflow={workflow} runs={runs} /> : '尚未启动'}</dd>
            </div>
          </dl>
          <div className="pug-member-task-box" title={selected.task} data-names>
            <strong>分到的任务</strong>
            <div translate="no">{swarmContentPreview(selected.task)}</div>
          </div>
          {state && workflow.delegation && (
            <DelegationProgress
              workflow={workflow}
              state={state}
              sequence={members.filter((member) => member.parentId === selected.parentId).indexOf(selected) + 1}
              messages={selectedMessages}
            />
          )}
          <ChildWorkspaceStatus
            workflow={workflow}
            onContinue={workflow.archivedAt || !onContinue ? undefined : () => onContinue(selected)}
            onDeliver={workflow.archivedAt || !onDeliver ? undefined : () => onDeliver(selected)}
            pending={memberActionPending}
          />
          {recruits.length > 0 && (
            <div className="pug-board-targets">
              <span>它拉了 {recruits.length} 位：</span>
              {recruits.map((member) => {
                const pug = assignmentOf(roster, member.id);
                return (
                  <button
                    key={member.id}
                    type="button"
                    className="pug-board-target-btn"
                    onClick={() => onSelect(member.id)}
                  >
                    <PugPixelSprite archetype={pug.archetype} collar={pug.collar} scale={1} />
                    <span translate="no">{member.role}</span>
                  </button>
                );
              })}
            </div>
          )}
          <div className="pug-member-actions">
            {selected.run && (
              <button type="button" className="button tiny quiet" onClick={() => onInspect(selected.run!.id)}>
                <Activity size={13} aria-hidden="true" />
                轨迹
              </button>
            )}
            {canCreateChild && (
              <button type="button" className="button tiny quiet" onClick={() => onCreateChild(selected)}>
                <GitBranch size={13} aria-hidden="true" />
                创建子代理
              </button>
            )}
            {onCancel && canCancelWorkflow(workflow) && (
              <button
                type="button"
                className="button tiny quiet"
                disabled={cancelling}
                title={activeDescendants > 0 ? '停止此成员会同时停止仍在运行的下级成员' : undefined}
                onClick={() => onCancel(selected)}
              >
                {activeDescendants > 0 ? `停止此成员及 ${activeDescendants} 位下级` : '停止此成员'}
              </button>
            )}
          </div>
        </aside>
        <section className="pug-member-thread-pane" aria-label="所选成员对话">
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
              <textarea aria-label={withNames('给 {0} 留言', [selected.role])} data-names value="" disabled readOnly />
              <button type="submit" className="send-button" disabled aria-label="发送成员消息">
                <ArrowUp size={17} />
              </button>
              <p className="pug-member-nudge-disabled" role="status">
                {swarmIneligibleReasonText('external')}
              </p>
            </form>
          ) : ineligibleReason ? (
            <p className="pug-member-nudge-disabled" role="status">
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
                aria-label={withNames('给 {0} 留言', [selected.role])}
                placeholder={withNames(
                  pugMemberTone(selected) === 'running'
                    ? '单独跟 {0} 说…它正在干活，会在当前任务里收到'
                    : '单独跟 {0} 说…它下次开始干活时会收到',
                  [selected.role],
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
              <button
                type="submit"
                className="send-button"
                disabled={sending || !draft.trim()}
                aria-label="发送成员消息"
              >
                <ArrowUp size={17} />
              </button>
              {delivery && <p role="status">{delivery}</p>}
            </form>
          )}
        </section>
      </div>
      {detail && (
        <TrajectoryDetailDialog title={detail.title} text={detail.text} onClose={() => setDetail(undefined)} />
      )}
    </div>
  );
}
