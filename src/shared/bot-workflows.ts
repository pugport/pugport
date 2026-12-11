import type { BotTemplateId, BotTrigger } from './bots.ts';

/**
 * What a Bot's workspace offers when it opens: the purpose-built controls for its template (pills, chips, starter
 * cards), how they turn into the one-off request sent with POST /api/bots/:id/run, and the labels of its live
 * progress strip. Labels and hints are interface text (Simplified Chinese source, translated at render time); the
 * request is built from the untranslated source text so every Bot receives the same instructions in any language.
 */
export type BotWorkflowKind =
  | 'research'
  | 'writing'
  | 'coach'
  | 'brief'
  | 'recap'
  | 'study'
  | 'watch'
  | 'files'
  | 'bills'
  | 'trip'
  | 'custom'
  | 'slack'
  | 'external'
  | 'connector';

/** Icon names the workspace maps onto Lucide icons. */
export type BotWorkflowIcon =
  | 'search'
  | 'scale'
  | 'clock'
  | 'trending'
  | 'mail'
  | 'pen'
  | 'languages'
  | 'list'
  | 'message'
  | 'book'
  | 'briefcase'
  | 'coffee'
  | 'sparkles';

export type BotWorkflowChoice = { id: string; label: string; hint?: string };

export type BotWorkflowGroup = {
  id: string;
  label: string;
  /** Chips that can be combined; otherwise exactly one pill is chosen. */
  multiple?: boolean;
  choices: readonly BotWorkflowChoice[];
  defaults: readonly string[];
  /** Shown only while another group has this choice picked (e.g. the target language of a translation). */
  when?: { group: string; choice: string };
};

export type BotWorkflowStarter = {
  id: string;
  icon: BotWorkflowIcon;
  title: string;
  /** Text placed in the input; the user finishes or keeps it, then runs. */
  text: string;
  picks?: Readonly<Record<string, readonly string[]>>;
};

export type BotWorkflowFollowUp = { id: string; label: string; instruction: string };

export type BotWorkflow = {
  kind: BotWorkflowKind;
  /** One line under the Bot name saying what it does for you. */
  tagline: string;
  /** Absent when the Bot is not started from its workspace (Slack, external agents, connector stubs). */
  input?: {
    label: string;
    placeholder: string;
    required: boolean;
    /** A large paste area (writing) instead of a short topic box. */
    large?: boolean;
  };
  groups: readonly BotWorkflowGroup[];
  starters: readonly BotWorkflowStarter[];
  runLabel: string;
  /** Three stages of the live progress strip: before work starts, while it runs, while the result is written. */
  stages: readonly [string, string, string];
  followUps: readonly BotWorkflowFollowUp[];
};

export type BotWorkflowPicks = Readonly<Record<string, readonly string[]>>;

const stagesDefault = ['准备中', '执行中', '整理结果'] as const;

const shorter: BotWorkflowFollowUp = {
  id: 'shorter',
  label: '再短一些',
  instruction: '把上一次的结果压缩到一半以内，只保留最重要的内容。',
};
const toEnglish: BotWorkflowFollowUp = {
  id: 'english',
  label: '译成英文',
  instruction: '把上一次的结果完整翻译成英文，保留原有结构。',
};

const workflows: Record<Exclude<BotWorkflowKind, 'custom' | 'slack' | 'external' | 'connector'>, BotWorkflow> = {
  research: {
    kind: 'research',
    tagline: '给一个主题，多源查证后交给你一份带来源的报告。',
    input: { label: '调研主题', placeholder: '例如：2026 年家用储能电池值不值得买？', required: true },
    groups: [
      {
        id: 'depth',
        label: '深度',
        choices: [
          { id: 'quick', label: '快速简报', hint: '约 2 分钟读完的要点' },
          { id: 'deep', label: '深度报告', hint: '多源交叉查证，分节展开' },
          { id: 'compare', label: '正反对比', hint: '分别列出支持与反对的证据' },
        ],
        defaults: ['deep'],
      },
      {
        id: 'format',
        label: '输出格式',
        choices: [
          { id: 'memo', label: '执行摘要', hint: '先结论后依据的备忘录' },
          { id: 'table', label: '对比表格', hint: '用表格并列关键维度' },
          { id: 'timeline', label: '时间线与引用', hint: '按时间顺序，逐条附出处' },
        ],
        defaults: ['memo'],
      },
      {
        id: 'sources',
        label: '资料来源',
        choices: [
          { id: 'web', label: '仅网页', hint: '只用公开网页来源' },
          { id: 'web-local', label: '网页 + 本地资料', hint: '同时参考这个 Bot 所在项目里的文件' },
        ],
        defaults: ['web'],
      },
    ],
    starters: [
      {
        id: 'market',
        icon: 'trending',
        title: '行业趋势扫描',
        text: '这个行业今年的主要玩家、趋势和风险：',
        picks: { depth: ['deep'], format: ['memo'] },
      },
      {
        id: 'compare',
        icon: 'scale',
        title: '两个选项怎么选',
        text: '对比这两个选项，并给出推荐：',
        picks: { depth: ['compare'], format: ['table'] },
      },
      {
        id: 'news',
        icon: 'clock',
        title: '事件来龙去脉',
        text: '梳理这件事的经过和最新进展：',
        picks: { depth: ['quick'], format: ['timeline'] },
      },
      {
        id: 'fact',
        icon: 'search',
        title: '核实一个说法',
        text: '这个说法是真的吗？请找出处核实：',
        picks: { depth: ['quick'], format: ['memo'] },
      },
    ],
    runLabel: '开始调研',
    stages: ['明确范围', '检索来源', '撰写报告'],
    followUps: [
      {
        id: 'more',
        label: '展开更多细节',
        instruction: '在上一次报告的基础上，把最重要的两节展开得更详细，并补充来源。',
      },
      { id: 'counter', label: '补充反方观点', instruction: '针对上一次报告的主要结论，补充有依据的反方观点和风险。' },
      { id: 'bullets', label: '只要 5 条要点', instruction: '把上一次的报告浓缩成 5 条要点，每条附一个来源。' },
      toEnglish,
    ],
  },
  writing: {
    kind: 'writing',
    tagline: '粘贴文字，选好任务和语气，一键出稿。',
    input: {
      label: '文本或要求',
      placeholder: '粘贴要处理的文字，或写下要起草的内容；也可以把 .txt / .md 文件拖到这里。',
      required: true,
      large: true,
    },
    groups: [
      {
        id: 'task',
        label: '任务',
        choices: [
          { id: 'polish', label: '润色改写', hint: '让表达更通顺准确' },
          { id: 'summarize', label: '总结', hint: '提炼要点和结论' },
          { id: 'translate', label: '翻译', hint: '中、英、法互译' },
          { id: 'draft', label: '起草邮件或文档', hint: '按要求写出完整初稿' },
        ],
        defaults: ['polish'],
      },
      {
        id: 'target',
        label: '译成',
        when: { group: 'task', choice: 'translate' },
        choices: [
          { id: 'en', label: '英文' },
          { id: 'zh', label: '中文' },
          { id: 'fr', label: '法文' },
        ],
        defaults: ['en'],
      },
      {
        id: 'tone',
        label: '语气',
        choices: [
          { id: 'concise', label: '简洁' },
          { id: 'professional', label: '专业' },
          { id: 'friendly', label: '友好' },
          { id: 'academic', label: '学术' },
        ],
        defaults: ['professional'],
      },
    ],
    starters: [
      {
        id: 'email',
        icon: 'mail',
        title: '回复一封邮件',
        text: '帮我回复这封邮件，语气礼貌、简短：\n',
        picks: { task: ['draft'] },
      },
      { id: 'tidy', icon: 'pen', title: '润色一段话', text: '', picks: { task: ['polish'] } },
      { id: 'tldr', icon: 'list', title: '长文变要点', text: '', picks: { task: ['summarize'], tone: ['concise'] } },
      {
        id: 'translate',
        icon: 'languages',
        title: '翻译成英文',
        text: '',
        picks: { task: ['translate'], target: ['en'] },
      },
    ],
    runLabel: '开始',
    stages: ['读取文本', '写作中', '校对成稿'],
    followUps: [
      shorter,
      { id: 'formal', label: '更正式', instruction: '把上一次的成稿改得更正式、更专业。' },
      { id: 'friendly', label: '更口语', instruction: '把上一次的成稿改得更自然、更口语化。' },
      { id: 'french', label: '译成法文', instruction: '把上一次的成稿完整翻译成法文。' },
      { id: 'chinese', label: '译成中文', instruction: '把上一次的成稿完整翻译成中文。' },
    ],
  },
  coach: {
    kind: 'coach',
    tagline: '每次几分钟：聊天、改句子、学词汇或情景对练。',
    input: { label: '你的句子或话题（可选）', placeholder: '例如：I am agree with you. / 周末计划', required: false },
    groups: [
      {
        id: 'mode',
        label: '练习方式',
        choices: [
          { id: 'chat', label: '日常对话', hint: '围绕一个话题来回聊几轮' },
          { id: 'fix', label: '改我的句子', hint: '指出错误并给出地道说法' },
          { id: 'vocab', label: '词汇与习语', hint: '释义、例句和易混点' },
          { id: 'roleplay', label: '情景对练', hint: '模拟真实场景的对话' },
        ],
        defaults: ['chat'],
      },
      {
        id: 'scene',
        label: '场景',
        when: { group: 'mode', choice: 'roleplay' },
        choices: [
          { id: 'interview', label: '求职面试' },
          { id: 'coffee', label: '咖啡店点单' },
          { id: 'work', label: '职场会议' },
        ],
        defaults: ['interview'],
      },
      {
        id: 'level',
        label: '水平',
        choices: [
          { id: 'beginner', label: '入门' },
          { id: 'intermediate', label: '中级' },
          { id: 'advanced', label: '高级' },
        ],
        defaults: ['intermediate'],
      },
    ],
    starters: [
      {
        id: 'interview',
        icon: 'briefcase',
        title: '模拟面试',
        text: '',
        picks: { mode: ['roleplay'], scene: ['interview'] },
      },
      { id: 'coffee', icon: 'coffee', title: '咖啡店点单', text: '', picks: { mode: ['roleplay'], scene: ['coffee'] } },
      { id: 'fix', icon: 'pen', title: '改我的句子', text: '', picks: { mode: ['fix'] } },
      {
        id: 'idioms',
        icon: 'sparkles',
        title: '今天学 5 个习语',
        text: '5 个职场常用习语',
        picks: { mode: ['vocab'] },
      },
    ],
    runLabel: '开始练习',
    stages: ['准备练习', '出题中', '整理讲解'],
    followUps: [
      { id: 'again', label: '再来一组', instruction: '按同样的方式和水平，再出一组新的练习。' },
      { id: 'harder', label: '难一点', instruction: '把上一次的练习提高一个难度，再来一组。' },
      { id: 'quiz', label: '考考我', instruction: '根据上一次练习的内容出 3 道小测验，答案放在最后。' },
    ],
  },
  brief: {
    kind: 'brief',
    tagline: '挑几个话题，一键生成今天的简报。',
    input: { label: '自定义话题（可选）', placeholder: '例如：电动车、加拿大移民政策', required: false },
    groups: [
      {
        id: 'topics',
        label: '话题',
        multiple: true,
        choices: [
          { id: 'tech', label: '科技与 AI' },
          { id: 'finance', label: '财经与汇率' },
          { id: 'news', label: '加美时事' },
          { id: 'productivity', label: '效率与工具' },
        ],
        defaults: ['tech', 'finance'],
      },
      {
        id: 'range',
        label: '时间范围',
        choices: [
          { id: 'today', label: '今天' },
          { id: 'week', label: '本周' },
        ],
        defaults: ['today'],
      },
    ],
    starters: [],
    runLabel: '立即生成简报',
    stages: ['收集动态', '筛选要点', '生成简报'],
    followUps: [
      { id: 'deeper', label: '展开第一条', instruction: '把上一次简报里的第一条展开讲清楚：背景、影响和来源。' },
      { id: 'actions', label: '今天该做什么', instruction: '根据上一次的简报，列出今天最值得我跟进的 3 件事。' },
      toEnglish,
    ],
  },
  recap: {
    kind: 'recap',
    tagline: '回顾一段时间里完成的事、做过的决定和待跟进事项。',
    input: { label: '补充说明（可选）', placeholder: '例如：重点看求职和副业项目', required: false },
    groups: [
      {
        id: 'range',
        label: '时间范围',
        choices: [
          { id: 'week', label: '本周' },
          { id: 'last-week', label: '上周' },
          { id: 'month', label: '本月' },
        ],
        defaults: ['week'],
      },
      {
        id: 'focus',
        label: '包含',
        multiple: true,
        choices: [
          { id: 'done', label: '完成的事' },
          { id: 'decisions', label: '做过的决定' },
          { id: 'open', label: '待跟进' },
          { id: 'next', label: '下周优先级' },
        ],
        defaults: ['done', 'decisions', 'open', 'next'],
      },
    ],
    starters: [],
    runLabel: '生成复盘',
    stages: ['回顾记录', '归纳要点', '写复盘'],
    followUps: [
      shorter,
      { id: 'plan', label: '排成下周计划', instruction: '把上一次复盘里的待跟进事项排成下周每天的计划。' },
    ],
  },
  study: {
    kind: 'study',
    tagline: '每天 5 分钟，用你的学习笔记出题复习。',
    input: { label: '科目或范围（可选）', placeholder: '例如：法语动词变位、统计学第 3 章', required: false },
    groups: [
      {
        id: 'mode',
        label: '方式',
        choices: [
          { id: 'quiz', label: '复习小测' },
          { id: 'cards', label: '单词抽查' },
          { id: 'mistakes', label: '易错点回顾' },
        ],
        defaults: ['quiz'],
      },
      {
        id: 'count',
        label: '题量',
        choices: [
          { id: '3', label: '3 题' },
          { id: '5', label: '5 题' },
          { id: '10', label: '10 题' },
        ],
        defaults: ['5'],
      },
    ],
    starters: [],
    runLabel: '开始打卡',
    stages: ['读取笔记', '出题中', '附上答案'],
    followUps: [
      { id: 'again', label: '再来一组', instruction: '按同样的范围再出一组新题。' },
      { id: 'explain', label: '讲讲错因', instruction: '针对上一次的题目，逐题讲解常见错误和记忆技巧。' },
    ],
  },
  watch: {
    kind: 'watch',
    tagline: '盯住一个网页、价格或话题，有实质变化才告诉你。',
    input: { label: '要关注什么', placeholder: '网址、商品名或话题，例如：某款相机的价格', required: true },
    groups: [
      {
        id: 'what',
        label: '关注',
        choices: [
          { id: 'price', label: '价格' },
          { id: 'content', label: '内容更新' },
          { id: 'news', label: '新闻动态' },
        ],
        defaults: ['content'],
      },
      {
        id: 'report',
        label: '汇报方式',
        choices: [
          { id: 'changes', label: '只报实质变化' },
          { id: 'always', label: '每次都汇报' },
        ],
        defaults: ['changes'],
      },
    ],
    starters: [],
    runLabel: '立即检查',
    stages: ['打开来源', '对比变化', '整理结论'],
    followUps: [
      { id: 'history', label: '看看历史走势', instruction: '查找上一次关注对象过去一段时间的变化走势，并附来源。' },
    ],
  },
  files: {
    kind: 'files',
    tagline: '先给整理方案，你确认后才移动文件；清理只进废纸篓。',
    input: { label: '特别说明（可选）', placeholder: '例如：截图单独放一个文件夹', required: false },
    groups: [
      {
        id: 'by',
        label: '整理方式',
        choices: [
          { id: 'type', label: '按类型' },
          { id: 'date', label: '按日期' },
          { id: 'project', label: '按项目' },
        ],
        defaults: ['type'],
      },
      {
        id: 'act',
        label: '执行',
        choices: [
          { id: 'plan', label: '只出方案', hint: '不移动任何文件' },
          { id: 'apply', label: '确认后整理', hint: '每次移动前都会请你确认' },
        ],
        defaults: ['plan'],
      },
    ],
    starters: [],
    runLabel: '生成整理方案',
    stages: ['扫描文件夹', '规划归类', '列出方案'],
    followUps: [],
  },
  bills: {
    kind: 'bills',
    tagline: '续费、到期和降价，只在需要你处理时提醒。',
    input: { label: '补充一项（可选）', placeholder: '例如：Netflix 每月 15 日续费', required: false },
    groups: [
      {
        id: 'check',
        label: '检查',
        multiple: true,
        choices: [
          { id: 'renewals', label: '订阅续费' },
          { id: 'expiry', label: '证件到期' },
          { id: 'prices', label: '目标价格' },
        ],
        defaults: ['renewals', 'expiry', 'prices'],
      },
      {
        id: 'window',
        label: '提前',
        choices: [
          { id: '7', label: '7 天内' },
          { id: '30', label: '30 天内' },
        ],
        defaults: ['7'],
      },
    ],
    starters: [],
    runLabel: '立即检查',
    stages: ['读取记录', '查询价格', '整理提醒'],
    followUps: [],
  },
  trip: {
    kind: 'trip',
    tagline: '出发前把天气、交通和打包清单准备好。',
    input: { label: '目的地与日期', placeholder: '例如：3 月 14–17 日去蒙特利尔', required: false },
    groups: [
      {
        id: 'focus',
        label: '准备',
        multiple: true,
        choices: [
          { id: 'weather', label: '天气' },
          { id: 'transport', label: '交通' },
          { id: 'packing', label: '打包清单' },
          { id: 'plan', label: '每日行程' },
        ],
        defaults: ['weather', 'transport', 'packing'],
      },
    ],
    starters: [],
    runLabel: '生成出行准备',
    stages: ['确认行程', '查询信息', '整理清单'],
    followUps: [{ id: 'rain', label: '下雨备选', instruction: '为上一次的行程补充下雨天的备选安排。' }],
  },
};

const byTemplate: Partial<Record<BotTemplateId, keyof typeof workflows>> = {
  'deep-research': 'research',
  'writing-studio': 'writing',
  'english-coach': 'coach',
  'morning-brief': 'brief',
  'weekly-digest': 'recap',
  'study-coach': 'study',
  'watch-and-track': 'watch',
  'file-organizer': 'files',
  'bill-and-deal-watch': 'bills',
  'trip-and-event-planner': 'trip',
};

const custom: BotWorkflow = {
  kind: 'custom',
  tagline: '按你写的任务说明运行；也可以给这一次加点要求。',
  input: { label: '这一次的要求（可选）', placeholder: '留空就按任务说明运行', required: false },
  groups: [],
  starters: [],
  runLabel: '立即运行',
  stages: stagesDefault,
  followUps: [shorter, { id: 'detail', label: '更详细', instruction: '把上一次的结果写得更详细，补充依据。' }],
};

const passive = (kind: 'slack' | 'external' | 'connector', tagline: string): BotWorkflow => ({
  kind,
  tagline,
  groups: [],
  starters: [],
  runLabel: '',
  stages: stagesDefault,
  followUps: [],
});

/** The workspace a Bot opens into, chosen by its trigger and template. */
export function botWorkflowFor(bot: { trigger: BotTrigger; templateId?: string }): BotWorkflow {
  if (bot.trigger === 'slack') return passive('slack', '在 Slack 里 @ 它提问，它会在原消息下回复。');
  if (bot.trigger === 'external') return passive('external', '外部智能体按它自己的方式运行，结果会出现在对话里。');
  if (bot.templateId === 'inbox-triage' || bot.templateId === 'meeting-prep')
    return passive('connector', '接入连接器后可用。');
  const kind = byTemplate[bot.templateId as BotTemplateId];
  return kind ? workflows[kind] : custom;
}

/** A group is shown only while the choice it depends on is picked. */
export function groupVisible(group: BotWorkflowGroup, picks: BotWorkflowPicks) {
  return !group.when || (picks[group.when.group] ?? []).includes(group.when.choice);
}

export function defaultPicks(workflow: BotWorkflow): Record<string, string[]> {
  return Object.fromEntries(workflow.groups.map((group) => [group.id, [...group.defaults]]));
}

/** A pill replaces the group's choice; a chip toggles, but the last chip of a group cannot be turned off. */
export function togglePick(
  workflow: BotWorkflow,
  picks: BotWorkflowPicks,
  groupId: string,
  choiceId: string,
): Record<string, string[]> {
  const group = workflow.groups.find((item) => item.id === groupId);
  const next: Record<string, string[]> = Object.fromEntries(
    Object.entries(picks).map(([key, value]) => [key, [...value]]),
  );
  if (!group || !group.choices.some((choice) => choice.id === choiceId)) return next;
  if (!group.multiple) {
    next[groupId] = [choiceId];
    return next;
  }
  const current = next[groupId] ?? [];
  if (!current.includes(choiceId))
    next[groupId] = group.choices.map((c) => c.id).filter((id) => id === choiceId || current.includes(id));
  else if (current.length > 1) next[groupId] = current.filter((id) => id !== choiceId);
  return next;
}

/** A starter's picks over the defaults, so a card always leads to the same setup. */
export function starterPicks(workflow: BotWorkflow, starter: BotWorkflowStarter): Record<string, string[]> {
  const base = defaultPicks(workflow);
  for (const [group, choices] of Object.entries(starter.picks ?? {})) base[group] = [...choices];
  return base;
}

function chosen(group: BotWorkflowGroup, picks: BotWorkflowPicks) {
  const ids = picks[group.id]?.length ? picks[group.id]! : group.defaults;
  return group.choices.filter((choice) => ids.includes(choice.id));
}

/** Whether the run button may start: a required input must have text. */
export function canRunWorkflow(workflow: BotWorkflow, text: string) {
  if (!workflow.input) return false;
  return !workflow.input.required || !!text.trim();
}

/**
 * The one-off request sent with the run: each visible group as "label: choice (hint)", then the user's text.
 * Built from source text so the instructions read the same whatever the interface language.
 */
export function composeBotRequest(workflow: BotWorkflow, picks: BotWorkflowPicks, text: string): string {
  const lines = workflow.groups
    .filter((group) => groupVisible(group, picks))
    .map((group) => {
      const values = chosen(group, picks).map((choice) =>
        choice.hint ? `${choice.label}（${choice.hint}）` : choice.label,
      );
      return values.length ? `${group.label}：${values.join('、')}` : '';
    })
    .filter(Boolean);
  const body = text.trim();
  if (body && workflow.input)
    lines.push(workflow.input.large ? `${workflow.input.label}：\n${body}` : `${workflow.input.label}：${body}`);
  return lines.join('\n');
}

/** The short line shown in the recent-runs list: the user's own words first, else the picked options. */
export function requestLabel(workflow: BotWorkflow, picks: BotWorkflowPicks, text: string): string {
  const own = text.trim().replace(/\s+/g, ' ');
  if (own) return own.length > 80 ? `${own.slice(0, 80)}…` : own;
  return workflow.groups
    .filter((group) => groupVisible(group, picks))
    .flatMap((group) => chosen(group, picks).map((choice) => choice.label))
    .join(' · ');
}

/** Longest earlier result a follow-up carries; the Bot's own prompt limit leaves room for the instruction. */
export const FOLLOW_UP_CONTEXT_LIMIT = 16_000;

/** A follow-up is a new run that carries the earlier result, so it works without reopening the conversation. */
export function followUpRequest(followUp: BotWorkflowFollowUp, previous: string): string {
  const text = previous.trim();
  const clipped = text.length > FOLLOW_UP_CONTEXT_LIMIT ? `${text.slice(0, FOLLOW_UP_CONTEXT_LIMIT)}…` : text;
  return `${followUp.instruction}\n\n上一次的结果：\n${clipped}`;
}
