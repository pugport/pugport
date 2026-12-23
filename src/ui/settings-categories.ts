export type SettingsCategory = 'general' | 'devices' | 'personal' | 'packs' | 'routing' | 'permissions' | 'advanced';

const navCategories: ReadonlyArray<{ id: SettingsCategory; name: string; description: string; advanced?: boolean }> = [
  { id: 'general', name: '通用', description: '外观、语言、快捷键和这台电脑上的运行方式。' },
  { id: 'devices', name: '账号与设备', description: '跨设备同步、已配对电脑和其他执行环境。' },
  { id: 'personal', name: '个性化与记忆', description: '个人指令、对话记忆和自动插话。' },
  { id: 'packs', name: '狗群', description: '领航员先写计划，再把活分给成员，最后汇总给你。' },
  { id: 'routing', name: '模型与额度', description: '自动路由、路由目标和本地模型。' },
  { id: 'permissions', name: '权限与隐私', description: '工具确认、文件删除、沙箱和数据共享。' },
  { id: 'advanced', name: '高级', description: '较少需要调整的路由、记忆引擎和运行参数。', advanced: true },
];

export const settingsCategories: ReadonlyArray<{
  id: SettingsCategory;
  name: string;
  description: string;
  order: number;
  advanced?: boolean;
}> = navCategories.map((category, order) => ({ ...category, order }));

export function settingsCategory(value: string): SettingsCategory {
  const match = navCategories.find((category) => category.id === value);
  if (match) return match.id;
  // Account settings now live with devices; older saved selections land there.
  if (value === 'account') return 'devices';
  return 'general';
}
