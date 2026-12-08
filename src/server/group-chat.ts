/*
 * A group chat message runs no executor of its own. Its task hands the message to each member it reaches as an
 * ordinary delegated sub-task (same routing, budgets, family limits and permission ceiling), waits for them, and
 * starts one more sub-task when a member's reply names another member with @. Docs: docs/WORK-MODES.md#group-chat.
 */
import {
  groupHandoffLimit,
  groupHandoffs,
  groupMemberKey,
  groupMemberKinds,
  groupMemberLimit,
  type GroupChat,
  type GroupMember,
  type GroupPost,
  type GroupReplyMode,
} from '../shared/group-chat.ts';
import type { SystemNotice } from '../shared/system-notices.ts';
import type { Workflow } from '../shared/types.ts';
import { groupHistory, groupMemberTask, type GroupLine } from './group-chat-prompt.ts';
import { resolveParticipants, type ParticipantSources } from './participants.ts';

const settled = new Set(['completed', 'failed', 'blocked', 'cancelled', 'interrupted']);

/**
 * The roster as the server knows it now: each member must exist and be usable, names come from here, not from the
 * client. A reply mode that names a member must name one of them.
 */
export function checkedGroupChat(
  value: { members: readonly { kind: string; id: string }[]; replyMode: GroupReplyMode },
  sources: Pick<ParticipantSources, 'presets' | 'targets'>,
): GroupChat {
  if (value.members.some((member) => !groupMemberKinds.includes(member.kind as GroupMember['kind'])))
    throw new Error('群聊成员只能是角色或执行器。');
  if (value.members.length > groupMemberLimit) throw new Error(`一个群聊最多 ${groupMemberLimit} 位成员。`);
  if (value.members.length < 2) throw new Error('群聊至少要两位成员。');
  const resolved = resolveParticipants(
    value.members.map((member) => ({ kind: member.kind as GroupMember['kind'], id: member.id })),
    { ...sources, externals: [] },
  );
  const members = resolved.map(({ kind, id, name }) => ({ kind: kind as GroupMember['kind'], id, name }));
  if (members.length < 2) throw new Error('群聊至少要两位不同的成员。');
  const replyMode = value.replyMode;
  if (replyMode.kind === 'member' && !members.some((member) => groupMemberKey(member) === replyMode.key))
    throw new Error('默认回答的成员必须在群里。');
  return { members, replyMode: { ...replyMode } };
}

export type GroupTurn = { member: GroupMember; from?: GroupMember; workflowId?: string; error?: string };

/** What the message's own task needs from the workspace. */
export type GroupHost = {
  /** Starts one member's sub-task under the message's task; resolves to its task id. */
  delegate(member: GroupMember, task: string, from?: GroupMember): Promise<string>;
  workflow(id: string): Workflow | undefined;
  /** A finished member's reply, without PugPort's heading. */
  reply(workflow: Workflow): string;
  /** Who said a finished reply, as the group's record names it; the member's name when this is left out. */
  speaker?(member: GroupMember, workflow: Workflow): string;
  /** What the group said before this message, oldest first. */
  earlier(): GroupLine[];
  cancel(id: string): void;
  /** Waits a moment before looking again; rejects when the message is stopped. */
  pause(signal: AbortSignal): Promise<void>;
  progress(note: string): void;
};

export type GroupOutcome = { turns: GroupTurn[]; skipped: number };

/**
 * Hands the message to its audience, then follows the replies: each @member in a finished reply starts that
 * member's turn once, up to the hand-off limit. Stopping the message stops every member still working.
 */
export async function runGroupPost(
  post: { text: string; group: GroupPost },
  host: GroupHost,
  signal: AbortSignal,
): Promise<GroupOutcome> {
  const { members } = post.group;
  const earlier = host.earlier();
  const replies: GroupLine[] = [];
  const turns: GroupTurn[] = [];
  const handled = new Set<GroupTurn>();
  let handoffs = 0;
  let skipped = 0;
  const start = async (member: GroupMember, handoff?: { from: GroupMember; reply: string }) => {
    const turn: GroupTurn = { member, ...(handoff ? { from: handoff.from } : {}) };
    turns.push(turn);
    const task = groupMemberTask({
      member,
      members,
      post: post.text,
      history: groupHistory([...earlier, ...replies]),
      ...(handoff ? { handoff: { from: handoff.from.name, reply: handoff.reply } } : {}),
    });
    try {
      turn.workflowId = await host.delegate(member, task, handoff?.from);
    } catch (error) {
      turn.error = error instanceof Error ? error.message : String(error);
    }
  };
  const stopAll = () => {
    for (const turn of turns) {
      const workflow = turn.workflowId ? host.workflow(turn.workflowId) : undefined;
      if (workflow && !settled.has(workflow.status))
        try {
          host.cancel(workflow.id);
        } catch {
          /* Already ending on its own. */
        }
    }
  };
  for (const key of post.group.audience) {
    const member = members.find((item) => groupMemberKey(item) === key);
    if (member) await start(member);
    if (signal.aborted) break;
  }
  try {
    for (;;) {
      signal.throwIfAborted();
      for (const turn of [...turns]) {
        if (handled.has(turn)) continue;
        const workflow = turn.workflowId ? host.workflow(turn.workflowId) : undefined;
        if (turn.workflowId && workflow && !settled.has(workflow.status)) continue;
        handled.add(turn);
        if (workflow?.status !== 'completed') continue;
        const reply = host.reply(workflow);
        if (!reply.trim()) continue;
        replies.push({ speaker: host.speaker?.(turn.member, workflow) ?? turn.member.name, text: reply });
        for (const next of groupHandoffs(reply, members, groupMemberKey(turn.member))) {
          if (handoffs >= groupHandoffLimit) {
            skipped += 1;
            continue;
          }
          handoffs += 1;
          host.progress(`${turn.member.name} 请 ${next.name} 接着做。`);
          await start(next, { from: turn.member, reply });
        }
      }
      if (turns.every((turn) => handled.has(turn))) break;
      await host.pause(signal);
    }
  } catch (error) {
    stopAll();
    throw error;
  }
  return { turns, skipped };
}

/** The message's closing line, and why any turn has no reply. */
export function groupOutcomeNotice(
  outcome: GroupOutcome,
  workflow: (id: string) => Workflow | undefined,
): { notice: SystemNotice; answered: number } {
  const missing: string[] = [];
  let answered = 0;
  for (const turn of outcome.turns) {
    const child = turn.workflowId ? workflow(turn.workflowId) : undefined;
    if (child?.status === 'completed') answered += 1;
    else missing.push(`${turn.member.name}：${turn.error ?? child?.error ?? '没有完成'}`);
  }
  const text = !answered
    ? '群聊：没有收到成员的回复。'
    : missing.length
      ? `群聊：收到 ${answered} 个回复，${missing.length} 个没有完成。`
      : `群聊：收到 ${answered} 个回复。`;
  const details = [
    ...missing,
    ...(outcome.skipped
      ? [`还有 ${outcome.skipped} 次点名没有接着做：一条消息最多交接 ${groupHandoffLimit} 次。`]
      : []),
  ].join('\n');
  return { notice: { text, ...(details ? { details } : {}) }, answered };
}
