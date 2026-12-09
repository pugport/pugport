import { useState, type CSSProperties } from 'react';
import { ArrowUp } from 'lucide-react';
import type { SwarmMessage } from '../../shared/swarm';
import { swarmContentPreview, type SwarmCommunication, type SwarmMemberView } from '../SwarmWorkspace';
import { renderMarkdown } from '../markdown';
import { currentLocale } from '../i18n';
import { PugAvatarTile, PugPackClusterSprite, PugPixelSprite } from './PugPixelAvatars';
import type { PugAssignment } from './pug-roster';
import {
  isExternalSwarmMember,
  type PugPackBoardEntry,
  type PugPackBoardMessage,
  type PugPackBoardMilestone,
  type PugPackFanOutResult,
} from './pug-pack-types';

const failedStatuses = new Set(['failed', 'cancelled', 'interrupted', 'blocked']);
const byTimeThenId = (a: { at: string; id: string }, b: { at: string; id: string }) =>
  a.at.localeCompare(b.at) || a.id.localeCompare(b.id);

/**
 * One chronological stream: your messages to members, members' messages to each other (deduplicated by id, numbered
 * #1, #2… in time order) and compact join / done / stopped milestones.
 */
export function buildPugBoardTimeline(
  members: readonly SwarmMemberView[],
  memberMessages: readonly SwarmMessage[],
  communications: readonly SwarmCommunication[],
): PugPackBoardEntry[] {
  const byId = new Map(members.map((member) => [member.id, member]));
  const byWorkflow = new Map(members.flatMap((member) => member.workflowIds.map((id) => [id, member] as const)));
  const messages = new Map<string, Omit<PugPackBoardMessage, 'seq'>>();
  for (const message of memberMessages) {
    if (message.source !== 'human' || messages.has(message.id)) continue;
    const target = byWorkflow.get(message.toWorkflowId);
    messages.set(message.id, {
      kind: 'message',
      id: message.id,
      at: message.createdAt,
      source: 'human',
      fromLabel: '你',
      toMemberId: target?.id ?? message.toWorkflowId,
      toLabel: target?.role ?? message.toWorkflowId,
      text: message.text,
      status: message.status,
      ...(message.toRunId ? { runId: message.toRunId } : {}),
    });
  }
  for (const message of communications) {
    if (messages.has(message.id)) continue;
    messages.set(message.id, {
      kind: 'message',
      id: message.id,
      at: message.at,
      source: 'agent',
      fromMemberId: message.from,
      fromLabel: byId.get(message.from)?.role ?? message.from,
      toMemberId: message.to,
      toLabel: byId.get(message.to)?.role ?? message.to,
      text: message.text,
      ...(message.status ? { status: message.status } : {}),
      ...(message.runId ? { runId: message.runId } : {}),
    });
  }
  const numbered: PugPackBoardMessage[] = [...messages.values()]
    .sort(byTimeThenId)
    .map((message, index) => ({ ...message, seq: index + 1 }));

  const milestones: PugPackBoardMilestone[] = [];
  for (const member of members) {
    const base = { kind: 'milestone' as const, memberId: member.id, memberLabel: member.role };
    if (member.depth > 0)
      milestones.push({ ...base, id: `joined:${member.id}`, at: member.workflow.createdAt, event: 'joined' });
    const endedAt = member.run?.endedAt ?? member.workflow.updatedAt;
    if (member.workflow.status === 'completed')
      milestones.push({ ...base, id: `done:${member.id}`, at: endedAt, event: 'done' });
    else if (failedStatuses.has(member.workflow.status))
      milestones.push({ ...base, id: `failed:${member.id}`, at: endedAt, event: 'failed' });
  }
  return [...numbered, ...milestones].sort(byTimeThenId);
}

/** `@全体成员 …` / `@all …` or `@<member name> …` at the start of the draft picks who it goes to. */
export function parseBoardTarget(
  text: string,
  members: readonly SwarmMemberView[],
): { target: 'all' | string; body: string } | undefined {
  if (!text.startsWith('@')) return undefined;
  const lower = text.toLowerCase();
  const after = (name: string) => {
    const prefix = `@${name.toLowerCase()}`;
    return lower.startsWith(prefix) && /\s/.test(text.charAt(prefix.length))
      ? text.slice(prefix.length).trim()
      : undefined;
  };
  for (const name of ['all', '全体成员']) {
    const body = after(name);
    if (body !== undefined) return { target: 'all', body };
  }
  // Longest names first, so "Codex · 本机" wins over "Codex".
  const named = [...members].filter((member) => member.role.trim()).sort((a, b) => b.role.length - a.role.length);
  for (const member of named) {
    const body = after(member.role);
    if (body !== undefined) return { target: member.id, body };
  }
  return undefined;
}

const fallbackAssignment = (roster: ReadonlyMap<string, PugAssignment>, id?: string) =>
  (id ? roster.get(id) : undefined) ?? {
    archetype: 'helper' as const,
    collar: undefined,
    tileLight: undefined,
    tileDark: undefined,
  };

const pillStyle = (assignment?: PugAssignment) =>
  (assignment
    ? { '--pug-pill-light': assignment.tileLight, '--pug-pill-dark': assignment.tileDark }
    : {}) as CSSProperties;

const shortTime = (at: string) =>
  new Date(at).toLocaleTimeString(currentLocale(), { hour: '2-digit', minute: '2-digit' });

const externalNote = '外部智能体暂不支持在狗群中直接留言，请在其原对话中跟进。';

function BoardBody({ id, text }: { id: string; text: string }) {
  const [open, setOpen] = useState(false);
  if (text.length <= 320 && text.split(/\r?\n/).length <= 6)
    return (
      <div className="pug-board-msg-body" translate="no">
        {renderMarkdown(text)}
      </div>
    );
  return (
    <details
      className="pug-board-msg-body swarm-message-content"
      data-board-message={id}
      open={open}
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary>
        <span className="swarm-message-preview" translate="no">
          {swarmContentPreview(text)}
        </span>
        <small>
          {open ? '收起详情' : '展开详情'} · {text.length.toLocaleString()} 字
        </small>
      </summary>
      {open && <div translate="no">{renderMarkdown(text)}</div>}
    </details>
  );
}

function Milestone({ entry, onSelectMember }: { entry: PugPackBoardMilestone; onSelectMember: (id: string) => void }) {
  return (
    <div className={`pug-board-milestone ${entry.event}`} data-board-entry={entry.id}>
      <button type="button" className="pug-board-sender" translate="no" onClick={() => onSelectMember(entry.memberId)}>
        {entry.memberLabel}
      </button>
      <span>{entry.event === 'joined' ? '加入了狗群' : entry.event === 'done' ? '完成了任务' : '未能完成任务'}</span>
      <time dateTime={entry.at}>{shortTime(entry.at)}</time>
    </div>
  );
}

function BoardMessage({
  entry,
  roster,
  onSelectMember,
}: {
  entry: PugPackBoardMessage;
  roster: ReadonlyMap<string, PugAssignment>;
  onSelectMember: (id: string) => void;
}) {
  const sender = entry.source === 'agent' ? fallbackAssignment(roster, entry.fromMemberId) : undefined;
  const fromMemberId = entry.fromMemberId;
  return (
    <article className={`pug-board-message ${entry.source}`} data-board-entry={entry.id}>
      {sender ? (
        <PugAvatarTile
          archetype={sender.archetype}
          collar={sender.collar}
          tileLight={sender.tileLight}
          tileDark={sender.tileDark}
          scale={2}
        />
      ) : (
        <span className="pug-board-user-badge" aria-hidden="true">
          你
        </span>
      )}
      <div className="pug-board-msg-main">
        <header className="pug-board-msg-head">
          {fromMemberId ? (
            <button
              type="button"
              className="pug-board-sender"
              translate="no"
              onClick={() => onSelectMember(fromMemberId)}
            >
              {entry.fromLabel}
            </button>
          ) : (
            <strong className="pug-board-sender">{entry.fromLabel}</strong>
          )}
          <span className="pug-board-seq">{`#${entry.seq}`}</span>
          <button
            type="button"
            className="pug-mention-pill"
            style={pillStyle(roster.get(entry.toMemberId))}
            onClick={() => onSelectMember(entry.toMemberId)}
          >
            <span translate="no">@{entry.toLabel}</span>
          </button>
          <time className="pug-board-msg-time" dateTime={entry.at}>
            {shortTime(entry.at)}
          </time>
          {entry.status === 'queued' ? (
            <span className="pug-board-msg-status">已排队</span>
          ) : entry.status === 'delivered' ? (
            <span className="pug-board-msg-status">已送达</span>
          ) : null}
        </header>
        <BoardBody id={entry.id} text={entry.text} />
      </div>
    </article>
  );
}

/** Tab 2: the shared board — everything said in the pack, in order, with a composer to @ one member or everyone. */
export function PugPackBoard({
  members,
  roster,
  memberMessages,
  communications,
  loading,
  sending,
  draft,
  onDraft,
  onSelectMember,
  onSendMember,
  onSendAll,
}: {
  members: readonly SwarmMemberView[];
  roster: ReadonlyMap<string, PugAssignment>;
  memberMessages: readonly SwarmMessage[];
  communications: readonly SwarmCommunication[];
  loading: boolean;
  sending: boolean;
  draft: string;
  onDraft: (text: string) => void;
  onSelectMember: (id: string) => void;
  onSendMember: (member: SwarmMemberView, text: string) => Promise<boolean>;
  onSendAll: (text: string) => Promise<PugPackFanOutResult | undefined>;
}) {
  const timeline = buildPugBoardTimeline(members, memberMessages, communications);
  const lead = members.find((member) => member.depth === 0) ?? members[0];
  const [picked, setPicked] = useState<'all' | string>();
  const parsed = parseBoardTarget(draft, members);
  const chosen =
    parsed?.target ?? (picked === 'all' || members.some((member) => member.id === picked) ? picked : lead?.id);
  const target = chosen === 'all' ? undefined : members.find((member) => member.id === chosen);
  const body = parsed ? parsed.body : draft;
  const externalTarget = Boolean(target && isExternalSwarmMember(target));
  const externalCount = members.filter(isExternalSwarmMember).length;
  const canSend = !sending && !externalTarget && Boolean(body.trim()) && (chosen === 'all' || Boolean(target));
  const chooseTarget = (next: 'all' | string) => {
    setPicked(next);
    if (parsed) onDraft(parsed.body);
  };

  const submit = async () => {
    if (!canSend) return;
    const ok =
      chosen === 'all'
        ? await onSendAll(body).then((result) => Boolean(result && result.sent + result.queued > 0))
        : target
          ? await onSendMember(target, body)
          : false;
    if (ok) onDraft('');
  };

  return (
    <div className="pug-board-wrap">
      <div className="pug-board-stream" aria-label="留言板" aria-live="polite">
        {timeline.map((entry) =>
          entry.kind === 'milestone' ? (
            <Milestone key={entry.id} entry={entry} onSelectMember={onSelectMember} />
          ) : (
            <BoardMessage key={entry.id} entry={entry} roster={roster} onSelectMember={onSelectMember} />
          ),
        )}
        {!timeline.length && (
          <p className="pug-empty-note">
            {loading ? '正在读取留言板…' : '还没有留言。你的留言和成员之间互发的消息都会按时间出现在这里。'}
          </p>
        )}
      </div>
      <form
        className="pug-board-composer"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <div className="pug-board-targets" role="group" aria-label="发送给">
          {members.map((member) => {
            const assignment = fallbackAssignment(roster, member.id);
            return (
              <button
                key={member.id}
                type="button"
                className="pug-board-target-btn"
                aria-pressed={chosen === member.id}
                onClick={() => chooseTarget(member.id)}
              >
                <PugPixelSprite archetype={assignment.archetype} collar={assignment.collar} scale={1} />
                <span translate="no">{member.role}</span>
              </button>
            );
          })}
          {members.length > 0 && (
            <button
              type="button"
              className="pug-board-target-btn"
              aria-pressed={chosen === 'all'}
              onClick={() => chooseTarget('all')}
            >
              <PugPackClusterSprite scale={1} />
              <span>@全体成员</span>
            </button>
          )}
        </div>
        <div className="pug-board-composer-row">
          <textarea
            aria-label="留言"
            placeholder={
              members.length
                ? '写一条留言，Enter 发送，Shift+Enter 换行；开头输入 @成员名 可直接指定对象'
                : '狗群里还没有成员'
            }
            value={draft}
            maxLength={8000}
            disabled={externalTarget || !members.length}
            onChange={(event) => onDraft(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                void submit();
              }
            }}
          />
          <button type="submit" className="send-button" disabled={!canSend} aria-label="发送留言">
            <ArrowUp size={17} />
          </button>
        </div>
        {externalTarget ? (
          <p className="pug-board-composer-note" role="status">
            {externalNote}
          </p>
        ) : chosen === 'all' && externalCount > 0 ? (
          <p className="pug-board-composer-note">{`将跳过 ${externalCount} 位外部智能体`}</p>
        ) : null}
      </form>
    </div>
  );
}
