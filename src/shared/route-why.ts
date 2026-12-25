import type { RouteTier, RouteWhy } from './types.ts';

export const tierOrder: readonly RouteTier[] = ['light', 'standard', 'strong'];
/** One step from a tier, stopping at both ends. */
export const steppedTier = (from: RouteTier, step: 1 | -1): RouteTier =>
  tierOrder[Math.min(Math.max(tierOrder.indexOf(from) + step, 0), tierOrder.length - 1)]!;
export const tierNames = { light: '轻量', standard: '常规', strong: '高能力' } as const;

/** Why a message got its tier, as the line the trace keeps. */
export function tierBasis({ tier, cause, from, near, signals }: RouteWhy): string {
  const name = tierNames[tier];
  if (cause === 'asked') return `按你的要求：${name}档`;
  if (from && cause === 'again')
    return from === 'strong'
      ? '再做一次：已是高能力档，这次多想一会儿'
      : `再做一次，从${tierNames[from]}档升到${name}档`;
  if (from && cause === 'struggled')
    return from === 'strong'
      ? '上次没做成：已是高能力档，这次多想一会儿'
      : `上次没做成，从${tierNames[from]}档升到${name}档`;
  const said = signals?.join('、');
  if (near) {
    const above = tierNames[steppedTier(tier, 1)];
    return said ? `内置判断：${name}档，接近${above}档（${said}）` : `内置判断：${name}档，接近${above}档`;
  }
  return said ? `内置判断：${name}档（${said}）` : `内置判断：${name}档`;
}

export const movedTo = {
  quota: '换了账户：原来那个额度紧张',
  unavailable: '换了账户：原来那个暂时不能用',
  tier: '换了账户：原来那个没有这一档的模型',
  failing: '换了账户：原来那个最近总做不成这类任务',
  balance: '换了账户：让各账户的额度用得均匀',
  named: '消息里点名的模型现在用不了',
  account: '消息里点名的账户现在接不了',
  paid: '消息里点名的账户按用量收费，要你自己选中才会用',
  only: '你说不用这个账户，但没有别的能接',
} as const satisfies Record<NonNullable<RouteWhy['moved']>, string>;

/** The same under an answer, in as few words as possible: the tier with its main reason, then what came out different. */
export function whyLines(why: RouteWhy): string[] {
  const { tier, cause, signals, ran, moved } = why;
  const first =
    cause === 'kept'
      ? '留在原来的模型：换一个要重读整段对话'
      : cause !== 'judged'
        ? tierBasis(why)
        : signals?.[0]
          ? `${tierNames[tier]}档：${signals[0]}`
          : `${tierNames[tier]}档`;
  return [
    first,
    ...(ran ? [`这个账户没有可用的${tierNames[tier]}档模型，由${tierNames[ran]}档回答`] : []),
    ...(moved ? [movedTo[moved]] : []),
  ];
}
