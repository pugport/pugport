import { nativeFamily } from '../shared/model-family.ts';
import { readModelAge } from '../shared/model-groups.ts';
import { isApiHarness } from '../shared/provider-registry.ts';
import type { ModelInfo, Provider, RouteTier, RuntimeSnapshot } from '../shared/types.ts';

/** What a message orders about the model: a tier, one step from the last one, or a model by its name. */
export type SaidModel = ({ tier: RouteTier; model?: string } | { step: 1 | -1 }) & {
  /** The message without the order. Absent when it says nothing else: then the order is about the last request. */
  rest?: string;
};

const more = '(?:强|強|聪明|聰明|厉害|厲害|高级|高級)';
const bit = '(?:一?[点點]儿?|一?些)';
const noun = '\\s*(?:大?模型|(?:ai |language )?model)';
const what = `(?:${[
  `(?<up>(?:(?:更|再)(?:${more}|好)${bit}?的?|(?:${more}|好)${bit}的?|(?:an? |the )?(?:(?:much|even) )?(?:stronger|smarter|better|bigger|larger|more (?:powerful|capable|intelligent|advanced)))${noun}|(?:un )?(?:meilleur mod[èe]le|mod[èe]le plus (?:puissant|fort|intelligent|performant)))`,
  `(?<top>(?:最(?:${more}|好)的?|(?:the |your )?(?:strongest|smartest|best|most (?:powerful|capable|intelligent|advanced))(?: available| possible)?)${noun}(?: available| (?:that )?you have)?|le (?:meilleur modèle|modèle le plus (?:puissant|fort|intelligent|performant)))`,
  `(?<down>(?:(?:更|再)便宜${bit}?的?|便宜${bit}?的?|(?:an? |the )?cheaper)${noun}|(?:un )?modèle moins cher)`,
  `(?<least>(?:最便宜的?|(?:the )?cheapest)${noun}|le modèle le moins cher)`,
  '(?<tier>轻量|輕量|常规|常規|高能力)(?:[档檔]位?|模型)',
  // "Let the sonnet tell of lost love" is a poem.
  '(?:the (?=[\\w .-]{3,30} model\\b))?(?:(?:claude|codex|openai)[\\s的-]*)?(?:gpt[\\s-]?(?<before>\\d+(?:\\.\\d+)?)[\\s-]*)?(?<family>opus|sonnet|haiku|fable|astra|sol|terra|luna)(?:[\\s-]?(?<after>\\d(?:[.-]\\d+)?)(?!\\d))?(?:\\s*模型| model)?',
].join('|')})`;
/** The work that may follow who or what is to do it. Not "compress" or "encode": Opus is an audio format too. */
export const works = {
  zh: '(?:修|改|实现|實現|开发|開發|优化|優化|设计|設計|生成|调试|調試|测|測|搭|建|画|畫|做|写|寫|回答|处理|處理|完成|继续|繼續|看|查|搜|想|分析|翻译|翻譯|总结|總結|审|審|检查|檢查|重构|重構|规划|規劃|解释|解釋|把|加(?![速密载載权權])|添加|增加|删|刪|更新|升级|升級|迁移|遷移|整理|找|排查|定位|跑(?!分)|运行|運行|创建|創建|新建|补|補|弄|搞|部署|安装|安裝|配置|研究|读|讀|对比|對比|比较|比較|评估|評估|校对|校對|润色|潤色|设置|設置|替换|替換|合并|合併|拆|讲|講|解决|解決|列|起草|[试試猜]|[说說](?![的得法辞辭服谎謊])|聊(?!天)|谈谈|談談|介绍|介紹|描述|概括|归纳|歸納|讨论|討論|告诉|告訴|教(?!程)|推荐|推薦|计算|計算|算(?![不是法])|证明|證明|推导|推導|[编編](?![码碼])|[起取出][个個]|出[几幾一道题題]|[给給]出|提取|转换|轉換|制作|製作|统计|統計|准备|準備)',
  en: '(?:re)?(?:fix|review|check|finish|continue|answer|write|try|do|plan|design|debug|implement|build|factor|analy[sz]e|explain|summari[sz]e|translate|verify|add|update|create|make|change|remove|delete|name|move|find|improve|test|document|run|clean|simplify|compare|search|look|read|investigate|figure|help|optimi[sz]e|migrate|upgrade|generate|draft|polish|proofread|edit|code|solve|set|install|configure|deploy|list|sort|organi[sz]e|merge|split|place|handle|take|tell|give|show|teach|describe|outline|discuss|suggest|recommend|brainstorm|think|come|work|calculate|compute|prove|extract|convert|classify|prepare|research|evaluate|assess|phrase|shorten|expand|walk|talk|get|put)',
  fr: '(?:corriger|relire|vérifier|écrire|rédiger|analyser|traduire|refaire|expliquer|implémenter|finir|continuer|réécrire|résumer|ajouter|modifier|changer|supprimer|renommer|trouver|chercher|créer|faire|améliorer|optimiser|tester|documenter|mettre|migrer|générer|résoudre|concevoir|développer|construire|nettoyer|simplifier|comparer|préparer|examiner|lire|répondre|lancer|installer|configurer|terminer|revoir|dire|donner|raconter|décrire|proposer|suggérer|recommander|conseiller|calculer|imaginer|inventer|planifier|organiser|présenter|réfléchir|extraire|convertir|évaluer|classer)',
};
const englishLead =
  "(?:(?:please|now|ok(?:ay)?|then|just|and|but|so|this time|for this(?: one)?|let['’]s|(?:can|could|you should|i(?: want|['’]d like) you to) ?(?:you|u|we)?|i want)[\\s,]+)*";
/**
 * An order fills its clause: the verb, the model, then the work or nothing. "Why use a stronger model?", "use a better
 * model for the churn prediction" and "the code I wrote with Opus" are talk.
 */
const orders = [
  `^(?:请|請|麻烦|麻煩|帮我|幫我|那|就|还是|還是|这次|這次|这个|這個|这回|直接|再|先|你|[给給]我|我[想要]|这题|這題|这个问题|這個問題|把?模型|能不能|可不可以|可以|能|\\s)*(?:改用|换用|換用|使用|切[换換]?[到成]|改成用?|上|叫|[用换換让讓]|交[给給]|[问問](?:一?下)?)(?:一?[个個]|成|到|回)?\\s*${what}\\s*(?:(?:来|來|去|再|重新?|\\s)*(?:做|试|試|答|回答|写|寫|看|改|跑|想|查|分析|处理|處理|检查|檢查|审|審|继续|繼續)?(?:一?[下次遍]|看看?|试试?)?(?:吧|啊|呗|吗|嗎|就行|就好|即可)*|(?<work>(?:来|來|去|再|重新?|\\s)*(?:(?:帮|幫|给|給|替)我|${works.zh}(?!(?:出来|出來|完|好|坏|壞)?[的了过過])).*))$`,
  `^${englishLead}(?:use|ask|try(?: it| this| that)?(?: again)?(?: with| using)?|(?:switch|change)(?: the)?(?: models?)? to|go with|(?:retry|redo|do|(?:re)?run|answer)(?: it| this| that)?(?: again)?(?: with| using)?) ${what}(?: again| for (?:this|that|it)(?: one| task| time)?| this time| instead| please| pls| now| you have| on (?:this|that|it))*(?<work> (?:to|and) ${works.en}\\b.*)?$`,
  `^${englishLead}(?:let|have) ${what}(?<work> ${works.en}\\b.*)$`,
  `^${englishLead}ask ${what}(?<work> (?:what|how|why|whether|if|about|which|who|where)\\b.*)$`,
  `^(?:(?:s['’]il (?:te|vous) pla[iî]t|maintenant|alors|cette fois|peux-tu|tu peux|pouvez-vous)[\\s,]+)*(?:utilise[rz]?|prends|prenez|demande[rz]? à|passe[rz]? (?:à|au|sur)|recommence[rz]?(?: avec)?|fais-le(?: avec)?|(?:ré)?essa(?:ie|ye)[rz]?(?: avec)?|refai(?:s|tes)(?:-le| ça)?(?: avec)?) ${what}(?: cette fois| pour (?:ça|cela|ceci)| maintenant| à la place| stp| svp| s['’]il (?:te|vous) pla[iî]t| pour cette tâche| \\?)*(?<work> (?:pour |de |d['’])(?:me |nous |m['’])?${works.fr}(?!\\p{L}).*)?$`,
].map((source) => new RegExp(source, 'iu'));
/** "Use a better model to improve the accuracy", "用更好的模型对比效果": with no name, a model that the work is about. */
const trained =
  /^(?:(?:to|and) )?(?:create|make|improve|find|test|run|compare|generate|optimi[sz]e|search|deploy|sort|give|show|describe|suggest|recommend|calculate|compute|extract|convert|classify|evaluate|assess|get|set|put)\b|^(?:跑|运行|運行|评估|評估|对比|對比|比较|比較|部署|找|推荐|推薦|计算|計算|算|提取|转换|轉換|统计|統計|描述)|^(?:pour |de |d['’])(?:créer|faire|améliorer|trouver|tester|lancer|comparer|générer|optimiser|chercher|donner|proposer|suggérer|recommander|calculer|extraire|convertir|évaluer|classer)(?!\p{L})/iu;
/** "Use Haiku to read the files and Opus to write the report": a model for each step. */
const anotherStep =
  /\b(?:and|then)\s+(?:then\s+)?(?:(?:use|let|have|ask|with)\s+)?(?:opus|sonnet|haiku|fable|astra|sol|terra|luna)\s+(?:to|for)\b|(?:再|然后|然後|后|後|并|並)\s*[用让讓]\s*(?:opus|sonnet|haiku|fable|astra|sol|terra|luna)(?!\s*\S{1,6}的)/iu;
const askingPrice =
  /多少[钱錢]|要多少|[够夠]用|效果(?:好|怎|如何)|[贵貴]不[贵貴]|[贵貴][吗嗎]|要多久|好不好|行不行|怎么样|怎麼樣|合适|合適|值得|\b(?:how much|cost|worth)\b|combien/iu;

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

/** "If it fails, …", "next time, …", "first …, then …", "for the sub-agents, …": from there on a sentence is not about this message. */
const elsewhere =
  /^\s*(?:如果|要是|假如|万一|除非|先(?![别不用换換让讓])|(?:only )?if\b(?! possible| you can)|unless\b|when(?:ever)?\b|once\b(?! more)|si\b(?! possible)|s['’]il (?!te|vous)|quand\b|en cas\b)|(?:(?<!可以|能)的话|完(?:以后|之后|后)|[时時]候?)\s*$|^\s*(?:下次|以后|之后|明天|later|tomorrow|(?:in the )?next \w+|demain|la prochaine fois)\s*$|子\s*(?:任务|agent)|\b(?:sub-?|sous-)(?:agents?|tasks?|tâches?)\b/iu;
const step = /^\s*(?:然后|接着|最后|(?:and )?then\b|puis\b|ensuite\b)/iu;

export function saidModel(text: string): SaidModel | undefined {
  // Someone else's words are no order, nor is a line in the middle of a long paste.
  const clauses = text
    .replace(/```[\s\S]*?(?:```|(?![\s\S]))|^[^\S\n]*>.*$|"[^"\n]*"|“[^“”]*”|「[^「」]*」|«[^«»]*»|`[^`\n]*`/gmu, ' … ')
    // What follows a colon is said by someone else, or is the text to work on.
    .replace(/[：:][^\S\n]*\n(?:[^\n]+\n?)*|[：:](?=\s|[^\x00-\x7f])[^\n。！!？?]*/gu, '\n')
    .split(/[\n。！!？?；;]|\.(?=\s|$)/u)
    .flatMap((sentence) => {
      const parts = sentence.split(/[，,]/u);
      const from = parts.findIndex(
        (part, index) => parts.length > 1 && (elsewhere.test(part) || (index > 0 && step.test(part))),
      );
      return parts.map((part, index) => ({ clause: part.trim(), now: from < 0 || index < from }));
    })
    .filter(({ clause }) => clause);
  const heard = [...new Set([...clauses.slice(0, 2), ...clauses.slice(-2)])].flatMap(({ clause, now }) => {
    const said = order(clause.replace(step, '').trim().replace(/\s+/gu, ' '));
    return said ? [{ ...said, clause, now }] : [];
  });
  // "Use Haiku to summarize, then use Opus to write": a model for each step is none for the message.
  const name = ({ said }: (typeof heard)[number]) => ('tier' in said && said.model) || [];
  if (new Set(heard.flatMap(name)).size > 1) return;
  const live = heard.filter(({ now }) => now);
  const found = live.find((order) => name(order).length) ?? live[0];
  if (!found) return;
  const rest = text.replace(found.clause, () => found.work).replace(/^[\s\p{P}]+$|^[\s，,。.：:]+|[\s，,。.]+$/gu, '');
  return { ...found.said, ...(rest ? { rest } : {}) };
}
function order(clause: string): { said: SaidModel; work: string } | undefined {
  if (clause.length > 300) return;
  const said = orders.map((order) => order.exec(clause)?.groups).find(Boolean);
  // "Write a story with Luna in it" needs no model; the other names are hardly anything else.
  if (!said || (said.work && (askingPrice.test(said.work) || /^(?:sol|terra|luna)$/iu.test(said.family ?? '')))) return;
  const work = said.work?.trim() ?? '';
  if (anotherStep.test(work) || (!said.family && !said.tier && trained.test(work))) return;
  if (said.up) return { said: { step: 1 }, work };
  if (said.down) return { said: { step: -1 }, work };
  if (said.top) return { said: { tier: 'strong' }, work };
  if (said.least) return { said: { tier: 'light' }, work };
  if (said.tier) return { said: { tier: tiers[said.tier]! }, work };
  const family = said.family!.toLowerCase();
  const version = (said.after ?? said.before)?.replace('-', '.');
  return { said: { tier: tiers[family]!, model: version ? `${family} ${version}` : family }, work };
}

/** Whether "opus" or "opus 5.6" means this model; an alias counts as the version its label names. */
export function meansModel(words: string, provider: Provider, model: Pick<ModelInfo, 'id' | 'label'>): boolean {
  const [family, version] = words.split(' ') as [string, string?];
  const [major, minor] = version?.split('.').map(Number) ?? [];
  const id = nativeFamily(provider, model) ?? model.id;
  const age = readModelAge(id);
  return (
    new RegExp(`(?<![a-z])${family}(?![a-z])`, 'i').test(id) &&
    (major === undefined || (age.major === major && (minor === undefined || age.minor === minor)))
  );
}

/**
 * Every account with only the models these words mean on it, so that routing picks among them by its usual rules. Cursor
 * sells other vendors' models and comes second. Naming a model must not start paying per use, so API accounts keep none.
 */
export const namedCards = (words: string, snapshots: RuntimeSnapshot[], cursor: boolean): RuntimeSnapshot[] =>
  snapshots.map((card) => ({
    ...card,
    models:
      isApiHarness(card.provider) || (card.provider === 'cursor') !== cursor
        ? []
        : card.models.filter((model) => meansModel(words, card.provider, model)),
  }));
