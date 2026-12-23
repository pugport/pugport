import { Fragment, useState, type RefObject } from 'react';
import { Cloud, Laptop, Lock, ShieldHalf } from 'lucide-react';
import {
  gateClassifierNotes,
  hybridCardReasons,
  type GateSummary,
  type HybridCards,
  type HybridRoute,
} from '../shared/hybrid';
import {
  isStrictPrivacyCategory,
  normalizePrivacyPolicy,
  privacyCategories,
  privacyCategoryLabels,
  type PrivacyAction,
  type StoredPrivacyPolicy,
} from '../shared/privacy-gate';
import type { AppState, RunRecord, Settings, Workflow } from '../shared/types';
import { shownName } from './i18n';

type PickerState = Pick<AppState, 'targets' | 'runtimes' | 'hybridCards'>;

const cardName = (state: Pick<AppState, 'targets'>, id: string | undefined) => {
  const target = state.targets.find((item) => item.id === id);
  return target ? shownName(target.label) : (id ?? '');
};

/** "Claude + Qwen4-35B": the pair as the chip and the menu show it. */
export function hybridPairLabel(state: Pick<AppState, 'targets'>, route: HybridRoute | undefined) {
  if (!route) return undefined;
  return (
    <>
      <span translate="no">{cardName(state, route.cloud.runtimeId)}</span>
      {' + '}
      <span translate="no">
        {route.local.model ? modelName(route.local.model) : cardName(state, route.local.runtimeId)}
      </span>
    </>
  );
}

/** A local model's own name: `pugport-omlx/org/Qwen4-35B-A3B-oQ8e-mtp` reads "Qwen4-35B-A3B-oQ8e-mtp". */
const modelName = (id: string) => id.split('/').at(-1)!;

/**
 * Local redaction under the composer: one click turns it on with the models found on this computer, and says which.
 * Nothing is loaded until a message needs it. `available` false: no model here yet, so it is grey and explains itself.
 */
export function LocalCheckToggle({
  on,
  available = true,
  preparing,
  busy,
  pair,
  onToggle,
  onChoose,
}: {
  on: boolean;
  available?: boolean;
  preparing: boolean;
  busy: boolean;
  pair: React.ReactNode;
  onToggle: () => void;
  onChoose: () => void;
}) {
  return (
    <>
      <button
        type="button"
        className={available ? '' : 'unavailable'}
        aria-label="本地脱敏"
        aria-pressed={on || preparing}
        disabled={busy && !preparing}
        title={
          available ? '隐私内容先由本机模型遮住，再发给云端' : '这台 Mac 上还没有能用的本机模型，点一下看看适合装哪种'
        }
        onMouseDown={(event) => event.stopPropagation()}
        onClick={onToggle}
      >
        <ShieldHalf size={14} aria-hidden="true" />
        <span className="home-ways-label">本地脱敏</span>
      </button>
      {preparing ? (
        <span className="home-ways-note" role="status">
          正在选模型…
        </span>
      ) : (
        on &&
        pair && (
          <button type="button" className="home-ways-pair" title="更换这两个模型" onClick={onChoose}>
            {pair}
          </button>
        )
      )}
    </>
  );
}

function Side({
  state,
  title,
  icon,
  hint,
  empty,
  cards,
  value,
  model,
  automaticModel,
  onChange,
}: {
  state: PickerState;
  title: string;
  icon: React.ReactNode;
  hint: string;
  empty: string;
  cards: HybridCards['cloud'];
  value: string;
  model: string;
  automaticModel: boolean;
  onChange: (runtimeId: string, model: string) => void;
}) {
  const models = state.runtimes.find((item) => item.id === value)?.models ?? [];
  return (
    <fieldset className="hybrid-side">
      <legend>
        {icon}
        {title}
      </legend>
      <p className="composer-menu-hint">{hint}</p>
      {cards.length === 0 && <p className="hybrid-empty">{empty}</p>}
      {cards.map((card) => {
        const blocked = !!card.reason && card.reason !== 'unavailable';
        return (
          <label key={card.id} className={`hybrid-card${blocked ? ' blocked' : ''}`}>
            <input
              type="radio"
              name={`hybrid-${title}`}
              checked={value === card.id}
              disabled={blocked}
              onChange={() => onChange(card.id, '')}
            />
            <span translate="no">{cardName(state, card.id)}</span>
            {card.reason && <small>{hybridCardReasons[card.reason]}</small>}
          </label>
        );
      })}
      {value && models.length > 0 && (
        <label className="hybrid-model">
          <span>模型</span>
          <select value={model} aria-label={title} onChange={(event) => onChange(value, event.target.value)}>
            {automaticModel && <option value="">自动</option>}
            {models.map((item) => (
              <option key={item.id} value={item.id} translate="no">
                {item.label ?? item.id}
              </option>
            ))}
          </select>
        </label>
      )}
    </fieldset>
  );
}

/**
 * Hybrid › Models: one cloud card and one card on this computer. Cards that cannot take a side stay listed with
 * the reason, so the choice is never silently narrowed.
 */
export function HybridRoutePopover({
  state,
  route,
  onSave,
  popoverRef,
}: {
  state: PickerState;
  route: HybridRoute | undefined;
  onSave: (route: HybridRoute) => void;
  popoverRef?: RefObject<HTMLDivElement | null>;
}) {
  const cards = state.hybridCards ?? { cloud: [], local: [] };
  const [cloud, setCloud] = useState({ id: route?.cloud.runtimeId ?? '', model: route?.cloud.model ?? '' });
  const [local, setLocal] = useState({ id: route?.local.runtimeId ?? '', model: route?.local.model ?? '' });
  const ready =
    cards.cloud.some((card) => card.id === cloud.id && (!card.reason || card.reason === 'unavailable')) &&
    cards.local.some((card) => card.id === local.id && (!card.reason || card.reason === 'unavailable'));
  return (
    <div className="composer-popover hybrid-popover" ref={popoverRef} role="dialog" aria-label="本地脱敏的模型">
      <Side
        state={state}
        title="云端模型"
        icon={<Cloud size={13} />}
        hint="负责思考、规划和联网。它读不到这台电脑上的文件，只收到经过隐私关卡的文字。"
        empty="没有可用的云端执行器。"
        cards={cards.cloud}
        value={cloud.id}
        model={cloud.model}
        automaticModel
        onChange={(id, model) => setCloud({ id, model })}
      />
      <Side
        state={state}
        title="本机模型"
        icon={<Laptop size={13} />}
        hint="在这台电脑上读写文件。它的结果先过隐私关卡，再交给云端模型。"
        empty="还没有本机模型。先在执行器页添加并启用 oMLX、Ollama、LM Studio 或一个本机地址。"
        cards={cards.local}
        value={local.id}
        model={local.model}
        automaticModel={false}
        onChange={(id, model) =>
          setLocal({ id, model: model || (state.runtimes.find((item) => item.id === id)?.models[0]?.id ?? '') })
        }
      />
      <div className="hybrid-actions">
        <button
          type="button"
          className="button primary tiny"
          disabled={!ready}
          onClick={() =>
            onSave({
              cloud: { runtimeId: cloud.id, ...(cloud.model ? { model: cloud.model } : {}) },
              local: { runtimeId: local.id, ...(local.model ? { model: local.model } : {}) },
            })
          }
        >
          用这两个模型
        </button>
      </div>
    </div>
  );
}

/** Counts only, in separate pieces so each translates: 「隐私关卡：遮住 人名 ×2 · 银行卡号 ×1」. */
function GateText({ gate }: { gate: Pick<GateSummary, 'findings' | 'classifier'> }) {
  const list = (action: PrivacyAction) => {
    const items = gate.findings.filter((finding) => finding.action === action && finding.count > 0);
    return items.length
      ? items.map((finding, index) => (
          <Fragment key={finding.category}>
            {index > 0 && ' · '}
            <span>{privacyCategoryLabels[finding.category]}</span> ×{finding.count}
          </Fragment>
        ))
      : undefined;
  };
  const masked = list('mask');
  const allowed = list('allow');
  const note = gateClassifierNotes[gate.classifier];
  return (
    <span className="hybrid-gate">
      <span>隐私关卡：</span>
      {masked ? (
        <>
          <span>遮住</span> {masked}
        </>
      ) : (
        <span>没有需要遮住的内容</span>
      )}
      {allowed && (
        <>
          {' · '}
          <span>放行</span> {allowed}
        </>
      )}
      {note && (
        <>
          {' · '}
          <span>{note}</span>
        </>
      )}
    </span>
  );
}

/** Under a Hybrid answer: which card thought, which card touched files, and what the gate hid (counts only). */
export function HybridLine({ workflow, state }: { workflow: Workflow; state: Pick<AppState, 'targets' | 'runs'> }) {
  const route = workflow.input.hybridRoute;
  if (workflow.input.workMode !== 'hybrid' || !route) return null;
  const gates = state.runs
    .filter((run): run is RunRecord & { hybridGate: NonNullable<RunRecord['hybridGate']> } =>
      Boolean(workflow.runIds.includes(run.id) && run.hybrid?.role === 'cloud' && run.hybridGate),
    )
    .map((run) => run.hybridGate);
  const gate = gates.at(-1);
  return (
    <p className="hybrid-line">
      <ShieldHalf size={12} aria-hidden="true" />
      <span>
        <span>本地脱敏</span> · <span>云端</span> <span translate="no">{cardName(state, route.cloud.runtimeId)}</span> ·{' '}
        <span>本机</span> <span translate="no">{cardName(state, route.local.runtimeId)}</span>
      </span>
      {gate && <GateText gate={gate} />}
    </p>
  );
}

/** In a run's details: which side of a Hybrid turn it was. */
export function HybridRunNote({ run }: { run: Pick<RunRecord, 'hybrid' | 'hybridGate'> }) {
  if (!run.hybrid) return null;
  return (
    <p className="conversation-trace-note">
      <strong>{run.hybrid.role === 'cloud' ? '本地脱敏 · 云端模型' : '本地脱敏 · 本机模型'}</strong>
      {run.hybrid.role === 'cloud'
        ? '：没有读写本机文件的工具，只收到经过隐私关卡的文字；显示给你的答复已换回原值。'
        : '：在这台电脑上处理文件，结果先过隐私关卡再交给云端模型。'}
      {run.hybridGate && (
        <>
          {' '}
          <GateText gate={run.hybridGate} />
        </>
      )}
    </p>
  );
}

const actionLabels: Record<PrivacyAction, string> = { mask: '遮住', ask: '每次询问', allow: '放行' };

/** Settings › Privacy gate: what each kind of detail does when Hybrid sends text to the cloud model. */
export function PrivacyGateSettings({
  settings,
  onChange,
}: {
  settings: Pick<Settings, 'privacyPolicy'>;
  onChange: (policy: StoredPrivacyPolicy) => void;
}) {
  const policy = normalizePrivacyPolicy(settings.privacyPolicy);
  return (
    <section className="panel settings-section privacy-gate-settings">
      <div className="section-heading">
        <div>
          <h2>隐私关卡</h2>
        </div>
      </div>
      <p className="quiet-text">
        本地脱敏里，发给云端模型的文字先在这台电脑上检查。遮住的内容换成占位符，云端模型看不到原值；你看到的答复会换回原值。识别靠规则和本机模型，可能漏掉，重要内容请自己再看一眼。
      </p>
      {privacyCategories.map((category) => (
        <label key={category} className="setting-row privacy-gate-row">
          <span className="setting-label">{privacyCategoryLabels[category]}</span>
          {isStrictPrivacyCategory(category) ? (
            <span className="privacy-gate-locked">
              <Lock size={12} aria-hidden="true" />
              始终遮住
            </span>
          ) : (
            <select
              aria-label={privacyCategoryLabels[category]}
              value={policy[category]}
              onChange={(event) =>
                onChange({ ...settings.privacyPolicy, [category]: event.target.value as PrivacyAction })
              }
            >
              {(['mask', 'ask', 'allow'] as const).map((action) => (
                <option key={action} value={action}>
                  {actionLabels[action]}
                </option>
              ))}
            </select>
          )}
        </label>
      ))}
      <p className="quiet-text">
        「每次询问」只在本机模型的结果要交给云端模型时问你；你自己打的消息里的这类内容直接遮住。这些设置只存在这台电脑上。
      </p>
    </section>
  );
}
