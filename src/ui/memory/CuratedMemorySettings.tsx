import { useCallback, useEffect, useRef, useState } from 'react';
import type { MemoryOverview, MemoryTarget } from '../../shared/memory';
import { confirmDialog } from '../confirm-dialog';
import { SettingsGroup } from '../SettingsRow';
import { CuratedMemoryPanel } from './CuratedMemoryPanel';

type Api = <T>(path: string, body?: unknown, method?: string) => Promise<T>;
type Notify = (notice: { tone: 'success' | 'error' | 'info'; message: string }) => void;

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Personal & Memory settings: the curated USER.md / MEMORY.md entries, read and changed through /api/memory. */
export function CuratedMemorySettings({ api, notify }: { api: Api; notify: Notify }) {
  const [overview, setOverview] = useState<MemoryOverview>();
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const mounted = useRef(true);
  const load = useCallback(async () => {
    try {
      const next = await api<MemoryOverview>('/api/memory/overview', undefined, 'GET');
      if (!mounted.current) return;
      // An older backend without personal memory answers something else; show it as unavailable, never crash.
      if (!next?.user?.entries || !next.memory?.entries || !Array.isArray(next.rollbackLog))
        throw new Error('unexpected memory overview');
      setOverview(next);
      setFailed(false);
    } catch {
      if (mounted.current) setFailed(true);
    }
  }, [api]);
  useEffect(() => {
    mounted.current = true;
    void load();
    return () => {
      mounted.current = false;
    };
  }, [load]);
  /** The panel reports save and undo results itself; failures elsewhere surface as a notice. */
  const change = async (request: () => Promise<unknown>, report = true) => {
    setBusy(true);
    try {
      await request();
      await load();
    } catch (error) {
      if (report) notify({ tone: 'error', message: errorText(error) });
      throw error;
    } finally {
      if (mounted.current) setBusy(false);
    }
  };
  return (
    <SettingsGroup id="settings-curated-memory" itemId="settings-curated-memory" title="个人记忆">
      {overview ? (
        <CuratedMemoryPanel
          overview={overview}
          busy={busy}
          onSaveOwnerInstructions={(content) =>
            change(() => api('/api/memory/user-instructions', { content }, 'PUT'), false)
          }
          onRemoveEntry={(target: MemoryTarget, entryId: string) =>
            change(() => api('/api/memory/entries', { action: 'remove', target, entry_id: entryId }, 'POST')).catch(
              () => undefined,
            )
          }
          onUndoRollback={(rollbackId) =>
            change(() => api(`/api/memory/rollback/${encodeURIComponent(rollbackId)}/undo`, {}, 'POST'), false)
          }
          onClearAgentMemory={async (target) => {
            const confirmed = await confirmDialog({
              title: '清空自动记忆',
              summary: '只清空这一类里智能体自动记住的条目，你写的个人指令保持不变。清空后无法撤销。',
              action: '清空',
              tone: 'danger',
            });
            if (!confirmed) return;
            await change(() => api('/api/memory/clear', target ? { target } : {}, 'POST')).catch(() => undefined);
          }}
        />
      ) : (
        <p className="quiet-text" role="status">
          {failed ? '个人记忆暂时无法读取。' : '正在读取个人记忆…'}
        </p>
      )}
    </SettingsGroup>
  );
}
