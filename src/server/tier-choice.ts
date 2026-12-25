import type { RouteTier, RouteWhy, Settings } from '../shared/types.ts';
import { judgeDifficulty, type Difficulty, type TaskInput, type TurnBefore } from './difficulty.ts';
import { saidModel } from './said-model.ts';
import { carriesOn, facts, worksOnFiles } from './task-rules.ts';
import { steppedTier, tierOrder as order } from '../shared/route-why.ts';

/** The turn before a message in the same chat, as far as it says how hard the work is. */
export type LastTurn = TurnBefore & {
  /** It was not the chat's first message. */
  follow?: boolean;
  /** The tier it ran on, or was to run on if it never started; absent when the user picked the model. */
  tier?: RouteTier;
  /** It got the better half of that tier. */
  near?: true;
  /** The highest tier its model answers for that account: a stronger one has to be above this. */
  reaches?: RouteTier;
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
/** These ask for something new each time; "make the header more compact" and "the next button does nothing" do not. */
const wantsMore =
  /^.{0,4}(?:再|下一|[换換])|再[^，。]{0,3}[一二两兩三几幾\d](?![次遍下回点點])|^(?:(?:(?:can|could|would) you|please|now|ok(?:ay)?|and|then|just|i want|give|show|tell|write|make|create|generate|draw|suggest|add|do|try|me|us|peux-tu|pouvez-vous|(?:donne[rz]?|raconte[rz]?|montre[rz]?|[ée]cri(?:s|re|vez)|fai(?:s|re|tes)|trouve[rz]?|propose[rz]?)(?:-moi)?)[\s,]+){0,6}(?:(?:the )?next(?! button| page)|another|(?:one |two |three |five |ten |some |a few |\d+ )?more|again|encore|suivante?s?|(?:une? |d['’])?autres?)\b/iu;
/** The same request once more says the last answer did not do it; "next", "yes" or "another joke" do not. */
export const sentAgain = (text: string, before: string) =>
  plain(text) === plain(before) && facts(text).size >= 6 && !wantsMore.test(text);

export type TierOptions = {
  goal?: Settings['routeGoal'];
  last?: LastTurn;
  /** The tier the user chose for this message. */
  asked?: RouteTier;
  /** They chose it for the whole chat: what the message itself says about the model goes first. */
  askedForChat?: boolean;
  /** The user wants the same message answered by something stronger than this. */
  strongerThan?: RouteTier;
  /** The user's own words, when the text to judge holds more than those: only they can order a model. */
  words?: string;
  /** The message may change the files of a project. */
  writes?: boolean;
};
/** The tier for one message and why: the user's own choice first, then what the words order or what went wrong before, then the judgment. */
export function chooseTier(input: TaskInput, options: TierOptions = {}): TierChoice {
  const { goal, last, asked, askedForChat, strongerThan, words = input.text, writes } = options;
  // What an order about the model says is no part of the work.
  const said = strongerThan || (asked && !askedForChat) ? undefined : saidModel(words);
  const text = said?.rest ? input.text.replace(words, () => said.rest!) : input.text;
  const judged = judgeDifficulty({ ...input, text }, goal);
  // The smallest models often leave a change to files half done: that is nearly General at least.
  if (writes && goal !== 'save' && judged.tier === 'light') judged.near ||= worksOnFiles(text, judged.category);
  const choice = (why: RouteWhy): TierChoice =>
    goal === 'quality' && why.cause !== 'asked'
      ? { why: { ...why, tier: 'strong' }, effort: qualityEfforts[why.tier], judged, close: false }
      : {
          why,
          // Asking for the strongest tier never gets less thinking than "Quality" gives by itself.
          effort: goal === 'quality' && why.tier === 'strong' && judged.tier === 'strong' ? 'xhigh' : tierEffort(why),
          judged,
          close: false,
        };
  if (strongerThan) {
    const again = choice({ tier: steppedTier(strongerThan, 1), cause: 'again', from: strongerThan });
    // Only thinking longer is left: that is for the model that answered, which the message may name.
    const named = strongerThan === 'strong' ? saidModel(words) : undefined;
    return named && 'tier' in named ? { ...again, model: named.model } : again;
  }
  if (asked && !said) return choice({ tier: asked, cause: 'asked' });
  const goesOn = last?.now === 'resumes' || carriesOn.test(text.trim());
  const complaint = judged.again >= 0.5 || last?.now === 'repeats';
  if (said) {
    const before = last?.tier ?? 'light';
    // Alone or with "still wrong" an order goes back to the last request. With anything else it is about new work.
    const back = !said.rest || goesOn || complaint;
    const own = back ? higher(said.rest ? judged.tier : 'light', before) : judged.tier;
    if ('step' in said && last?.tier) {
      // Counted from the last answer, or from what the work needs by itself if that is further along.
      const from = higher(own, before);
      if (said.step > 0) {
        const past = higher(from, last.reaches ?? from);
        return choice({ tier: steppedTier(past, 1), cause: back ? 'again' : 'asked', from: past });
      }
      const down = steppedTier(before, -1);
      return choice({ tier: higher(own, down) === down ? own : down, cause: 'asked' });
    }
    const ordered = choice({ tier: 'tier' in said ? said.tier : said.step > 0 ? 'strong' : 'light', cause: 'asked' });
    if (!('tier' in said) || !said.model) return ordered;
    // A model called by its name still thinks only as long as the work needs.
    const near = own === judged.tier && judged.near ? { near: true as const } : {};
    const effort = goal === 'quality' ? qualityEfforts[own] : tierEffort({ tier: own, cause: 'judged', ...near });
    return { ...ordered, effort, model: said.model };
  }
  if (last?.tier && (last.fault === 'work' ? goesOn || complaint : complaint && !last.fault && tooWeak(last)))
    return choice({
      tier: higher(judged.tier, steppedTier(last.tier, 1)),
      cause: last.fault === 'work' ? 'struggled' : 'again',
      from: last.tier,
    });
  // "Go on" and "still wrong" say nothing about size: it is the work of the turn before, never a smaller model.
  const work = () => judgeDifficulty({ text: last?.user ?? '', follow: last?.follow }).tier;
  const kept = last && (goesOn || complaint) ? (last.tier ?? work()) : undefined;
  const tier = kept ? higher(judged.tier, kept) : judged.tier;
  const near = (tier === judged.tier && judged.near) || (tier === kept && last?.near);
  if (goal === 'quality') {
    // The last turn had the strongest model too, whatever its size: only its request says how long to think now.
    const size = kept ? higher(judged.tier, work()) : judged.tier;
    return {
      ...choice({ tier: 'strong', cause: 'judged', signals: ['路由目标是质量'] }),
      // A greeting is answered at once in every mode.
      effort: judged.notLight ? qualityEfforts[goesOn || complaint ? higher(size, 'standard') : size] : 'low',
    };
  }
  return {
    ...choice({
      tier,
      cause: 'judged',
      ...(near ? { near: true as const } : {}),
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
