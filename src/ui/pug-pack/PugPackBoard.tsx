import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { SwarmMessage } from '../../shared/swarm';
import {
  swarmContentPreview,
  swarmIneligibleReasonText,
  swarmMessageIneligibleReason,
  type SwarmCommunication,
  type SwarmMemberView,
} from '../SwarmWorkspace';
import { renderMarkdown } from '../markdown';
import { currentLocale, translateInterfaceText, withNames } from '../i18n';
import { PackPug, packMemberNames } from './PackTimeline';
import type { PackService } from './pack-timeline';
import type { PugAssignment } from './pug-roster';
import type { PugPackBoardMessage, PugPackFanOutResult } from './pug-pack-types';

export const BOARD_PAGE_SIZE = 50;

/**
 * Everything said in the pack in time order: your messages to members and members' messages to each other, each id
 * once. Joining and finishing show on the time axis, not here.
 */
export function buildPugBoardTimeline(
  members: readonly SwarmMemberView[],
  memberMessages: readonly SwarmMessage[],
  communications: readonly SwarmCommunication[],
  historicalMembers?: readonly SwarmMemberView[],
): PugPackBoardMessage[] {
  const known = historicalMembers && historicalMembers.length >= members.length ? historicalMembers : members;
  const names = packMemberNames(known);
  const byWorkflow = new Map(known.flatMap((member) => member.workflowIds.map((id) => [id, member] as const)));
  const messages = new Map<string, PugPackBoardMessage>();
  for (const message of memberMessages) {
    if (message.source !== 'human' || messages.has(message.id)) continue;
    const target = byWorkflow.get(message.toWorkflowId);
    messages.set(message.id, {
      id: message.id,
      at: message.createdAt,
      source: 'human',
      fromLabel: '你',
      toMemberId: target?.id ?? message.toWorkflowId,
      toLabel: (target && names.get(target.id)) ?? message.toWorkflowId,
      text: message.text,
      status: message.status,
    });
  }
  for (const message of communications) {
    if (messages.has(message.id)) continue;
    messages.set(message.id, {
      id: message.id,
      at: message.at,
      source: 'agent',
      fromMemberId: message.from,
      fromLabel: names.get(message.from) ?? message.from,
      toMemberId: message.to,
      toLabel: names.get(message.to) ?? message.to,
      text: message.text,
      ...(message.status ? { status: message.status } : {}),
    });
  }
  return [...messages.values()].sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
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

const shortTime = (at: string) =>
  new Date(at).toLocaleTimeString(currentLocale(), { hour: 'numeric', minute: '2-digit' });
const isLong = (text: string) => text.length > 320 || text.split(/\r?\n/).length > 6;

function MemberName({ id, name, onSelect }: { id?: string; name: string; onSelect?: (id: string) => void }) {
  return id && onSelect ? (
    <button type="button" className="pack-note-name" translate="no" onClick={() => onSelect(id)}>
      {name}
    </button>
  ) : (
    <span className="pack-note-name" translate={id ? 'no' : undefined}>
      {name}
    </span>
  );
}

function BoardMessage({
  entry,
  roster,
  services,
  availableIds,
  onSelectMember,
}: {
  entry: PugPackBoardMessage;
  roster: ReadonlyMap<string, PugAssignment>;
  services: ReadonlyMap<string, PackService | undefined>;
  availableIds: ReadonlySet<string>;
  onSelectMember: (id: string) => void;
}) {
  const { fromMemberId, toMemberId } = entry;
  const selectable = (id?: string) => (id && availableIds.has(id) ? onSelectMember : undefined);
  // A long message is read in full in the details of whoever received or sent it; archived members have none.
  const reader = [toMemberId, fromMemberId].find((id) => id && availableIds.has(id));
  const clipped = isLong(entry.text) && reader;
  return (
    <article className="pack-note" data-board-entry={entry.id}>
      {fromMemberId ? (
        <PackPug assignment={roster.get(fromMemberId)} service={services.get(fromMemberId)} />
      ) : (
        <span className="pack-note-you" aria-hidden="true">
          你
        </span>
      )}
      <div>
        <header>
          <MemberName id={fromMemberId} name={entry.fromLabel} onSelect={selectable(fromMemberId)} />
          <span className="pack-note-to">
            <span aria-hidden="true">→</span>
            <MemberName id={toMemberId} name={entry.toLabel} onSelect={selectable(toMemberId)} />
          </span>
          <time dateTime={entry.at}>{shortTime(entry.at)}</time>
          {entry.status === 'queued' && <span className="pack-note-status">已排队</span>}
        </header>
        {clipped ? (
          <>
            <p translate="no">{swarmContentPreview(entry.text)}</p>
            <button type="button" className="pack-link" onClick={() => onSelectMember(reader)}>
              查看全文
            </button>
          </>
        ) : (
          <div className="pack-note-text" translate="no">
            {renderMarkdown(entry.text)}
          </div>
        )}
      </div>
    </article>
  );
}

const BoardStream = memo(function BoardStream({
  entries,
  hiddenCount,
  roster,
  services,
  availableIds,
  loading,
  onLoadEarlier,
  onSelectMember,
}: {
  entries: readonly PugPackBoardMessage[];
  hiddenCount: number;
  roster: ReadonlyMap<string, PugAssignment>;
  services: ReadonlyMap<string, PackService | undefined>;
  availableIds: ReadonlySet<string>;
  loading: boolean;
  onLoadEarlier: () => void;
  onSelectMember: (id: string) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  const newest = entries.at(-1)?.id;
  // Open on the newest message and follow new ones, unless the reader has scrolled up.
  useEffect(() => {
    if (box.current && atEnd.current) box.current.scrollTop = box.current.scrollHeight;
  }, [newest]);
  return (
    <div
      className="pack-notes"
      role="log"
      aria-label="留言板"
      tabIndex={0}
      ref={box}
      onScroll={(event) => {
        const node = event.currentTarget;
        atEnd.current = node.scrollHeight - node.scrollTop - node.clientHeight < 24;
      }}
    >
      {hiddenCount > 0 && (
        <button type="button" className="pack-link" onClick={onLoadEarlier}>
          {`加载更早记录（还有 ${hiddenCount} 条）`}
        </button>
      )}
      {entries.map((entry) => (
        <BoardMessage
          key={entry.id}
          entry={entry}
          roster={roster}
          services={services}
          availableIds={availableIds}
          onSelectMember={onSelectMember}
        />
      ))}
      {!entries.length && (
        <p className="pack-empty">{loading ? '正在读取留言板…' : '还没有留言。成员之间说的话会出现在这里。'}</p>
      )}
    </div>
  );
});

export type PugPackFailedRetry = {
  draft: string;
  body: string;
  failed: Array<{ memberId: string; role: string; error: string }>;
};

const noServices: ReadonlyMap<string, PackService | undefined> = new Map();

/** Everything said in the pack, in order, with one input to write to a member or to everyone. */
export function PugPackBoard({
  members,
  roster,
  services = noServices,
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
  /** The service working for each member now, for the pugs' collars. */
  services?: ReadonlyMap<string, PackService | undefined>;
  /** Precomputed memoized timeline from the dashboard; falls back to computing locally when used standalone. */
  timeline?: readonly PugPackBoardMessage[];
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
  const names = useMemo(() => packMemberNames(members), [members]);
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
      ? '有几位成员同名，请在左边选发给谁。'
      : parsed?.kind === 'unknown'
        ? '没有找到这位成员，请检查 @ 后面的名字，或在左边选发给谁。'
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

  const note = mentionError
    ? mentionError
    : targetIneligible
      ? swarmIneligibleReasonText(targetIneligible)
      : allUnavailable
        ? '没有可接收留言的成员。'
        : undefined;
  const skipped =
    chosen === 'all'
      ? [
          externalCount > 0 ? `将跳过 ${externalCount} 位外部智能体` : '',
          otherIneligibleCount > 0 ? `将跳过 ${otherIneligibleCount} 位已停止成员` : '',
        ].filter(Boolean)
      : [];

  return (
    <section className="pack-board" aria-label="狗群留言">
      <h3>它们在说什么</h3>
      <BoardStream
        entries={visibleEntries}
        hiddenCount={hiddenCount}
        roster={roster}
        services={services}
        availableIds={availableIds}
        loading={loading}
        onLoadEarlier={handleLoadEarlier}
        onSelectMember={onSelectMember}
      />
      <form
        className="pack-say"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <select
          aria-label="发给"
          value={chosen ?? ''}
          disabled={!members.length}
          onChange={(event) => chooseTarget(event.target.value)}
        >
          {!chosen && <option value="">选一位成员</option>}
          <option value="all">整群</option>
          {members.map((member) => (
            <option key={member.id} value={member.id} translate="no">
              {names.get(member.id)}
            </option>
          ))}
        </select>
        <textarea
          rows={1}
          aria-label={translateInterfaceText('留言')}
          placeholder={
            targetMember
              ? withNames('对 {0} 说一句', [names.get(targetMember.id)!])
              : translateInterfaceText(chosen === 'all' ? '对整群说一句' : '说一句')
          }
          data-names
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
        <button type="submit" className="pack-button" disabled={!canSend} aria-label="发送留言">
          发送
        </button>
      </form>
      {note ? (
        <p className="pack-say-note" role="status">
          {note}
        </p>
      ) : (
        skipped.map((text) => (
          <p key={text} className="pack-say-note">
            {text}
          </p>
        ))
      )}
      {failedRetry && failedRetry.failed.length > 0 && (
        <p className="pack-say-note failed" role="status">
          <span>
            部分发送失败：
            <span translate="no">{failedRetry.failed.map((item) => item.role).join('、')}</span>
          </span>
          <button type="button" className="pack-link" disabled={sending} onClick={() => void retryFailed()}>
            仅重试失败成员
          </button>
        </p>
      )}
    </section>
  );
}
