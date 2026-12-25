import { isSelfContainedChat, isSimpleFileLookup } from './planning-policy.ts';

/**
 * What can be read off a message without a model: signs of hard or easy work, each with the words the interface shows.
 * difficulty.ts weighs them together with the wording; nothing here leaves the computer.
 */
export type Facts = { text: string; size: number; steps: number; paths: number; folders: number };
/** `points`: how much a sign says about size by itself; used to sum up the message before this one. */
type Sign = { id: string; label: string; points: number; test: (facts: Facts) => boolean };

const latinWord = /[\p{Script=Latin}\d][\p{Script=Latin}\d'’_-]*/gu;
const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;
/** A Chinese character carries about as much as 0.6 of a Latin word, so one scale serves both. */
const sizeOf = (text: string) =>
  Math.round((text.match(cjk)?.length ?? 0) * 0.6 + (text.replace(cjk, ' ').match(latinWord)?.length ?? 0));
// Each of these starts only where a run begins: from every character of an unbroken 50,000, it would take a minute.
const pathToken =
  /(?<![\p{L}\p{N}_.@-])(?:[\p{L}\p{N}_.@-]+\/)+[\p{L}\p{N}_.@-]*|\b[\p{L}\p{N}_-]{1,100}\.[a-z][a-z0-9]{1,5}\b/giu;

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

/** Requests whose whole text fixes the answer: every one of them in the labelled messages was light work. */
export const quickRequest = (text: string): string | undefined =>
  isSelfContainedChat(text) ? '问候或照着复述' : isSimpleFileLookup(text) ? '只找或只读一个文件' : undefined;
const statedFiles = (text: string) =>
  Math.max(
    0,
    ...[...text.matchAll(/(?<!\d)(\d+)\s*(?:个\s*)?(?:files?\b|文件|fichiers\b)/giu)].map((match) => Number(match[1])),
  );
export const manyFiles = ({ paths, text }: Facts) => Math.max(paths, statedFiles(text)) >= 5;

export const listItems = (text: string) => (text.match(/^[ \t]*(?:\d+[.)、][ \t]*|[-*+][ \t]+)\S/gm) ?? []).length;

const hardSubject =
  /架构|重构|分布式|跨服务|并发|迁移|协议|一致性|\b(?:architect\w*|refactor\w*|distributed|concurren\w*|migrat\w+|protocol|scheduler|consistency)\b/iu;
const makes =
  /(?:实现|开发|搭建|做|写)(?:一个|个|一套|一份|一篇)|评审|审查|\b(?:implement|build|develop|design|review)\b|\bwrite (?:a|an|the)\b[^.\n]{0,30}\b(?:guide|report|script|spec|essay|plan)\b|\bbenefits and risks\b|优缺点|利弊/iu;

export const signs: Sign[] = [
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
      /预算|\bbudget\b|[$€¥]\s?\d|(?<!\d)\d+\s?(?:万|k\b|€)/iu.test(text) &&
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
      /分[两二三四五六]块|三个方面|(?<![三四五六七八九十\d])[三四五六七八九十\d]+\s*(?:条|点|个部分|章|页|镜)|保留[^。]{0,12}(?:格式|逻辑|功能)|\b(?:(?:three|four|five|six|seven|eight|\d+)[- ](?:page|shot|bullet|point|section|slide|paragraph|suspect)s?|in terms of|keep(?:ing)? the)\b|\b(?:en (?:trois|quatre|cinq) points)\b/iu.test(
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

/** A text without these characters at its end. A loop: a pattern anchored there reads a long run of them again and again. */
export function withoutEnd(text: string, characters: string): string {
  let end = text.length;
  while (end > 0 && characters.includes(text[end - 1]!)) end--;
  return text.slice(0, end);
}

export function facts(content: string): Facts {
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

/** "Keep going", "finish it": the size and the kind of work are in the message before, not in these words. */
export const carriesOn =
  /^(?:请|那就|好(?:的)?[，,]?\s*|行[，,]?\s*)?(?:[继繼][续續]|接[着著]|往下)|^(?!.*(?:怎么|如何|怎样|[?？]))[^。\n]{0,12}(?:做完|改好|弄好|搞定|做好|补完|收尾)(?![听看])[^。\n]{0,4}$|^(?:ok(?:ay)?[,.]?\s*|yes[,.]?\s*|please\s+)?(?:continue|go (?:on|ahead)|keep going|carry on|finish (?:it|this|that|the rest)|do (?:it|that|the rest))\b|^(?:oui[,.]?\s*)?(?:continue[rz]?|vas-y|termine[rz]?)\b|^(?!.*[?？]).{0,16}(?:(?:从头|重新|再)[^。\n]{0,4}(?:完成|做|执行)[^。\n]{0,4}上一?[条个次][^。\n]{0,8}(?:任务|请求|要求)|上一?[条个次][^。\n]{0,6}(?:任务|请求|要求)[^。\n]{0,2}(?:从头|重新|再)[^。\n]{0,3}(?:做|完成|执行)|\b(?:redo|finish|complete|restart|repeat|resume)\b[^.\n]{0,12}\b(?:last|previous) (?:task|request|prompt|message)\b)/iu;

const acks =
  /好|[的了啦哈呀啊你您嗯行]|收到|明白|知道|可以|[没沒][问問][题題]|👍|👌|✅|\b(?:ok(?:ay)?|yes|good|fine|sounds good|works for me|lgtm|got it|(?:it |that |this )?looks (?:good|great|perfect)|all good|oui|d['’]accord|très bien)(?![\p{L}\p{N}])/u
    .source;
const thanks =
  /(?:非常|十分|太|很|真|多)?(?:感[谢謝]|[谢謝])|辛苦|\b(?:(?:many |thanks |thank you )?(?:thanks|thank you)(?: again)?|thx|cheers|merci|(?:i (?:really )?)?appreciate (?:it|that|this|(?:all )?your help)|much appreciated)(?![\p{L}\p{N}])|🙏/u
    .source;
const praise =
  /(?:非常|十分|太|很|真|挺)?(?:[棒赞讚]|不[错錯]|完美|[厉厲]害|漂亮)|(?:非常|[太很真])好|(?:[终終][于於]|都|已[经經]|[现現]在)?(?:搞定|修好|弄好|解[决決]|[能好]用|可以用)了|ça marche|❤|🎉|🙌|👏|💯|🔥|😊|😍|🥰|😄|😁|\b(?:(?:great|good|nice|awesome|amazing|excellent) (?:job|work|one)|great|perfect|nice|cool|awesome|amazing|excellent|fantastic|wonderful|brilliant|lovely|beautiful|well done|you(?:['’]re| are) (?:the best|great|awesome|amazing)|(?:i )?love (?:it|this|that)|exactly what i (?:needed|wanted)|(?:that|it|this) (?:did it|works|worked|helps|helped|fixed it|solved it)(?: (?:now|great|perfectly|a lot))?|works (?:now|great|perfectly)|parfait|super|génial|excellent|impeccable|nickel|bravo|(?:beau|bon) travail)(?![\p{L}\p{N}])/u
    .source;
const between =
  /(?:[你您]的)?(?:[帮幫]助|[帮幫]忙)|\b(?:a lot|a ton|(?:so|very) much|(?:for )?(?:all )?(?:your|the) (?:quick )?(?:help|time|fix|work)|(?:that|it|this)(?:['’]s| is| was)|now|man|mate|so|very|really|oh|wow|beaucoup|bien|(?:pour )?(?:ton|votre) aide|c['’]est|maintenant)(?![\p{L}\p{N}])/u
    .source;
const only = (...words: string[]) => new RegExp(`^(?:(?:${words.join('|')})[\\s,.!~，。！～️]*)+$`, 'iu');
const has = (words: string) => new RegExp(words, 'iu');
const courtesy = only(thanks, praise, acks, between);
const [praised, said] = [has(`${thanks}|${praise}`), has(`${thanks}|${praise}|${acks}`)];
/** Thanks first: "thanks, that worked", not "yes, thanks" or "好的，辛苦你了". */
const thanksFirst = new RegExp(`^(?!辛苦)(?:oh[\\s,]+)?(?:${thanks})`, 'iu');
/** A greeting, thanks, praise or a bare "ok": what comes after one is about the work before it. */
export const isCourtesy = (text: string) =>
  isSelfContainedChat(text) || (courtesy.test(text.trim()) && said.test(text));
/** After these, "great" and "yes, thanks" mean "go ahead". */
const offer =
  /[?？]|\b(?:if you(?:['’]d)? (?:want|like|prefer|agree)|let me know (?!if (?:you (?:need|have|hit|see|run)|there|any))|i can (?:also|next|then)|si (?:vous|tu) (?:le )?(?:voulez|veux|souhaite[sz]?))\b|(?:需要|要|想|[愿願]意|同意)的[话話]|如果[你您](?:想|[愿願]意|同意|[觉覺]得)|要不要/iu;
/** "Great, thanks" asks for nothing, however hard the work before was, unless the answer before it left something open. */
export const isPraise = (text: string, answer = '') => {
  const words = text.trim();
  if (!courtesy.test(words) || !praised.test(words)) return false;
  return !(thanksFirst.test(words) ? /[?？]/ : offer).test(answer);
};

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
  /(?:点击|(?<![\d一二三四五六七八九十两几整有晚早快差])点开(?!心|会(?!议)|始)|打开|登录|填写|提交|勾选|下载|预订|值机)[^。\n]{0,30}(?:网页|网站|页面|后台|浏览器|表单|控制台|按钮|官网)?|已(?:经)?(?:登录|打开)|\b(?:click|log ?in(?:to)?|signed[- ]in|logged[- ]in|fill (?:in|out)|submit|book|download)\b|\b(?:connecte-toi|clique|déjà connecté|réserve[rz]?|télécharge[rz]?)\b/iu;
const renders =
  /(?:生成|画|绘制|制作|合成|朗读|剪(?:辑|成)?|导出|配)[^。\n]{0,30}(?:图|壁纸|海报|头像|插画|音频|语音|配音|音乐|视频|成片|镜头|字幕|MP4|WAV)|(?:图|照片|视频)[^。\n]{0,16}(?:修|抠|换|裁|去掉|调亮)|\b(?:generate|create|make|draw|render|synthesi[sz]e|design|produce|edit|retouch|mask)\b[^.\n]{0,80}\b(?:images?|wallpaper|poster|icon|avatar|illustration|photo|audio|voice|speech|music|loop|video|clip|png|wav|mp4)\b|\b(?:génère|crée|dessine)\b[^.\n]{0,60}\b(?:image|affiche|logo|vidéo|audio|illustration)\b/iu;
const replyOnly =
  /(?:贴|写|放|回复)在?(?:回复|这里|聊天)|直接(?:回复|贴)|只(?:要文案|返回|回答|解释|给出)|\b(?:in (?:your|the) reply|paste (?:it|them)|only (?:explain|reply|return))\b/iu;
const codePath = /\/|\.(?:[cm]?[jt]sx?|py|go|rs|css|html|json|ya?ml|toml|sh|ps1|sql|md)$/i;

/** "The button is broken" is a request to mend it, not a remark. */
const complaint =
  /坏了|坏掉|失灵|(?:不|没)(?:工作|生效|反应)了?|(?:打不开|用不了|不能用)了|\b(?:is|are|got|seems?) (?:broken|not working)\b|\b(?:doesn['’]?t|does not|stopped|no longer) work(?:s|ing)?\b|\b(?:est|sont) cassée?s?\b|\bne (?:marche|fonctionne) (?:pas|plus)\b/iu;

const namesFile = new RegExp(
  `${pathToken.source}|${/(?<![\w.])\.[a-z]{2,20}(?:rc|ignore|env|config)\b|\b(?:readme|change ?log|dockerfile|makefile|licen[cs]e|docs?)\b/.source}`,
  'iu',
);
const writesIt =
  /[改加删刪补補写寫译譯换換添]|优化|優化|整理|更新|调整|調整|去掉|排版|\b(?:add|append|bump|capitali[sz]e|change|clean|convert|correct|create|delete|drop|edit|fix|format|improve|insert|move|put|remove|rename|replace|reword|rewrite|set|shorten|sort|split|sync|translate|tweak|update|write|ajoute|corrige|modifie|mets|traduis|remplace|supprime|renomme|écris)\b/iu;
const politeQuestion =
  /(?:^|[.!?,;。！？，；] ?)(?:(?:hey|hi|hello|ok(?:ay)?|and|also|so|now|then|please|thanks|great|perfect|last thing)[ ,.!]{1,3}){0,4}(?:(?:can|could|would|will) (?:you|we|u)\b|please\b|mind \w+ing\b|(?:est-ce que )?(?:tu (?:peux|pourrais)|vous (?:pouvez|pourriez)|on peut)\b|(?:peux|pourrais)-tu|(?:pouvez|pourriez)-vous)|请|請|帮我|幫我|麻烦|能不能|能否|(?:可以|能)(?:[帮幫把给給再]|[改加删刪换換调調修补補写寫去])[^\n]{0,40}[吗嗎么麼]|(?:好|行|可以)[吗嗎么麼] ?[?？]$/iu;
/**
 * In a project that a message may change: whether it asks for more than an answer. The small language model's word for
 * the subject tells that best (170 of 181 easy coding requests in public agent logs, the word lists alone 74).
 */
export function worksOnFiles(content: string, category?: string): boolean {
  const text = content.trim().replace(/\s+/gu, ' ');
  if (quickRequest(text) || carriesOn.test(text) || (/[?？]$/.test(text) && !politeQuestion.test(text))) return false;
  return category === 'code' || handlingByRules(text) === 'task' || (namesFile.test(text) && writesIt.test(text));
}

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
