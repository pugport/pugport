import type { LayaInference, LayaPolicy, LayaState } from '../shared/laya.ts';
import type { Provider, RouteWhy, RuntimeTarget, Settings } from '../shared/types.ts';
import { agentDirectory, cardsNamed, normalizeAgentName, resolveAgent, type NamedAgent } from './agent-names.ts';
import { apiPreset } from '../shared/api-providers.ts';
import { providerNames } from '../shared/delegation.ts';
import { skippedLaya } from './laya-workflow.ts';
import { byProgram, works } from './said-model.ts';
import type { TierChoice } from './tier-choice.ts';
import { tierBasis, tierNames } from '../shared/route-why.ts';

type PolicyInput = {
  runtimeId?: string;
  provider?: Provider;
  model?: string;
  effort?: string;
  permissionMode?: 'read-only' | 'workspace-write';
  permissionReauthorized?: boolean;
  explicitWrite?: boolean;
  /** A write task points to a project brief that cannot be read: an implementation of unknown size. */
  briefUnreadable?: boolean;
  /** The tier decided on this computer; it stands whenever no model was asked or none answered. */
  choice?: TierChoice;
};
const unreadableBrief: RouteWhy = { tier: 'strong', cause: 'judged', signals: ['看不到全部内容'] };
/** Work whose size nobody can see starts on the strongest model, unless something better than a guess chose the tier. */
export const sizeUnknown = (choice: TierChoice, goal?: Settings['routeGoal']): TierChoice =>
  choice.why.cause === 'judged'
    ? { ...choice, why: unreadableBrief, effort: goal === 'quality' ? 'xhigh' : 'high', close: false }
    : choice;
const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const condition = /如果|假如|倘若|要不|是否|能不能|可不可以|\b(?:if|unless|whether)\b/iu;
/** A plain order says by its form what "or" joins, so there "or" is no doubt. */
const unsure = new RegExp(`${condition.source}|${/也许|或许|可能|考虑|\b(?:maybe|perhaps|might)\b/u.source}`, 'iu');
const uncertain = new RegExp(`${unsure.source}|${/还是|或者|\bor\b/u.source}`, 'iu');
/** "Use Codex to check if it works", "让 Claude 看看是否有问题": what to find out, no condition. */
const toFindOut =
  /\b(check|see|verify|test|confirm|determine|know|decide|explain|tell (?:me|us)|(?:find|figure) out|ask \S+(?: \S+)?) (?:if|whether)\b|([看查想试試认認断斷问問析估](?:一?下)?)(?:是否|能不能|可不可以|要不要)/giu;
/** Politeness is no doubt either. */
const politely = /\bif (?:possible|you can)\b|[尽盡]可能|(?:如果|要是)(?:可以|可能|行)(?:的[话話])?/giu;
const reference =
  /^(?:请)?\s*(?:解释|翻译|评价|复述|引用|讨论|分析.*(?:句|词)|说明.*(?:句|词)|explain\b|translate\b|quote\b|discuss\b|paraphrase\b)/iu;

export function layaInputCompacted(inference: LayaInference): boolean {
  if (inference.reason === 'input_too_large') return true;
  const usage = inference.raw?.usage as Record<string, unknown> | undefined;
  if (!usage) return false;
  if (usage.source_compacted === true || usage.message_truncated === true) return true;
  if (Array.isArray(usage.compacted_fields))
    return usage.compacted_fields.some((field) => field === 'message' || field === 'reference_text');
  if (usage.message_truncated === false || usage.context_truncated === true) return false;
  // Older workers without field-level evidence retain their conservative fallback.
  return usage.input_compacted === true || usage.truncated === true;
}

/** Preserve quoted card names, but never execute quoted instructions or reference material. */
function instructionText(message: string, targets: RuntimeTarget[]): string {
  return message
    .replace(/```[\s\S]*?(?:```|$)/g, ' ')
    .replace(/^[^\S\n]*>.*$/gm, ' ')
    .replace(/"[^"\n]*"|(?<![a-zA-Z0-9_])'[^'\n]*'|“[^”]*”|‘[^’]*’|`[^`\n]*`/g, (quote) => {
      const name = quote.slice(1, -1);
      try {
        resolveAgent(name, targets);
        return name;
      } catch {
        if (targets.some((target) => normalizeAgentName(target.label).includes(normalizeAgentName(name)))) return name;
        return ' ';
      }
    });
}

function currentClause(clause: string): string {
  if (/(?:之前|此前|先前|原先|上次|\bpreviously\b|\bearlier\b)/iu.test(clause)) {
    const correction = /(?:现在|这次|目前|改用|改派给|\bnow\b|\binstead\b)/iu.exec(clause);
    return correction ? clause.slice(correction.index) : '';
  }
  return clause;
}

/**
 * With no model to say whether a name is an instruction or a topic, only a plain order counts: a polite lead-in, the
 * verb, the name, then the work or nothing. "When is it cheapest to use DeepSeek?" picks no card.
 */
const separators = /[，,:：(（—–]|\s-\s/u;
const dont =
  /(?:不要|别|別|禁止|不再|不准|不[许許让讓]|不允[许許]|不能(?=再?[让讓]))再?(?:把.{1,20}?)?(?:使用|[调調]用|用|[让讓]|交[给給]|[换換]成)|不(?:想再?)?(?:使用|[调調]用|用|[让讓])|禁用|排除|避[开開]|\b(?:(?:do not|don['’]?t|never)\s+(?:ever\s+|want (?:you )?to\s+)?(?:use|ask|let|switch to)|exclude|avoid(?: using)?|stop using)\s+|\bn['’]utilise[rz]? (?:pas|jamais|plus)\s+/u;
const take = new RegExp(
  `${/[改委转轉][派交]?[给給]|(?:[交丢扔派]|分配)[给給]|改用|切?[换換](?:[用成到][个個]?|[个個])?|切到|[调調]用|使用|用回?|[让讓叫]|[请請]|(?<![我他她们們])[问問](?:[问問]|一?下)?|\b(?:(?:switch|(?:re)?assign|hand|give|pass|leave|send)(?: (?:this|it|that)(?: one| task| job| bug| issue)?)?(?: over| on| off)? to|use(?: only| just)?|ask|(?:continue|carry on|retry|(?:re)?do (?:it|this|that)|try(?: it| this| that)?(?: again)?) with|run (?:it|this|that) (?:on|with)|utilise[rz]?(?: (?:uniquement|seulement|plutôt))?|(?:demande|confie|passe|donne)[rz]?(?:[- ](?:le|la|ça))? à|(?:continue|réessaie|recommence)[rz]? avec)\s+/u.source}|\\b(?:let|have)\\s+(?=[\\w .·-]{2,30}?\\s${works.en}\\b)`,
  'u',
);
const commands = new RegExp(`(?<dont>${dont.source})|${take.source}`, 'giu');
const leadIn =
  /^(?:\s|请|請|但是?|不[过過]|麻烦|帮我|幫我|你|我们|我想|想|那|就|先|再|直接|改|都|全部|全程|只能?|必[须須]|[务務]必|一定|[优優]先|最好|[尽盡]量|[还還]是|剩下的?|接下来|然后|现在|以后|回答|任务|工作|活儿?|问题|問題|[这這](?:次|条|步|轮|里|个|個|件事|句|段|题)?|下一步|(?:ok(?:ay)?|now|then|please|just|only|always|must|so|and|but|instead|can|could|you|let'?s|for|this|the|rest|time|i want|i'd like|to|here|peux-tu|tu peux|maintenant|alors|puis|ensuite)\b|s['’]il te pla[iî]t)*(?:把.{1,40})?$/iu;
/** "Fix the login and use Claude": at the end of an instruction, so that no script or person in the sentence is the one using it. */
const joined = /^(?!.*\b(?:i|we|he|she|they|people|that|who|which|to)\b).*\band\s+use $/iu;
const lastWords = /^\s*(?:$|(?:for this|instead|please|now)\b)/iu;
const thenWork = new RegExp(
  `^\\s*(?:$|[，,:：)）\\]】]|(?:来|來|去|${works.zh}|回复|回復|执行|執行|重|[干幹]|帮|幫|[给給](?!出的)|将|將|吧|就|接|负责|負責|再|因[为為]|而不是)|(?:to|for|on|instead|please|now|here|and|with|because|since|not|rather than|how|why|what|when|where|which|who|about|${works.en}|pour|de|et|pourquoi|comment|ce qu(?:e|i))\\b|d['’])`,
  'iu',
);
const question = /^\s*(?:什么|什麼|怎|为什么|為什麼|为何|為何|如何|哪|是不是|[这這])/u;
/** After the name only these ask about the account; "用 Claude 看看哪里错了" asks about the work. */
const asksPrice = /多少[钱錢]|[吗嗎呢]|怎[么麼][样樣]|好不好|行不行/u;
const asksAbout =
  /什么|什麼|怎么|怎麼|怎样|如何|为何|为什么|為什麼|是不是|哪|多少|几|吗|嗎|呢|\b(?:what|when|how|why|which|who|whether|does|did|is|are|was|should)\b/iu;

/** "Use cursor: pointer", "用 pi 计算": in code and maths these are words, unless spelled as the product or handed the work. */
const everydayUse = /^(?:调用|使用|用|use)\s*(?:cursor|pi)$/;
/** "Let cursor move down a line": what a pointer or a number does. "Let cursor take this over" is handed the work. */
const everydayAct =
  /^(?:让|讓|let|have)\s*(?:cursor|pi)\s*(?:(?:move|change|place|go|read|find|show|turn|set|take|be|blink|work as|point|hover|jump|stay|equal)\b(?!\s+(?:this|it|that|over|care)\b)|移|[变變]|改成|等[于於]|停|[闪閃]|跳|回到|指向)/u;
const handedWork =
  /^\s*(?:$|(?:[，,]\s*)?(?:修|继续|繼續|回答|[审審]|[看改写寫]一?下|(?:to )?(?:(?:do|handle|take|try) (?:this|it|that)|fix|review|check|finish|continue|answer)\b)|(?:for this|instead(?!\s+of)|please|now)\b)/iu;
/** "不要用 Work，解释缓存": the order ends there. "不要用免费，改成限时" is about the word. */
const anotherThought = new RegExp(
  `^\\s*(?:，(?!\\s*(?:改|[换換]|用|写成|寫成|叫))|,\\s*(?:(?:just|please|then|and)\\s+)?(?!(?:write|name|call|make|try|set)\\b)${works.en}\\b)`,
  'iu',
);
/** "Don't use Codex's logo", "don't use cursor in the SQL", "不要用 Claude 这个词", "不用 Codex 也行": about the name or the thing. */
const aboutIt =
  /^\s*(?:-?\d|也(?:能|可以|行|[会會])|的(?![话話])|['’]s?\b|(?:in|as|at)\b(?! (?:this|all|any|it|they|the (?:moment|future))\b)|[这這][个個]|(?:hooks?|flags?|pagination|pointer|logo|name|word|api|sdk|opus|sonnet|haiku|fable)\b)/iu;
/** "很多人已经不用 ChatGPT 了", "schools that avoid ChatGPT": what others do. "大家不要用 Codex" still asks. */
const othersDo =
  /(?:(?:有的|有些|一些|[很许許][多]|不少|越来越多的?|部分)[^，,\s]{1,6}?|大家|[他她人友户戶者]们?)(?:都|也|就|[说說]|表示|[觉覺]得|[认認][为為]|已[经經]|早就|[现現]在)*\s*$|\b(?:people|they|others|who|that|users|students|schools|companies)(?: (?:also|already|just|now|often|really|still|usually))?\s*$/iu;
const forbids = /^(?:不要|[别別]|不准|不[许許])/u;
/** "把 README 里的 Codex 换成 Claude" edits a text; "把模型换成 Claude" picks who answers. */
const editsText = /把(?!.{0,8}(?:模型|[执執]行器|[账帳][号號户戶]|助手|平台|服[务務]))/u;
/** "写一个脚本，调用 Claude 翻译 docs": the script calls it. */
const program = /脚本|腳本|程序|程式|代码|代碼|接口|函[数數]|服[务務]|工具|插件|[机機]器人|[网網]站|应用|應用/u;
/** What people call a service by the models it runs. */
const alsoCalled: Partial<Record<Provider, string[]>> = { antigravity: ['Gemini'], codex: ['ChatGPT', 'GPT'] };
/** Words in the vendors' names that people also use for something else: "use Google to look it up". */
const plainWord = /^(?:api|github|google|meta|model|models|studio|自定义|自定义地址|国际)$/iu;
/** What joins the names of a list. */
const joint = /^\s*(?:[，,]\s*)?(?:(?:and|or|nor|et|ou|ni)(?![a-z])|[和跟与與、&]|或者?|以?及)\s*/iu;
type Named = { name: string; spelled: string };

/** The accounts that a text by itself names or rules out. */
export const accountsSaid = (message: string, targets: RuntimeTarget[]): LayaPolicy =>
  layaPolicy(
    { message, recent_context: '', reference_text: '', attachments: [], candidate_executors: [] },
    skippedLaya('rules'),
    {},
    targets,
  );

/** A deliberately narrow grammar: ambiguous prose stays with normal routing and a visible conflict. */
export function layaPolicy(
  state: LayaState,
  inference: LayaInference,
  input: PolicyInput,
  targets: RuntimeTarget[],
): LayaPolicy {
  const policy: LayaPolicy = { applied: false, reasons: [], conflicts: [], excludeRuntimeIds: [] };
  const conflict = (reason: string) => {
    if (!policy.conflicts.includes(reason)) policy.conflicts.push(reason);
  };
  const applyChoice = ({ why, effort, judged, model }: TierChoice) => {
    if (!input.model) policy.suggestedTier = why.tier;
    if (!input.effort) policy.suggestedEffort = effort;
    policy.why = why;
    policy.tierBasis = tierBasis(why);
    policy.reasons.push(`Built-in judgment: ${why.tier}.`);
    policy.model = model;
    if (judged.category) policy.category = { id: judged.category, confidence: 'low', reason: '内置判断' };
  };
  const compacted = layaInputCompacted(inference);
  const choices = inference.status === 'ok' && !compacted ? inference.choices : undefined;
  const directory = agentDirectory(targets);
  const names = [
    ...targets.flatMap(({ label, id }) => [label, id]),
    ...directory.flatMap(({ label, provider }) => [label, provider, providerNames[provider]]),
  ]
    .map((name) => [name, name] as const)
    .concat(
      directory.flatMap(({ provider }) =>
        (alsoCalled[provider] ?? []).map((words) => [words, providerNames[provider]] as const),
      ),
    )
    .filter(([words], index, all) => normalizeAgentName(words) && all.findIndex(([same]) => same === words) === index)
    .sort(([a], [b]) => b.length - a.length)
    .map(([words, name]) => ({
      name,
      pattern: new RegExp(
        '^' +
          [...normalizeAgentName(words)].map(escape).join('[\\s·•・\\-_.:：,，()（）\\[\\]【】]*') +
          '(?![a-z0-9_])',
        'iu',
      ),
    }));
  // A label without the service's name ("Work", "公司") is mostly just that word.
  const ownWord = (name: string) => {
    const target = targets.find(({ label }) => label === name);
    return (
      !!target &&
      ![providerNames[target.provider], apiPreset(target.apiProvider)?.label].some(
        (service) => service && normalizeAgentName(name).includes(normalizeAgentName(service)),
      )
    );
  };
  // "Kimi（月之暗面）" also answers to either half. A word the user put in a card's name ("Work", "Max") may be just a word.
  const vendorWords = directory.flatMap(({ label, runtimeId }) =>
    (
      apiPreset(targets.find(({ id }) => id === runtimeId)?.apiProvider)?.label.match(
        /[a-z][a-z0-9]+|\p{Script=Han}{2,}/giu,
      ) ?? []
    ).filter((word) => label.includes(word) && !plainWord.test(word)),
  );
  const nameAt = (text: string, plainOrder: boolean, exclude: boolean): Named | undefined => {
    const named = names.find(({ pattern }) => pattern.test(text));
    // With a model's word for it, any part of a name will do. Without, "use glm to fit the data" is no order.
    const spelled =
      named?.pattern.exec(text)![0] ??
      (plainOrder
        ? vendorWords.find(
            (word) =>
              text.slice(0, word.length).toLowerCase() === word.toLowerCase() &&
              !/^\w\w/.test(text.slice(word.length - 1)) &&
              (exclude || word !== word.toUpperCase() || text.startsWith(word)),
          )
        : /^[a-z][a-z0-9_.:-]*/iu.exec(text)?.[0]);
    if (!spelled || (plainOrder && /^-(?!agent\b)[a-z]{3}/iu.test(text.slice(spelled.length)))) return;
    if (named) return { name: named.name, spelled };
    if (directory.some((agent) => normalizeAgentName(agent.label).includes(normalizeAgentName(spelled))))
      return { name: spelled, spelled };
  };
  /** The names from here on: "Claude", "Claude and Codex", "Claude, Codex or Grok". */
  const namesAt = (
    text: string,
    plainOrder: boolean,
    exclude: boolean,
    most = 9,
  ): { listed: Named[]; after: string } | undefined => {
    const first = nameAt(text, plainOrder, exclude);
    if (!first) return;
    const after = text
      .slice(first.spelled.length)
      // "Use GPT-6.3 for this" goes to that service; "don't use GPT-6.3" rules out no more than the model.
      .replace(exclude ? '' : /^-(?=\d+\.\d+(?![\w.]))/u, '')
      .replace(
        /^(?:\s*(?:(?:code|cli)\b|v?\d+\.\d+(?![\w.])|(?:['’]s )?(?:account|subscription)\b|(?:[这這][个個]|的)?\s*(?:[账帳][号號户戶]|[订訂][阅閱])))+/iu,
        '',
      );
    const gap = (joint.exec(after) ?? /^\s*[，,]\s*/u.exec(after))?.[0];
    const more = gap && most ? namesAt(after.slice(gap.length), plainOrder, exclude, most - 1) : undefined;
    // After a comma alone another thought may start: "don't use Claude, Codex is better".
    return more && (joint.test(after) || more.listed.length > 1 || !more.after.trim())
      ? { listed: [first, ...more.listed], after: more.after }
      : { listed: [first], after };
  };
  const assignments = new Map<string, NamedAgent>();
  const topic = choices?.executor_intent === 'none' || choices?.executor_intent === 'mention_only';
  const clauses = instructionText(state.message, targets)
    .split(/[\n。！？!?；;]|\.(?=\s)/u)
    .map((clause) => currentClause(clause.trim()))
    .filter((clause) => clause && !reference.test(clause));
  let commandRequested = false;
  let browserRequested = false;
  let attachmentRequested = false;
  let ignoredAttachments = false;
  let earlier = '';

  for (const clause of clauses) {
    const conditional = uncertain.test(clause);
    const readOnly =
      /(?:^|[，,:：])\s*(?:请|帮我|请你)?(?:保持|使用)?(?:只读|仅(?:阅读|查看))|(?:不要|禁止)(?:修改|写入|改动)(?:(?:任何|所有)?文件)?\s*(?=$|[，,、])|(?:^|[,;:])\s*(?:please\s+)?(?:(?:remain|stay|use|do)\s+)?read[- ]only\b|\bin\s+read[- ]only\s+mode\b|\b(?:do not|don't|never)\s+(?:edit|modify|write)(?:\s+(?:any\s+)?(?:files?|anything))?\s*(?=$|[,;:])/iu.test(
        clause,
      );
    const noCommands =
      /(?:不要|别|禁止|不允许)(?:实际|真正)?(?:运行|执行)(?:(?:任何|所有|一切)?命令|(?=$|[，,、]))|不(?:实际|真正)(?:运行|执行)(?=$|[，,、])|\b(?:do not|don't|never)\s+(?:actually\s+)?(?:run|execute)\s+(?:(?:any|all)\s+)?commands?\b|\b(?:do not|don't|never)\s+(?:actually\s+)?(?:run|execute)\s*$|\bno\s+(?:actual\s+)?(?:execution|commands)\b/iu.test(
        clause,
      );
    const operationRestriction =
      /(?:不要|别|禁止|不允许)(?:实际|真正)?(?:运行|执行|跑)|\b(?:do not|don't|never)\s+(?:actually\s+)?(?:run|execute)\b/iu.test(
        clause,
      );
    if (conditional && (readOnly || noCommands || /只读|\bread[- ]only\b/iu.test(clause)))
      conflict('Permission restriction is conditional; clarify it.');
    if (!conditional && readOnly && !input.permissionReauthorized && !input.explicitWrite) {
      policy.permissionMode = 'read-only';
      policy.reasons.push('Current message explicitly limits project access to read-only.');
    }
    if (!conditional && noCommands) {
      policy.prohibitCommands = true;
      policy.reasons.push('Current message explicitly prohibits command execution.');
    }
    if (
      !conditional &&
      !operationRestriction &&
      /(?:运行|执行|跑)(?:一下|实际|这些|全部|所有|单元)?\s*(?:tests?|测试|命令|npm|pnpm|pytest)|\b(?:run|execute)\s+(?:the\s+)?(?:tests?|commands?|npm|pnpm|pytest)\b/iu.test(
        clause,
      )
    )
      commandRequested = true;
    if (
      !conditional &&
      /(?:已登录|登录后的|当前)(?:的)?(?:网页|网站|页面)|\b(?:logged[- ]in|signed[- ]in|current)\s+(?:web\s*)?(?:page|website|browser)\b/iu.test(
        clause,
      ) &&
      /点击|打开|填写|操作|提交|\b(?:click|open|fill|submit|navigate)\b/iu.test(clause)
    )
      browserRequested = true;
    ignoredAttachments ||=
      /(?:不用|不要使用|忽略|不看|无需(?:读取|分析))(?:这些|所附|任何)?(?:附件|图片|图像|音频|视频)|\b(?:ignore|skip)\s+(?:the\s+)?(?:attachments?|images?|audio|video)\b|\b(?:do not|don't)\s+use\s+(?:the\s+)?attachments?\b/iu.test(
        clause,
      );
    attachmentRequested ||=
      /(?:分析|读取|查看|识别|听|转录)(?:一下|所附|这张|这段|这个|该)?(?:附件|图片|图像|截图|音频|视频)|\b(?:analy[sz]e|read|inspect|transcribe)\s+(?:the\s+)?(?:attached\s+)?(?:image|attachment|audio|video)\b/iu.test(
        clause,
      );

    // Only here: a full stop must not turn "fix the typo. Don't edit any files." into a read-only task.
    const order = clause
      .replace(politely, ' ')
      .replace(toFindOut, (_, english, chinese) => (english ? `${english} about` : chinese))
      .replace(/\s+/gu, ' ')
      .replace(/\.$/u, '');
    const doubted = condition.test(order);
    for (const match of order.matchAll(commands)) {
      const exclude = !!match.groups?.dont;
      const plainOrder = !choices || (topic && exclude);
      // The words close by say enough; a long paste may name a card on every line.
      const named = namesAt(
        order
          .slice(match.index! + match[0].length)
          .trimStart()
          .slice(0, 400)
          .replace(/^(?:(?:my|our|the)\s|我的\s*)(?=.{2,40}?(?:account|subscription|[账帳][号號户戶]))/iu, ''),
        plainOrder,
        exclude,
      );
      if (!named) continue;
      const { listed, after } = named;
      if (plainOrder) {
        const before = order
          .slice(Math.max(0, match.index! - 400), match.index)
          .split(separators)
          .at(-1)!;
        // Such a word counts as the label is spelled, and to rule the account out with nothing else after it.
        if (
          ownWord(listed[0]!.name) &&
          (listed[0]!.spelled !== listed[0]!.name ||
            (exclude && !handedWork.test(after) && !(leadIn.test(before) && anotherThought.test(after))))
        )
          continue;
        // Leaving out a card the user didn't mean to ban costs little, unless they chose it; using one they banned does.
        if (
          exclude
            ? asksAbout.test(before) ||
              (othersDo.test(before) && !forbids.test(match[0])) ||
              aboutIt.test(after) ||
              (input.runtimeId && !thenWork.test(after.replace(/^\s*了/u, '')))
            : (everydayUse.test(match[0].toLowerCase() + listed[0]!.spelled) && !handedWork.test(after)) ||
              everydayAct.test(match[0].toLowerCase() + listed[0]!.spelled + after.slice(0, 40)) ||
              byProgram(earlier + order.slice(0, match.index), after) ||
              (/^(?:切?[换換]|改用)/u.test(match[0]) && editsText.test(before)) ||
              (/^[调調]用/u.test(match[0]) && program.test(order.slice(0, match.index))) ||
              !(leadIn.test(before) || (joined.test(before + match[0]) && lastWords.test(after))) ||
              !(thenWork.test(after) || (/[问問]/u.test(match[0]) && question.test(after))) ||
              asksPrice.test(after.split(separators)[0]!)
        )
          continue;
      }
      // "Don't use Claude, it might run out" gives a reason; a condition casts doubt from anywhere in the sentence.
      const part =
        order
          .slice(Math.max(0, match.index! - 400), match.index)
          .split(separators)
          .at(-1)! + order.slice(match.index, match.index! + 400).split(separators)[0]!;
      if (plainOrder || exclude ? doubted || unsure.test(part) : conditional) {
        conflict('Executor request is conditional or ambiguous; clarify the selection.');
        continue;
      }
      for (const { name, spelled } of listed) {
        if (exclude) {
          // In lower case these are also a CSS property, a query cursor and a number; nobody rules out the card they chose.
          const everyday = /^(?:cursor|pi)$/.test(spelled);
          const lead = order
            .slice(Math.max(0, match.index! - 400), match.index)
            .split(separators)
            .at(-1)!;
          if (
            everyday &&
            !(leadIn.test(lead) && (handedWork.test(after) || /^(?:-agent)?\s*了?\s*(?:$|[，,])/u.test(after)))
          )
            continue;
          policy.excludeRuntimeIds.push(
            ...cardsNamed(name, targets).filter(
              (id) => !everyday || (id !== input.runtimeId && spelled !== input.provider),
            ),
          );
          continue;
        }
        try {
          const agent = resolveAgent(name, targets);
          if (targets.find((target) => target.id === agent.runtimeId)?.executionDisabledByUser)
            conflict('Executor name does not identify one enabled callable runtime.');
          else assignments.set(agent.runtimeId ?? agent.provider, agent);
        } catch {
          conflict('Executor name matches multiple cards; clarify the selection.');
        }
      }
    }
    earlier += clause + ' ';
  }
  // A topic mention ("when is DeepSeek cheapest?") must not pin a card. One the user plainly ruled out stays out.
  if (topic) assignments.clear();
  policy.excludeRuntimeIds = [...new Set(policy.excludeRuntimeIds)];
  if (assignments.size > 1) conflict('Multiple executor assignments need clarification.');
  const assigned = assignments.size === 1 ? [...assignments.values()][0] : undefined;
  if (assigned?.runtimeId && policy.excludeRuntimeIds.includes(assigned.runtimeId))
    conflict('The same executor is both assigned and excluded.');
  const pinned = targets.find((target) => target.id === input.runtimeId);
  if (
    input.runtimeId &&
    ((assigned &&
      (assigned.runtimeId ? assigned.runtimeId !== input.runtimeId : assigned.provider !== pinned?.provider)) ||
      policy.excludeRuntimeIds.includes(input.runtimeId))
  )
    conflict('Current executor request conflicts with the explicit UI runtime selection.');
  if (input.provider && assigned && assigned.provider !== input.provider)
    conflict('Current executor request conflicts with the explicit UI provider selection.');
  // "Use Codex to review this. If the file is read-only, skip it.": the second doubt is not about who does it.
  const clear = policy.conflicts.every((reason) => reason.startsWith('Permission'));
  if (assigned && clear && !input.runtimeId && !input.provider) {
    // Of a service with several accounts, routing picks the account.
    if (assigned.runtimeId) policy.runtimeId = assigned.runtimeId;
    else policy.provider = assigned.provider;
    policy.reasons.push('Current message explicitly names this executor; normal routing constraints still apply.');
  }
  if (policy.excludeRuntimeIds.length) policy.reasons.push('Current message explicitly excludes these executors.');

  if (choices) {
    if (policy.permissionMode === 'read-only' && choices.project_access === 'write')
      conflict('Model project-access judgment conflicts with the explicit read-only instruction.');
    if (policy.prohibitCommands && choices.run_commands === 'yes')
      conflict('Model command judgment conflicts with the explicit execution prohibition.');
    if (commandRequested && choices.run_commands === 'no')
      conflict('Model command judgment missed an explicit request to run tests or commands.');
    if (browserRequested && choices.browser_use === 'no')
      conflict('Model browser judgment missed an explicit action on a logged-in webpage.');
    if (
      attachmentRequested &&
      !ignoredAttachments &&
      state.attachments.length &&
      choices.input_modality === 'text' &&
      state.attachments.some((attachment) => /image|audio|video/iu.test(attachment.kind + ' ' + attachment.mime_type))
    )
      conflict('Model input-modality judgment conflicts with an explicit request to inspect attached media.');
    if (
      (choices.executor_intent === 'assign' ||
        choices.executor_intent === 'reassign' ||
        choices.executor_intent === 'exclude') &&
      !assignments.size &&
      !policy.excludeRuntimeIds.length
    )
      conflict('Model executor intent lacks an unambiguous current-message instruction.');
    if (!policy.conflicts.some((item) => /Model (?:command|input-modality|browser) judgment/.test(item))) {
      const category = {
        conversation: 'other',
        coding: 'code',
        research: 'research',
        writing: 'writing',
        translation: 'translation',
        data_analysis: 'code',
        automation: 'code',
        media: choices.input_modality === 'image' && choices.media_output === 'none' ? 'vision' : 'other',
      }[choices.task_type as Exclude<typeof choices.task_type, 'mixed' | 'unclear'>];
      if (category)
        policy.category = {
          id: category,
          confidence: 'low',
          reason: 'Laya suggestion; existing strict rules and explicit selections take precedence.',
        };
      if (choices.difficulty !== 'unclear') {
        if (!input.model)
          policy.suggestedTier = { simple: 'light', standard: 'standard', complex: 'strong' }[
            choices.difficulty
          ] as LayaPolicy['suggestedTier'];
        if (!input.effort)
          policy.suggestedEffort = { simple: 'low', standard: 'medium', complex: 'high' }[
            choices.difficulty
          ] as LayaPolicy['suggestedEffort'];
      }
      if (choices.difficulty === 'unclear') {
        if (input.choice) applyChoice(input.choice);
      } else if (policy.suggestedTier) {
        policy.why = { tier: policy.suggestedTier, cause: 'judged' };
        policy.tierBasis = `内置判断拿不准，问了 Task Router：${tierNames[policy.suggestedTier]}档`;
      }
      if (choices.orchestration) policy.suggestedOrchestration = choices.orchestration;
      if (choices.schedule_intent) policy.suggestedScheduleIntent = choices.schedule_intent;
    } else if (input.choice) applyChoice(input.choice);
  } else if (input.choice) applyChoice(input.choice);
  else policy.reasons.push('No model judgment and no built-in one; ordinary routing applies.');
  // Only work whose size nobody can see gets the precaution: a message cut to fit, or a brief that cannot be read.
  // A model that is busy, slow or offline is not a reason to spend the strongest model: this computer has answered.
  // A tier the user picked, or one raised after a failure, was not a guess at the size.
  if ((compacted || input.briefUnreadable) && (input.choice?.why.cause ?? 'judged') === 'judged') {
    policy.needsAssessment = true;
    policy.reasons.push(
      compacted
        ? 'Classifier input was compacted; use provisional strong/high advice and assess the full request in parallel.'
        : 'The referenced brief cannot be read; treat the task as an implementation of unknown size: provisional strong/high advice and a parallel assessment.',
    );
    policy.why = unreadableBrief;
    policy.tierBasis = '任务大小看不全，先按高能力档处理';
    if (!input.model) policy.suggestedTier = 'strong';
    if (!input.effort) policy.suggestedEffort = input.choice?.effort === 'xhigh' ? 'xhigh' : 'high';
  }
  policy.applied = !!(
    policy.runtimeId ||
    policy.provider ||
    policy.excludeRuntimeIds.length ||
    policy.permissionMode ||
    policy.prohibitCommands ||
    policy.category ||
    policy.suggestedTier ||
    policy.suggestedEffort
  );
  return policy;
}
