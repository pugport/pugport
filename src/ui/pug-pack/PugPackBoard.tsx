import { memo, useCallback, useEffect, useMemo, useState, type CSSProperties } from 'react';
import { ArrowUp } from 'lucide-react';
import type { SwarmMessage } from '../../shared/swarm';
import {
  swarmContentPreview,
  swarmIneligibleReasonText,
  swarmMessageIneligibleReason,
  type SwarmCommunication,
  type SwarmMemberView,
} from '../SwarmWorkspace';
import { renderMarkdown } from '../markdown';
import { currentLocale } from '../i18n';
import { PugAvatarTile, PugPackClusterSprite, PugPixelSprite } from './PugPixelAvatars';
import type { PugAssignment } from './pug-roster';
import type {
  PugPackBoardEntry,
  PugPackBoardMessage,
  PugPackBoardMilestone,
  PugPackFanOutResult,
} from './pug-pack-types';

export const BOARD_PAGE_SIZE = 50;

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
  historicalMembers?: readonly SwarmMemberView[],
): PugPackBoardEntry[] {
  const known = historicalMembers && historicalMembers.length >= members.length ? historicalMembers : members;
  const byId = new Map(known.map((member) => [member.id, member]));
  const byWorkflow = new Map(known.flatMap((member) => member.workflowIds.map((id) => [id, member] as const)));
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
      milestones.push({
        ...base,
        id: `joined:${member.id}`,
        at: member.joinedAt || member.workflow.createdAt,
        event: 'joined',
      });
    const endedAt = member.run?.endedAt ?? member.workflow.updatedAt;
    if (member.workflow.status === 'completed')
      milestones.push({ ...base, id: `done:${member.id}`, at: endedAt, event: 'done' });
    else if (
      failedStatuses.has(member.workflow.status) &&
      !(member.workflow.status === 'blocked' && member.workflow.waitingOn)
    )
      milestones.push({ ...base, id: `failed:${member.id}`, at: endedAt, event: 'failed' });
  }
  return [...numbered, ...milestones].sort(byTimeThenId);
}

export type ParsedBoardTarget =
  | { kind: 'all'; body: string }
  | { kind: 'member'; memberId: string; body: string }
  | { kind: 'ambiguous'; token: string; candidates: SwarmMemberView[]; body: string }
  | { kind: 'unknown'; token: string; body: string };

const allMentionPattern = /^@(?:all|全体成员|全體成員)(?=\s|$)/iu;

/**
 * Leading `@all` / `@全体成员` / `@全體成員` or `@<member name>` selects the target.
 * Unmatched or ambiguous leading `@...` mentions are returned explicitly instead of falling back to another member.
 */
export function parseBoardTarget(text: string, members: readonly SwarmMemberView[]): ParsedBoardTarget | undefined {
  const trimmed = text.trimStart();
  if (!trimmed.startsWith('@')) return undefined;
  const allMatch = allMentionPattern.exec(trimmed);
  if (allMatch) {
    return { kind: 'all', body: trimmed.slice(allMatch[0].length).trim() };
  }
  const lower = trimmed.toLowerCase();
  const matchPrefix = (name: string): string | undefined => {
    const prefix = `@${name.toLowerCase()}`;
    if (!lower.startsWith(prefix)) return undefined;
    if (trimmed.length === prefix.length) return '';
    return /\s/.test(trimmed.charAt(prefix.length)) ? trimmed.slice(prefix.length).trim() : undefined;
  };

  // Group by normalized role name and check longest names first ("Codex · 本机" before "Codex").
  const byRole = new Map<string, SwarmMemberView[]>();
  for (const member of members) {
    const role = member.role.trim();
    if (!role) continue;
    const key = role.toLowerCase();
    byRole.set(key, [...(byRole.get(key) ?? []), member]);
  }
  const roleKeys = [...byRole.keys()].sort((a, b) => b.length - a.length);
  for (const key of roleKeys) {
    const candidates = byRole.get(key)!;
    const body = matchPrefix(candidates[0]!.role.trim());
    if (body === undefined) continue;
    if (candidates.length === 1) return { kind: 'member', memberId: candidates[0]!.id, body };
    return { kind: 'ambiguous', token: candidates[0]!.role.trim(), candidates, body };
  }

  const spaceAt = trimmed.search(/\s/);
  const token = (spaceAt === -1 ? trimmed.slice(1) : trimmed.slice(1, spaceAt)).trim();
  const body = spaceAt === -1 ? '' : trimmed.slice(spaceAt).trim();
  return { kind: 'unknown', token, body };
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

function Milestone({
  entry,
  availableIds,
  onSelectMember,
}: {
  entry: PugPackBoardMilestone;
  availableIds: ReadonlySet<string>;
  onSelectMember: (id: string) => void;
}) {
  const clickable = availableIds.has(entry.memberId);
  return (
    <div className={`pug-board-milestone ${entry.event}`} data-board-entry={entry.id}>
      {clickable ? (
        <button
          type="button"
          className="pug-board-sender"
          translate="no"
          onClick={() => onSelectMember(entry.memberId)}
        >
          {entry.memberLabel}
        </button>
      ) : (
        <span className="pug-board-sender" translate="no">
          {entry.memberLabel}
        </span>
      )}
      <span>{entry.event === 'joined' ? '加入了狗群' : entry.event === 'done' ? '完成了任务' : '未能完成任务'}</span>
      <time dateTime={entry.at}>{shortTime(entry.at)}</time>
    </div>
  );
}

function BoardMessage({
  entry,
  roster,
  availableIds,
  onSelectMember,
}: {
  entry: PugPackBoardMessage;
  roster: ReadonlyMap<string, PugAssignment>;
  availableIds: ReadonlySet<string>;
  onSelectMember: (id: string) => void;
}) {
  const sender = entry.source === 'agent' ? fallbackAssignment(roster, entry.fromMemberId) : undefined;
  const fromMemberId = entry.fromMemberId;
  const fromClickable = Boolean(fromMemberId && availableIds.has(fromMemberId));
  const toClickable = availableIds.has(entry.toMemberId);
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
          {fromClickable && fromMemberId ? (
            <button
              type="button"
              className="pug-board-sender"
              translate="no"
              onClick={() => onSelectMember(fromMemberId)}
            >
              {entry.fromLabel}
            </button>
          ) : (
            <strong className="pug-board-sender" translate={entry.source === 'agent' ? 'no' : undefined}>
              {entry.fromLabel}
            </strong>
          )}
          <span className="pug-board-seq">{`#${entry.seq}`}</span>
          {toClickable ? (
            <button
              type="button"
              className="pug-mention-pill"
              style={pillStyle(roster.get(entry.toMemberId))}
              onClick={() => onSelectMember(entry.toMemberId)}
            >
              <span translate="no">@{entry.toLabel}</span>
            </button>
          ) : (
            <span className="pug-mention-pill unavailable" style={pillStyle(roster.get(entry.toMemberId))}>
              <span translate="no">@{entry.toLabel}</span>
            </span>
          )}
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

const BoardStream = memo(function BoardStream({
  entries,
  hiddenCount,
  roster,
  availableIds,
  loading,
  onLoadEarlier,
  onSelectMember,
}: {
  entries: readonly PugPackBoardEntry[];
  hiddenCount: number;
  roster: ReadonlyMap<string, PugAssignment>;
  availableIds: ReadonlySet<string>;
  loading: boolean;
  onLoadEarlier: () => void;
  onSelectMember: (id: string) => void;
}) {
  return (
    <div className="pug-board-stream" aria-label="留言板" aria-live="polite">
      {hiddenCount > 0 && (
        <button type="button" className="pug-board-load-earlier" onClick={onLoadEarlier}>
          {`加载更早记录（还有 ${hiddenCount} 条）`}
        </button>
      )}
      {entries.map((entry) =>
        entry.kind === 'milestone' ? (
          <Milestone key={entry.id} entry={entry} availableIds={availableIds} onSelectMember={onSelectMember} />
        ) : (
          <BoardMessage
            key={entry.id}
            entry={entry}
            roster={roster}
            availableIds={availableIds}
            onSelectMember={onSelectMember}
          />
        ),
      )}
      {!entries.length && (
        <p className="pug-empty-note">
          {loading ? '正在读取留言板…' : '还没有留言。你的留言和成员之间互发的消息都会按时间出现在这里。'}
        </p>
      )}
    </div>
  );
});

export type PugPackFailedRetry = {
  draft: string;
  body: string;
  failed: Array<{ memberId: string; role: string; error: string }>;
};

/** Tab 2: the shared board — everything said in the pack, in order, with a composer to @ one member or everyone. */
export function PugPackBoard({
  members,
  roster,
  timeline: providedTimeline,
  memberMessages,
  communications,
  loading,
  sending,
  draft,
  target: controlledTarget,
  onTargetChange,
  failedRetry: controlledFailedRetry,
  onFailedRetryChange,
  onDraft,
  onSelectMember,
  onSendMember,
  onSendAll,
}: {
  members: readonly SwarmMemberView[];
  roster: ReadonlyMap<string, PugAssignment>;
  /** Precomputed memoized timeline from the dashboard; falls back to computing locally when used standalone. */
  timeline?: readonly PugPackBoardEntry[];
  memberMessages: readonly SwarmMessage[];
  communications: readonly SwarmCommunication[];
  loading: boolean;
  sending: boolean;
  draft: string;
  target?: 'all' | string;
  onTargetChange?: (target: 'all' | string) => void;
  failedRetry?: PugPackFailedRetry;
  onFailedRetryChange?: (next?: PugPackFailedRetry) => void;
  onDraft: (text: string) => void;
  onSelectMember: (id: string) => void;
  onSendMember: (member: SwarmMemberView, text: string, submittedDraft: string) => Promise<boolean>;
  onSendAll: (
    text: string,
    submittedDraft: string,
    subset?: readonly SwarmMemberView[],
  ) => Promise<PugPackFanOutResult | undefined>;
}) {
  const timeline = useMemo(
    () => providedTimeline ?? buildPugBoardTimeline(members, memberMessages, communications),
    [providedTimeline, members, memberMessages, communications],
  );
  const availableIds = useMemo(() => new Set(members.map((member) => member.id)), [members]);
  const [visibleLimit, setVisibleLimit] = useState(BOARD_PAGE_SIZE);
  const [localPicked, setLocalPicked] = useState<'all' | string>();
  const [localFailedRetry, setLocalFailedRetry] = useState<PugPackFailedRetry>();

  const picked = controlledTarget ?? localPicked;
  const setPicked = (next: 'all' | string) => {
    if (onTargetChange) onTargetChange(next);
    else setLocalPicked(next);
  };
  const failedRetry = onFailedRetryChange ? controlledFailedRetry : localFailedRetry;
  const setFailedRetry = (next?: PugPackFailedRetry) => {
    if (onFailedRetryChange) onFailedRetryChange(next);
    else setLocalFailedRetry(next);
  };

  useEffect(() => {
    if (failedRetry && failedRetry.draft !== draft) setFailedRetry(undefined);
  }, [draft, failedRetry]);

  const lead = members.find((member) => member.depth === 0) ?? members[0];
  const parsed = parseBoardTarget(draft, members);
  const effectivePicked = picked === 'all' || members.some((member) => member.id === picked) ? picked : lead?.id;
  const chosen: 'all' | string | undefined =
    parsed?.kind === 'all' ? 'all' : parsed?.kind === 'member' ? parsed.memberId : parsed ? undefined : effectivePicked;

  const targetMember = chosen && chosen !== 'all' ? members.find((member) => member.id === chosen) : undefined;
  const body = parsed ? parsed.body : draft;
  const targetIneligible = targetMember ? swarmMessageIneligibleReason(targetMember, members) : undefined;
  const eligibleMembers = useMemo(
    () => members.filter((member) => swarmMessageIneligibleReason(member, members) === undefined),
    [members],
  );
  const externalCount = useMemo(
    () => members.filter((member) => swarmMessageIneligibleReason(member, members) === 'external').length,
    [members],
  );
  const otherIneligibleCount = members.length - eligibleMembers.length - externalCount;

  const mentionError =
    parsed?.kind === 'ambiguous'
      ? '有多个同名成员，请点击上方按钮选择发送对象。'
      : parsed?.kind === 'unknown'
        ? '未找到对应成员，请检查 @ 名称或点击上方按钮选择发送对象。'
        : undefined;

  const allUnavailable = chosen === 'all' && eligibleMembers.length === 0;
  const canSend =
    !sending &&
    !mentionError &&
    !targetIneligible &&
    !allUnavailable &&
    Boolean(body.trim()) &&
    (chosen === 'all' || Boolean(targetMember));

  const chooseTarget = (next: 'all' | string) => {
    setPicked(next);
    setFailedRetry(undefined);
    if (parsed) onDraft(parsed.body);
  };

  const submit = async () => {
    if (!canSend) return;
    if (chosen === 'all' && failedRetry && failedRetry.draft === draft && failedRetry.failed.length > 0) {
      await retryFailed();
      return;
    }
    const submittedDraft = draft;
    if (chosen === 'all') {
      const result = await onSendAll(body, submittedDraft);
      if (!result) return;
      if (result.failed.length > 0 && result.sent + result.queued > 0) {
        setFailedRetry({ draft: submittedDraft, body, failed: result.failed });
      } else {
        setFailedRetry(undefined);
      }
      return;
    }
    if (targetMember) {
      setFailedRetry(undefined);
      await onSendMember(targetMember, body, submittedDraft);
    }
  };

  const retryFailed = async () => {
    if (!failedRetry || sending) return;
    const subset = failedRetry.failed
      .map((item) => members.find((member) => member.id === item.memberId))
      .filter((member): member is SwarmMemberView => Boolean(member));
    if (!subset.length) {
      setFailedRetry(undefined);
      return;
    }
    const result = await onSendAll(failedRetry.body, failedRetry.draft, subset);
    if (!result) return;
    if (result.failed.length > 0) {
      setFailedRetry({ draft: failedRetry.draft, body: failedRetry.body, failed: result.failed });
    } else {
      setFailedRetry(undefined);
    }
  };

  const hiddenCount = Math.max(0, timeline.length - visibleLimit);
  const visibleEntries = useMemo(
    () => (hiddenCount > 0 ? timeline.slice(hiddenCount) : timeline),
    [timeline, hiddenCount],
  );
  const handleLoadEarlier = useCallback(() => setVisibleLimit((value) => value + BOARD_PAGE_SIZE), []);

  return (
    <div className="pug-board-wrap">
      <BoardStream
        entries={visibleEntries}
        hiddenCount={hiddenCount}
        roster={roster}
        availableIds={availableIds}
        loading={loading}
        onLoadEarlier={handleLoadEarlier}
        onSelectMember={onSelectMember}
      />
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
            disabled={!members.length}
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
        {mentionError ? (
          <p className="pug-board-composer-note" role="status">
            {mentionError}
          </p>
        ) : targetIneligible ? (
          <p className="pug-board-composer-note" role="status">
            {swarmIneligibleReasonText(targetIneligible)}
          </p>
        ) : allUnavailable ? (
          <p className="pug-board-composer-note" role="status">
            没有可接收留言的成员。
          </p>
        ) : chosen === 'all' && (externalCount > 0 || otherIneligibleCount > 0) ? (
          <p className="pug-board-composer-note">
            {[
              externalCount > 0 ? `将跳过 ${externalCount} 位外部智能体` : '',
              otherIneligibleCount > 0 ? `将跳过 ${otherIneligibleCount} 位已停止成员` : '',
            ]
              .filter(Boolean)
              .join(' · ')}
          </p>
        ) : null}
        {failedRetry && failedRetry.failed.length > 0 && (
          <div className="pug-board-retry-bar" role="status">
            <span>
              部分发送失败：
              <span translate="no">{failedRetry.failed.map((item) => item.role).join('、')}</span>
            </span>
            <button type="button" className="button tiny quiet" disabled={sending} onClick={() => void retryFailed()}>
              仅重试失败成员
            </button>
          </div>
        )}
      </form>
    </div>
  );
}
