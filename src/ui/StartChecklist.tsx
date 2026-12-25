import { createContext, useContext, useId, useLayoutEffect, useState } from 'react';
import { isNativeCli } from '../shared/provider-registry';
import { cliReadiness, hasUsableAccount } from '../shared/runtime-readiness';
import type { AppState } from '../shared/types';
import { CliConnectionAction } from './Executors';
import { shownName } from './i18n';
import type { Api, Notice } from './Workspace';

export const StartChecklistAccountsContext = createContext<(() => void) | undefined>(undefined);
/** Opens the page where an API key is added. */
export const StartChecklistApiContext = createContext<(() => void) | undefined>(undefined);
export const StartChecklistVisibilityContext = createContext<((id: string, shown: boolean) => void) | undefined>(
  undefined,
);

/** The accounts most people already have, and what each CLI signs in with. */
const signIns = [
  ['codex', '用 ChatGPT 账户登录'],
  ['claude', '用 Claude 账户登录'],
  ['antigravity', '用 Google 账户登录'],
  ['grok', '用 Grok 账户登录'],
] as const;

export function StartChecklist({
  state,
  api,
  reload,
  notify,
  onOpenAccounts,
  visible = true,
}: {
  state: AppState;
  api: Api;
  reload: () => Promise<void>;
  notify: (notice: Notice) => void;
  onOpenAccounts?: () => void;
  visible?: boolean;
}) {
  const accountsContext = useContext(StartChecklistAccountsContext);
  const openApi = useContext(StartChecklistApiContext);
  const visibility = useContext(StartChecklistVisibilityContext);
  const id = useId();
  const [looking, setLooking] = useState(false);
  const usable = hasUsableAccount(state);
  const shown = visible && !usable;
  useLayoutEffect(() => {
    visibility?.(id, shown);
    return () => visibility?.(id, false);
  }, [id, shown, visibility]);
  const openAccounts = onOpenAccounts ?? accountsContext;
  if (usable) return null;
  const detected = state.targets.flatMap((target) => {
    const snapshot = state.runtimes.find((runtime) => runtime.id === target.id);
    return isNativeCli(target.provider) && !target.gateway && target.environment === 'native' && snapshot?.installed
      ? [{ target, snapshot }]
      : [];
  });
  const installable = signIns.flatMap(([provider, account]) => {
    const target = state.targets.find(
      (item) => item.provider === provider && !item.gateway && !item.accountId && item.environment === 'native',
    );
    const snapshot = state.runtimes.find((runtime) => runtime.id === target?.id);
    return target && snapshot?.status === 'missing' ? [{ target, snapshot, account }] : [];
  });
  async function look() {
    setLooking(true);
    try {
      await api('/api/refresh', {});
      await reload();
    } catch (error) {
      notify({ tone: 'error', message: error instanceof Error ? error.message : String(error) });
    } finally {
      setLooking(false);
    }
  }
  // The first look at this computer takes a moment; "nothing found" would be wrong until it ends.
  if (!detected.length && state.refreshing && !looking)
    return (
      <section className="start-checklist" aria-label="开始前">
        <p role="status">正在找这台电脑上已登录的 CLI…</p>
      </section>
    );
  return (
    <section className="start-checklist" aria-label="开始前">
      <h2>{detected.length ? '登录一个就能开始' : '先连一个 AI'}</h2>
      <p>
        {detected.length > 1
          ? '登录两个以上，PugPort 会自动选用哪个，一个用完换下一个。'
          : detected.length
            ? '登录后直接说要做什么，模型和强度自动选。'
            : 'PugPort 用你自己的账户干活。有哪家的账户，就装哪家的官方 CLI。'}
      </p>
      {detected.length ? (
        <ul>
          {detected.map(({ target, snapshot }) => {
            const { usable, label } = cliReadiness(target, snapshot);
            return (
              <li key={target.id} className="start-checklist-row">
                <span className="start-checklist-name" translate="no">
                  {shownName(target.label)}
                </span>
                <span className="start-checklist-status">{label}</span>
                {!usable && <CliConnectionAction {...{ state, api, reload, notify, target, snapshot }} />}
              </li>
            );
          })}
        </ul>
      ) : (
        <ul>
          {installable.map(({ target, snapshot, account }) => (
            <li key={target.id} className="start-checklist-row">
              <span className="start-checklist-name">
                <span translate="no">{shownName(target.label)}</span>
                <small>{account}</small>
              </span>
              <CliConnectionAction {...{ state, api, reload, notify, target, snapshot }} />
            </li>
          ))}
        </ul>
      )}
      <div className="start-checklist-actions">
        <button
          type="button"
          className={`button ${detected.length ? 'quiet' : 'primary'} tiny`}
          disabled={looking}
          onClick={() => void look()}
        >
          {looking ? '正在找…' : detected.length ? '重新检查' : '装好了，继续'}
        </button>
        <button type="button" className="button quiet tiny" onClick={openAccounts}>
          全部 CLI
        </button>
        {openApi && (
          <button type="button" className="button quiet tiny" onClick={openApi}>
            没有账户，用 API 密钥
          </button>
        )}
      </div>
    </section>
  );
}
