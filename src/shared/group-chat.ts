/*
 * Group chat: a chat with a standing list of members (roles and executors). Each message goes to the members it
 * names with @, or to the chat's default audience; each of them answers the whole message as its own sub-task, sees
 * what the group said before, and can hand the turn to another member by naming it with @ in its reply.
 * Docs: docs/WORK-MODES.md#group-chat.
 */
import { findMentions } from './mentions.ts';
import { participantLimit, type ParticipantKind } from './participants.ts';

export type GroupMemberKind = Extract<ParticipantKind, 'role' | 'executor'>;
export type GroupMember = { kind: GroupMemberKind; id: string; name: string };
/** Who answers a message that names no member: everyone, only those named, or one chosen member. */
export type GroupReplyMode = { kind: 'all' } | { kind: 'mentioned' } | { kind: 'member'; key: string };
export type GroupChat = { members: GroupMember[]; replyMode: GroupReplyMode };
/** Saved on a group message's task: the roster when it was sent, and who it went to. */
export type GroupPost = { members: GroupMember[]; audience: string[] };

export const groupMemberKinds: readonly GroupMemberKind[] = ['role', 'executor'];
export const groupMemberLimit = participantLimit;
/** Hand-offs one message may start; with the members themselves this stays inside a family's 12 sub-tasks. */
export const groupHandoffLimit = 4;
/** The quoted group history one member turn carries, at most; the oldest lines go first. */
export const groupHistoryLimit = 12_000;
/** One earlier reply in that history, at most. */
export const groupLineLimit = 3_000;

/** The same key `participantKey` gives, for a member or anything called with @. */
export const groupMemberKey = (member: { kind: string; id: string }) => `${member.kind}:${member.id}`;

/** Code, block quotes and quoted strings are data, never an address; blanked so offsets stay in place. */
const unaddressed =
  /```[\s\S]*?(?:```|(?![\s\S]))|~~~[\s\S]*?(?:~~~|(?![\s\S]))|`[^`\n]*`|^[ \t]*>.*$|“[^”\n]*”|"[^"\n]*"/gmu;
const blank = (text: string) => text.replace(unaddressed, (part) => part.replace(/[^\n]/g, ' '));

/** The members a text names with @, in the order first named, each once. */
export function groupMentions(text: string, members: readonly GroupMember[]): GroupMember[] {
  return findMentions(
    blank(text),
    members.map((member) => ({ member, name: member.name, minTier: 1 as const })),
  ).map(({ item }) => item.member);
}

export type GroupAudience =
  | { members: GroupMember[]; addressed: boolean }
  | { error: string; code: 'no-members' | 'not-member' | 'default-gone' | 'mention-required' };

/**
 * Who a message reaches: the members the composer called (`called`, member keys), else the members its text names,
 * else the chat's reply mode.
 */
export function groupAudience(
  text: string,
  group: GroupChat | undefined,
  called: readonly string[] = [],
): GroupAudience {
  if (!group || group.members.length < 2) return { error: '先在模式菜单里给群聊加至少两位成员。', code: 'no-members' };
  if (called.length) {
    const picked = [...new Set(called)].map((key) => group.members.find((member) => groupMemberKey(member) === key));
    if (picked.some((member) => !member))
      return { error: '群聊里只能 @ 群成员；要叫别人，先把它加进群。', code: 'not-member' };
    return { members: picked as GroupMember[], addressed: true };
  }
  const named = groupMentions(text, group.members);
  if (named.length) return { members: named, addressed: true };
  const { replyMode } = group;
  if (replyMode.kind === 'all') return { members: [...group.members], addressed: false };
  if (replyMode.kind === 'member') {
    const member = group.members.find((item) => groupMemberKey(item) === replyMode.key);
    return member
      ? { members: [member], addressed: false }
      : { error: '默认回答的成员已经不在群里了，请在模式菜单里重新选。', code: 'default-gone' };
  }
  return { error: '这个群设成只回被 @ 的成员：请在消息里 @ 一位或几位成员。', code: 'mention-required' };
}

/** The other members a member's reply hands the turn to: every @name outside code and quotes, never itself. */
export function groupHandoffs(reply: string, members: readonly GroupMember[], speakerKey: string): GroupMember[] {
  return groupMentions(reply, members).filter((member) => groupMemberKey(member) !== speakerKey);
}
