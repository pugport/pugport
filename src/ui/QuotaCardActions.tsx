import type { NativeAccountView } from '../shared/accounts';
import type { AppState, RuntimeSnapshot } from '../shared/types';
import { CliConnectionAction, useCursorUsageSetting } from './Executors';
import type { Api, Notice } from './Workspace';

type Props = { state: AppState; api: Api; reload: () => Promise<void>; notify: (notice: Notice) => void };

/** Providers whose quota card carries its own sign-in and usage controls. */
const cardActionProviders = ['cursor', 'antigravity'];

/** Whether this card needs a sign-in, an install or a fresh check before it can run. */
export const quotaCardNeedsConnection = (runtime: RuntimeSnapshot) =>
  ['auth-required', 'missing', 'error'].includes(runtime.status) || runtime.availability?.reason === 'authentication';

function CursorUsageToggle(props: Props) {
  const usage = useCursorUsageSetting(props);
  return (
    <label className="check-row">
      <input
        type="checkbox"
        checked={usage.enabled}
        disabled={usage.pending}
        aria-busy={usage.pending}
        onChange={(event) => void usage.change(event.target.checked)}
      />
      <span>自动读取用量和赠送额度</span>
    </label>
  );
}

/**
 * Sign-in (or install, or check) and Cursor's usage reading, right on the Cursor and Antigravity quota cards: the
 * same one setting and the same sign-in the connection page uses, so the owner never has to go looking for them.
 */
export function QuotaCardActions({
  runtime,
  account,
  ...props
}: Props & {
  runtime: RuntimeSnapshot;
  /** This card's account from /api/accounts: its button waits while a run or a sign-in holds it. */
  account?: NativeAccountView;
}) {
  const target = props.state.targets.find((value) => value.id === runtime.id);
  if (!target || !cardActionProviders.includes(target.provider) || target.gateway || target.environment !== 'native')
    return null;
  const connect = quotaCardNeedsConnection(runtime);
  const cursor = target.provider === 'cursor';
  if (!connect && !cursor) return null;
  return (
    <div className="quota-card-actions">
      {connect && <CliConnectionAction {...props} target={target} snapshot={runtime} account={account} />}
      {cursor && <CursorUsageToggle {...props} />}
    </div>
  );
}
