import { setImmediate as nextTurn } from 'node:timers/promises';
import type { RouteTier, Settings } from '../shared/types.ts';
import { readMessage, type Reading } from './difficulty-model.ts';
import {
  carriesOn,
  facts,
  handlingByRules,
  isPraise,
  listItems,
  manyFiles,
  quickRequest,
  signs,
  type Facts,
} from './task-rules.ts';

/**
 * How hard a message is, judged on this computer in a few hundredths of a second: a small language model reads the
 * message and the turn before it, next to the signs of task-rules.ts. docs/LAYA-ROUTING.md says what it learned from
 * and how often it is right.
 */
export type TurnBefore = {
  /** The user's message before this one. */
  user?: string;
  /** The end of the answer in between. */
  end?: string;
  /** Tool steps of that answer, and how many of them failed. */
  steps?: number;
  failed?: number;
};
export type TaskInput = { text: string; follow?: boolean; before?: TurnBefore; files?: boolean };

export type Difficulty = {
  tier: RouteTier;
  /** Chance that the small model is not enough, and chance that only the strongest one is. */
  notLight: number;
  strong: number;
  /** Chance that the message says the last answer did not do it. */
  again: number;
  /** The signs that spoke for this tier, strongest first, or else what the message is about; shown as they are. */
  signals: string[];
  /** The next tier was nearly as likely: the only case in which a model the user chose for that is asked. */
  close: boolean;
  /** The tier above was not far off, so this one gets its better half: see `near` in types.ts. */
  near: boolean;
  /** What it is about, if one category is likely: what a rule such as "writing goes to Claude" asks for. */
  category?: 'code' | 'writing' | 'research';
};

const saysWrong =
  /还是(?:不|没|报|有|一样|错|老)|仍然|依然|依旧|又(?:报错|坏|不行|出现)|没(?:有)?(?:变化|效果|反应|生效|解决|修好|改|用)|不对(?!比)|不行|不是(?:这|我|让)|错了|有(?:问题|错误|bug)|报错|失败|\b(?:still|again|didn['’]?t|did not|doesn['’]?t|does not|isn['’]?t|not working|wrong|incorrect|broken|error|fail(?:s|ed|ing)?|no change|not what)\b|\b(?:toujours|encore|erreur|faux|marche pas|fonctionne pas|n['’]est pas|pas ce que|incorrect)\b|(?:опять|снова|все еще|всё ещё|не работает|ошибка|неправильно)|\b(?:todav[ií]a|sigue|error|no funciona|incorrecto|ainda|errado|n[aã]o funciona|immer noch|falsch|geht nicht|fehler)\b/iu;
const greeting =
  /^(?:(?:hi|hello|hey|bonjour|salut|hola|thanks?|thank you|merci)\b|你好|您好|嗨|谢谢|(?:olá|привет)(?!\p{L}))/iu;
/** "Hi!" in front says nothing about the work after it. */
const hello =
  /^(?:(?:hi|hello|hey|bonjour|salut|hola)(?: (?:there|everyone|all))?\s*[,，.。!！\n]|(?:你好|您好|嗨|哈[喽嘍])[呀啊]?[\s,，。.!！~～])[\s,，。.!！~～]*/iu;
const errorOutput =
  /\b(?:traceback|exception|exit code|stack trace)\b|\bnpm err|(?:error|warn(?:ing)?)(?:\[\w+\]| [a-z]+\d+)?:|^[ \t]*at \S+ ?\(/im;
const maths =
  /\\(?:frac|int|sum|sqrt|mathbb|begin)|∫|∑|√|≤|≥|\b(?:prov(?:e|es|ing)|proofs?|theorem)\b|证明|定理|积分|求导/iu;
const asksBack = /[?？]\s*$/;

type Known = { input: TaskInput; own: Facts; before?: Facts; lines: number };
/** Signs that need more than the message's own words; those with a label may be shown as a reason. */
const more: Array<{ id: string; label?: string; value: (known: Known) => number | boolean }> = [
  { id: 'quick', value: ({ own }) => !!quickRequest(own.text) },
  { id: 'many-files', label: '涉及 5 个以上文件', value: ({ own }) => manyFiles(own) },
  { id: 'steps', value: ({ own }) => Math.min(own.steps, 6) / 3 },
  { id: 'paths', value: ({ own }) => Math.min(own.paths, 6) / 3 },
  { id: 'folder-count', value: ({ own }) => Math.min(own.folders, 4) / 2 },
  { id: 'list', label: '一次列出多件事', value: ({ input }) => Math.min(listItems(input.text), 10) / 5 },
  { id: 'code', label: '贴了代码', value: ({ input }) => /```/.test(input.text) },
  { id: 'question', label: '一个问题', value: ({ input }) => asksBack.test(input.text.trim()) },
  { id: 'link', label: '带网页链接', value: ({ input }) => /https?:/.test(input.text) },
  { id: 'length', value: ({ own }) => Math.log1p(own.size) / 3 },
  { id: 'length-2', value: ({ own }) => Math.log1p(own.size) ** 2 / 20 },
  { id: 'tiny', label: '只有几个字', value: ({ own }) => own.size < 6 },
  { id: 'short', value: ({ own }) => own.size < 18 },
  { id: 'long', label: '描述很长', value: ({ own }) => own.size >= 55 },
  { id: 'huge', label: '描述很长', value: ({ own }) => own.size >= 150 },
  { id: 'lines', value: ({ lines }) => Math.log1p(lines) / 3 },
  { id: 'follow', value: ({ input }) => !!input.follow },
  { id: 'follow-short', value: ({ input, own }) => !!input.follow && own.size < 18 },
  { id: 'carries-on', label: '接着上一件事', value: ({ input }) => carriesOn.test(input.text.trim()) },
  { id: 'says-wrong', label: '说上次没做好', value: ({ input }) => !!input.follow && saysWrong.test(input.text) },
  { id: 'task', label: '要动手做，不只是回答', value: ({ input }) => handlingByRules(input.text) === 'task' },
  { id: 'files', label: '带附件', value: ({ input }) => !!input.files },
  { id: 'before', value: ({ input }) => !!input.before?.user },
  { id: 'before-steps', value: ({ input }) => Math.log1p(input.before?.steps ?? 0) / 3 },
  { id: 'before-failed', label: '上一轮有步骤失败', value: ({ input }) => Math.log1p(input.before?.failed ?? 0) / 2 },
  {
    id: 'before-failed-share',
    value: ({ input }) => (input.before?.steps ? (input.before.failed ?? 0) / input.before.steps : 0),
  },
  { id: 'before-length', value: ({ before }) => Math.log1p(before?.size ?? 0) / 4 },
  {
    id: 'before-points',
    label: '上一件事就不小',
    value: ({ before }) =>
      before
        ? Math.max(
            -3,
            Math.min(
              10,
              signs.reduce((sum, sign) => sum + (sign.test(before) ? sign.points : 0), 0),
            ),
          ) / 5
        : 0,
  },
  {
    id: 'before-code',
    value: ({ input }) => /```|\.(?:tsx?|py|js|css|html|go|rs|java)\b/.test(input.before?.user ?? ''),
  },
  { id: 'before-asked', value: ({ input }) => asksBack.test((input.before?.end ?? '').trim()) },
  {
    id: 'capitals',
    value: ({ input }) => {
      const letters = input.text.replace(/[^\p{L}]/gu, '');
      return letters.length > 12 && letters === letters.toUpperCase() && letters !== letters.toLowerCase();
    },
  },
  { id: 'exclamation', value: ({ input }) => Math.min(3, (input.text.match(/[!！]/g) ?? []).length) / 3 },
  { id: 'chinese', value: ({ input }) => /\p{Script=Han}/u.test(input.text) },
  { id: 'greeting', label: '打招呼或道谢', value: ({ input }) => greeting.test(input.text.trim()) },
  { id: 'error-output', label: '贴了报错', value: ({ input }) => errorOutput.test(input.text) },
  { id: 'maths', label: '数学推导', value: ({ input }) => maths.test(input.text) },
];
export const signalNames = [...signs.map((sign) => sign.id), ...more.map((sign) => sign.id)];
const labels = [...signs.map((sign) => sign.label), ...more.map((sign) => sign.label)];

export function signalValues(input: TaskInput): number[] {
  const own = facts(input.text);
  const known: Known = {
    input,
    own,
    before: input.before?.user ? facts(input.before.user) : undefined,
    lines: input.text.split('\n').length,
  };
  return [...signs.map((sign) => Number(sign.test(own))), ...more.map((sign) => Number(sign.value(known)))];
}

const chance = (score: number) => 1 / (1 + Math.exp(-score));

/** What the message is about, in the words the interface shows, and the category a routing rule may ask for. */
const kinds: Record<string, { label: string; category?: Difficulty['category'] }> = {
  chat: { label: '看起来是闲聊' },
  explain: { label: '看起来是提问或解释' },
  write: { label: '看起来是写作', category: 'writing' },
  code: { label: '看起来是写代码', category: 'code' },
  debug: { label: '看起来是排查问题', category: 'code' },
  ops: { label: '看起来是跑命令或部署', category: 'code' },
  research: { label: '看起来是查资料', category: 'research' },
  data: { label: '看起来是处理数据', category: 'code' },
  design: { label: '看起来是界面或设计', category: 'code' },
  media: { label: '看起来是图片或音视频' },
};
function about({ scores, answers }: Reading): Pick<Difficulty, 'category'> & { label?: string } {
  const likely = scores.slice(3).map(Math.exp);
  const total = likely.reduce((sum, kind) => sum + kind, 0);
  const share = { code: 0, writing: 0, research: 0 };
  let label: string | undefined;
  likely.forEach((kind, index) => {
    const known = kinds[answers[index + 3]!];
    if (known?.category) share[known.category] += kind / total;
    if (kind / total >= 0.7) label = known?.label;
  });
  return { label, category: (['code', 'writing', 'research'] as const).find((category) => share[category] >= 0.6) };
}

/**
 * From the first chance on, a try on the small model is likelier to cost a second round than to save anything; from
 * the second on, the strongest model pays for itself. docs/LAYA-ROUTING.md says what they rest on.
 */
const cuts: Record<NonNullable<Settings['routeGoal']>, [notLight: number, strong: number]> = {
  save: [0.5, 0.6],
  balanced: [0.4, 0.5],
  quality: [0.25, 0.3],
};

/** The same message is read while it is typed, when it is sent and when the next one asks about it. */
const recent = new Map<string, Reading>();
function read(message: TaskInput): Reading {
  const input = { ...message, text: message.text.trimStart().replace(hello, '') || message.text };
  const signals = signalValues(input);
  const before = input.follow ? { user: input.before?.user, end: input.before?.end } : undefined;
  const key = JSON.stringify([input.text, before, signals]);
  const reading = recent.get(key) ?? readMessage(input.text, before, signals);
  recent.set(key, reading);
  if (recent.size > 20) recent.delete(recent.keys().next().value!);
  return reading;
}

let line: Promise<void> = Promise.resolve();
/**
 * Resolves when it is this message's turn to be judged. A page of text takes some 70 ms; when five messages start at
 * once, streams and requests get in between two of them.
 */
export const judgingTurn = () => (line = line.then(() => nextTurn()));

let reported = false;
export function judgeDifficulty(input: TaskInput, goal: Settings['routeGoal'] = 'balanced'): Difficulty {
  const quick =
    quickRequest(input.text) ??
    (input.follow && isPraise(input.text) && !/[?？]/.test(input.before?.end ?? '') ? '只是道谢或称赞' : undefined);
  if (quick) return { tier: 'light', notLight: 0, strong: 0, again: 0, signals: [quick], close: false, near: false };
  let reading: Reading;
  try {
    reading = read(input);
  } catch (error) {
    // Its file is gone or damaged, or the processor can't run it. The message must be answered all the same.
    if (!reported) console.error('[difficulty] The built-in judgment is not available', error);
    reported = true;
    return { tier: 'standard', notLight: 0.5, strong: 0, again: 0, signals: [], close: true, near: false };
  }
  const [notLight, strongest, again] = reading.scores.map(chance) as [number, number, number];
  const strong = Math.min(notLight, strongest);
  const [needsMore, needsMost] = cuts[goal];
  const tier: RouteTier = strong >= needsMost ? 'strong' : notLight >= needsMore ? 'standard' : 'light';
  const { label, category } = about(reading);
  const signals = reading
    .pulls(tier === 'strong' ? 1 : 0)
    .map((pull, index) => ({ label: labels[index], pull: tier === 'light' ? -pull : pull }))
    .filter((item) => item.label && item.pull > 0.1)
    .sort((a, b) => b.pull - a.pull)
    .map((item) => item.label!);
  return {
    tier,
    notLight,
    strong,
    again: input.follow ? again : 0,
    signals: signals.length || !label ? [...new Set(signals)].slice(0, 3) : [label],
    close: Math.abs(notLight - needsMore) < 0.1 || Math.abs(strong - needsMost) < 0.08,
    near:
      goal !== 'save' &&
      (tier === 'light' ? notLight >= needsMore - 0.15 : tier === 'standard' && strong >= needsMost - 0.2),
    category,
  };
}
