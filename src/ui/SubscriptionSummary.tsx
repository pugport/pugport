import { currentLocale } from './i18n';
import type { SubscriptionPlan } from '../shared/types';
import { quotaFreshnessLabel } from './AccountQuotaDiagnostics';

export function SubscriptionSummary({
  plan,
  usage,
  identity,
  sourceLabel,
  quotaObservedAt,
  now,
  externalNotice,
}: {
  plan?: SubscriptionPlan;
  usage?: boolean;
  identity?: string;
  /** Optional account source detail (e.g. "本机默认配置", "由 PugPort 托管", "外部 · 由 Orca 管理"). */
  sourceLabel?: string;
  /** Optional live quota observation timestamp to surface freshness ("截至 X 分钟前" / "暂无读数"). */
  quotaObservedAt?: string | null;
  now?: number;
  /** Optional 1-line external-profile concurrent-refresh notice. */
  externalNotice?: string;
}) {
  return (
    <div className="subscription-summary">
      <div className="runtime-connection">
        <span>会员方案</span>
        <strong>{usage ? 'API 按量计费' : plan?.label || '未报告'}</strong>
      </div>
      {sourceLabel && (
        <div className="runtime-connection">
          <span>账号来源</span>
          <span>{sourceLabel}</span>
        </div>
      )}
      {identity && (
        <div className="runtime-connection">
          <span>账号标识</span>
          <span>
            <code translate="no">{identity.slice(0, 8)}</code>（本地匿名标识）
          </span>
        </div>
      )}
      {plan && !usage && (
        <div className="runtime-connection" title={plan.source}>
          <span>套餐核验</span>
          <span>{new Date(plan.observedAt).toLocaleString(currentLocale(), { hour12: false })}</span>
        </div>
      )}
      {quotaObservedAt !== undefined && now !== undefined && !usage && (
        <div className="runtime-connection">
          <span>额度读数</span>
          <span>{quotaFreshnessLabel(quotaObservedAt, now)}</span>
        </div>
      )}
      {externalNotice && <p className="quota-note">{externalNotice}</p>}
      {!usage && (
        <p className="quota-note">
          百分比相对于此账号的当前套餐额度；不同套餐不可直接比较。供应商未报告绝对总量时，不换算成 Token 或次数。
        </p>
      )}
    </div>
  );
}
