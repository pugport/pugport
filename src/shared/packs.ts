/** An account a pack prefers; a card that cannot take the work now is replaced by routing, with a note. */
export type PackExecutor = { runtimeId: string; model?: string; effort?: string };
export type PackMember = {
  /** What the lead and the timeline call it; also decides which pug it gets. */
  name: string;
  /** What it does in this pack, in the user's words. */
  job: string;
  /** Absent: routing picks the account for each piece of work. */
  executor?: PackExecutor;
};
/** A team the user keeps: a lead that plans and reviews, and the members it may hand work to. */
export type Pack = {
  id: string;
  name: string;
  /** What this pack is for and how it should work. */
  goal: string;
  lead?: PackExecutor;
  members: PackMember[];
  /** The lead shows its plan and waits for the user's go-ahead before anyone starts. */
  confirmPlan?: boolean;
  createdAt?: string;
  updatedAt?: string;
};
/** The pack as a chat uses it: a copy, so editing or deleting the saved pack never changes a chat under way. */
export type ConversationPack = Pick<Pack, 'id' | 'name' | 'goal' | 'members' | 'confirmPlan'>;

export const packLimits = { count: 30, members: 6, name: 40, goal: 2000, memberName: 20, job: 500 } as const;

export const normalizePackName = (name: string) => name.normalize('NFKC').replace(/\s+/g, '').toLowerCase();

/** Ready-made packs, every seat on automatic; "copy to edit" turns one into the user's own. */
export const builtinPacks: readonly (Pack & { projectOnly?: true })[] = [
  {
    id: 'builtin-research',
    name: '深度调研',
    goal: '把一个主题查清楚：先收集多方一手资料，再梳理结论和不确定的地方，最后逐条核对出处。答案要精炼，带来源链接。',
    members: [
      { name: '研究员', job: '搜集一手资料，每条都记下出处。' },
      { name: '分析师', job: '把资料整理成结论，标出互相矛盾和不确定的地方。' },
      { name: '核查员', job: '只对照来源核对结论，指出没有依据的说法。' },
    ],
  },
  {
    id: 'builtin-compare',
    name: '方案对比',
    goal: '把几个备选方案放在一起比：统一按价格、体验、优缺点和适用场景比较，最后给出推荐和取舍理由。',
    members: [
      { name: '研究员', job: '逐个查清备选方案的事实，每条带出处。' },
      { name: '分析师', job: '用同一套标准做成对比表，写出每个方案适合谁。' },
    ],
  },
  {
    id: 'builtin-writing',
    name: '长文起草',
    goal: '写一篇结构清楚的长文，并在交稿前对照资料核查一遍。',
    members: [
      { name: '撰稿员', job: '按需求写出完整文稿。' },
      { name: '审校员', job: '只对照文稿和资料，指出事实、数据、逻辑和表达问题，不重写。' },
    ],
  },
  {
    id: 'builtin-trip',
    name: '行程活动',
    goal: '做一份能直接照着执行的行程或活动安排：节奏合理，时间、预订和预算都查证过，并有备选。',
    members: [
      { name: '策划师', job: '排出每天的节奏和备选安排。' },
      { name: '研究员', job: '查证交通、开放时间和预订要求。' },
      { name: '分析师', job: '算出分项预算，给出省钱的办法。' },
    ],
  },
  {
    id: 'builtin-code-review',
    name: '代码审查',
    projectOnly: true,
    goal: '按模块审查这个项目：代码质量、边界条件、安全隐患和测试覆盖。最后按严重程度列出问题，写明文件路径。',
    members: [
      { name: '侦察员', job: '弄清项目结构，指出每个模块最该看的地方。' },
      { name: '审查员', job: '逐个模块找能复现的缺陷，写明位置和影响。' },
      { name: '核查员', job: '复核找到的问题，去掉猜测和重复的。' },
    ],
  },
];

const record = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

function text(value: unknown, label: string, max: number, required = false): string {
  const result = typeof value === 'string' ? value.trim() : '';
  if ((value !== undefined && typeof value !== 'string') || result.length > max || (required && !result))
    throw new Error(`${label}无效。`);
  return result;
}

function executor(value: unknown): PackExecutor | undefined {
  if (value === undefined || value === null) return undefined;
  const data = record(value);
  const model = text(data.model, '模型', 300);
  const effort = text(data.effort, '思考强度', 40);
  return {
    runtimeId: text(data.runtimeId, '执行器', 100, true),
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
  };
}

/** The pack as it is saved, or an error the user can act on. Unknown fields are dropped. */
export function validatePack(value: unknown, id: string): Pack {
  const data = record(value);
  if (!Array.isArray(data.members) || !data.members.length) throw new Error('狗群至少要有一位成员。');
  if (data.members.length > packLimits.members) throw new Error(`一支狗群最多 ${packLimits.members} 位成员。`);
  const members = data.members.map((item): PackMember => {
    const member = record(item);
    const pinned = executor(member.executor);
    return {
      name: text(member.name, '成员名称', packLimits.memberName, true),
      job: text(member.job, '成员分工', packLimits.job),
      ...(pinned ? { executor: pinned } : {}),
    };
  });
  // The lead hands work out by name, so two members with one name could not be told apart.
  if (new Set(members.map((member) => normalizePackName(member.name))).size !== members.length)
    throw new Error('成员的名称不能重复。');
  const lead = executor(data.lead);
  return {
    id,
    name: text(data.name, '狗群名称', packLimits.name, true),
    goal: text(data.goal, '狗群说明', packLimits.goal),
    ...(lead ? { lead } : {}),
    members,
    ...(data.confirmPlan === true ? { confirmPlan: true } : {}),
  };
}

export const findPack = (id: string, saved: readonly Pack[] | undefined): Pack | undefined =>
  saved?.find((pack) => pack.id === id) ?? builtinPacks.find((pack) => pack.id === id);

export function conversationPack({ id, name, goal, members, confirmPlan }: Pack): ConversationPack {
  return { id, name, goal, members: structuredClone(members), ...(confirmPlan ? { confirmPlan } : {}) };
}

export const packMember = (pack: ConversationPack, name: string): PackMember | undefined => {
  const wanted = normalizePackName(name);
  return pack.members.find((member) => normalizePackName(member.name) === wanted);
};

/** What the lead of a pack is told on top of the Navigator rules. `confirmed`: the user has answered its plan. */
export function packPrompt(pack: ConversationPack, confirmed: boolean): string {
  const members = pack.members.map((member) => `- ${member.name}${member.job ? `: ${member.job}` : ''}`).join('\n');
  return `You lead the pack "${pack.name}", a team the user set up. These rules replace the ones above about who does the work:
${pack.goal ? `What the pack is for: ${pack.goal}\n` : ''}Members:
${members}
- The user chose this pack on purpose: a request goes to its members even when it looks small or you know the answer.
  Answer yourself only a greeting, or a question about work the members have already done.
- Hand every item to a member: pass member with the exact name in delegate / delegate_many, and use the member's name
  as the assignee in set_plan. Never pass agent, agents or role: the user already chose who each member runs on.
- Start every task with a title line of a few words in the user's language that says what gets done; the pack's timeline
  shows it. Folder paths, background and rules come after it.
- Give each member only work that fits its job. Not every request needs every member; a member may get several items.
- Reviews go to the member whose job is checking; when there is none, review the results yourself.
- A member without write=true can only read files: it cannot run tests, builds or any other command. When its item needs
  a command and this chat may change files, pass write=true with files, and say in the task that it runs the command and
  changes nothing.${
    pack.confirmPlan && !confirmed
      ? `
- The user wants to see the plan first. After set_plan, summarize it in a few lines (who does what, in which order),
  call ask_user with two options in the user's language, one to start and one to change it, and end the turn. delegate is refused until the user answers.`
      : pack.confirmPlan
        ? `
- The user has answered your plan. If they agreed, start now. If they asked for changes, call set_plan again with the
  new plan and start, unless their answer leaves a real choice open.`
        : ''
  }`;
}
