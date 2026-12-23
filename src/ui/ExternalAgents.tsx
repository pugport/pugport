import { FileDiff, Info, ShieldAlert } from 'lucide-react';
import type { ConversationMessage } from '../shared/types';
import { shownName, translateInterfaceText } from './i18n';

/**
 * The reply label of a message a device (or, in old conversations, an outside agent) answered ("家里的Ubuntu · Claude
 * B"), to show as written: the agent's name and a default account name translate, the device's name and accounts people
 * named do not.
 */
export const externalPersona = (message: ConversationMessage) =>
  (message.externalAgent ? translateInterfaceText(message.externalAgent.name) : undefined) ??
  (message.device
    ? [message.device.name, message.device.executor && shownName(message.device.executor)].filter(Boolean).join(' · ')
    : undefined);

/** Under an answer combined from web agents' replies: where its words came from, and what that means next. */
export function CombinedReplyNote({ names }: { names: readonly string[] }) {
  return (
    <p className="external-reply-trust">
      <ShieldAlert size={12} aria-hidden="true" />
      这条答复用到了 {names.join('、')}{' '}
      的第三方回复，只作参考。之后的消息不会把它交给执行器；要接着改它，请引用它（那一条消息不带工具运行）。
    </p>
  );
}

/** Under an old reply of an agent that is no longer in PugPort (Muse, Grok Bot, Codex Cloud): read-only notes. */
export function ExternalReplyPanel({ message }: { message: ConversationMessage }) {
  const agent = message.externalAgent;
  if (!agent) return null;
  const task = agent.task;
  return (
    <div className="external-reply">
      {agent.status !== 'done' && (
        <p className="external-reply-note" role="status">
          <Info size={12} aria-hidden="true" />
          这条没有完成。这个智能体已从 PugPort 移除，不会再有回复。
        </p>
      )}
      {agent.importedAt && (
        <p className="external-reply-note">
          <Info size={12} aria-hidden="true" />
          这条回复由你从 Grok Bot 复制过来。
        </p>
      )}
      {agent.untrusted && (
        <p className="external-reply-trust">
          <ShieldAlert size={12} aria-hidden="true" />
          第三方回复，只作参考。PugPort 的执行器看不到它；引用它时，那一条消息不带工具运行。
        </p>
      )}
      {agent.truncated && (
        <p className="external-reply-note">
          <Info size={12} aria-hidden="true" />
          回复太长，这里只显示最后一部分。
        </p>
      )}
      {task?.diff && (
        <details className="external-reply-diff">
          <summary>
            <FileDiff size={12} aria-hidden="true" />
            查看改动{task.files ? `（${task.files} 个文件，+${task.added ?? 0} −${task.removed ?? 0}）` : ''}
          </summary>
          <pre>{task.diff}</pre>
          {task.diffTruncated && <small>改动太长，这里只显示前一部分。</small>}
        </details>
      )}
      {task?.applied && (
        <details className="external-reply-diff">
          <summary>{task.applied.ok ? '已应用到本地' : '应用到本地没有成功'}</summary>
          {task.applied.output ? <pre>{task.applied.output}</pre> : <small>（没有输出）</small>}
        </details>
      )}
    </div>
  );
}
