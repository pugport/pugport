import { useEffect, useState } from 'react';
import type { ModToolsEntry, ModToolsList } from '../../shared/mod-tools';
import type { Api, Notice } from '../Workspace';
import { withNames } from '../i18n';
import { friendlyModError } from '../mod-errors';

/** The user's switch for one Mod's tools. Shows nothing for a Mod without any. */
export function ModAgentSwitch({ api, notify, modId }: { api: Api; notify: (notice: Notice) => void; modId: string }) {
  const [entry, setEntry] = useState<ModToolsEntry>();
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let active = true;
    void api<ModToolsList>('/api/mod-tools', undefined, 'GET')
      .then(({ mods }) => active && setEntry(mods.find((mod) => mod.modId === modId)))
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [api, modId]);
  if (!entry) return null;
  async function choose(enabled: boolean) {
    setBusy(true);
    try {
      setEntry(await api<ModToolsEntry>(`/api/mod-tools/${encodeURIComponent(modId)}/access`, { enabled }, 'PUT'));
    } catch (error) {
      notify({ tone: 'error', message: friendlyModError(error).text });
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <label className="store-voice">
        <input
          type="checkbox"
          checked={entry.access === 'on'}
          disabled={busy}
          onChange={(event) => void choose(event.target.checked)}
        />
        <span>允许 AI 使用这个 Mod</span>
      </label>
      <p className="store-detail-note">
        {withNames('AI 能用的工具：{0}', [entry.tools.map((tool) => tool.title).join(' · ')])}
      </p>
    </>
  );
}
