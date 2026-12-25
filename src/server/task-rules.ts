import { isSelfContainedChat, isSimpleFileLookup } from './planning-policy.ts';

/**
 * The built-in difficulty rules: a hard rule settles a request outright, soft rules add points and the total picks a
 * tier. They read the current message only, take well under a millisecond and send nothing anywhere. An even
 * split is `close`, and only then is the Task Router model worth asking.
 */
export type RuleTier = 'light' | 'standard' | 'strong';
export type TaskRuleResult = {
  tier: RuleTier;
  /** `sure`: far enough from the next tier to dispatch without a second opinion. */
  confidence: 'sure' | 'close';
  points?: number;
  /** The rules that decided, strongest first, in the words the UI shows. */
  reasons: string[];
};

type Facts = { text: string; size: number; steps: number; paths: number; folders: number };
type SoftRule = { id: string; label: string; points: number; test: (facts: Facts) => boolean };

const latinWord = /[\p{Script=Latin}\d][\p{Script=Latin}\d'’_-]*/gu;
const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;
/** A Chinese character carries about as much as 0.6 of a Latin word, so one scale serves both. */
const sizeOf = (text: string) =>
  Math.round((text.match(cjk)?.length ?? 0) * 0.6 + (text.replace(cjk, ' ').match(latinWord)?.length ?? 0));
const pathToken = /(?:[\p{L}\p{N}_.@-]+\/)+[\p{L}\p{N}_.@-]*|\b[\p{L}\p{N}_-]+\.[a-z][a-z0-9]{1,5}\b/giu;

/** Each verb family counts once: "check, then check again" is one kind of step. */
const stepFamilies = [
  /修复|修掉|修好|\bfix\b|\brepair\b|\bcorrige[rz]?\b/iu,
  /修改|改成|改为|更新|替换|调整|\b(?:change|update|edit|modify|replace|adjust|bump)\b|\b(?:modifie[rz]?|remplace[rz]?|mets? à jour)\b/iu,
  /新增|添加|加上|实现|开发|接入|\b(?:add|implement|build|create|introduce|integrate)\b|\b(?:ajoute[rz]?|implémente[rz]?|crée[rz]?)\b/iu,
  /删除|移除|清理|\b(?:delete|remove|clean up|drop)\b|\bsupprime[rz]?\b/iu,
  /运行|跑(?:一下|完|通)?|执行|\b(?:run|execute|re-?run)\b|\b(?:lance[rz]?|exécute[rz]?)\b/iu,
  /测试|\b(?:tests?|pytest|vitest|jest)\b/iu,
  /分析|\banaly[sz]e|\banalys(?:e|is|er|ez)\b/iu,
  /比较|对比|\bcompar(?:e|ing|ison|er|ez)\b/iu,
  /查(?:一下|询|清|找|查)|联网|搜索|检索|调研|\b(?:search|look up|find|research|investigate)\b|\b(?:cherche[rz]?|recherche)\b/iu,
  /核对|核实|验证|审校|审核|复核|\b(?:verif\w+|double-check|fact-check|cross-check)\b|\bvérifi\w+/iu,
  /总结|汇总|概括|整理|\b(?:summar\w+|recap|compile|organi[sz]e)\b|\b(?:résume[rz]?|synthèse)\b/iu,
  /写(?:一|出|成|份|篇|个|好)|撰写|起草|\b(?:write|draft|rewrite)\b|\b(?:rédige[rz]?|écris|écrire)\b/iu,
  /图表|表格|柱状图|折线图|幻灯片|\b(?:chart|table|slides?|deck|spreadsheet|dashboard)\b|\b(?:tableau|graphique|présentation)\b/iu,
  /计算|统计|\b(?:calculate|compute|estimate)\b|\bcalcule[rz]?\b/iu,
  /设计|方案|\b(?:design|propose|plan)\b|\b(?:conçois|propose[rz]?)\b/iu,
  /翻译|译成|\btranslat\w+\b|\btradui\w+\b/iu,
  /审查|评审|\breview\b|\brelecture\b/iu,
];

const hardLight: Array<{ label: string; test: (facts: Facts) => boolean }> = [
  { label: '问候或照着复述', test: ({ text }) => isSelfContainedChat(text) },
  { label: '只找或只读一个文件', test: ({ text }) => isSimpleFileLookup(text) },
];
const hardStrong: Array<{ label: string; test: (facts: Facts) => boolean }> = [
  { label: '涉及 5 个以上文件', test: ({ paths, text }) => Math.max(paths, statedFiles(text)) >= 5 },
];
const statedFiles = (text: string) =>
  Math.max(0, ...[...text.matchAll(/(\d+)\s*个?\s*(?:files?\b|文件|fichiers\b)/giu)].map((match) => Number(match[1])));

const listItems = (text: string) => (text.match(/^[ \t]*(?:\d+[.)、][ \t]*|[-*+][ \t]+)\S/gm) ?? []).length;

const hardSubject =
  /架构|重构|分布式|跨服务|并发|迁移|协议|一致性|\b(?:architect\w*|refactor\w*|distributed|concurren\w*|migrat\w+|protocol|scheduler|consistency)\b/iu;
const makes =
  /(?:实现|开发|搭建|做|写)(?:一个|个|一套|一份|一篇)|评审|审查|\b(?:implement|build|develop|design|review)\b|\bwrite (?:a|an|the)\b[^.\n]{0,30}\b(?:guide|report|script|spec|essay|plan)\b|\bbenefits and risks\b|优缺点|利弊/iu;

export const softRules: SoftRule[] = [
  {
    id: 'risk',
    label: '涉及权限或数据迁移',
    points: 3,
    test: ({ text }) =>
      /分布式|跨服务|多服务|故障(?:恢复|切换|转移)|兼容(?:旧|老)|消息协议|持久化|越权|租户|隔离|拆库|分库|主键|外键|回滚|一致性|幂等|缓存(?:击穿|失效|雪崩)|迁移|内存泄漏|死锁|竞态|合规|\b(?:distributed|several services|across services|failover|(?:crash|failure|process) recovery|recovery|backward compatib\w+|preserving compatibility|leases?|tenant|isolation|rollback|roll back|backfill|consistency|idempoten\w*|invariant|memory leak|migrat\w+|compliance|audit|vulnerabilit\w+|bisect)\b|\b(?:audit|fuite mémoire|failles?|conformité)\b/iu.test(
        text,
      ),
  },
  {
    id: 'investigate',
    label: '要自己查明原因',
    points: 2,
    test: ({ text }) =>
      /排查|查明|定位(?:原因|问题)|找出(?:原因|为什么|哪)|为什么(?:会|变|突然)|(?:为什么|为何|怎么)[^。？?\n]{0,16}(?:慢|卡|报错|失败|打不开|崩|不显示|不生效|没反应)|\b(?:investigate|dig (?:into|through)|figure out|diagnos\w+|track down|find out)\b|\bwhy (?:does|do|is|are|did|has)\b[^.?\n]{0,60}\b(?:slow(?:ly)?|fail\w*|crash\w*|break\w*|broken|errors?|hang\w*|stuck|freez\w+|missing)\b|\bpourquoi\b[^.?\n]{0,60}\b(?:lente?s?|échoue\w*|plante|erreurs?|bloqué\w*)\b|\b(?:enquête|d'où vient)\b/iu.test(
        text,
      ),
  },
  {
    id: 'improve',
    label: '要改得更好',
    points: 2,
    test: ({ text }) =>
      /把[^。\n]{1,30}(?:做|弄|调|改|变)得?(?:更|好看|清爽|简洁|流畅)|\bmake (?:the|this|our|my)\b[^.\n]{1,40}\b(?:look|feel|clearer|calmer|cleaner|faster|simpler|better|easier)\b|\brends?\b[^.\n]{1,40}\bplus\b/iu.test(
        text,
      ),
  },
  {
    id: 'recheck',
    label: '结果要再核对',
    points: 1,
    test: ({ text }) =>
      /核对|核实|核查|复核|矛盾|\b(?:double[- ]check|verify|verified|fact[- ]check|contradict\w*)\b|\bvérifi\w+/iu.test(
        text,
      ),
  },
  {
    id: 'budget-plan',
    label: '有预算和日程的安排',
    points: 3,
    test: ({ text }) =>
      /预算|\bbudget\b|[$€¥]\s?\d|\d+\s?(?:万|k\b|€)/iu.test(text) &&
      /行程|流程|场地|酒店|住宿|报价|\b(?:venue|hotel|lodges?|flights?|quotes?|itinerary|offsite|schedule|agenda)\b|\b(?:hôtel|lieux?|hébergement|horaires|devis)\b/iu.test(
        text,
      ),
  },
  {
    id: 'material',
    label: '要读附件或录音录像',
    points: 1,
    test: ({ text }) =>
      /附件|录屏|录音|录像|\.(?:pdf|docx?|xlsx?|pptx?|csv|mp4|wav)\b|\b(?:attached|attachment|recording|recorded|pdf|spreadsheet|screenshot|clip)\b|\b(?:ci-joint\w*|pièce jointe|joint|enregistr\w+)\b/iu.test(
        text,
      ),
  },
  {
    id: 'recurring',
    label: '定时重复的任务',
    points: 1,
    test: ({ text }) =>
      /每(?:天|日|周|月|个|晚|早)|\b(?:every (?:day|morning|night|evening|week|month|monday|friday|sunday)|daily|weekly|nightly)\b|\b(?:chaque|tous les|toutes les|quotidien\w*)\b/iu.test(
        text,
      ),
  },
  {
    id: 'remind',
    label: '一条提醒',
    points: -2,
    test: ({ text }) => /提醒(?:我|一下)|\bremind me\b|\brappelle[- ]moi\b/iu.test(text),
  },
  {
    id: 'two-outputs',
    label: '要交付两样东西',
    points: 2,
    test: ({ text }) =>
      /(?:再|另外|分别|同时|然后|最后|并)[^。\n]{0,24}(?:生成|写|做|画|出|合成|整理|给|翻译|改|排)|\b(?:and (?:then|separately|also)|then|separately|both files|as well as)\b|\b(?:puis|ensuite|séparément|deux versions)\b/iu.test(
        text,
      ),
  },
  {
    id: 'structured',
    label: '有明确的格式或数量要求',
    points: 1,
    test: ({ text }) =>
      /分[两二三四五六]块|三个方面|[三四五六七八九十\d]+\s*(?:条|点|个部分|章|页|镜)|保留[^。]{0,12}(?:格式|逻辑|功能)|\b(?:(?:three|four|five|six|seven|eight|\d+)[- ](?:page|shot|bullet|point|section|slide|paragraph|suspect)s?|in terms of|keep(?:ing)? the)\b|\b(?:en (?:trois|quatre|cinq) points)\b/iu.test(
        text,
      ),
  },
  {
    id: 'size-s',
    label: '一两句话',
    points: -1,
    // A short sentence about a hard subject is still hard work: brevity only makes small things smaller.
    test: ({ size, text }) => size < 18 && !hardSubject.test(text) && !makes.test(text),
  },
  { id: 'makes', label: '要做出一样东西', points: 1, test: ({ text }) => makes.test(text) },
  { id: 'size-m', label: '描述较长', points: 1, test: ({ size }) => size >= 32 && size < 55 },
  { id: 'size-l', label: '描述很长', points: 2, test: ({ size }) => size >= 55 },
  { id: 'steps-2', label: '有两类操作', points: 1, test: ({ steps }) => steps === 2 },
  { id: 'steps-3', label: '有三类以上操作', points: 2, test: ({ steps }) => steps >= 3 },
  { id: 'folders', label: '跨多个目录或模块', points: 2, test: ({ folders }) => folders >= 2 },
  {
    id: 'cross',
    label: '前后端或多模块一起改',
    points: 3,
    test: ({ text }) =>
      /跨模块|多个模块|多个文件|前后端|从前到后|整个(?:项目|仓库|代码库)|所有模块|两边对齐|\b(?:end[- ]to[- ]end|multi[- ]module|multiple (?:files|modules|packages)|across (?:the|all|many|multiple|every)|monorepo|whole (?:repo|codebase|project)|both (?:the )?(?:client|server|front))\b|\b(?:tout le dépôt|plusieurs modules|front et (?:le )?back)\b/iu.test(
        text,
      ),
  },
  {
    id: 'deep',
    label: '要求深入或完整',
    points: 3,
    test: ({ text }) =>
      /深入|全面|详尽|根因|系统性|完整(?:的)?(?:方案|报告|流程|商业计划|调研)|综述|白皮书|\b(?:in[- ]depth|deep[- ]dive|thorough(?:ly)?|comprehensive|exhaustive|root[- ]cause|literature review|research review|white ?paper|full (?:audit|report|analysis))\b|\b(?:approfondi\w*|audit complet|veille complète|livre blanc|dossier complet|étude complète)\b/iu.test(
        text,
      ),
  },
  {
    id: 'architecture',
    label: '架构或安全方面的改动',
    points: 4,
    test: ({ text }) =>
      /架构|重构|重新设计|数据库迁移|并发|死锁|竞态|支付(?:处理|流程)|认证(?:模块|流程|系统)|安全审(?:计|查)|\b(?:architect\w*|refactor\w*|redesign|re-?architect|concurren\w*|deadlock|race condition|database migration|security (?:audit|review)|threat model)\b|\b(?:refonte|failles? de sécurité|architectur\w*)\b/iu.test(
        text,
      ),
  },
  {
    id: 'second',
    label: '要求另外独立核对',
    points: 2,
    test: ({ text }) =>
      /独立(?:核对|核查|复核|审查|验证)|另(?:外)?(?:找|安排|请)[^。]{0,12}(?:审|核|查)|逐条(?:核|检|查)|分头|并行|分别交给|交叉(?:核|验)|\b(?:independent(?:ly)? (?:check|review|verif\w+|audit\w*)|separate(?:ly)? (?:check|review|verif\w+)|second (?:reviewer|pass|agent)|in parallel|one agent|cross[- ]check|find original papers)\b|\b(?:relecteur|vérificateur|en parallèle|contre-vérifi\w+|indépendamment)\b/iu.test(
        text,
      ),
  },
  {
    id: 'sources',
    label: '要多处来源对照',
    points: 1,
    test: ({ text }) =>
      /来源|出处|官方(?:数据|发布|条款|文档)|多方|几家|三家|\b(?:sources?|citations?|cite|official (?:docs?|data|terms)|several|vendors?)\b|\b(?:sources? (?:sérieuses|fiables|officielles)|plusieurs)\b/iu.test(
        text,
      ),
  },
  {
    id: 'compare',
    label: '要比较或权衡',
    points: 1,
    test: ({ text }) =>
      /比较|对比|权衡|评估|选型|取舍|\b(?:compar\w+|trade[- ]offs?|evaluat\w+|assess|versus|vs\.?|benchmark)\b|\bcomparatif\b/iu.test(
        text,
      ),
  },
  {
    id: 'analysis',
    label: '要分析数据或材料',
    points: 1,
    test: ({ text }) =>
      /分析|趋势|异常|同比|环比|透视|占比|均值|报表|\b(?:analy[sz]\w*|trend|anomal\w+|pivot|yoy|average|spreadsheet|csv|rate)\b|\b(?:tendance|moyenne|budget|analys\w*)\b/iu.test(
        text,
      ),
  },
  {
    id: 'code-change',
    label: '要改代码',
    points: 1,
    test: ({ text, paths }) =>
      /(?:修复|修改|实现|新增|添加|改|重写|接入|升级)[^。\n]{0,40}(?:代码|函数|组件|接口|项目|页面|模块|脚本|bug|测试)|\b(?:fix|implement|add|refactor|upgrade|bump|port|support)\b[^.\n]{0,80}\b(?:code|function|component|api|project|module|script|bug|tests?|repo|endpoint|page|package|config)\b/iu.test(
        text,
      ) ||
      (paths > 0 && /修|改|实现|添加|\b(?:fix|change|add|update|implement|rename)\b/iu.test(text)),
  },
  {
    id: 'verify',
    label: '改完还要跑测试',
    points: 1,
    test: ({ text }) =>
      /(?:跑|运行|执行)[^。\n]{0,20}(?:测试|test|build|构建|检查)|补(?:上)?(?:单元)?测试|\b(?:run|pass|re-?run)\b[^.\n]{0,40}\b(?:tests?|build|suite|lint|typecheck)\b|\blance\w*[^.\n]{0,40}\btests?\b/iu.test(
        text,
      ),
  },
  {
    id: 'direct',
    label: '直接就能答的小事',
    points: -2,
    test: ({ text, size }) =>
      size < 40 &&
      /翻译|译成|译为|提醒我|改名|重命名|拼写|错别字|格式化|什么意思|是什么|润色|一句话|tl;?dr|\b(?:translate|remind me|rename|typo|spelling|format|what(?:'s| is| does)|define|meaning|one sentence|in one line|convert)\b|\b(?:traduis|rappelle-moi|c'est quoi|qu'est-ce|une phrase|corrige l)\b/iu.test(
        text,
      ),
  },
  {
    id: 'reply-only',
    label: '只要回答',
    points: -1,
    test: ({ text }) =>
      /(?:只|仅)(?:要|需|展示|给|返回|回答|输出|读|看)|不(?:要|用|需要)(?:实际)?(?:运行|执行|修改|联网)|别(?:运行|执行|改|联网)|直接(?:贴|写)在回复|\b(?:only|just)\b[^.\n]{0,30}\b(?:return|reply|answer|show|give|explain|the)\b|\b(?:do not|don't|without)\b[^.\n]{0,20}\b(?:run|execut\w+|edit|modify|browse)\b|\b(?:seulement|uniquement|ne lance pas)\b/iu.test(
        text,
      ),
  },
  {
    id: 'media',
    label: '生成一张图或一段音频',
    points: -1,
    test: ({ text }) =>
      /(?:生成|画|做|制作)(?:一|个|张|段|幅)[^。]{0,24}(?:图|壁纸|海报|头像|音频|配乐|音乐)|\b(?:generate|create|make|draw)\b[^.\n]{0,60}\b(?:image|wallpaper|poster|icon|avatar|audio|music|loop)\b/iu.test(
        text,
      ),
  },
];

/** Tier boundaries on the points total: `standard` from here, `strong` from here. */
export const tierBounds = { standard: 1, strong: 6 };
/**
 * Totals where a third or more of the synthetic labelled questions needed the tier above, or where the top tier was
 * wrong as often as right, so a second opinion pays. Elsewhere mistakes are mostly one tier too high: a small cost.
 */
const undecided = new Set([0, 4, 5, 6]);

function facts(content: string): Facts {
  const text = content.trim();
  const paths = [...new Set((text.match(pathToken) ?? []).map((path) => path.toLowerCase()))];
  return {
    text,
    size: sizeOf(text),
    steps: stepFamilies.filter((family) => family.test(text)).length,
    paths: paths.length,
    folders: new Set(paths.filter((path) => path.includes('/')).map((path) => path.split('/').slice(0, 2).join('/')))
      .size,
  };
}

/** Without a second opinion, a request on the edge of `light` gets the ordinary tier: guessing low costs a redo. */
export const settledTier = (result: TaskRuleResult): RuleTier =>
  result.confidence === 'close' && result.tier === 'light' ? 'standard' : result.tier;

/** Thinking effort that goes with each tier when nobody chose one. */
export const tierEffort = { light: 'low', standard: 'medium', strong: 'high' } as const;

/** The one-line explanation shown in the trace. */
const tierNames = { light: '轻量', standard: '常规', strong: '高能力' } as const;
export const tierBasis = (rules: TaskRuleResult, model?: RuleTier) =>
  model
    ? `内置规则拿不准，问了 Task Router：${tierNames[model]}档`
    : `内置规则定级：${tierNames[settledTier(rules)]}档（${rules.reasons.join('、')}）`;

/**
 * `before`: the task this message goes on with, when there is one. The larger of the two counts: "now add the missing
 * checks" is part of the big job, and staying on its model also keeps the chat's prompt cache.
 */
export function judgeByRules(content: string, before?: string): TaskRuleResult {
  const own = judgeText(content);
  if (before?.trim()) {
    const earlier = judgeText(before);
    if (rank[earlier.tier] > rank[own.tier])
      return { ...earlier, reasons: ['接着上一件事', ...earlier.reasons].slice(0, 3) };
    return own;
  }
  if (!carriesOn.test(content.trim()) || rank[own.tier] > 0) return own;
  return { ...own, confidence: 'close', reasons: ['接着上一件事'] };
}

function judgeText(content: string): TaskRuleResult {
  const known = facts(content);
  const light = hardLight.find((rule) => rule.test(known));
  if (light) return { tier: 'light', confidence: 'sure', reasons: [light.label] };
  const strong = hardStrong.find((rule) => rule.test(known));
  if (strong) return { tier: 'strong', confidence: 'sure', reasons: [strong.label] };
  const matched = softRules.filter((rule) => rule.test(known));
  const points = matched.reduce((sum, rule) => sum + rule.points, 0);
  // Small things add up: a list of them is ordinary work, whatever each one would be alone.
  if (points < tierBounds.standard && listItems(known.text) >= 2)
    return { tier: 'standard', confidence: 'sure', points, reasons: ['一次列出多件事'] };
  const tier: RuleTier = points >= tierBounds.strong ? 'strong' : points >= tierBounds.standard ? 'standard' : 'light';
  // Reasons that pushed towards the chosen tier come first; the opposite ones would only confuse the reader.
  const reasons = matched
    .filter((rule) => (tier === 'light' ? rule.points < 0 : rule.points > 0))
    .sort((a, b) => Math.abs(b.points) - Math.abs(a.points))
    .map((rule) => rule.label);
  return {
    tier,
    confidence: undecided.has(points) ? 'close' : 'sure',
    points,
    reasons: reasons.length ? reasons.slice(0, 3) : ['没有明显的难度信号'],
  };
}

/** "Keep going", "finish it": the size and the kind of work are in the message before, not in these words. */
export const carriesOn =
  /^(?:请|那就|好(?:的)?[，,]?\s*|行[，,]?\s*)?(?:继续|接着|往下)|^(?!.*(?:怎么|如何|怎样|[?？]))[^。\n]{0,12}(?:做完|改好|弄好|搞定|做好|补完|收尾)(?![听看])[^。\n]{0,4}$|^(?:ok(?:ay)?[,.]?\s*|yes[,.]?\s*|please\s+)?(?:continue|go (?:on|ahead)|keep going|carry on|finish (?:it|this|that|the rest)|do (?:it|that|the rest))\b|^(?:oui[,.]?\s*)?(?:continue[rz]?|vas-y|termine[rz]?)\b/iu;
const rank = { light: 0, standard: 1, strong: 2 } as const;

/** Words that say "do not", so "不要运行" is never read as a request to run something. */
const negated =
  /(?:不要|不用|无需|不必|别|禁止|不许|暂不|先不|不)(?:再|实际|真正|直接|擅自)?[^，。！？；,.;!?\n]{0,24}|\b(?:do not|don['’]t|never|without|no need to|rather than|instead of)\b[^,.;!?\n]{0,60}|\b(?:ne|sans)\b[^,.;!?\n]{0,50}/giu;
const changes =
  /把[^。\n]{1,30}(?:做|弄|调|改|变)得?(?:更|好看|清爽|简洁|流畅)|修复|修好|修掉|修正|修改|改成|改为|改掉|改名|重命名|替换|更新|新增|添加|加上|加个|实现|接入|升级|删除|移除|清理|迁移|重构|写入|保存(?:到|为)|整理|合并|拆成|提交|\bmake (?:the|this|our|my)\b[^.\n]{1,40}\b(?:look|feel|clearer|calmer|cleaner|faster|simpler|better|easier)\b|\b(?:fix|change|rename|replace|update|add|implement|integrate|upgrade|bump|delete|remove|clean up|migrate|refactor|save|patch|commit|convert|port|merge)\b|\b(?:corrige[rz]?|modifie[rz]?|remplace[rz]?|ajoute[rz]?|implémente[rz]?|supprime[rz]?|renomme[rz]?)\b/iu;
const projectThing =
  /项目|仓库|代码库|文件夹|目录|文件|组件|模块|页面|接口|配置|依赖|脚本|测试|分支|数据库|界面|按钮|导航|\b(?:project|repo\w*|codebase|folder|director(?:y|ies)|files?|component|module|page|endpoint|config\w*|dependenc\w+|scripts?|tests?|branch|database|button|package)\b|\b(?:projet|dépôt|fichiers?|dossier|composant|branche)\b/iu;
const runs =
  /(?:运行|执行|跑)(?!时|效率|速度|器|经过|结果)|安装|部署|启动|编译|\b(?:run|execute|install|deploy|launch|compile|npm|pnpm|pytest|docker|ffmpeg|bisect)\b|\b(?:lance[rz]?|exécute[rz]?|installe[rz]?)\b/iu;
const operates =
  /(?:点击|点开|打开|登录|填写|提交|勾选|下载|预订|值机)[^。\n]{0,30}(?:网页|网站|页面|后台|浏览器|表单|控制台|按钮|官网)?|已(?:经)?(?:登录|打开)|\b(?:click|log ?in(?:to)?|signed[- ]in|logged[- ]in|fill (?:in|out)|submit|book|download)\b|\b(?:connecte-toi|clique|déjà connecté|réserve[rz]?|télécharge[rz]?)\b/iu;
const renders =
  /(?:生成|画|绘制|制作|合成|朗读|剪(?:辑|成)?|导出|配)[^。\n]{0,30}(?:图|壁纸|海报|头像|插画|音频|语音|配音|音乐|视频|成片|镜头|字幕|MP4|WAV)|(?:图|照片|视频)[^。\n]{0,16}(?:修|抠|换|裁|去掉|调亮)|\b(?:generate|create|make|draw|render|synthesi[sz]e|design|produce|edit|retouch|mask)\b[^.\n]{0,80}\b(?:images?|wallpaper|poster|icon|avatar|illustration|photo|audio|voice|speech|music|loop|video|clip|png|wav|mp4)\b|\b(?:génère|crée|dessine)\b[^.\n]{0,60}\b(?:image|affiche|logo|vidéo|audio|illustration)\b/iu;
const replyOnly =
  /(?:贴|写|放|回复)在?(?:回复|这里|聊天)|直接(?:回复|贴)|只(?:要文案|返回|回答|解释|给出)|\b(?:in (?:your|the) reply|paste (?:it|them)|only (?:explain|reply|return))\b/iu;
const codePath = /\/|\.(?:[cm]?[jt]sx?|py|go|rs|css|html|json|ya?ml|toml|sh|ps1|sql|md)$/i;

/** "The button is broken" is a request to mend it, not a remark. */
const complaint =
  /坏了|坏掉|失灵|(?:不|没)(?:工作|生效|反应)了?|(?:打不开|用不了|不能用)了|\b(?:is|are|got|seems?) (?:broken|not working)\b|\b(?:doesn['’]?t|does not|stopped|no longer) work(?:s|ing)?\b|\b(?:est|sont) cassée?s?\b|\bne (?:marche|fonctionne) (?:pas|plus)\b/iu;

/** Whether the words ask for something to be done (files, commands, a web page, media) or only for an answer. */
export function handlingByRules(content: string): 'reply' | 'task' {
  if (replyOnly.test(content)) return 'reply';
  const wanted = content.replace(negated, ' ');
  const inProject =
    projectThing.test(wanted) || [...content.matchAll(pathToken)].some((match) => codePath.test(match[0]));
  return carriesOn.test(content.trim()) ||
    (changes.test(wanted) && inProject) ||
    runs.test(wanted) ||
    operates.test(wanted) ||
    renders.test(wanted) ||
    (complaint.test(content) && !/[?？]/.test(content))
    ? 'task'
    : 'reply';
}
