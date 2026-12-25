import type { LayaInference, LayaPolicy, LayaState } from '../shared/laya.ts';
import type { Provider, RouteWhy, RuntimeTarget, Settings } from '../shared/types.ts';
import { agentDirectory, cardsNamed, normalizeAgentName, resolveAgent } from './agent-names.ts';
import { providerNames } from '../shared/delegation.ts';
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
const uncertain =
  /如果|假如|倘若|要不|也许|或许|可能|考虑|是否|还是|或者|能不能|可不可以|\b(?:if|unless|maybe|perhaps|might|whether|or)\b/iu;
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
    .replace(/^\s*>.*$/gm, ' ')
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
const separators = /[，,:：]/u;
const leadIn =
  /^(?:\s|请|請|麻烦|帮我|幫我|你|我们|我想|想|那|就|先|再|直接|改|都|全部|全程|剩下的?|接下来|然后|现在|以后|回答|任务|问题|問題|[这這](?:次|条|步|轮|里|个|個|件事|句|段|题)?|下一步|(?:ok(?:ay)?|now|then|please|just|so|and|instead|can|could|you|let'?s|for|this|the|rest|time|i want|i'd like|to|here|peux-tu|tu peux|maintenant|alors|puis|ensuite)\b|s['’]il te pla[iî]t)*(?:把.{1,40})?$/iu;
const thenWork =
  /^(?!\s*(?:写|寫|做|生成|开发|搭|建|画|改|跑|修复?|实现|优化|设计|调试|测试)(?:出来|好)?的)\s*(?:$|[，,:：)）\]】]|修|实现|开发|优化|设计|生成|调试|测试|搭|建|画|来|來|去|做|写|寫|回答|回复|处理|處理|完成|继续|繼續|执行|跑|改|重|看|查|搜|分析|翻译|翻譯|总结|審|审|帮|幫|给|給|把|将|吧|就|接|负责|負責|试|試|再|(?:to|for|on|instead|please|now|here|and|with|write|answer|do|check|review|fix|look|handle|take|try|finish|continue|explain|run|make|build|implement|refactor|translate|summari[sz]e|search|find|pour|de|et)\b|d['’])/iu;
const asksAbout =
  /什么|什麼|怎么|怎麼|怎样|如何|为何|为什么|為什麼|是不是|哪|多少|几|吗|嗎|呢|\b(?:what|when|how|why|which|who|whether|does|did|is|are|was|should)\b/iu;

/** "Use cursor: pointer", "用 pi 计算": in code and maths these are words, unless spelled as the product or handed the work. */
const everydayUse = /^(?:调用|使用|用|use)\s*(?:cursor|pi)$/;
const handedWork =
  /^\s*(?:$|[，,]?\s*(?:修|改|继续|繼續|回答|处理|處理|看|审|審|写|寫|(?:to )?(?:fix|review|check|finish|continue|answer|write)\b)|(?:for this|instead|please|now)\b)/iu;
/** Words in the names of some cards that people also use for something else: "use Google to look it up". */
const plainWord =
  /^(?:an?|the|my|your|our|it|this|that|ai|api|app|cloud|code|custom|github|google|local|meta|models?|studio|web)$/iu;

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
    ...new Set([
      ...targets.flatMap((target) => [target.label, target.id]),
      ...directory.flatMap((agent) => [agent.label, agent.provider, providerNames[agent.provider]]),
    ]),
  ]
    .filter((name) => normalizeAgentName(name))
    .sort((a, b) => b.length - a.length)
    .map((name) => ({
      name,
      pattern: new RegExp(
        '^' + [...normalizeAgentName(name)].map(escape).join('[\\s·•・\\-_.:：,，()（）\\[\\]【】]*') + '(?![a-z0-9_])',
        'iu',
      ),
    }));
  // "Kimi（月之暗面）" also answers to "Kimi".
  const nameWords = directory
    .flatMap(({ label }) => label.match(/[a-z][a-z0-9]+/giu) ?? [])
    .filter((word) => !plainWord.test(word))
    .map((word) => new RegExp(`^${word}(?![a-z0-9_])`, 'iu'));
  const assignments = new Set<string>();
  const topic = choices?.executor_intent === 'none' || choices?.executor_intent === 'mention_only';
  const clauses = instructionText(state.message, targets)
    .split(/[\n。！？!?；;]|\.(?=\s)/u)
    .map((clause) => currentClause(clause.trim()))
    .filter((clause) => clause && !reference.test(clause));
  let commandRequested = false;
  let browserRequested = false;
  let attachmentRequested = false;
  let ignoredAttachments = false;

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

    const commands =
      /(?:不要|别|禁止|不再|不)(?:再)?(?:使用|调用|用|让)|排除|改派给|改用|换用|换成|交给|委派给|调用|使用|用|让|请|\b(?:do not use|don't use|exclude|switch to|reassign to|assign to|use|ask|n['’]utilise[rz]? pas|utilise[rz]?|(?:demande|confie)[rz]?(?:[- ](?:le|la|ça))? à)\s+|\b(?:let|have)\s+(?=[\w .·-]{2,30}?\s(?:answer|do|check|review|fix|write|look|handle|take|try|finish|continue|explain|run|make|build|implement|refactor|translate|summari[sz]e|search|find)\b)/giu;
    for (const match of clause.matchAll(commands)) {
      const tail = clause.slice(match.index! + match[0].length).trimStart();
      const named = names.find(({ pattern }) => pattern.test(tail));
      const exclude = /不要|别|禁止|不再|^不|排除|do not|don't|exclude| pas\s/iu.test(match[0]);
      const plainOrder = !choices || (topic && exclude);
      // With a model's word for it, any part of a name will do. Without, "use a for loop" is no order for Claude.
      const token = plainOrder
        ? nameWords.map((word) => word.exec(tail)?.[0]).find(Boolean)
        : /^[a-z][a-z0-9_.:-]*/iu.exec(tail)?.[0];
      if (
        !named &&
        !(token && directory.some((agent) => normalizeAgentName(agent.label).includes(normalizeAgentName(token))))
      )
        continue;
      if (plainOrder) {
        const spelled = named?.pattern.exec(tail)![0] ?? token!;
        const before = clause.slice(0, match.index).split(separators).at(-1)!;
        const after = tail.slice(spelled.length);
        // Leaving out a card the user didn't mean to ban costs little; using one they banned doesn't.
        if (
          exclude
            ? asksAbout.test(before)
            : (everydayUse.test(match[0].toLowerCase() + spelled) && !handedWork.test(after)) ||
              !leadIn.test(before) ||
              !thenWork.test(after) ||
              asksAbout.test(after.split(separators)[0]!)
        )
          continue;
      }
      if (conditional) {
        conflict('Executor request is conditional or ambiguous; clarify the selection.');
        continue;
      }
      if (exclude) {
        // In lower case these are also a CSS property, a query cursor and a number; nobody rules out the card they chose.
        const everyday = /^(?:cursor|pi)(?![\w-])\s*([:(])?/.exec(tail);
        policy.excludeRuntimeIds.push(
          ...cardsNamed(named?.name ?? token!, targets).filter(
            (id) => !everyday || (!everyday[1] && id !== input.runtimeId && everyday[0].trim() !== input.provider),
          ),
        );
        continue;
      }
      try {
        const agent = resolveAgent(named?.name ?? token!, targets);
        if (!agent.runtimeId || targets.find((target) => target.id === agent.runtimeId)?.executionDisabledByUser) {
          conflict('Executor name does not identify one enabled callable runtime.');
          continue;
        }
        assignments.add(agent.runtimeId);
      } catch {
        conflict('Executor name matches multiple cards; clarify the selection.');
      }
    }
  }
  // A topic mention ("when is DeepSeek cheapest?") must not pin a card. One the user plainly ruled out stays out.
  if (topic) assignments.clear();
  policy.excludeRuntimeIds = [...new Set(policy.excludeRuntimeIds)];
  if (assignments.size > 1) conflict('Multiple executor assignments need clarification.');
  const assigned = assignments.size === 1 ? [...assignments][0] : undefined;
  if (assigned && policy.excludeRuntimeIds.includes(assigned))
    conflict('The same executor is both assigned and excluded.');
  if (
    input.runtimeId &&
    ((assigned && assigned !== input.runtimeId) || policy.excludeRuntimeIds.includes(input.runtimeId))
  )
    conflict('Current executor request conflicts with the explicit UI runtime selection.');
  if (input.provider && assigned && targets.find((target) => target.id === assigned)?.provider !== input.provider)
    conflict('Current executor request conflicts with the explicit UI provider selection.');
  if (assigned && !policy.conflicts.length && !input.runtimeId && !input.provider) {
    policy.runtimeId = assigned;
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
    }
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
    policy.excludeRuntimeIds.length ||
    policy.permissionMode ||
    policy.prohibitCommands ||
    policy.category ||
    policy.suggestedTier ||
    policy.suggestedEffort
  );
  return policy;
}
