import { privacyCategoryLabels, type PrivacyAction, type PrivacyCategory } from './privacy-gate.ts';

/** Hybrid mode: one cloud card thinks, one card on this computer touches files. Offered on macOS only. */
export type HybridRoute = {
  cloud: { runtimeId: string; model?: string; effort?: string };
  local: { runtimeId: string; model?: string };
};

/** Which side of a Hybrid turn a run is, with the card it is pinned to. Server-set; never read from a request. */
export type HybridRun = {
  role: 'cloud' | 'local';
  runtimeId: string;
  conversationId: string;
  /** The local card of the same chat: the cloud side's gate asks it to recognise names and addresses. */
  local?: { runtimeId: string; model?: string };
  /** An incognito chat: its vault is never written to disk. */
  ephemeral?: true;
  /**
   * Text of this chat that never crossed the gate as such: the recent turns as the user reads them and the local
   * model's answers. The local model reads each once, so the names in them are masked wherever they appear.
   */
  localTexts?: string[];
};

/**
 * Every PugPort tool the cloud side may call. An allow-list on purpose: a tool added later stays hidden from the
 * cloud until someone decides it cannot read this computer.
 */
export const hybridCloudTools = [
  'ask_local',
  'web_search',
  'web_fetch',
  'ask_user',
  'set_plan',
  'report_outcome',
] as const;

/** What the local side gets from PugPort: readers of this computer and its own reporting, nothing that reaches out. */
export const hybridLocalTools = [
  'find_files',
  'search_text',
  'read_document',
  'summarize_folder',
  'report_progress',
  'report_outcome',
] as const;

export const isHybridCloudTool = (name: string) => (hybridCloudTools as readonly string[]).includes(name);
export const isHybridLocalTool = (name: string) => (hybridLocalTools as readonly string[]).includes(name);

export type HybridCardReason =
  'reads-files' | 'local' | 'may-log' | 'not-local' | 'disabled' | 'unavailable' | 'missing';

/** Why a card cannot take a side, in the interface's source language. */
export const hybridCardReasons: Record<HybridCardReason, string> = {
  'reads-files': '这个执行器会自己读本机文件，不能当云端模型',
  local: '这是本机模型',
  'may-log': '这个免费来源可能记录内容',
  'not-local': '不是本机模型',
  disabled: '这张卡已停用',
  unavailable: '这张卡现在不可用',
  missing: '这张卡已不存在',
};

export type HybridCards = {
  cloud: Array<{ id: string; reason?: HybridCardReason }>;
  local: Array<{ id: string; reason?: HybridCardReason }>;
};

export type GateFinding = { category: PrivacyCategory; action: PrivacyAction; count: number };
export type GateClassifierStatus = 'ok' | 'skipped' | 'failed' | 'timeout';
/** Counts only: what a crossing to the cloud hid or let through. Never the values themselves. */
export type GateSummary = {
  direction: 'prompt' | 'local-result' | 'tool-result' | 'message';
  findings: GateFinding[];
  classifier: GateClassifierStatus;
};

export const gateClassifierNotes: Partial<Record<GateClassifierStatus, string>> = {
  failed: '本机识别没有成功，这段内容没有发给云端模型',
  timeout: '本机识别超时，这段内容没有发给云端模型',
};

/** One line for a run's record, e.g. 「隐私关卡：遮住 人名 ×2、银行卡号 ×1」. The interface builds its own from the counts. */
export function gateSummaryLine(summary: Pick<GateSummary, 'findings' | 'classifier'>): string {
  const list = (action: PrivacyAction) =>
    summary.findings
      .filter((finding) => finding.action === action && finding.count > 0)
      .map((finding) => `${privacyCategoryLabels[finding.category]} ×${finding.count}`)
      .join('、');
  const masked = list('mask');
  const allowed = list('allow');
  const parts = [
    masked ? `遮住 ${masked}` : '没有需要遮住的内容',
    ...(allowed ? [`放行 ${allowed}`] : []),
    ...(gateClassifierNotes[summary.classifier] ? [gateClassifierNotes[summary.classifier]!] : []),
  ];
  return `隐私关卡：${parts.join('；')}`;
}

/** Adds one crossing to a run's running totals; the worst classifier outcome is kept. */
export function mergeGateSummary(
  total: Pick<GateSummary, 'findings' | 'classifier'> | undefined,
  next: Pick<GateSummary, 'findings' | 'classifier'>,
): Pick<GateSummary, 'findings' | 'classifier'> {
  const findings = (total?.findings ?? []).map((finding) => ({ ...finding }));
  for (const finding of next.findings) {
    const known = findings.find((item) => item.category === finding.category && item.action === finding.action);
    if (known) known.count += finding.count;
    else findings.push({ ...finding });
  }
  const rank: Record<GateClassifierStatus, number> = { skipped: 0, ok: 1, timeout: 2, failed: 3 };
  const classifier = total && rank[total.classifier] >= rank[next.classifier] ? total.classifier : next.classifier;
  return { findings, classifier };
}
