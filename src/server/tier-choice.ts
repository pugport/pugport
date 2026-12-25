import type { RouteTier, RouteWhy, Settings } from '../shared/types.ts';
import { judgeDifficulty, type Difficulty, type TaskInput, type TurnBefore } from './difficulty.ts';
import { carriesOn } from './task-rules.ts';
import { steppedTier, tierOrder as order } from '../shared/route-why.ts';

/** The turn before a message in the same chat, as far as it says how hard the work is. */
export type LastTurn = TurnBefore & {
  /** It was not the chat's first message. */
  follow?: boolean;
  /** The tier it ran on; absent when the user picked the model. */
  tier?: RouteTier;
  /** `work`: its run did not manage the task. `other`: an account, the network or the user ended it. */
  fault?: 'work' | 'other';
};
export type TierChoice = {
  why: RouteWhy;
  effort: 'low' | 'medium' | 'high' | 'xhigh';
  judged: Difficulty;
};

const higher = (one: RouteTier, other: RouteTier) => (order.indexOf(other) > order.indexOf(one) ? other : one);
const efforts = { light: 'low', standard: 'medium', strong: 'high' } as const;
/** "Quality" in Settings always takes the strongest model, so there the difficulty only says how long it thinks. */
const qualityEfforts = { light: 'medium', standard: 'high', strong: 'xhigh' } as const;
/** There is no tier above the strongest: asked for more, it thinks longer. */
export const tierEffort = ({ tier, from, cause }: RouteWhy, goal?: Settings['routeGoal']): TierChoice['effort'] =>
  tier === 'strong' && from === 'strong'
    ? 'xhigh'
    : (goal === 'quality' && cause !== 'asked' ? qualityEfforts : efforts)[tier];

/** The only case in which a model the user chose for close calls is asked. */
export const isCloseCall = ({ why, judged }: TierChoice) => why.cause === 'judged' && judged.close;

const plain = (text: string) => text.replace(/[\s\p{P}]+/gu, '').toLowerCase();

export type TierOptions = {
  goal?: Settings['routeGoal'];
  last?: LastTurn;
  /** The tier the user chose for this message. */
  asked?: RouteTier;
  /** The user wants the same message answered by something stronger than this. */
  strongerThan?: RouteTier;
};
/** The tier for one message and why: the user's own choice first, then what went wrong before, then the judgment. */
export function chooseTier(input: TaskInput, options: TierOptions = {}): TierChoice {
  const { goal, last, asked, strongerThan } = options;
  const judged = judgeDifficulty(input, goal);
  // A greeting is answered at once in every mode.
  const choice = (why: RouteWhy): TierChoice => ({
    why,
    effort: tierEffort(why, judged.notLight ? goal : undefined),
    judged,
  });
  if (strongerThan) return choice({ tier: steppedTier(strongerThan, 1), cause: 'again', from: strongerThan });
  if (asked) return choice({ tier: asked, cause: 'asked' });
  const goesOn = carriesOn.test(input.text.trim());
  const sentAgain = !!last?.user && plain(input.text) === plain(last.user);
  const complaint = judged.again >= 0.5 || sentAgain;
  if (!last?.tier || !(goesOn || complaint))
    return choice({ tier: judged.tier, cause: 'judged', signals: judged.signals });
  if (last.fault === 'work' ? goesOn || complaint : complaint && !last.fault && (sentAgain || tooWeak(last)))
    return choice({
      tier: higher(judged.tier, steppedTier(last.tier, 1)),
      cause: last.fault === 'work' ? 'struggled' : 'again',
      from: last.tier,
    });
  // "Go on" and "still wrong" say nothing about size: it is the work of the turn before, never a smaller model.
  const tier = higher(judged.tier, last.tier);
  return choice({
    tier,
    cause: 'judged',
    signals: tier === judged.tier ? judged.signals : [goesOn ? '接着上一件事' : '说上次没做好'],
  });
}

/**
 * Whether the last turn's model was probably the reason it went wrong. A slip on easy work ("no, blue") is not; a
 * second complaint in a row always counts. Bayes: a model that is too weak fails about six times in ten, one that is
 * strong enough about once. Both are estimates, see docs/LAYA-ROUTING.md.
 */
function tooWeak(last: LastTurn): boolean {
  const before = judgeDifficulty({ text: last.user ?? '', follow: last.follow });
  if (last.tier === 'strong' || before.again >= 0.5) return true;
  const needed = last.tier === 'light' ? before.notLight : before.strong;
  return (needed * 0.6) / (needed * 0.6 + (1 - needed) * 0.1) >= 0.4;
}
