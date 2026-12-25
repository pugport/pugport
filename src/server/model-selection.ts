import { parseCursorModel } from '../shared/model-family.ts';
import { tierNames } from '../shared/route-why.ts';
import type { ModelInfo, Provider, RouteTier, Settings } from '../shared/types.ts';

export const strongCostFamilies = ['codex', 'claude', 'cursor'] as const;
type Goal = NonNullable<Settings['routeGoal']>;
/** sturdy: light work the smallest model may not finish, because it must change files or was nearly General. */
export type ModelDemand = { tier: RouteTier; effort: string; goal: Goal; sturdy?: boolean };
type Profile = { tier: RouteTier; family?: string; version: number[]; implicit: boolean };

const levels = ['off', 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

/** Local scheduling policy, not benchmark scores or an estimate of token prices. */
export function modelDemand(goal: Goal, complex: boolean, preferLight: boolean): ModelDemand {
  return {
    goal,
    tier: goal === 'quality' || (complex && goal !== 'save') ? 'strong' : preferLight ? 'light' : 'standard',
    effort:
      goal === 'quality'
        ? complex
          ? 'xhigh'
          : 'high'
        : goal === 'save'
          ? complex
            ? 'medium'
            : 'low'
          : complex
            ? 'high'
            : preferLight
              ? 'low'
              : 'medium',
  };
}

/** The most effort automatic selection asks for in this mode; more is the user's or a caller's own choice. */
export const topAutomaticEffort = (goal: Goal) => (goal === 'quality' ? 'xhigh' : 'high');

/** Use only models actually supplied by discovery. Unknown families stay conservative, not "best". */
function profile(model: ModelInfo, provider: Provider): Profile {
  // Cursor's -fast is a serving-speed option of the same model, not a smaller model.
  const id = (provider === 'cursor' ? parseCursorModel(model.id).family : model.id.toLowerCase())
    .split('/')
    .at(-1)!
    .replace(/\[[^[\]]*\]/g, '');
  const label = model.label.toLowerCase().replace(/\[[^[\]]*\]/g, '');
  const identify = (text: string) => {
    const word = (pattern: string) => new RegExp(`(?:^|[^a-z0-9])(${pattern})(?=$|[^a-z0-9])`, 'i').exec(text)?.[1];
    // Gemini 4 names its models after elements; only the ones Google lists as flagship reasoning count as strong (#53).
    const gemini = /gemini/i.test(id);
    const strong = word('astra|opus|fable|heavy') || (gemini ? word('pro|argon|carbon|neon') : undefined);
    // Google's general-purpose ones reach Terra at low effort, but not Sol or Sonnet at medium. Beside those, in a
    // subscription, they are the light choice; on an API key they stay the middle one, for their price.
    const light =
      word('luna|haiku|mini|nano|flash|lite|small') ||
      (provider !== 'cursor' && /grok/i.test(id) && word('fast')) ||
      (gemini && provider !== 'pi' && word('hydrogen|helium'));
    const standard = word('sol|terra|sonnet|composer') || (/grok/i.test(text) ? 'grok' : undefined);
    return { family: strong || light || standard, strong, light };
  };
  const fromId = identify(id);
  // IDs win over descriptive labels. opusplan is a mixed workflow, not a fixed Opus model.
  const { family, strong, light } = id === 'opusplan' ? {} : fromId.family ? fromId : identify(label);

  // Compare generations only within a recognized family. Do not compare Opus's 5 with Astra's 6.
  const version = (
    (id.match(/\d+(?:[.-]\d+)*/) ?? label.match(/\d+(?:[.-]\d+)*/))?.[0].split(/[.-]/).map(Number) ?? []
  ).filter((n) => n < 1000);
  const tier: RouteTier = model.lightweight ? 'light' : strong ? 'strong' : light ? 'light' : 'standard';
  if (provider === 'pi') {
    const parts: number[] = [];
    const generation = id.match(/\d+(?:[.-]\d+)*/);
    if (generation) {
      let offset = generation.index!;
      for (const part of generation[0].split(/[.-]/)) {
        const following = id[offset + part.length];
        if (/[a-z]/i.test(following ?? '') || part.length >= 4) break;
        parts.push(Number(part));
        offset += part.length + 1;
      }
    }
    return {
      tier,
      family: id.split(/\d/)[0].replace(/[-_.:]v?$/, '') || id,
      version: parts,
      implicit: /^(auto|default|best|opusplan)$/i.test(id),
    };
  }
  return { tier, family, version, implicit: /^(auto|default|best|opusplan)$/i.test(id) };
}

export const modelTier = (model: ModelInfo, provider: Provider): RouteTier => profile(model, provider).tier;
/** Fable may use separate usage credits: automatic selection prefers it only in quality-first mode. */
export const leftToUser = (model: ModelInfo, provider: Provider, goal: Goal): boolean =>
  goal !== 'quality' && profile(model, provider).family === 'fable';

/**
 * Sturdy light work goes to the next model up at low effort. In independent tests that is far stronger than the smallest
 * one, for a few cents more, and beats letting the smallest one think longer (docs/LAYA-ROUTING.md).
 */
const sturdyFamily = (provider: Provider, { tier, sturdy, goal }: ModelDemand) =>
  tier === 'light' && sturdy && goal !== 'save' ? { codex: 'terra', claude: 'sonnet' }[provider as string] : undefined;
export const isEffortLevel = (value: string): boolean => levels.includes(value);

function effortDistance(actual: string | undefined, desired: string): number {
  if (!actual || !levels.includes(actual)) return levels.length;
  return Math.abs(levels.indexOf(actual) - levels.indexOf(desired));
}

/** Never invent an effort, and never use off merely because the requested automatic level is absent. */
export function automaticEffort(model: ModelInfo, desired: string): string | undefined {
  const active = model.efforts.filter((effort) => effort !== 'off' && effort !== 'none');
  const recognized = active.filter((effort) => levels.includes(effort));
  if (recognized.length)
    return [...recognized].sort(
      (a, b) => effortDistance(a, desired) - effortDistance(b, desired) || levels.indexOf(a) - levels.indexOf(b),
    )[0];
  return (
    (model.defaultEffort && active.includes(model.defaultEffort) ? model.defaultEffort : active[0]) || model.efforts[0]
  );
}

/** Capability/quota/explicit-selection filters are owned by the router and run before this ranking. */
export function selectAutomaticModel(
  models: ModelInfo[],
  provider: Provider,
  demand: ModelDemand,
): ModelInfo | undefined {
  models = models.filter((model) => !model.discovered);
  const order: Record<RouteTier, RouteTier[]> = {
    light: ['light', 'standard', 'strong'],
    standard: ['standard', 'strong', 'light'],
    strong: ['strong', 'standard', 'light'],
  };
  const nonLight = models.filter((model) => modelTier(model, provider) !== 'light');
  const eligible = demand.tier !== 'light' && nonLight.length ? nonLight : models;
  const families = new Map<string, number>();
  const defaults = new Set(
    models.filter((model) => model.catalogDefault).map((model) => profile(model, provider).family),
  );
  const ranked = eligible.map((model, index) => {
    const info = profile(model, provider);
    const group = ['sol', 'terra'].includes(info.family ?? '')
      ? 'codex-standard'
      : ['opus', 'fable'].includes(info.family ?? '')
        ? 'claude-strong'
        : (info.family ?? `unknown-${index}`);
    if (!families.has(group)) families.set(group, index);
    return { model, index, profile: info, groupIndex: families.get(group)! };
  });
  ranked.sort((a, b) => {
    const implicit = Number(a.profile.implicit) - Number(b.profile.implicit);
    if (implicit) return implicit;
    const own = Number(leftToUser(a.model, provider, demand.goal)) - Number(leftToUser(b.model, provider, demand.goal));
    if (own) return own;
    const sturdy = sturdyFamily(provider, demand);
    if (sturdy) {
      const first = Number(b.profile.family === sturdy) - Number(a.profile.family === sturdy);
      if (first) return first;
    }
    const tier = order[demand.tier].indexOf(a.profile.tier) - order[demand.tier].indexOf(b.profile.tier);
    if (tier) return tier;
    if (provider === 'pi') {
      const preferred = Number(defaults.has(b.profile.family)) - Number(defaults.has(a.profile.family));
      if (preferred) return preferred;
    }
    // Group order makes this a total ordering: an unknown model between two Sol versions cannot
    // prevent the newer Sol from winning, while unrelated families keep the CLI's relative priority.
    if (a.groupIndex !== b.groupIndex) return a.groupIndex - b.groupIndex;
    if (a.profile.family !== b.profile.family) {
      const familyOrder = ['fable', 'opus', 'sol', 'terra'];
      return familyOrder.indexOf(a.profile.family ?? '') - familyOrder.indexOf(b.profile.family ?? '');
    }
    if (a.profile.family && a.profile.family === b.profile.family) {
      for (let i = 0; i < Math.max(a.profile.version.length, b.profile.version.length); i++) {
        const newer = (b.profile.version[i] ?? 0) - (a.profile.version[i] ?? 0);
        if (newer) return newer;
      }
      // agy lists one model per effort.
      if (provider === 'antigravity') {
        const nearer =
          effortDistance(a.model.efforts[0], demand.effort) - effortDistance(b.model.efforts[0], demand.effort);
        if (nearer) return nearer;
      }
      if (provider === 'cursor') {
        const av = parseCursorModel(a.model.id);
        const bv = parseCursorModel(b.model.id);
        const variant =
          effortDistance(av.effort, demand.effort) - effortDistance(bv.effort, demand.effort) ||
          Number(av.fast) - Number(bv.fast);
        if (variant) return variant;
      }
    }
    if (provider === 'pi') return a.model.id.length - b.model.id.length || a.index - b.index;
    // Preserve the CLI's order between otherwise equivalent or unclassified families.
    return a.index - b.index;
  });
  return ranked[0]?.model;
}

export function modelSelectionReasons(
  model: ModelInfo,
  provider: Provider,
  demand: ModelDemand,
  pinned: boolean,
  effort?: string,
  pinnedEffort = false,
  /** A calling executor suggested this effort for its sub-task: a target, not the user's pin. */
  callerEffort = false,
  /** The chat's last model (and effort), kept for its cache instead of the automatic pick. */
  kept = false,
): string[] {
  const selected = profile(model, provider);
  const sturdy = !pinned && !kept && !!selected.family && selected.family === sturdyFamily(provider, demand);
  return [
    pinned
      ? `用户指定模型：${model.id}`
      : `自动模型选择：目标${tierNames[demand.tier]}档，选择 ${model.id}（${tierNames[selected.tier]}档）`,
    ...(kept ? [`上下文还在 ${model.id} 的缓存里，继续用它；换模型要全部重读`] : []),
    ...(sturdy ? [`最小的模型可能做不完，用 ${model.id} 的低强度更稳`] : []),
    ...(!pinned && !kept && !sturdy && selected.tier !== demand.tier
      ? ['目标档位在当前策略与可用目录中不可用，已从通过能力与额度筛选的模型中回退选择']
      : []),
    ...(!pinned && !selected.family ? ['未识别的模型家族按常规档保守处理，不推断其性能或费用'] : []),
    ...(!pinned && provider === 'pi'
      ? [`模型组：${selected.family || model.id}；版本：${selected.version.join('.') || '未标注'}`]
      : []),
    ...(effort
      ? [
          pinnedEffort
            ? `用户指定思考强度：${effort}`
            : callerEffort && !kept
              ? effort !== demand.effort
                ? `调用方建议思考强度：${effort}（目标 ${demand.effort}，使用模型支持的最近级别）`
                : `调用方建议思考强度：${effort}`
              : effort !== demand.effort && !kept
                ? `自动思考强度：${effort}（目标 ${demand.effort}，使用模型支持的最近级别）`
                : `自动思考强度：${effort}`,
        ]
      : []),
    ...(!effort && provider === 'cursor' && parseCursorModel(model.id).effort
      ? [`思考强度由所选 Cursor 模型变体提供：${parseCursorModel(model.id).effort}`]
      : []),
  ];
}
