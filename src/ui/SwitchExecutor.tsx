import { useRef, useState } from 'react';
import { Loader2, RotateCcw } from 'lucide-react';
import type { RuntimeTarget, Workflow } from '../shared/types';
import type { Api, Notify } from './Workspace';
import { availableCoreTargets } from './core-runtime';
import { currentLocale } from './i18n';

/** A card the user picked refused the task: send it again on a card picked here. Nothing goes until then. */
export function SwitchExecutor({
  workflow,
  from,
  targets,
  api,
  notify,
}: {
  workflow: Pick<Workflow, 'id' | 'input' | 'followUp'>;
  from: string;
  targets: RuntimeTarget[];
  api: Api;
  notify: Notify;
}) {
  const [runtimeId, setRuntimeId] = useState('');
  const [busy, setBusy] = useState(false);
  const locked = useRef(false);
  const choices = availableCoreTargets(targets, workflow.input.executionPolicy).filter((target) => target.id !== from);
  if (workflow.followUp?.kind === 'continue' || !choices.length) return null;
  async function send() {
    if (locked.current || !runtimeId) return;
    locked.current = true;
    setBusy(true);
    try {
      await api(`/api/workflows/${encodeURIComponent(workflow.id)}/continue`, {
        runtimeId,
        uiLocale: currentLocale(),
      });
    } catch (error) {
      notify({ tone: 'error', message: error instanceof Error ? error.message : String(error) });
    } finally {
      locked.current = false;
      setBusy(false);
    }
  }
  return (
    <div className="system-notice-actions">
      <select
        aria-label="换成哪个执行器"
        value={runtimeId}
        disabled={busy}
        onChange={(event) => setRuntimeId(event.target.value)}
      >
        <option value="">选择执行器…</option>
        {choices.map((target) => (
          <option key={target.id} value={target.id} translate="no">
            {target.label}
          </option>
        ))}
      </select>
      <button type="button" className="button tiny secondary" disabled={busy || !runtimeId} onClick={() => void send()}>
        {busy ? <Loader2 size={12} className="spinning" /> : <RotateCcw size={12} />}换执行器重发
      </button>
    </div>
  );
}
