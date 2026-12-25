import { useEffect, useState } from 'react';
import { ArrowUp, Loader2 } from 'lucide-react';
import { tierNames, tierOrder, whyLines } from '../shared/route-why';
import type { RouteTier, RouteWhy, RunRecord, Workflow } from '../shared/types';
import { SegmentedControl } from './controls/SegmentedControl';
import { resendBody } from './MessageBranchActions';
import { shownKeys } from './shortcut-keys';
import type { Api, Notify } from './Workspace';

/** The tier this text would get as the chat's next message. This computer works it out; nothing is stored. */
export function useTierPreview(
  api: Api,
  content: string,
  {
    conversationId,
    projectId,
    files,
    writes,
  }: {
    conversationId?: string;
    projectId?: string;
    /** Something is attached. */
    files: boolean;
    /** The message may change files, so a brief it names counts too. */
    writes: boolean;
  },
): RouteWhy | undefined {
  const [why, setWhy] = useState<RouteWhy>();
  const text = content.trim().slice(0, 50_000);
  useEffect(() => {
    if (!text) return setWhy(undefined);
    let current = true;
    const timer = setTimeout(() => {
      // Without an answer the button simply goes on saying 自动.
      api<RouteWhy | null>('/api/route/tier', { content: text, conversationId, projectId, files, writes }).then(
        (value) => current && setWhy(value ?? undefined),
        () => current && setWhy(undefined),
      );
    }, 300);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [api, text, conversationId, projectId, files, writes]);
  return why;
}

/** ⌥⌘↑/↓ on a Mac, Alt+↑/↓ elsewhere: one tier up or down for the next message; 0 for any other key. */
export function tierStep(
  event: Pick<KeyboardEvent, 'key' | 'altKey' | 'ctrlKey' | 'metaKey' | 'shiftKey'>,
  commandKey: boolean | undefined,
): 1 | -1 | 0 {
  if (!event.altKey || event.ctrlKey || event.shiftKey || event.metaKey !== !!commandKey) return 0;
  return event.key === 'ArrowUp' ? 1 : event.key === 'ArrowDown' ? -1 : 0;
}

/** In the options of a chat that picks its model automatically: how strong a model the next message gets. */
export function TierPicker({
  value,
  lasting,
  commandKey,
  onChange,
  onStep,
}: {
  value: RouteTier | '';
  /** The choice holds for the whole chat, not only for the next message. */
  lasting: boolean;
  commandKey?: boolean;
  onChange: (tier: RouteTier | '', lasting: boolean) => void;
  onStep: (step: 1 | -1) => void;
}) {
  return (
    <div
      className="tier-picker"
      // Before the choices below, whose own arrows go left and right: up is stronger here, as in the text box.
      onKeyDownCapture={(event) => {
        const step = tierStep(event, commandKey);
        if (!step) return;
        event.preventDefault();
        event.stopPropagation();
        onStep(step);
      }}
    >
      <div className="tier-picker-head">
        <span id="tier-picker-label">模型档位</span>
        <span aria-hidden="true">
          <kbd>{shownKeys('Alt+↑', commandKey)}</kbd> <kbd>{shownKeys('Alt+↓', commandKey)}</kbd>
        </span>
      </div>
      <SegmentedControl<RouteTier | ''>
        ariaLabelledBy="tier-picker-label"
        value={value}
        options={[{ value: '', label: '自动' }, ...tierOrder.map((tier) => ({ value: tier, label: tierNames[tier] }))]}
        onChange={(tier) => onChange(tier, lasting && !!tier)}
      />
      {value && (
        <label className="chip-check">
          <input type="checkbox" checked={lasting} onChange={(event) => onChange(value, event.target.checked)} />
          <span>
            这个对话都这样<small>不勾选时只用于下一条消息。</small>
          </span>
        </label>
      )}
    </div>
  );
}

/** What the composer's button adds after 自动: the tier the next message gets. */
export function TierNote({ tier, once, why }: { tier: RouteTier; once: boolean; why?: RouteWhy }) {
  return (
    <span
      id="composer-route-tier"
      className="tier-note"
      data-raised={!!why?.from || undefined}
      data-chosen={!why || undefined}
    >
      {' · '}
      {why?.from && <ArrowUp size={11} aria-hidden="true" />}
      <span>{tierNames[tier]}</span>
      {once && <span>（仅下一条）</span>}
    </span>
  );
}

/** Under an automatic answer: its tier and the main reason, and what changed if something did. */
export function RouteWhyLine({ why }: { why: RouteWhy }) {
  return (
    <span className="route-why" data-raised={!!(why.from && why.cause !== 'kept') || undefined}>
      {whyLines(why).map((line) => (
        <span key={line}>{line}</span>
      ))}
    </span>
  );
}

/** One model answered, and there is something above it: not what this computer keeps to itself, nor a team's work. */
export const canAskStronger = ({ input, localTurn, delegation }: Workflow, run: RunRecord | undefined) =>
  !!run &&
  run.route.why?.from !== 'strong' &&
  !input.hybridRoute?.cloud.model &&
  !localTurn &&
  !delegation &&
  (!input.workMode || input.workMode === 'hybrid') &&
  !input.deviceId &&
  !input.participants?.length;

/** Answers the same message again, one tier up. The answer it replaces stays, as an earlier version. */
export function AskStronger({ workflow, api, notify }: { workflow: Workflow; api: Api; notify: Notify }) {
  const [busy, setBusy] = useState(false);
  async function redo() {
    setBusy(true);
    try {
      await api(
        `/api/conversations/${encodeURIComponent(workflow.conversationId)}/messages/${encodeURIComponent(workflow.userMessageId)}/resend`,
        { ...resendBody(workflow.conversationId), stronger: true },
      );
    } catch (error) {
      notify({ tone: 'error', message: error instanceof Error ? error.message : String(error) });
    } finally {
      setBusy(false);
    }
  }
  return (
    <button
      type="button"
      className="ask-stronger"
      title="同一条消息，换高一档的模型再做一次。这次的回答留作上一个版本，已经改过的文件不会退回。"
      disabled={busy}
      onClick={() => void redo()}
    >
      {busy ? <Loader2 size={13} className="spinning" /> : <ArrowUp size={13} aria-hidden="true" />}
      换更强的重做
    </button>
  );
}
