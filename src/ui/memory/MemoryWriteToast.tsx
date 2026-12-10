import { useState } from 'react';
import { BookmarkCheck, RotateCcw } from 'lucide-react';
import type { MemoryTarget, MemoryWriteNotice } from '../../shared/memory';
import { withNames } from '../i18n';

const targetLabels: Record<MemoryTarget, string> = {
  user: '个人偏好',
  memory: '通用记忆',
  project: '项目记忆',
};

export type MemoryWriteToastProps = {
  notice: MemoryWriteNotice;
  busy?: boolean;
  /** Set when the server refused the undo (already undone, changed later, or out of the undo log): no button. */
  unavailable?: string;
  onUndo?: (rollbackId: string) => void | Promise<void>;
};

/**
 * Compact inline chat notification emitted whenever the agent records a curated memory entry:
 *   "已记住：… [撤销]"
 */
export function MemoryWriteToast({ notice, busy = false, unavailable, onUndo }: MemoryWriteToastProps) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const undone = Boolean(notice.undoneAt);
  const disabled = busy || pending || undone || unavailable !== undefined || !onUndo;

  const handleUndo = async () => {
    if (disabled || !onUndo) return;
    setPending(true);
    setError('');
    try {
      await onUndo(notice.rollbackId);
    } catch {
      setError('撤销失败，请稍后重试。');
    } finally {
      setPending(false);
    }
  };

  return (
    <div
      className={`memory-write-toast${undone ? ' is-undone' : ''}`}
      role="status"
      data-memory-rollback-id={notice.rollbackId}
      data-memory-target={notice.target}
    >
      <BookmarkCheck size={14} className="memory-write-toast-icon" aria-hidden="true" />
      <span className="memory-write-toast-copy">
        {undone ? (
          <>
            <span className="memory-write-toast-prefix">已撤销：</span>
            <span className="memory-write-toast-summary" translate="no">
              {notice.summary}
            </span>
          </>
        ) : (
          <>
            <span className="memory-write-toast-prefix">已记住：</span>
            <span className="memory-write-toast-summary" translate="no">
              {notice.summary}
            </span>
          </>
        )}
      </span>
      <span className="memory-write-toast-tag">{targetLabels[notice.target]}</span>
      {notice.webTainted && !undone && (
        <span className="memory-write-toast-tag is-tainted" title="本次记忆写入发生在包含网页检索结果的轮次">
          联网轮次
        </span>
      )}
      {!undone && unavailable !== undefined && (
        <span className="memory-write-toast-tag" title={unavailable || undefined}>
          无法撤销
        </span>
      )}
      {!undone && unavailable === undefined && onUndo && (
        <button
          type="button"
          className="memory-write-toast-undo"
          disabled={disabled}
          aria-label={withNames('撤销记忆：{0}', [notice.summary])}
          data-names
          onClick={() => void handleUndo()}
        >
          <RotateCcw size={12} aria-hidden="true" />
          {pending ? '撤销中…' : '撤销'}
        </button>
      )}
      {error && (
        <span className="memory-write-toast-error" role="alert">
          {error}
        </span>
      )}
    </div>
  );
}
