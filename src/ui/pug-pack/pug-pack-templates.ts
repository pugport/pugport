import type { Conversation, Project } from '../../shared/types';
import { translateInterfaceText } from '../i18n';
import type { PugArchetypeId } from './pug-roster';

export type PugPackTemplateScope = 'chat' | 'project';

export type PugPackTemplate = {
  id: 'deep-research' | 'compare-options' | 'long-doc-fact-check' | 'travel-event-planner' | 'code-review';
  title: string;
  subtitle: string;
  archetypes: readonly PugArchetypeId[];
  scopes: readonly PugPackTemplateScope[];
  prompt: string;
};

type Api = <T>(path: string, body?: unknown, method?: string) => Promise<T>;

export const PUG_PACK_TEMPLATES: readonly PugPackTemplate[] = [
  {
    id: 'deep-research',
    title: '深度调研团',
    subtitle: '研究员 + 分析师 + 独立核查员，多源查证后给出结论',
    archetypes: ['researcher', 'analyst', 'reviewer'],
    scopes: ['chat', 'project'],
    prompt:
      '请组建一个深度调研狗群来研究这个主题：先由研究员搜集多方一手资料，分析师梳理关键结论与不确定点，再由独立核查员逐条核对出处与事实，最后汇总成一份带来源链接的精炼报告。我的主题是：',
  },
  {
    id: 'compare-options',
    title: '方案对比决策团',
    subtitle: '三位成员分别调研备选方案，统一维度对比并给出推荐',
    archetypes: ['researcher', 'analyst', 'lead'],
    scopes: ['chat', 'project'],
    prompt:
      '请派三位成员分别深入调研我要比较的几个备选方案，统一按价格、体验、优缺点与适用场景整理表格，最后由领队综合对比并给出推荐选择与取舍理由。我要对比的选项是：',
  },
  {
    id: 'long-doc-fact-check',
    title: '长文起草与核查团',
    subtitle: '撰稿员起草正文，独立审校员仅对照成稿与来源做核查',
    archetypes: ['writer', 'reviewer'],
    scopes: ['chat', 'project'],
    prompt:
      '请安排撰稿员先起草结构清晰的完整文稿，再交给独立审校员仅对照成稿与原始资料核查事实、数据、逻辑漏洞和表达问题，修正后再给我终稿。我的写作需求是：',
  },
  {
    id: 'travel-event-planner',
    title: '行程与活动策划团',
    subtitle: '策划师排期、研究员查资料、分析师算预算，合出可执行方案',
    archetypes: ['planner', 'researcher', 'analyst'],
    scopes: ['chat', 'project'],
    prompt:
      '请安排策划师制定每日节奏与备选方案，研究员查证交通、开放时间与预订注意事项，分析师核算分项预算并给出省钱建议，最后合并成一份可直接照着执行的清单。我的计划是：',
  },
  {
    id: 'code-review',
    title: '项目代码审查团',
    subtitle: '按模块并行审阅代码质量、风险与边界条件，汇总问题清单',
    archetypes: ['scout', 'reviewer', 'builder'],
    scopes: ['project'],
    prompt:
      '请把这个项目按模块分给多位成员并行审查代码质量、边界条件、安全隐患与测试覆盖，最后由领队按严重程度汇总成一份带具体文件路径的问题清单。重点关注范围：',
  },
];

/** Returns templates allowed for the active conversation scope; Code Review is hidden in ordinary chats. */
export function getPugPackTemplates(projectScope?: Project['scope']): readonly PugPackTemplate[] {
  const scope: PugPackTemplateScope = projectScope === 'chat' ? 'chat' : 'project';
  return PUG_PACK_TEMPLATES.filter((template) => template.scopes.includes(scope));
}

/**
 * Enables collaboration (ordinary chats via `/work/settings`, keeping `swarm` off per server rules) or swarm mode
 * (project chats via `PATCH /api/conversations/:id`), then prefills the composer with the localized prompt.
 * Never auto-sends so the user can fill in their exact topic first.
 */
export async function activatePugPackTemplate({
  api,
  conversationId,
  projectScope,
  childWorkspaceMode,
  template,
  onPrefill,
  reload,
  isCurrent,
}: {
  api: Api;
  conversationId: string;
  projectScope?: Project['scope'];
  childWorkspaceMode?: Conversation['childWorkspaceMode'];
  template: PugPackTemplate;
  onPrefill: (prompt: string) => void;
  reload?: () => Promise<unknown>;
  isCurrent?: () => boolean;
}): Promise<boolean> {
  const encodedId = encodeURIComponent(conversationId);
  if (projectScope === 'chat') {
    await api(
      `/api/conversations/${encodedId}/work/settings`,
      {
        collaborationEnabled: true,
        childWorkspaceMode: childWorkspaceMode ?? 'snapshot',
      },
      'PATCH',
    );
  } else {
    await api(`/api/conversations/${encodedId}`, { swarm: true }, 'PATCH');
  }
  if (isCurrent && !isCurrent()) return false;
  onPrefill(translateInterfaceText(template.prompt));
  if (reload) await reload();
  return !isCurrent || isCurrent();
}
