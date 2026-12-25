import { nativeFamily } from '../shared/model-family.ts';
import { readModelAge } from '../shared/model-groups.ts';
import { isApiHarness } from '../shared/provider-registry.ts';
import type { ModelInfo, Provider, RouteTier, RuntimeSnapshot } from '../shared/types.ts';
import { withoutEnd } from './task-rules.ts';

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
  '(?:the )?(?:(?:claude|codex|openai)[\\s的-]*)?(?:gpt[\\s-]?(?<before>\\d+(?:\\.\\d+)?)[\\s-]*)?(?<family>opus|sonnet|haiku|fable|astra|sol|terra|luna)(?:[\\s-]?(?<after>\\d(?:[.-]\\d+)?)(?!\\d))?(?:\\s*模型| model)?',
].join('|')})`;
/** The work that may follow who or what is to do it. */
export const works = {
  zh: '(?:修|改|实现|實現|开发|開發|优化|優化|设计|設計|生成|调试|調試|测|測|搭|建|画|畫|做|写|寫|回答|处理|處理|完成|继续|繼續|看|查|搜|想|分析|翻译|翻譯|总结|總結|审|審|检查|檢查|重构|重構|规划|規劃|解释|解釋|把|加(?![速密载載权權])|添加|增加|删|刪|更新|升级|升級|迁移|遷移|整理|找|排查|定位|跑(?!分)|运行|運行|创建|創建|新建|补|補|弄|搞|部署|安装|安裝|配置|研究|读|讀|对比|對比|比较|比較|评估|評估|校对|校對|润色|潤色|设置|設置|替换|替換|合并|合併|拆|讲|講|解决|解決|列|起草|[试試猜]|[说說](?!明[书書文]|[的得法辞辭服谎謊中])|聊(?!天)|谈谈|談談|介[绍紹](?![页頁])|描述|概括|归纳|歸納|讨论|討論|告[诉訴](?![我你您他她]?的)|教(?!程)|推荐|推薦|计算|計算|算(?![不是法贵貴])|证明|證明|推导|推導|[编編](?![码碼])|[起取出][个個几幾]|出[一道题題方]|[拟擬](?!合)|思考|判[断斷]|[确確][认認]|[给給]出|提取|转换|轉換|制作|製作|统计|統計|准备|準備)(?!(?:出来|出來|完|好|坏|壞)?[的了过過]|不[出了到好动動下完来來])',
  en: '(?:re)?(?:fix|review|check|finish|continue|answer|write|try|do|plan|design|debug|implement|build|factor|analy[sz]e|explain|summari[sz]e|translate|verify|add|update|create|make|change|remove|delete|name|move|find|improve|test|document|run|clean|simplify|compare|search|look|read|investigate|figure|help|optimi[sz]e|migrate|upgrade|generate|draft|polish|proofread|edit|code|solve|set|install|configure|deploy|list|sort|organi[sz]e|merge|split|place|handle|take|tell|give|show|teach|describe|outline|discuss|suggest|recommend|brainstorm|think|decide|have (?:a|another) (?:look|go|try)|double[- ]check|come|work|calculate|compute|estimate|prove|extract|convert|classify|prepare|research|evaluate|assess|phrase|shorten|expand|(?:walk|talk) me|get|put)',
  fr: '(?:corriger|relire|vérifier|écrire|rédiger|analyser|traduire|refaire|expliquer|implémenter|finir|continuer|réécrire|résumer|ajouter|modifier|changer|supprimer|renommer|trouver|chercher|créer|faire|améliorer|optimiser|tester|documenter|mettre|migrer|générer|résoudre|concevoir|développer|construire|nettoyer|simplifier|comparer|préparer|examiner|lire|répondre|lancer|installer|configurer|terminer|revoir|dire|donner|raconter|décrire|proposer|suggérer|recommander|conseiller|calculer|imaginer|inventer|planifier|organiser|présenter|réfléchir|extraire|convertir|évaluer|classer)',
};
const englishLead =
  "(?:(?:please|now|ok(?:ay)?|then|just|and|but|so|this time|for this(?: one)?|let['’]s|(?:can|could|you should|i(?: want|['’]d like) you to) ?(?:you|u|we)?|i want)[\\s,]+)*";
/** "Continue with Luna" is more often a story than a model. */
const goOn = {
  en: '(?:continue|carry on|go on|finish|proceed)(?: it| this| that)? (?:with|using)(?! (?:astra|sol|terra|luna)\\b)',
  fr: '(?:continue[rz]?|poursui[st]|poursuivez|termine[rz]?) avec(?! (?:astra|sol|terra|luna)\\b)',
};
/**
 * An order fills its clause: the verb, the model, then the work or nothing. "Why use a stronger model?", "use a better
 * model for the churn prediction" and "the code I wrote with Opus" are talk.
 */
const orders = [
  `^(?:请|請|麻烦|麻煩|帮我|幫我|那|就|还是|還是|这次|這次|这个|這個|这回|直接|再|先|你|[给給]我|我[想要]|这题|這題|这个问题|這個問題|继续|繼續|接[着著]|把?模型|能不能|可不可以|可以|能|\\s)*(?:改用|换用|換用|使用|切[换換]?[到成]|改成用?|上|叫|[用换換让讓]|交[给給]|[问問](?:[问問]|一?下)?)(?:一?[个個]|成|到|回)?\\s*${what}\\s*(?:(?:来|來|去|再|重新?|\\s)*(?:做|试|試|答|回答|写|寫|看|改|跑|想|查|分析|处理|處理|检查|檢查|审|審|继续|繼續)?(?:一?[下次遍]|看看?|试试?)?(?:吧|啊|呗|吗|嗎|就行|就好|即可)*|(?<work>(?:来|來|去|再|重新?|\\s)*(?:(?:帮|幫|给|給|替)我|${works.zh}).*))$`,
  `^${englishLead}(?:use|ask|try(?: it| this| that)?(?: again)?(?: with| using)?|(?:switch|change)(?: the)?(?: models?)? to|go with|(?:retry|redo|do|(?:re)?run|answer)(?: it| this| that)?(?: again)?(?: with| using)?|${goOn.en}|(?:give|hand|pass|leave) (?:it|this|that)(?: one| task| job)?(?: over| off)? to) ${what}(?: again| for (?:this|that|it)(?: one| task| time)?| this time| instead| please| pls| now| you have| on (?:this|that|it))*(?<work> (?:to|and) ${works.en}\\b.*)?$`,
  // "Let the sonnet tell of lost love" is a poem.
  `^${englishLead}(?:let|have|i want|i['’]d like) (?!the (?:sonnet|haiku)\\b(?! model))${what}(?<asked> (?:to )?${works.en}\\b.*)$`,
  // Astra may be a colleague.
  `^${englishLead}ask (?!astra\\b)${what}(?<asked> (?:what|how|why|whether|if|about|for|which|who|where|when)\\b.*)$`,
  `^(?:请|請|你|再|先|直接|\\s)*[问問](?:[问問]|一?下)?\\s*${what}\\s*(?<asked>(?:什么|什麼|怎|为什么|為什麼|为何|如何|哪|是不是|能不能|该不该|要不要|有没有|[这這]).*)$`,
  `^laisse[rz]? ${what}(?<asked> ${works.fr}(?!\\p{L}).*)$`,
  `^demande[rz]? à ${what}(?<asked> (?:ce qu|pourquoi|comment|si\\b|où|quand|quel).*)$`,
  `^(?:(?:s['’]il (?:te|vous) pla[iî]t|maintenant|alors|cette fois|peux-tu|tu peux|pouvez-vous)[\\s,]+)*(?:utilise[rz]?|prends|prenez|demande[rz]? à|passe[rz]? (?:à|au|sur)|recommence[rz]?(?: avec)?|fais-le(?: avec)?|(?:ré)?essa(?:ie|ye)[rz]?(?: avec)?|refai(?:s|tes)(?:-le| ça)?(?: avec)?|${goOn.fr}) ${what}(?: cette fois| pour (?:ça|cela|ceci)| maintenant| à la place| stp| svp| s['’]il (?:te|vous) pla[iî]t| pour cette tâche| \\?)*(?<work> (?:pour |de |d['’])(?:(?:me|nous|le|la|les) |[ml]['’])?${works.fr}(?!\\p{L}).*)?$`,
].map((source) => new RegExp(source, 'iu'));
/**
 * "Use a better model to improve the accuracy", "用更好的模型推荐商品": with no name, a model that the work is about.
 * "… to recommend a plan" and "…推荐一个方案" ask for an answer.
 */
const trained =
  /^(?:(?:to|and) )?(?:(?:create|make|improve|find|test|run|compare|generate|optimi[sz]e|search|deploy|sort|extract|convert|classify|get|set|put)\b(?! (?:me|us)\b)|(?:give|show|describe|suggest|recommend|calculate|compute|evaluate|assess)\b(?! (?:me|us|this|that|these|the|an?|my|our|it)\b))|^(?:跑|运行|運行|评估|評估|对比|對比|比较|比較|部署|找|推荐|推薦|计算|計算|算|提取|转换|轉換|统计|統計|描述)(?![一几幾这這])|^(?:pour |de |d['’])(?:créer|faire|améliorer|trouver|tester|lancer|comparer|générer|optimiser|chercher|extraire|convertir|classer|(?:donner|proposer|suggérer|recommander|calculer|évaluer)(?! (?:une?|les?|la|ce|cette|mon|ma|notre)(?!\p{L})))(?!\p{L})/iu;
/** "Use Haiku to read the files and Opus to write the report": a model for each step. */
const anotherStep =
  /\b(?:and|then)\s+(?:then\s+)?(?:(?:use|let|have|ask|with)\s+)?(?:opus|sonnet|haiku|fable|astra|sol|terra|luna)\s+(?:to|for)\b|(?:再|然后|然後|后|後|并|並)\s*[用让讓]\s*(?:opus|sonnet|haiku|fable|astra|sol|terra|luna)(?!\s*\S{1,6}的)/iu;
const poetic = /^(?:to )?(?:describe|show|tell|work as)\b(?! (?:the|this|these|my|me|us)\b)/iu;
/** Opus is an audio format too. */
const soundFile = /\b(?:audio|wav|mp3|m4a|flac|ogg|kbps|bit ?rate|codec|soundtrack)\b|音[频頻轨軌]|[码碼]率|[录錄]音/iu;
/** "用 Opus 写代码多少钱" asks about the model; "用 Opus 看看这个方案怎么样" hands it a question. */
const askingPrice =
  /^(?!(?:来|來)?(?:看|分析|评估|評估|检查|檢查|审|審|判|想|说|說|讲|講|聊)).*(?:多少[钱錢]|要多少|[够夠]用|效果(?:好|怎|如何)|[贵貴]不[贵貴]|[贵貴][吗嗎]|要多久|好不好|行不行|怎么样|怎麼樣|合[适適]|值得|[时時]候)/u;

/** "Build a support bot, use Haiku to classify the tickets", "写一个脚本，用 Haiku 提取发票信息": the bot has it do that. */
const building =
  /(?:[写寫做搭建加弄搞]|[开開][发發]|[实實][现現]|[设設][计計]|\b(?:build|writ|creat|mak|develop|cod|implement|add|design)\w*|(?:cré|écri|développ|construi|ajout)[\p{L}]*)[^。.!?？！\n]{0,40}?(?:脚本|腳本|程序|程式|机器人|機器人|网站|網站|网页|網頁|服务|服務|工具|插件|应用|應用|接口|功能|按钮|按鈕|系统|系統|流程|定时任务|定時任務|自动回复|自動回覆|小程序|\b(?:bot|chatbot|app|script|endpoint|api|cli|service|pipeline|plugin|extension|website|web ?page|button|widget|function|tool|agent|workflow|site|outil)\b)/iu;
const programJob =
  /^(?:(?:to|and|pour|de) |d['’]|来|來|去)?(?:(?:classif|extract|describ|suggest|tell|summari|translat|answer|generat|recommend|convert|calculat|comput|sort|give|show|label|tag|score|rate|read|(?:clas|extrai|décri|résum|tradui|répond|génér|recommand|convert|donn|propos)[\p{L}]*)|提取|[统統][计計]|推[荐薦]|告[诉訴]|介[绍紹]|概括|[归歸][纳納]|[转轉][换換]|[计計]算|翻[译譯]|[总總][结結]|分[类類]|回答|生成|[识識][别別]|打分|描述|[给給]出)/iu;
export const byProgram = (before: string, work: string) =>
  building.test(before.slice(-600)) && programJob.test(work.trim());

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
  if (!found || byProgram(text.slice(0, text.indexOf(found.clause)), found.work)) return;
  const rest = withoutEnd(
    text.replace(found.clause, () => found.work),
    '，,。. \n\t',
  ).replace(/^[\s\p{P}]+$|^[\s，,。.：:]+/u, '');
  return { ...found.said, ...(rest ? { rest } : {}) };
}
function order(clause: string): { said: SaidModel; work: string } | undefined {
  if (clause.length > 300) return;
  const said = orders.map((order) => order.exec(clause)?.groups).find(Boolean);
  if (!said) return;
  const work = (said.work ?? said.asked)?.trim() ?? '';
  const numbered = said.before || said.after;
  // "Write a story with Luna in it" needs no model; the other names are hardly anything else.
  if (work && !numbered && /^(?:sol|terra|luna)$/iu.test(said.family ?? '')) return;
  if ((said.work && askingPrice.test(work)) || (said.asked && /^\S+ (?:s?he|hers?|his|him)\b/iu.test(work))) return;
  if (!numbered && /^opus$/iu.test(said.family ?? '') && soundFile.test(work)) return;
  // In lower case these are poems too: "use haiku to describe autumn".
  if (/^(?:haiku|sonnet)$/.test(said.family ?? '') && poetic.test(work)) return;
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
    id
      .toLowerCase()
      .split(/[^a-z]+/)
      .includes(family) &&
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
