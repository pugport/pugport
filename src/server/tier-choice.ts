import type { RouteTier, RouteWhy, Settings } from '../shared/types.ts';
import { judgeDifficulty, type Difficulty, type TaskInput, type TurnBefore } from './difficulty.ts';
import { saidModel } from './said-model.ts';
import { carriesOn, facts } from './task-rules.ts';
import { steppedTier, tierOrder as order } from '../shared/route-why.ts';

/** The turn before a message in the same chat, as far as it says how hard the work is. */
export type LastTurn = TurnBefore & {
  /** It was not the chat's first message. */
  follow?: boolean;
  /** The tier it ran on; absent when the user picked the model. */
  tier?: RouteTier;
  /** `work`: its run did not manage the task. `other`: an account, the network or the user ended it. */
  fault?: 'work' | 'other';
  /** What this message is to that turn: more of its task, or its request sent again. */
  now?: 'resumes' | 'repeats';
};
export type TierChoice = {
  why: RouteWhy;
  effort: 'low' | 'medium' | 'high' | 'xhigh';
  judged: Difficulty;
  /** Only a judgment that could go either way decided it: the one case in which a model the user chose for that is asked. */
  close: boolean;
  /** The model the message names, such as "opus 5.6". */
  model?: string;
};

export const higher = (one: RouteTier, other: RouteTier) => (order.indexOf(other) > order.indexOf(one) ? other : one);
const efforts = { light: 'low', standard: 'medium', strong: 'high' } as const;
/** "Quality" in Settings always takes the strongest model, so there the difficulty only says how long it thinks. */
const qualityEfforts = { light: 'medium', standard: 'high', strong: 'xhigh' } as const;
/** There is no tier above the strongest: asked for more, it thinks longer. So does work that was nearly Advanced. */
export const tierEffort = ({ tier, from, near }: RouteWhy): TierChoice['effort'] =>
  tier === 'strong' && from === 'strong' ? 'xhigh' : tier === 'standard' && near ? 'high' : efforts[tier];

const plain = (text: string) => text.replace(/[\s\p{P}]+/gu, '').toLowerCase();
/** At the start, these ask for something new; "make the header more compact" does not. */
const wantsMore =
  /^.{0,4}(?:再|下一|[换換])|^(?:\S+\s+){0,2}(?:next|another|more|again|encore|suivante?s?|autres?)\b/iu;
/** The same request once more says the last answer did not do it; "next", "yes" or "another joke" do not. */
export const sentAgain = (text: string, before: string) =>
  plain(text) === plain(before) && facts(text).size >= 6 && !wantsMore.test(text);

export type TierOptions = {
  goal?: Settings['routeGoal'];
  last?: LastTurn;
  /** The tier the user chose for this message. */
  asked?: RouteTier;
  /** The user wants the same message answered by something stronger than this. */
  strongerThan?: RouteTier;
};
/** The tier for one message and why: the user's own choice first, then what the words order or what went wrong before, then the judgment. */
export function chooseTier(input: TaskInput, options: TierOptions = {}): TierChoice {
  const { goal, last, asked, strongerThan } = options;
  const judged = judgeDifficulty(input, goal);
  const choice = (why: RouteWhy): TierChoice =>
    goal === 'quality' && why.cause !== 'asked'
      ? { why: { ...why, tier: 'strong' }, effort: qualityEfforts[why.tier], judged, close: false }
      : { why, effort: tierEffort(why), judged, close: false };
  if (strongerThan) return choice({ tier: steppedTier(strongerThan, 1), cause: 'again', from: strongerThan });
  if (asked) return choice({ tier: asked, cause: 'asked' });
  const said = saidModel(input.text);
  if (said && 'step' in said && said.step > 0 && last?.tier)
    return choice({
      tier: higher(judged.tier, steppedTier(last.tier, 1)),
      cause: 'again',
      from: last.tier,
    });
  if (said) {
    const tier =
      'tier' in said ? said.tier : said.step > 0 ? 'strong' : last?.tier ? steppedTier(last.tier, -1) : 'light';
    const ordered = choice({ tier, cause: 'asked' });
    // A model called by its name still thinks only as long as the work needs.
    return 'model' in said
      ? { ...ordered, effort: tierEffort({ tier: judged.tier, cause: 'judged' }), model: said.model }
      : ordered;
  }
  const goesOn = last?.now === 'resumes' || carriesOn.test(input.text.trim());
  const complaint = judged.again >= 0.5 || last?.now === 'repeats';
  if (last?.tier && (last.fault === 'work' ? goesOn || complaint : complaint && !last.fault && tooWeak(last)))
    return choice({
      tier: higher(judged.tier, steppedTier(last.tier, 1)),
      cause: last.fault === 'work' ? 'struggled' : 'again',
      from: last.tier,
    });
  // "Go on" and "still wrong" say nothing about size: it is the work of the turn before, never a smaller model.
  const kept = goesOn || complaint ? last?.tier : undefined;
  const tier = kept ? higher(judged.tier, kept) : judged.tier;
  if (goal === 'quality')
    return {
      ...choice({ tier: 'strong', cause: 'judged', signals: ['路由目标是质量'] }),
      // A greeting is answered at once in every mode.
      effort: judged.notLight ? qualityEfforts[goesOn || complaint ? higher(tier, 'standard') : tier] : 'low',
    };
  return {
    ...choice({
      tier,
      cause: 'judged',
      ...(tier === judged.tier && judged.near ? { near: true as const } : {}),
      signals: tier === judged.tier ? judged.signals : [goesOn ? '接着上一件事' : '说上次没做好'],
    }),
    close: !kept && judged.close,
  };
}

/**
 * Whether the last turn's model was probably the reason it went wrong. A slip on easy work ("no, blue") is not; a
 * second complaint in a row always counts. Bayes: a model that is too weak fails about six times in ten, one that is
 * strong enough about once. Both are estimates, see docs/LAYA-ROUTING.md.
 */
function tooWeak(last: LastTurn): boolean {
  const before = judgeDifficulty({ text: last.user ?? '', follow: last.follow });
  if (last.now === 'repeats' || last.tier === 'strong' || before.again >= 0.5) return true;
  const needed = last.tier === 'light' ? before.notLight : before.strong;
  return (needed * 0.6) / (needed * 0.6 + (1 - needed) * 0.1) >= 0.4;
}
