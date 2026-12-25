import { readModelAge } from '../shared/model-groups.ts';
import { isApiHarness } from '../shared/provider-registry.ts';
import type { RouteTier, RuntimeSnapshot } from '../shared/types.ts';

/** What a message orders about the model: a tier, one step from the last one, or a model by its name. */
export type SaidModel = { tier: RouteTier } | { step: 1 | -1 } | { tier: RouteTier; model: string };

const more = '(?:强|強|聪明|聰明|厉害|厲害|高级|高級)';
const bit = '(?:一?[点點]儿?|一?些)';
const noun = '\\s*(?:大?模型|(?:ai |language )?model)';
const what = `(?:${[
  `(?<up>(?:(?:更|再)(?:${more}|好)${bit}?的?|${more}${bit}的?|(?:an? )?(?:(?:much|even) )?(?:stronger|smarter|better|bigger|more (?:powerful|capable|intelligent)))${noun}|(?:un )?modèle plus (?:puissant|fort|intelligent|performant))`,
  `(?<top>(?:最(?:${more}|好)的?|(?:the |your )?(?:strongest|smartest|best|most (?:powerful|capable|intelligent))(?: available| possible)?)${noun}|le (?:meilleur modèle|modèle le plus (?:puissant|fort|intelligent|performant)))`,
  `(?<down>(?:(?:更|再)便宜${bit}?的?|便宜${bit}?的?|(?:an? )?cheaper)${noun}|(?:un )?modèle moins cher)`,
  `(?<least>(?:最便宜的?|(?:the )?cheapest)${noun}|le modèle le moins cher)`,
  '(?<tier>轻量|輕量|常规|常規|高能力)[档檔]位?',
  '(?:(?:claude|codex|openai)[\\s的]*)?(?:gpt[\\s-]?(?<before>\\d+(?:\\.\\d+)?)[\\s-]*)?(?<family>opus|sonnet|haiku|fable|astra|sol|terra|luna)(?:[\\s-]?(?<after>\\d+(?:[.-]\\d+)?))?(?:\\s*模型| model)?',
].join('|')})`;
/**
 * An order fills its clause: the verb, the model, then the work or nothing. "Why use a stronger model?", "use a better
 * model for the churn prediction" and "the code I wrote with Opus" are talk.
 */
const orders = [
  `^(?:请|請|麻烦|麻煩|帮我|幫我|那|就|还是|還是|这次|這次|这个|這個|这回|直接|再|先|你|能不能|可不可以|可以|能|\\s)*(?:改用|换用|換用|使用|切换?到|切換到|[用换換让讓]|交[给給]|[问問](?:一?下)?)(?:一?[个個]|成|到|回)?\\s*${what}\\s*(?:(?:来|來|去|再|重新?|\\s)*(?:做|试|試|答|回答|写|寫|看|改|跑|想|查|分析|处理|處理|检查|檢查|审|審|继续|繼續)?(?:一?[下次遍]|看看?|试试?)?(?:吧|啊|呗|吗|嗎|就行|就好|即可)*|(?<work>(?:来|來|去|再|重新?|\\s)*(?:(?:帮|幫|给|給|替)我|(?:修|改|实现|實現|开发|開發|优化|優化|设计|設計|生成|调试|調試|测试|測試|搭|建|画|畫|做|写|寫|回答|处理|處理|完成|继续|繼續|看|查|搜|想|分析|翻译|翻譯|总结|總結|审|審|检查|檢查|重构|重構|规划|規劃|解释|解釋|把)(?!(?:出来|出來|好|过|過)?的)).*))$`,
  `^(?:(?:please|now|ok(?:ay)?|then|just|and|but|so|this time|for this(?: one)?|let['’]s|(?:can|could) (?:you|u|we))[\\s,]+)*(?:use|ask|try(?: it| this| that)?(?: again)?(?: with)?|switch to|go with|(?:retry|redo|do|run|answer)(?: it| this| that)?(?: again)?(?: with| using)?) ${what}(?: again| for (?:this|that|it)(?: one| task| time)?| this time| instead| please| now| you have)*(?<work> (?:to|and) (?:re)?(?:fix|review|check|finish|continue|answer|write|try|do|plan|design|debug|implement|build|factor|analy[sz]e|explain|summari[sz]e|translate|verify)\\b.*)?$`,
  `^(?:(?:s['’]il (?:te|vous) pla[iî]t|maintenant|alors|cette fois)[\\s,]+)*(?:utilise[rz]?|prends|prenez|demande[rz]? à|passe[rz]? (?:à|au)|(?:ré)?essa(?:ie|ye)[rz]?(?: avec)?|refai(?:s|tes)(?:-le)?(?: avec)?) ${what}(?: cette fois| pour (?:ça|cela|ceci)| maintenant| à la place| stp| svp)*(?<work> (?:pour|de) (?:corriger|relire|vérifier|écrire|rédiger|analyser|traduire|refaire|expliquer|implémenter|finir|continuer|réécrire|résumer)\\b.*)?$`,
].map((source) => new RegExp(source, 'iu'));
const askingPrice =
  /多少[钱錢]|[贵貴]不[贵貴]|[贵貴][吗嗎]|要多久|好不好|行不行|怎么样|怎麼樣|合适|合適|值得|\b(?:how much|cost|worth)\b|combien/iu;

const tiers: Record<string, RouteTier> = {
  轻量: 'light',
  輕量: 'light',
  常规: 'standard',
  常規: 'standard',
  高能力: 'strong',
  haiku: 'light',
  luna: 'light',
  sonnet: 'standard',
  sol: 'standard',
  terra: 'standard',
  opus: 'strong',
  fable: 'strong',
  astra: 'strong',
};

export function saidModel(text: string): SaidModel | undefined {
  // Someone else's words are no order, nor is a line in the middle of a long paste.
  const clauses = text
    .replace(/```[\s\S]*?(?:```|$)|^\s*>.*$|"[^"\n]*"|“[^”]*”|「[^」]*」|«[^»]*»|`[^`\n]*`/gmu, ' … ')
    .split(/[\n。！!？?；;，,：:]|\.(?=\s|$)/u)
    .map((clause) => clause.trim().replace(/\s+/gu, ' '))
    .filter(Boolean);
  for (const clause of new Set([...clauses.slice(0, 2), ...clauses.slice(-2)])) {
    if (clause.length > 80) continue;
    const said = orders.map((order) => order.exec(clause)?.groups).find(Boolean);
    // "Write a story with Luna in it" needs no model; the other names are hardly anything else.
    if (!said || (said.work && (askingPrice.test(said.work) || /^(?:sol|terra|luna)$/iu.test(said.family ?? ''))))
      continue;
    if (said.up) return { step: 1 };
    if (said.down) return { step: -1 };
    if (said.top) return { tier: 'strong' };
    if (said.least) return { tier: 'light' };
    if (said.tier) return { tier: tiers[said.tier]! };
    const family = said.family!.toLowerCase();
    const version = (said.after ?? said.before)?.replace('-', '.');
    return { tier: tiers[family]!, model: version ? `${family} ${version}` : family };
  }
}

/** Whether "opus" or "opus 5.6" means this model. */
export function meansModel(words: string, id: string): boolean {
  const [family, version] = words.split(' ') as [string, string?];
  const [major, minor] = version?.split('.').map(Number) ?? [];
  const age = readModelAge(id);
  return (
    new RegExp(`(?<![a-z])${family}(?![a-z])`, 'i').test(id) &&
    (major === undefined || (age.major === major && (minor === undefined || age.minor === minor)))
  );
}

/** The newest model that these words mean here, on the vendor's own card first. Naming one must not start paying per use. */
export function namedModel(words: string, snapshots: RuntimeSnapshot[]): string | undefined {
  return snapshots
    .filter(({ provider }) => !isApiHarness(provider))
    .flatMap(({ provider, models }) =>
      models
        .filter(({ id, quotaPool }) => quotaPool !== 'paid' && meansModel(words, id))
        .map(({ id }) => ({ id, resold: provider === 'cursor', major: 0, minor: 0, ...readModelAge(id) })),
    )
    .sort((a, b) => Number(a.resold) - Number(b.resold) || b.major - a.major || b.minor - a.minor)[0]?.id;
}
