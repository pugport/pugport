import { useEffect, useRef, useState } from 'react';
import { RotateCcw, Trash2 } from 'lucide-react';
import {
  USER_MEMORY_OWNER_CAP,
  type CuratedMemoryFile,
  type MemoryOverview,
  type MemoryRollbackEntry,
  type MemoryTarget,
} from '../../shared/memory';
import { currentLocale, withNames } from '../i18n';

const targetNames: Record<MemoryTarget, string> = {
  user: '个人偏好',
  memory: '通用记忆',
  project: '项目记忆',
};

const actionNames = {
  add: '新增',
  replace: '更新',
  remove: '移除',
} as const;

export type CuratedMemoryPanelProps = {
  overview: MemoryOverview;
  incognito?: boolean;
  busy?: boolean;
  onSaveOwnerInstructions?: (content: string) => void | Promise<void>;
  onRemoveEntry?: (target: MemoryTarget, entryId: string) => void | Promise<void>;
  onUndoRollback?: (rollbackId: string) => void | Promise<void>;
  onClearAgentMemory?: (target?: MemoryTarget) => void | Promise<void>;
};

function capacityTone(current: number, cap: number): 'normal' | 'warning' | 'full' {
  if (cap <= 0) return 'normal';
  const ratio = current / cap;
  if (ratio >= 0.95) return 'full';
  if (ratio >= 0.8) return 'warning';
  return 'normal';
}

function MemoryEntriesSection({
  title,
  description,
  file,
  busy,
  onRemove,
  onClear,
}: {
  title: string;
  description: string;
  file: CuratedMemoryFile;
  busy: boolean;
  onRemove?: (entryId: string) => void;
  onClear?: () => void;
}) {
  const pct = file.agentCap > 0 ? Math.min(100, Math.round((file.agentChars / file.agentCap) * 100)) : 0;
  const tone = capacityTone(file.agentChars, file.agentCap);
  return (
    <section className="curated-memory-card" aria-label={title}>
      <div className="curated-memory-card-head">
        <div>
          <h4>{title}</h4>
          <p className="quiet-text">{description}</p>
        </div>
        <div className="curated-memory-meter" data-tone={tone}>
          <span className="curated-memory-meter-text" translate="no">
            {file.agentChars} / {file.agentCap}
          </span>
          <span className="curated-memory-meter-bar" aria-hidden="true">
            <span style={{ width: `${pct}%` }} />
          </span>
        </div>
      </div>
      {file.malformedDelimiters && (
        <p className="curated-memory-warning" role="alert">
          检测到该记忆文件缺少区块标记，为避免覆盖手写内容已暂停自动写入。
        </p>
      )}
      {file.entries.length > 0 ? (
        <ul className="curated-memory-list">
          {file.entries.map((entry) => (
            <li key={entry.id} className="curated-memory-item">
              <span className="curated-memory-id" translate="no">
                {entry.id}
              </span>
              <span className="curated-memory-text" translate="no">
                {entry.text}
              </span>
              {onRemove && (
                <button
                  type="button"
                  className="icon-button tiny curated-memory-delete"
                  disabled={busy}
                  aria-label={withNames('删除记忆条目 {0}', [entry.id])}
                  data-names
                  onClick={() => onRemove(entry.id)}
                >
                  <Trash2 size={13} aria-hidden="true" />
                </button>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <p className="quiet-text">还没有自动记住的条目。</p>
      )}
      {onClear && file.entries.length > 0 && (
        <div className="curated-memory-card-actions">
          <button type="button" className="button quiet tiny" disabled={busy} onClick={onClear}>
            清空此分区自动记忆
          </button>
        </div>
      )}
    </section>
  );
}

export function CuratedMemoryPanel({
  overview,
  incognito = false,
  busy = false,
  onSaveOwnerInstructions,
  onRemoveEntry,
  onUndoRollback,
  onClearAgentMemory,
}: CuratedMemoryPanelProps) {
  const [ownerDraft, setOwnerDraft] = useState(overview.user.ownerBlock);
  const lastSyncedOwner = useRef(overview.user.ownerBlock);
  const [saving, setSaving] = useState(false);
  const [statusMessage, setStatusMessage] = useState('');
  const [undoingId, setUndoingId] = useState<string>();

  useEffect(() => {
    const previousSynced = lastSyncedOwner.current;
    if (overview.user.ownerBlock !== previousSynced) {
      lastSyncedOwner.current = overview.user.ownerBlock;
      setOwnerDraft((current) => (current === previousSynced ? overview.user.ownerBlock : current));
    }
  }, [overview.user.ownerBlock]);

  const ownerChanged = ownerDraft !== overview.user.ownerBlock;
  const ownerTooLong = ownerDraft.length > USER_MEMORY_OWNER_CAP;

  const saveOwner = async () => {
    if (!onSaveOwnerInstructions || ownerTooLong || !ownerChanged || saving) return;
    setSaving(true);
    setStatusMessage('');
    try {
      await onSaveOwnerInstructions(ownerDraft);
      setStatusMessage('个人指令已保存，将在下次新会话中生效。');
    } catch {
      setStatusMessage('保存个人指令失败，请重试。');
    } finally {
      setSaving(false);
    }
  };

  const handleUndo = async (entry: MemoryRollbackEntry) => {
    if (!onUndoRollback || entry.undoneAt || undoingId) return;
    setUndoingId(entry.id);
    setStatusMessage('');
    try {
      await onUndoRollback(entry.id);
      setStatusMessage('已撤销该条记忆变更。');
    } catch {
      setStatusMessage('撤销记忆变更失败。');
    } finally {
      setUndoingId(undefined);
    }
  };

  if (incognito) {
    return (
      <div className="curated-memory-panel">
        <p className="curated-memory-incognito" role="status">
          当前处于隐身对话：不会读取、写入或检索任何个人与历史记忆。
        </p>
      </div>
    );
  }

  return (
    <div className="curated-memory-panel">
      <section className="curated-memory-card" aria-label="我写的个人指令">
        <div className="curated-memory-card-head">
          <div>
            <h4>我写的个人指令</h4>
            <p className="quiet-text">
              保存在 USER.md 受保护顶部区域，适用于所有非隐身对话；智能体不会自动改写你的手写内容。
            </p>
          </div>
          <span className="curated-memory-meter-text" translate="no">
            {ownerDraft.length} / {USER_MEMORY_OWNER_CAP}
          </span>
        </div>
        <textarea
          className="curated-memory-textarea"
          aria-label="我写的个人指令"
          rows={5}
          value={ownerDraft}
          disabled={busy || saving || !onSaveOwnerInstructions}
          placeholder="例如：默认使用简洁中文回答；解释概念时优先举日常例子。"
          onChange={(event) => setOwnerDraft(event.target.value)}
        />
        {ownerTooLong && (
          <p className="curated-memory-warning" role="alert">
            个人指令超过 {USER_MEMORY_OWNER_CAP} 字上限，请精简后再保存。
          </p>
        )}
        <div className="curated-memory-card-actions">
          <span className="quiet-text">会话开始时冻结快照以保持提示词缓存稳定；修改将在下次会话生效。</span>
          {onSaveOwnerInstructions && (
            <button
              type="button"
              className="button primary tiny"
              disabled={busy || saving || !ownerChanged || ownerTooLong}
              onClick={() => void saveOwner()}
            >
              {saving ? '保存中…' : '保存个人指令'}
            </button>
          )}
        </div>
      </section>

      <MemoryEntriesSection
        title="自动记住的个人偏好"
        description="保存在 USER.md 智能体区，适用于所有非隐身对话（含普通聊天）。超限时智能体会先合并再写入。"
        file={overview.user}
        busy={busy}
        onRemove={onRemoveEntry ? (id) => void onRemoveEntry('user', id) : undefined}
        onClear={onClearAgentMemory ? () => void onClearAgentMemory('user') : undefined}
      />

      <MemoryEntriesSection
        title="跨会话精选记忆"
        description="保存在 MEMORY.md，记录值得长期保留的事实与经验。过往对话细节仅在你提到时按需检索。"
        file={overview.memory}
        busy={busy}
        onRemove={onRemoveEntry ? (id) => void onRemoveEntry('memory', id) : undefined}
        onClear={onClearAgentMemory ? () => void onClearAgentMemory('memory') : undefined}
      />

      {overview.project && (
        <MemoryEntriesSection
          title="当前项目记忆"
          description="仅在当前项目内生效；手写项目记忆始终优先于自动笔记。"
          file={overview.project}
          busy={busy}
          onRemove={onRemoveEntry ? (id) => void onRemoveEntry('project', id) : undefined}
          onClear={onClearAgentMemory ? () => void onClearAgentMemory('project') : undefined}
        />
      )}

      <section className="curated-memory-card" aria-label="记忆变更回滚记录">
        <div className="curated-memory-card-head">
          <div>
            <h4>最近记忆变更（最多保留 50 条）</h4>
            <p className="quiet-text">每一次自动记住都可一键撤销，恢复修改前的状态。</p>
          </div>
          {onClearAgentMemory && (
            <button
              type="button"
              className="button quiet tiny"
              disabled={busy}
              onClick={() => void onClearAgentMemory(undefined)}
            >
              清空全部自动记忆
            </button>
          )}
        </div>
        {overview.rollbackLog.length > 0 ? (
          <ol className="curated-memory-rollback-list">
            {overview.rollbackLog.map((item) => (
              <li key={item.id} className={`curated-memory-rollback-row${item.undoneAt ? ' is-undone' : ''}`}>
                <div className="curated-memory-rollback-main">
                  <span className="curated-memory-badge">{targetNames[item.target]}</span>
                  <span className="curated-memory-action">{actionNames[item.action]}</span>
                  <span className="curated-memory-rollback-summary" translate="no">
                    {item.summary}
                  </span>
                </div>
                <div className="curated-memory-rollback-meta">
                  <time dateTime={item.at} translate="no">
                    {new Date(item.at).toLocaleString(currentLocale())}
                  </time>
                  {item.undoneAt ? (
                    <span className="curated-memory-undone-badge">已撤销</span>
                  ) : (
                    onUndoRollback && (
                      <button
                        type="button"
                        className="button quiet tiny"
                        disabled={busy || undoingId === item.id}
                        onClick={() => void handleUndo(item)}
                      >
                        <RotateCcw size={12} aria-hidden="true" />
                        {undoingId === item.id ? '撤销中…' : '撤销'}
                      </button>
                    )
                  )}
                </div>
              </li>
            ))}
          </ol>
        ) : (
          <p className="quiet-text">还没有记忆变更记录。</p>
        )}
      </section>

      {statusMessage && (
        <p className="quiet-text" role="status">
          {statusMessage}
        </p>
      )}
    </div>
  );
}
