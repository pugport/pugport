import { useEffect, useId, useState } from 'react';
import { ArrowUp, Loader2 } from 'lucide-react';
import { tierNames, tierOrder, whyLines } from '../shared/route-why';
import type { RouteTier, RouteWhy, RunRecord, TierPreview, Workflow } from '../shared/types';
import { SegmentedControl } from './controls/SegmentedControl';
import { translateInterfaceText, withNames } from './i18n';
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
    quotes,
    writes,
    runtimeId,
    tier,
    running,
  }: {
    conversationId?: string;
    projectId?: string;
    /** Something is attached. */
    files: boolean;
    /** Passages are quoted. */
    quotes: boolean;
    /** The message may change files, so a brief it names counts too. */
    writes: boolean;
    /** The account the user chose. */
    runtimeId?: string;
    /** The tier kept for the whole chat. */
    tier?: RouteTier;
    /** A turn is still working: how it ends can change the tier of the next message. */
    running: boolean;
  },
): TierPreview | undefined {
  const [answer, setAnswer] = useState<{ tier?: RouteTier; preview?: TierPreview }>();
  const text = content.trim().slice(0, 50_000);
  useEffect(() => {
    if (!text) return setAnswer(undefined);
    let current = true;
    let late: ReturnType<typeof setTimeout> | undefined;
    // Without an answer the button simply goes on saying 自动.
    const show = (value?: TierPreview | null) => {
      clearTimeout(late);
      if (current) setAnswer({ tier, preview: value ?? undefined });
    };
    const timer = setTimeout(() => {
      // The tier of the text before may stand for a moment, not for as long as an answer hangs.
      late = setTimeout(show, 1000);
      api<TierPreview | null>('/api/route/tier', {
        content: text,
        conversationId,
        projectId,
        files,
        quotes,
        writes,
        runtimeId,
        tier,
      }).then(show, () => show());
    }, 300);
    return () => {
      current = false;
      clearTimeout(timer);
      clearTimeout(late);
    };
  }, [api, text, conversationId, projectId, files, quotes, writes, runtimeId, tier, running]);
  // What was asked before the chat got another tier doesn't hold for this one.
  return answer?.tier === tier ? answer?.preview : undefined;
}

/** ⌥⌘↑/↓ on a Mac, Alt+↑/↓ elsewhere: one tier up or down for the next message; 0 for any other key. */
export function tierStep(
  event: Pick<KeyboardEvent, 'key' | 'altKey' | 'ctrlKey' | 'metaKey' | 'shiftKey'>,
  commandKey: boolean | undefined,
): 1 | -1 | 0 {
  if (!event.altKey || event.ctrlKey || event.shiftKey || event.metaKey !== !!commandKey) return 0;
  return event.key === 'ArrowUp' ? 1 : event.key === 'ArrowDown' ? -1 : 0;
}

/** Why no tier counts for this text. */
export const ruledText = (rule: string) =>
  withNames('强制规则“{0}”指定了模型，这条消息不分档位。', [translateInterfaceText(rule)]);

/** In the options of a chat that picks its model automatically: how strong a model the next message gets. */
export function TierPicker({
  value,
  lasting,
  rule,
  commandKey,
  onChange,
}: {
  value: RouteTier | '';
  /** The choice holds for the whole chat, not only for the next message. */
  lasting: boolean;
  /** The enforced rule that names the model for the text in the box. */
  rule?: string;
  commandKey?: boolean;
  onChange: (tier: RouteTier | '', lasting: boolean) => void;
}) {
  const label = useId();
  return (
    <div className="tier-picker">
      <div className="tier-picker-head">
        <span id={label}>模型档位</span>
        <span aria-hidden="true">
          <kbd>{shownKeys('Alt+↑', commandKey)}</kbd> <kbd>{shownKeys('Alt+↓', commandKey)}</kbd>
        </span>
      </div>
      <SegmentedControl<RouteTier | ''>
        ariaLabelledBy={label}
        value={value}
        options={[{ value: '', label: '自动' }, ...tierOrder.map((tier) => ({ value: tier, label: tierNames[tier] }))]}
        disabled={!!rule}
        ariaDescribedBy={rule ? `${label}-rule` : undefined}
        onChange={(tier) => onChange(tier, lasting && !!tier)}
      />
      {rule && <small id={`${label}-rule`}>{ruledText(rule)}</small>}
      {value && !rule && (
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

/** The chat staying on the model it has is no step up. */
const isRaised = ({ from, cause }: RouteWhy) => !!from && cause !== 'kept';

/** What the composer's button adds after 自动: the tier the next message gets. */
export function TierNote({ id, tier, once, why }: { id: string; tier: RouteTier; once: boolean; why?: RouteWhy }) {
  const raised = !!why && isRaised(why);
  return (
    <span id={id} className="tier-note" data-raised={raised || undefined} data-chosen={!why || undefined}>
      {' · '}
      {raised && <ArrowUp size={11} aria-hidden="true" />}
      <span>{tierNames[tier]}</span>
      {once && <span>（仅下一条）</span>}
    </span>
  );
}

/** Under an automatic answer: its tier and the main reason, and what changed if something did. */
export function RouteWhyLine({ why }: { why: RouteWhy }) {
  return (
    <span className="route-why" data-raised={isRaised(why) || undefined}>
      {whyLines(why).map((line) => (
        <span key={line}>{line}</span>
      ))}
    </span>
  );
}

/** The strongest model answered already: all that is left is to let it think longer. */
const strongest = ({ route: { why, fixedTier } }: RunRecord) => (why?.ran ?? why?.tier ?? fixedTier) === 'strong';

/** One model answered, and there is something above it: not what this computer keeps to itself, nor a team's work. */
export const canAskStronger = ({ input, localTurn, delegation }: Workflow, run: RunRecord | undefined) =>
  !!run &&
  run.route.why?.from !== 'strong' &&
  !(strongest(run) && ['xhigh', 'max', 'ultra'].includes(run.route.effort ?? '')) &&
  // An enforced rule that names the model leaves the route without a reason of its own.
  !(run.route.routeRule?.strict && !run.route.why) &&
  !input.hybridRoute?.cloud.model &&
  !localTurn &&
  !delegation &&
  !input.swarm &&
  (!input.workMode || input.workMode === 'hybrid') &&
  !input.deviceId &&
  !input.participants?.length;

/** Answers the same message again, one tier up. The answer it replaces stays, as an earlier version. */
export function AskStronger({
  workflow,
  run,
  api,
  notify,
}: {
  workflow: Workflow;
  run: RunRecord;
  api: Api;
  notify: Notify;
}) {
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
      title="同一条消息再做一次，换高一档的模型；已经是最高档时，让它想得更久。这次的回答留作上一个版本，已经改过的文件不会退回。"
      disabled={busy}
      onClick={() => void redo()}
    >
      {busy ? <Loader2 size={13} className="spinning" /> : <ArrowUp size={13} aria-hidden="true" />}
      {strongest(run) ? '多想一会儿再做' : '换更强的重做'}
    </button>
  );
}
