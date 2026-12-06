import { useState, type RefObject } from 'react';
import { Check } from 'lucide-react';
import {
  groupAudience,
  groupMemberKey,
  groupMemberLimit,
  type GroupChat,
  type GroupMember,
  type GroupReplyMode,
} from '../shared/group-chat';
import { freeChainMentionId, type CalledParticipant } from '../shared/participants';
import type { Workflow } from '../shared/types';
import { shownMentionName, type MentionItem } from './Mentions';
import { currentLocale, translateInterfaceText, withNames } from './i18n';

/** A member's name as shown (translate="no"): built-in role names translate, names people chose stay. */
export const shownMember = (member: Pick<GroupMember, 'kind' | 'id' | 'name'>) => shownMentionName(member);

/** Shown names as one list in the interface language: "代码审查、Codex", "Code review and Codex". */
const nameList = (names: readonly string[]) => new Intl.ListFormat(currentLocale()).format(names);

/** The member list for the mode menu row, in group order. */
export const groupMembersLabel = (group: GroupChat | undefined) =>
  group?.members.length ? nameList(group.members.map(shownMember)) : undefined;

/** The member a group sub-task belongs to, from its message's roster. */
export function groupTurnMember(root: Workflow | undefined, key: string | undefined) {
  return key ? root?.input.group?.members.find((member) => groupMemberKey(member) === key) : undefined;
}

/**
 * Who the draft will reach, in a few words in the composer, already translated (show it as translate="no");
 * `blocked` when sending would be refused (the server says the same in its own words).
 */
export function groupDraftAudience(
  group: GroupChat | undefined,
  called: readonly CalledParticipant[],
  content: string,
): { text: string; blocked: boolean } {
  const audience = groupAudience(content, group, called.map(groupMemberKey));
  if ('error' in audience)
    return {
      text: translateInterfaceText(
        {
          'no-members': '先在模式菜单里选至少两位成员',
          'not-member': '只能 @ 群成员',
          'default-gone': '默认回答的成员不在群里了',
          'mention-required': '这个群只回被 @ 的成员：@ 一位或几位',
        }[audience.code],
      ),
      blocked: true,
    };
  const names = audience.members.map(shownMember);
  if (!audience.addressed && audience.members.length === group!.members.length && names.length > 1)
    return { text: withNames('发给全员（{0} 位）', [String(names.length)]), blocked: false };
  return { text: withNames('发给：{0}', [nameList(names)]), blocked: false };
}

/**
 * Picks the group's members (roles and executors, two to six) and who answers a message that names nobody.
 * Nothing is saved until Save; the server checks the members again.
 */
export function GroupMembersPopover({
  choices,
  group,
  onSave,
  popoverRef,
}: {
  choices: readonly MentionItem[];
  group: GroupChat | undefined;
  onSave: (group: { members: { kind: GroupMember['kind']; id: string }[]; replyMode: GroupReplyMode }) => void;
  popoverRef?: RefObject<HTMLDivElement | null>;
}) {
  const candidates = choices.filter(
    (item): item is MentionItem & { kind: GroupMember['kind'] } =>
      (item.kind === 'role' || item.kind === 'executor') && item.id !== freeChainMentionId,
  );
  const [picked, setPicked] = useState<string[]>(() => group?.members.map(groupMemberKey) ?? []);
  const [replyMode, setReplyMode] = useState<GroupReplyMode>(() => group?.replyMode ?? { kind: 'all' });
  const pickedMembers = picked
    .map((key) => candidates.find((item) => groupMemberKey(item) === key))
    .filter((item): item is (typeof candidates)[number] => !!item);
  const defaultKey = replyMode.kind === 'member' ? replyMode.key : pickedMembers[0] && groupMemberKey(pickedMembers[0]);
  const ready =
    pickedMembers.length >= 2 &&
    (replyMode.kind !== 'member' || pickedMembers.some((item) => groupMemberKey(item) === replyMode.key));
  const toggle = (key: string) =>
    setPicked((list) =>
      list.includes(key) ? list.filter((item) => item !== key) : list.length < groupMemberLimit ? [...list, key] : list,
    );
  const sections = [
    { kind: 'role' as const, title: '角色', items: candidates.filter((item) => item.kind === 'role') },
    { kind: 'executor' as const, title: '执行器', items: candidates.filter((item) => item.kind === 'executor') },
  ].filter((section) => section.items.length);
  return (
    <div className="composer-popover group-members-popover" ref={popoverRef} role="dialog" aria-label="群聊成员">
      <p className="composer-menu-hint">选两到六位成员；每条消息由被 @ 的成员回答，没 @ 时按下面的方式</p>
      <div className="group-members-list">
        {sections.map((section) => (
          <div key={section.kind} role="group" aria-label={section.title}>
            <p className="group-members-section">{section.title}</p>
            {section.items.map((item) => {
              const key = groupMemberKey(item);
              const checked = picked.includes(key);
              return (
                <button
                  key={key}
                  type="button"
                  role="menuitemcheckbox"
                  aria-checked={checked}
                  className="group-member-row"
                  disabled={!checked && picked.length >= groupMemberLimit}
                  onClick={() => toggle(key)}
                >
                  <span translate="no">{shownMember(item)}</span>
                  {item.description && <small>{item.description}</small>}
                  {checked && <Check size={14} className="composer-menu-check" />}
                </button>
              );
            })}
          </div>
        ))}
      </div>
      <fieldset className="group-reply-mode">
        <legend>没有 @ 成员时</legend>
        <label>
          <input
            type="radio"
            name="group-reply-mode"
            checked={replyMode.kind === 'all'}
            onChange={() => setReplyMode({ kind: 'all' })}
          />
          全员回答
        </label>
        <label>
          <input
            type="radio"
            name="group-reply-mode"
            checked={replyMode.kind === 'mentioned'}
            onChange={() => setReplyMode({ kind: 'mentioned' })}
          />
          只回被 @ 的成员
        </label>
        <label>
          <input
            type="radio"
            name="group-reply-mode"
            checked={replyMode.kind === 'member'}
            disabled={!pickedMembers.length}
            onChange={() => defaultKey && setReplyMode({ kind: 'member', key: defaultKey })}
          />
          由一位成员回答
          {replyMode.kind === 'member' && (
            <select
              aria-label="默认回答的成员"
              value={replyMode.key}
              onChange={(event) => setReplyMode({ kind: 'member', key: event.target.value })}
            >
              {pickedMembers.map((item) => (
                <option key={groupMemberKey(item)} value={groupMemberKey(item)} translate="no">
                  {shownMember(item)}
                </option>
              ))}
            </select>
          )}
        </label>
      </fieldset>
      <div className="group-members-actions">
        <small translate="no">
          {withNames('已选 {0} 位，最多 {1} 位', [String(pickedMembers.length), String(groupMemberLimit)])}
        </small>
        <button
          type="button"
          className="button primary tiny"
          disabled={!ready}
          onClick={() =>
            onSave({
              members: pickedMembers.map((item) => ({ kind: item.kind, id: item.id })),
              replyMode,
            })
          }
        >
          保存
        </button>
      </div>
    </div>
  );
}
