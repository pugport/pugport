import { mergeRunEventSnapshots } from './run-events.ts';
import { safeToolEventText } from './tool-event-data.ts';
import { deriveTrajectory, type TrajectoryRow } from './trajectory.ts';
import type { RunEvent, RunRecord, RunStorySummary, Workflow } from './types.ts';

export type StoryStepKind = 'read' | 'search' | 'edit' | 'run' | 'ask' | 'delegate' | 'answer';
export type StoryStepStatus = 'pending' | 'running' | 'completed' | 'failed';

export type StorySource = {
  id: string;
  kind: 'web' | 'file' | 'memory' | 'doc';
  label: string;
  location: string;
  /** Original raw local path (used ONLY for in-app reveal in Finder/Explorer; never written to redacted exports). */
  path?: string;
  auditRowKey?: string;
};

export type StoryFileChange = {
  path: string;
  displayPath: string;
  action: 'created' | 'modified' | 'deleted' | 'moved';
  /** Present ONLY when a real undoable checkpoint/journal ID exists; never invented. */
  checkpointId?: string;
  auditRowKey?: string;
  verified: boolean;
};

export type StoryRouteDecision = {
  executorLabel: string;
  model: string;
  effort?: string;
  source: 'pinned' | 'laya' | 'rule' | 'relay' | 'auto';
  headline: string;
  reasons: string[];
  warnings: string[];
  layaSignals: string[];
};

export type StoryStep = {
  id: string;
  index: number;
  kind: StoryStepKind;
  title: string;
  /** Human-readable Input block for Teaching Level / Monitor step inspector. */
  inputSummary: string;
  /** Human-readable Decision / Tool action block for step inspector. */
  actionSummary: string;
  /** Human-readable Output / Outcome block for step inspector. */
  outputSummary: string;
  /** True when outputSummary carries literal tool/model/error text rather than a translatable UI label. */
  outputIsRaw?: boolean;
  /** Strictly structural/generic status summary safe for default (non-raw) exports; never carries raw tool payloads. */
  exportOutputSummary?: string;
  status: StoryStepStatus;
  startedAt?: string;
  endedAt?: string;
  durationMs?: number;
  /** Exact key matching TrajectoryRow.key in TrajectoryPanel for "Locate in Audit View". */
  auditRowKey?: string;
  sourceEventSeqs?: number[];
  checkpointId?: string;
  sources?: StorySource[];
  filePaths?: string[];
  rawToolName?: string;
  /** A tool permission question PugPort recorded, not something the executor did. */
  permission?: true;
  /** Redacted raw audit JSON/text shown only inside secondary Raw Audit toggle or opt-in export. */
  rawAuditDetail?: string;
};

export type StorySummary = {
  stepCount: number;
  sourceCount: number;
  fileChangeCount: number;
  durationMs?: number;
  estimatedCostUsd?: number;
  failedStepCount: number;
  compactText: string;
};

export type StoryTrajectory = {
  runId: string;
  workflowId?: string;
  status: RunRecord['status'];
  userPrompt: string;
  finalAnswer: string;
  routeDecision: StoryRouteDecision;
  steps: StoryStep[];
  sources: StorySource[];
  fileChanges: StoryFileChange[];
  summary: StorySummary;
  startedAt?: string;
  endedAt?: string;
  incomplete: boolean;
};

export type DeriveStoryInput = {
  run: RunRecord;
  workflow?: Workflow;
  auditEvents?: readonly RunEvent[];
  userInput?: string;
  executorLabel?: string;
  /** Optional map of real checkpoint / journal IDs keyed by file path or toolCallId. */
  checkpointsByPath?: ReadonlyMap<string, string> | Readonly<Record<string, string>>;
};

export type StoryExportOptions = {
  includeRawToolPayloads?: boolean;
  exportedAt?: string;
  conversationTitle?: string;
  homeDirs?: readonly string[];
};

export type ShareGPTMessage = {
  from: 'human' | 'gpt' | 'function_call' | 'observation';
  value: string;
};

export type ShareGPTExport = {
  format: 'sharegpt';
  version: 1;
  redacted: true;
  exportedAt: string;
  metadata: {
    runId: string;
    workflowId?: string;
    conversationTitle?: string;
    model: string;
    executor: string;
    stepCount: number;
    durationMs?: number;
    estimatedCostUsd?: number;
    includeRawToolPayloads: boolean;
  };
  conversations: ShareGPTMessage[];
};

const asObject = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const asString = (value: unknown): string => (typeof value === 'string' ? value : '');

function baseName(path: string): string {
  const normalized = path.replace(/\\/g, '/').replace(/\/+$/, '');
  const parts = normalized.split('/').filter(Boolean);
  if (parts.length <= 2) return normalized || path;
  return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
}

function isWindowsLikePath(value: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\');
}

function truncateUtf16Safe(text: string, maxUtf16: number): string {
  if (maxUtf16 <= 0) return '';
  if (text.length <= maxUtf16) return text;
  let end = maxUtf16;
  if (end > 0) {
    const prev = text.charCodeAt(end - 1);
    if (prev >= 0xd800 && prev <= 0xdbff) end--;
  }
  return text.slice(0, end);
}

function normalizeDisplayPath(rawPath: string, projectPath?: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return '';
  const winMode = isWindowsLikePath(trimmed) || (projectPath ? isWindowsLikePath(projectPath) : false);
  let clean = winMode ? trimmed.replace(/\\/g, '/') : trimmed;
  while (clean.startsWith('./')) {
    clean = clean.slice(2);
  }
  const root = projectPath
    ? (winMode ? projectPath.replace(/\\/g, '/') : projectPath).trim().replace(/\/+$/, '')
    : undefined;
  if (root && clean.startsWith(`${root}/`)) {
    return clean.slice(root.length + 1);
  }
  return redactHomePaths(clean);
}

function canonicalRawPathKey(rawPath: string, projectPath?: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return '';
  const winMode = isWindowsLikePath(trimmed) || (projectPath ? isWindowsLikePath(projectPath) : false);
  let clean = (winMode ? trimmed.replace(/\\/g, '/') : trimmed).replace(/\/+$/, '');
  while (clean.startsWith('./')) {
    clean = clean.slice(2);
  }
  if (!clean) return '';
  const root = projectPath
    ? (winMode ? projectPath.replace(/\\/g, '/') : projectPath).trim().replace(/\/+$/, '')
    : undefined;
  if (root && !clean.startsWith('/') && !/^[A-Za-z]:\//.test(clean) && !clean.startsWith('~')) {
    return `${root}/${clean}`;
  }
  return clean;
}

/** Replace macOS, Linux and Windows home directory prefixes (including spaces and JSON-escaped backslashes) with `~` without OS branching. */
export function redactHomePaths(text: string, extraHomeDirs: readonly string[] = []): string {
  let out = text;
  for (const dir of extraHomeDirs) {
    const trimmed = dir.replace(/[\\/]+$/, '');
    if (!trimmed) continue;
    const slashForm = trimmed.replace(/\\/g, '/');
    const backslashForm = trimmed.replace(/\//g, '\\');
    const jsonEscapedBackslashForm = backslashForm.replace(/\\/g, '\\\\');
    out = out.split(jsonEscapedBackslashForm).join('~').split(slashForm).join('~').split(backslashForm).join('~');
  }
  return out
    .replace(/(?:\/Users|\/home)\/[^/\s"'`<>|,;)\]]+(?=[\\/]|$|[\s"'`<>|,;)\]])/g, '~')
    .replace(
      /[A-Za-z]:(?:\\\\|[\\/])Users(?:\\\\|[\\/])(?:[^\\/"'`<>|,;)\]\r\n]+(?=(?:\\\\|[\\/]))|[^\\/\s"'`<>|,;)\]\r\n]+(?=$|[\s"'`<>|,;)\]\r\n]))/gi,
      '~',
    );
}

/**
 * Redact home paths, secrets, tokens, keys, and private headers for safe local file export.
 * Always performs full redaction BEFORE applying `options.limit` so truncation never hides an `@` or token suffix.
 */
export function redactExportText(raw: string, options: { homeDirs?: readonly string[]; limit?: number } = {}): string {
  if (!raw) return '';
  const safe = safeToolEventText(raw, Math.max(raw.length + 1024, 16_000));
  const noSecrets = safe
    .replace(/\bAKIA[A-Z0-9]{16}\b/g, '[redacted]')
    .replace(/\bAIza[0-9A-Za-z_-]{20,}\b/g, '[redacted]')
    .replace(/\b(https?:\/\/)[^\s/@]+@([^\s/]+)/gi, '$1[redacted]@$2')
    .replace(
      /(["']?(?:x-api-key|authorization|cookie|set-cookie|client_secret|private_key)["']?\s*[:=]\s*)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s,;]+)/gi,
      '$1[redacted]',
    );
  const redacted = redactHomePaths(noSecrets, options.homeDirs);
  return options.limit !== undefined && redacted.length > options.limit
    ? truncateUtf16Safe(redacted, options.limit)
    : redacted;
}

function classifyToolKind(toolName: string, args: Record<string, unknown>): StoryStepKind {
  const lower = toolName.toLowerCase().replace(/^pugport__/, '');
  if (
    /^(?:ask_user|ask_lane_question|approval)$/.test(lower) ||
    lower.includes('ask_user') ||
    lower.includes('question')
  ) {
    return 'ask';
  }
  if (
    /^(?:delegate|delegate_many|message_subtask|cancel_subtask|swarm)/.test(lower) ||
    lower.includes('delegate') ||
    lower.includes('subtask')
  ) {
    return 'delegate';
  }
  if (lower === 'memory') {
    const action = asString(args.action).toLowerCase();
    return action === 'add' || action === 'replace' || action === 'remove' ? 'edit' : 'read';
  }
  if (
    /^(?:edit|edit_file|multi_edit|multiedit|write|write_file|create_file|apply_patch|notebookedit|patch|organize_files|recycle_files|undo_organize|delete_file|replace_file_content|multi_replace_file_content)$/.test(
      lower,
    ) ||
    lower.includes('file change') ||
    lower === 'filechange' ||
    lower.includes('write') ||
    lower.includes('edit') ||
    lower.includes('patch') ||
    lower.includes('recycle')
  ) {
    return 'edit';
  }
  if (
    /^(?:web_search|local_web_search|websearch|webfetch|fetch|search_text|grep|grep_search|find_similar_images|search_web)$/.test(
      lower,
    ) ||
    lower.includes('search') ||
    lower.includes('grep') ||
    lower.includes('fetch')
  ) {
    return 'search';
  }
  if (
    /^(?:read|read_file|view_file|read_document|cat|glob|find_files|list_dir|summarize_folder|recall|list_conversations|read_skill_file|use_skill)$/.test(
      lower,
    ) ||
    lower.includes('read') ||
    lower.includes('list') ||
    lower.includes('find') ||
    lower.includes('recall')
  ) {
    return 'read';
  }
  if (
    /^(?:bash|shell|terminal|run_command|command|exec|git|test_page|analyze_media|check_style)$/.test(lower) ||
    lower.includes('bash') ||
    lower.includes('shell') ||
    lower.includes('command') ||
    lower.includes('exec') ||
    lower.includes('run')
  ) {
    return 'run';
  }
  return 'run';
}

function nonEmptyStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    .map((s) => s.trim());
}

function parseRowToolDetails(row: TrajectoryRow): {
  args: Record<string, unknown>;
  result: unknown;
  command?: string;
  /** Trusted checkpoint/journal ID from PugPort host observations ONLY (never from untrusted native CLI output). */
  checkpointId?: string;
  /** Trusted host operation IDs from PugPort structuredContent.operationIds, if emitted. */
  operationIds: string[];
} {
  if (!row.detail) return { args: {}, result: undefined, operationIds: [] };
  try {
    const parsed = JSON.parse(row.detail) as Record<string, unknown>;
    const pugportSide = asObject(parsed.pugport);
    const hasPugportPayload =
      pugportSide.arguments !== undefined ||
      pugportSide.input !== undefined ||
      pugportSide.result !== undefined ||
      pugportSide.output !== undefined ||
      pugportSide.structuredContent !== undefined ||
      pugportSide.journal !== undefined ||
      pugportSide.checkpointId !== undefined;
    const side = hasPugportPayload ? pugportSide : asObject(parsed.native);
    const rawArgs = asObject(side.arguments ?? side.input);
    const args = Object.keys(asObject(rawArgs.tool_input)).length ? asObject(rawArgs.tool_input) : rawArgs;
    const result = side.result ?? side.output;
    const command = asString(side.command) || asString(args.command) || asString(args.cmd) || undefined;
    // Only trust checkpoint/journal/operation identifiers emitted by PugPort's own host tool layer, never raw native CLI output.
    // Note: recycle_files emits non-undoable receipt UUIDs in structuredContent.operationIds — only organize_files operationIds are undoable journals.
    const pugportResult = asObject(pugportSide.result ?? pugportSide.output);
    const pugportStructured = asObject(pugportResult.structuredContent ?? pugportSide.structuredContent);
    const isTrustedHostRow = row.source === 'pugport' || row.source === 'linked';
    const lowerTool = row.label.toLowerCase().replace(/^pugport__/, '');
    const organizeHasUndoableMoves =
      lowerTool === 'organize_files' &&
      pugportStructured.succeeded !== 0 &&
      (!Array.isArray(pugportStructured.moves) || pugportStructured.moves.length > 0);
    const operationIds =
      isTrustedHostRow && organizeHasUndoableMoves
        ? [
            ...nonEmptyStringList(pugportStructured.operationIds),
            ...nonEmptyStringList(pugportResult.operationIds),
            ...nonEmptyStringList(pugportSide.operationIds),
          ]
        : [];
    const explicitCheckpoint = isTrustedHostRow
      ? asString(pugportSide.checkpointId) ||
        asString(pugportResult.checkpointId) ||
        asString(pugportStructured.checkpointId) ||
        asString(pugportSide.journal) ||
        asString(pugportResult.journalId) ||
        asString(pugportStructured.journalId) ||
        asString(asObject(pugportResult.journal).id) ||
        operationIds[0] ||
        undefined
      : undefined;
    return { args, result, command, checkpointId: explicitCheckpoint, operationIds };
  } catch {
    return { args: {}, result: undefined, operationIds: [] };
  }
}

/**
 * A call to PugPort's own tools is seen twice: the CLI reports it, and PugPort records doing it. When the CLI gives no
 * shared id, the two are one step here if the tool and arguments match and PugPort's lies within the CLI's. The audit
 * view keeps both records.
 */
function nativeDoubles(rows: readonly TrajectoryRow[]): Set<string> {
  const doubles = new Set<string>();
  const tools = rows.filter((row) => row.lane === 'tools' && row.startedAt && row.endedAt);
  const call = (row: TrajectoryRow) => `${bareName(row.label)} ${JSON.stringify(parseRowToolDetails(row).args)}`;
  for (const own of tools.filter((row) => row.source === 'pugport')) {
    const native = tools.find(
      (row) =>
        row.source === 'native' &&
        !doubles.has(row.key) &&
        Date.parse(row.startedAt!) <= Date.parse(own.startedAt!) &&
        Date.parse(row.endedAt!) >= Date.parse(own.endedAt!) &&
        call(row) === call(own),
    );
    if (native) doubles.add(native.key);
  }
  return doubles;
}

function extractMovePaths(moves: unknown, out: string[]): void {
  if (!Array.isArray(moves)) return;
  for (const item of moves) {
    const rec = asObject(item);
    const dest =
      asString(rec.to) || asString(rec.destination) || asString(rec.from) || asString(rec.source) || asString(rec.path);
    if (dest.trim()) out.push(dest.trim());
  }
}

function extractPaths(args: Record<string, unknown>, result?: unknown): string[] {
  const paths: string[] = [];
  for (const key of ['path', 'file_path', 'filePath', 'target_file', 'file', 'folder', 'cwd']) {
    const val = args[key];
    if (typeof val === 'string' && val.trim()) paths.push(val.trim());
  }
  for (const key of ['paths', 'files']) {
    const arr = args[key];
    if (Array.isArray(arr)) {
      for (const item of arr) {
        if (typeof item === 'string' && item.trim()) paths.push(item.trim());
      }
    }
  }
  extractMovePaths(args.moves, paths);
  extractMovePaths(args.changes, paths);
  const resObj = asObject(result);
  extractMovePaths(asObject(resObj.structuredContent).moves, paths);
  extractMovePaths(resObj.moves, paths);
  return [...new Set(paths)];
}

function extractUrls(args: Record<string, unknown>, result: unknown): string[] {
  const urls = new Set<string>();
  const scan = (val: unknown, depth = 0) => {
    if (depth > 4 || !val) return;
    if (typeof val === 'string') {
      for (const match of val.matchAll(/https?:\/\/[^\s"'`<>)\]]+/gi)) {
        urls.add(match[0].replace(/[.,;:!?]+$/, ''));
        if (urls.size >= 12) return;
      }
      return;
    }
    if (Array.isArray(val)) {
      for (const item of val) {
        scan(item, depth + 1);
        if (urls.size >= 12) return;
      }
      return;
    }
    if (typeof val === 'object') {
      for (const child of Object.values(val as Record<string, unknown>)) {
        scan(child, depth + 1);
        if (urls.size >= 12) return;
      }
    }
  };
  if (typeof args.url === 'string') scan(args.url);
  scan(result);
  return [...urls];
}

function lookupCheckpoint(
  path: string,
  canonicalKey: string,
  toolCallId: string | undefined,
  explicitCheckpoint: string | undefined,
  checkpointsByPath?: ReadonlyMap<string, string> | Readonly<Record<string, string>>,
): string | undefined {
  if (explicitCheckpoint) return explicitCheckpoint;
  if (!checkpointsByPath) return undefined;
  if (checkpointsByPath instanceof Map) {
    return (
      checkpointsByPath.get(path) ??
      checkpointsByPath.get(canonicalKey) ??
      (toolCallId ? checkpointsByPath.get(toolCallId) : undefined)
    );
  }
  const record = checkpointsByPath as Readonly<Record<string, string>>;
  return record[path] ?? record[canonicalKey] ?? (toolCallId ? record[toolCallId] : undefined);
}

function mapStepStatus(status: TrajectoryRow['status']): StoryStepStatus {
  if (status === 'failed') return 'failed';
  if (status === 'running') return 'running';
  if (status === 'pending' || status === 'info') return 'pending';
  return 'completed';
}

function shortSnippet(value: string | undefined, max = 180): string {
  const text = redactExportText(value ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text) return '';
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function deriveRouteDecision(run: RunRecord, workflow?: Workflow, executorLabel?: string): StoryRouteDecision {
  const label = executorLabel || run.account?.label || run.route.runtimeId;
  const model = run.effectiveModel?.model || run.route.model;
  const effort = run.effectiveModel?.effort || run.route.effort;
  const laya = workflow?.input.routeDecision;
  const layaSignals: string[] = [];
  if (laya) {
    layaSignals.push(laya.handling === 'task' ? '需要执行任务' : '直接对话回答');
    if (laya.writes) layaSignals.push('涉及文件写入');
    if (laya.web) layaSignals.push('需要联网查资料');
    if (laya.plan) layaSignals.push('建议分步规划');
  }
  if (run.route.targetTier === 'strong') layaSignals.push('强推理档位');
  else if (run.route.targetTier === 'light') layaSignals.push('轻量快速档位');
  else if (run.route.targetTier === 'standard') layaSignals.push('标准档位');

  let source: StoryRouteDecision['source'] = 'auto';
  let headline: string;
  if (run.relay) {
    source = 'relay';
    const relayMap: Record<NonNullable<RunRecord['relay']>['reason'], string> = {
      quota: '原执行器额度不足，已自动接力至',
      authentication: '原执行器认证失效，已自动接力至',
      content: '原执行器触发内容限制，已接力至',
      technical: '原执行器运行异常，已自动接力至',
      selection: '已切换接力至',
    };
    headline = `${relayMap[run.relay.reason]} ${label}（${model}）`;
  } else if (
    workflow?.input.runtimeId ||
    workflow?.input.model ||
    run.route.reasons.some((r) => /固定|指定|pinned/i.test(r))
  ) {
    source = 'pinned';
    headline = `按你的固定选择，直接使用 ${label}（${model}）`;
  } else if (run.route.routeRule) {
    source = 'rule';
    headline = `命中本对话路由规则，分配给 ${label}（${model}）`;
  } else if (workflow?.handlingSource === 'laya' || laya) {
    source = 'laya';
    headline = layaSignals.length
      ? `智能路由判断：${layaSignals.slice(0, 2).join('、')}。分配给 ${label}（${model}）`
      : `智能路由自动分配给 ${label}（${model}）`;
  } else {
    headline = `自动分配给 ${label}（${model}）`;
  }

  const reasons = [
    ...run.route.reasons.map((r) => redactExportText(r, { limit: 240 })),
    ...(run.relay?.notice ? [redactExportText(run.relay.notice, { limit: 240 })] : []),
  ].filter(Boolean);
  const warnings = run.route.warnings.map((w) => redactExportText(w, { limit: 240 })).filter(Boolean);

  return {
    executorLabel: label,
    model,
    effort,
    source,
    headline,
    reasons,
    warnings,
    layaSignals,
  };
}

export function formatStoryDuration(durationMs: number | undefined): string | undefined {
  if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs < 0) return undefined;
  if (durationMs < 1000) return `${Math.max(1, Math.round(durationMs))} 毫秒`;
  const totalSeconds = Math.round(durationMs / 1000);
  if (totalSeconds < 60) return `${totalSeconds} 秒`;
  const mins = Math.floor(totalSeconds / 60);
  const secs = totalSeconds % 60;
  return secs > 0 ? `${mins} 分 ${secs} 秒` : `${mins} 分钟`;
}

export function formatStoryCost(costUsd: number | undefined): string | undefined {
  if (costUsd === undefined || !Number.isFinite(costUsd) || costUsd <= 0) return undefined;
  if (costUsd < 0.01) return `<$0.01`;
  return `$${costUsd.toFixed(2)}`;
}

/**
 * Format compact summary line beneath an assistant reply, e.g.:
 *   "6 步 · 读了 3 个来源 · 改了 2 个文件 · 42 秒 · $0.03"
 */
export function formatStorySummaryStrip(
  summary: Pick<StorySummary, 'stepCount' | 'sourceCount' | 'fileChangeCount' | 'durationMs' | 'estimatedCostUsd'>,
): string {
  const parts: string[] = [`${summary.stepCount} 步`];
  if (summary.sourceCount > 0) parts.push(`读了 ${summary.sourceCount} 个来源`);
  if (summary.fileChangeCount > 0) parts.push(`改了 ${summary.fileChangeCount} 个文件`);
  const dur = formatStoryDuration(summary.durationMs);
  if (dur) parts.push(dur);
  const cost = formatStoryCost(summary.estimatedCostUsd);
  if (cost) parts.push(cost);
  return parts.join(' · ');
}

function statusScopedOutput(status: TrajectoryRow['status'], completedText: string, failedText: string): string {
  if (status === 'failed') return failedText;
  if (status === 'running') return '步骤执行中';
  if (status === 'pending') return '步骤等待中';
  if (status !== 'completed') return '步骤状态未确认';
  return completedText;
}

const bareName = (toolName: string) => toolName.toLowerCase().replace(/^(?:mcp__)?pugport__/, '');
/** PugPort's own bookkeeping tools, named by what they do. */
const ownTools: Record<string, string> = {
  report_outcome: '登记任务结果',
  report_progress: '汇报进度',
  message_parent: '给主任务发消息',
  set_plan: '写下任务清单',
  use_skill: '打开技能说明',
  read_run_detail: '查看成员的执行记录',
  get_result: '收成员的结果',
  search_tools: '查找可用工具',
};

function buildStepDescriptions(
  kind: StoryStepKind,
  toolName: string,
  args: Record<string, unknown>,
  result: unknown,
  command: string | undefined,
  row: TrajectoryRow,
  projectPath: string,
): {
  title: string;
  inputSummary: string;
  actionSummary: string;
  outputSummary: string;
  outputIsRaw: boolean;
  exportOutputSummary: string;
} {
  const paths = extractPaths(args, result).map((p) => normalizeDisplayPath(p, projectPath));
  const query = asString(args.query) || asString(args.pattern) || asString(args.q);
  const url = asString(args.url);
  const targetName = paths[0] ? baseName(paths[0]) : '';
  // An exit code alone is said in words. After the tool's own text it adds nothing, so it is left out.
  const exitCode = row.status === 'failed' ? /^exitCode: (-?\d+)$/.exec(row.outcome ?? '')?.[1] : undefined;
  const reported = shortSnippet((row.outcome ?? '').replace(/(?:^| · )exitCode: -?\d+$/, ''), 200);
  const outcome = exitCode ? `命令失败，没有输出（退出码 ${exitCode}）` : reported;
  const outputIsRaw = !exitCode && reported.length > 0;

  const ownTool = ownTools[bareName(toolName)];

  if (kind === 'read') {
    if (toolName.toLowerCase().includes('recall')) {
      const genericOutput = statusScopedOutput(row.status, '已返回相关历史片段', '检索失败');
      return {
        title: query ? `检索历史记忆「${shortSnippet(query, 36)}」` : '检索过往对话记忆',
        inputSummary: query ? `检索关键词：${shortSnippet(query, 120)}` : '按需检索过往非隐身对话',
        actionSummary: '使用本地 FTS5 索引查找相关历史片段（最多 5 条）',
        outputSummary: outcome || genericOutput,
        outputIsRaw,
        exportOutputSummary: genericOutput,
      };
    }
    const genericOutput = statusScopedOutput(row.status, '读取完成', '读取失败');
    return {
      title: targetName ? `读取 ${targetName}` : (ownTool ?? `查看资料（${toolName}）`),
      inputSummary: paths.length
        ? `目标路径：${paths.slice(0, 3).join('、')}`
        : shortSnippet(row.argumentPreview, 160) || '读取工作区信息',
      actionSummary: ownTool ?? `调用 ${toolName} 读取内容`,
      outputSummary: outcome || genericOutput,
      outputIsRaw,
      exportOutputSummary: genericOutput,
    };
  }
  if (kind === 'search') {
    const genericOutput = statusScopedOutput(row.status, '已获取参考结果', '搜索失败');
    const label = query
      ? `搜索「${shortSnippet(query, 36)}」`
      : url
        ? `读取网页 ${shortSnippet(url, 48)}`
        : (ownTool ?? `搜索资料（${toolName}）`);
    return {
      title: label,
      inputSummary: query
        ? `查询：${shortSnippet(query, 140)}`
        : url
          ? `网址：${shortSnippet(url, 140)}`
          : shortSnippet(row.argumentPreview, 160) || '执行检索',
      actionSummary: ownTool ?? `调用 ${toolName} 搜集参考来源`,
      outputSummary: outcome || genericOutput,
      outputIsRaw,
      exportOutputSummary: genericOutput,
    };
  }
  if (kind === 'edit') {
    if (toolName.toLowerCase() === 'memory') {
      const action = asString(args.action) || 'update';
      const content = shortSnippet(asString(args.content), 80);
      const genericOutput = statusScopedOutput(
        row.status,
        '记忆已更新，可一键撤销',
        '记忆写入被安全守卫或容量上限拦截',
      );
      return {
        title: action === 'remove' ? '移除一条精选记忆' : content ? `更新记忆：${content}` : '更新精选记忆',
        inputSummary: content || `条目编号：${asString(args.entry_id) || '未指定'}`,
        actionSummary: `执行记忆工具（${action}）并记录可回滚日志`,
        outputSummary: outcome || genericOutput,
        outputIsRaw,
        exportOutputSummary: genericOutput,
      };
    }
    const isDelete = toolName.toLowerCase().includes('recycle') || toolName.toLowerCase().includes('delete');
    const genericOutput = statusScopedOutput(row.status, '已写入变更', '修改未成功');
    return {
      title: targetName ? `${isDelete ? '移至废纸篓' : '修改'} ${targetName}` : `修改文件（${toolName}）`,
      inputSummary: paths.length
        ? `目标文件：${paths.slice(0, 4).join('、')}`
        : shortSnippet(row.argumentPreview, 160) || '更新工作区文件',
      actionSummary: /^file_?change$/i.test(toolName) ? '写入文件改动' : `调用 ${toolName} 应用变更`,
      outputSummary: outcome || genericOutput,
      outputIsRaw,
      exportOutputSummary: genericOutput,
    };
  }
  if (kind === 'ask') {
    const question = shortSnippet(asString(args.question) || asString(args.prompt) || row.text, 120);
    const genericOutput = statusScopedOutput(row.status, '已收到确认', '确认未通过或已取消');
    return {
      title: '向你确认问题',
      inputSummary: question || '等待你的确认或补充信息',
      actionSummary: `通过 ${toolName} 暂停并询问用户`,
      outputSummary: outcome || genericOutput,
      outputIsRaw,
      exportOutputSummary: genericOutput,
    };
  }
  if (kind === 'delegate') {
    const target = asString(args.agent) || asString(args.role) || asString(args.name) || '子任务成员';
    const taskBrief = shortSnippet(asString(args.task) || asString(args.prompt) || asString(args.message), 140);
    const genericOutput = statusScopedOutput(row.status, '已提交协作任务', '子任务委派失败');
    return {
      title: `委派给 ${shortSnippet(target, 32)}`,
      inputSummary: taskBrief || shortSnippet(row.argumentPreview, 160) || '分配独立子任务',
      actionSummary: `调用 ${toolName} 协调协作任务`,
      outputSummary: outcome || genericOutput,
      outputIsRaw,
      exportOutputSummary: genericOutput,
    };
  }
  // 'run'
  const cmdText = command ? shortSnippet(command, 56) : '';
  const genericOutput = statusScopedOutput(row.status, '执行完成', '执行返回错误');
  return {
    title: cmdText ? `运行 ${cmdText}` : (ownTool ?? `执行 ${toolName}`),
    inputSummary: command
      ? `命令：${shortSnippet(command, 160)}`
      : shortSnippet(row.argumentPreview, 160) || `调用 ${toolName}`,
    actionSummary: command ? '在终端运行命令' : (ownTool ?? `运行 ${toolName} 检查或执行操作`),
    outputSummary: outcome || genericOutput,
    outputIsRaw,
    exportOutputSummary: genericOutput,
  };
}

/**
 * Pure deterministic derivation of the human-friendly Story Trajectory from existing RunRecord + audit events.
 * Zero LLM calls and zero additional storage tables.
 */
export function deriveStoryTrajectory(input: DeriveStoryInput): StoryTrajectory {
  const mergedEvents = input.auditEvents?.length
    ? mergeRunEventSnapshots(input.run.events, [...input.auditEvents])
    : input.run.events;
  const effectiveRun: RunRecord =
    mergedEvents === input.run.events ? input.run : { ...input.run, events: mergedEvents };

  const userPrompt = redactExportText(
    input.userInput ?? effectiveRun.userInput ?? input.workflow?.input.content ?? '',
    { limit: 4000 },
  );
  const trajectory = deriveTrajectory(effectiveRun, userPrompt || undefined);
  const routeDecision = deriveRouteDecision(effectiveRun, input.workflow, input.executorLabel);

  const steps: StoryStep[] = [];
  const sourceMap = new Map<string, StorySource>();
  const fileChangeMap = new Map<string, StoryFileChange>();

  const addSource = (source: StorySource) => {
    const key = `${source.kind}:${source.location}`;
    if (!sourceMap.has(key)) sourceMap.set(key, source);
  };

  const reportedTwice = nativeDoubles(trajectory.rows);
  for (const row of trajectory.rows) {
    if (reportedTwice.has(row.key)) continue;
    if (row.lane === 'tools') {
      const { args, result, command, checkpointId: explicitCheckpoint, operationIds } = parseRowToolDetails(row);
      const kind = classifyToolKind(row.label, args);
      const rawPaths = extractPaths(args, result);
      const stepSources: StorySource[] = [];
      const stepFilePaths: string[] = [];

      if (kind === 'search') {
        for (const url of extractUrls(args, result)) {
          const redactedUrl = redactExportText(url, { limit: 300 });
          const src: StorySource = {
            id: `src:${sourceMap.size + stepSources.length + 1}`,
            kind: 'web',
            label: redactedUrl.replace(/^https?:\/\//i, '').slice(0, 64),
            location: redactedUrl,
            auditRowKey: row.key,
          };
          stepSources.push(src);
          addSource(src);
        }
      }

      if (kind === 'read') {
        if (row.label.toLowerCase().includes('recall')) {
          const query = asString(args.query) || '历史记忆';
          const src: StorySource = {
            id: `src:${sourceMap.size + stepSources.length + 1}`,
            kind: 'memory',
            label: `历史检索：${shortSnippet(query, 40)}`,
            location: shortSnippet(query, 120),
            auditRowKey: row.key,
          };
          stepSources.push(src);
          addSource(src);
        } else {
          for (const rawPath of rawPaths) {
            const display = normalizeDisplayPath(rawPath, effectiveRun.projectPath);
            const src: StorySource = {
              id: `src:${sourceMap.size + stepSources.length + 1}`,
              kind: row.label.toLowerCase().includes('document') ? 'doc' : 'file',
              label: baseName(display),
              location: display,
              path: rawPath,
              auditRowKey: row.key,
            };
            stepSources.push(src);
            addSource(src);
          }
        }
      }

      let stepCheckpoint: string | undefined = row.status === 'completed' ? explicitCheckpoint : undefined;
      if (kind === 'edit' && row.status === 'completed') {
        const lower = row.label.toLowerCase();
        const action: StoryFileChange['action'] =
          lower.includes('recycle') || lower.includes('delete')
            ? 'deleted'
            : lower.includes('organize')
              ? 'moved'
              : lower.includes('create') || lower === 'write' || lower === 'write_file'
                ? 'created'
                : 'modified';
        for (let pathIdx = 0; pathIdx < rawPaths.length; pathIdx++) {
          const rawPath = rawPaths[pathIdx]!;
          const canonicalKey = canonicalRawPathKey(rawPath, effectiveRun.projectPath);
          const display = normalizeDisplayPath(rawPath, effectiveRun.projectPath);
          if (!canonicalKey || !display) continue;
          stepFilePaths.push(display);
          // Attach per-path host operationId (1:1) or single-path checkpoint/explicit checkpointsByPath entry.
          const scopedExplicit =
            operationIds.length === rawPaths.length
              ? operationIds[pathIdx]
              : rawPaths.length === 1
                ? explicitCheckpoint
                : undefined;
          const cp = lookupCheckpoint(
            rawPath,
            canonicalKey,
            row.toolCallId ?? row.nativeToolId,
            scopedExplicit,
            input.checkpointsByPath,
          );
          if (cp && !stepCheckpoint) stepCheckpoint = cp;
          const existing = fileChangeMap.get(canonicalKey);
          fileChangeMap.set(canonicalKey, {
            path: rawPath,
            displayPath: display,
            action: existing?.action ?? action,
            checkpointId: cp ?? existing?.checkpointId,
            auditRowKey: row.key,
            verified: existing?.verified ?? false,
          });
        }
      }

      const desc = buildStepDescriptions(kind, row.label, args, result, command, row, effectiveRun.projectPath);
      steps.push({
        id: `step-${steps.length + 1}`,
        index: steps.length + 1,
        kind,
        title: desc.title,
        inputSummary: desc.inputSummary,
        actionSummary: desc.actionSummary,
        outputSummary: desc.outputSummary,
        outputIsRaw: desc.outputIsRaw,
        exportOutputSummary: desc.exportOutputSummary,
        status: mapStepStatus(row.status),
        startedAt: row.startedAt,
        endedAt: row.endedAt,
        durationMs: row.durationMs,
        auditRowKey: row.key,
        sourceEventSeqs: row.sourceEvents?.map((ev) => ev.sequence),
        checkpointId: stepCheckpoint,
        ...(stepSources.length ? { sources: stepSources } : {}),
        ...(stepFilePaths.length ? { filePaths: stepFilePaths } : {}),
        rawToolName: row.label,
        rawAuditDetail: row.detail ? redactExportText(row.detail, { limit: 8000 }) : undefined,
      });
    } else if (row.lane === 'status' && row.label === 'Approval') {
      const approvalOutcome =
        row.status === 'failed' ? '已拒绝或取消' : row.status === 'completed' ? '已授权继续执行' : '等待审批中';
      steps.push({
        id: `step-${steps.length + 1}`,
        index: steps.length + 1,
        kind: 'ask',
        title:
          row.status === 'failed'
            ? '操作审批未通过'
            : row.status === 'completed'
              ? '操作审批已通过'
              : '等待你的操作审批',
        inputSummary: shortSnippet(row.text, 160) || '请求执行受限操作',
        permission: true,
        actionSummary: '触发 PugPort 权限确认闸门',
        outputSummary: approvalOutcome,
        exportOutputSummary: approvalOutcome,
        status: mapStepStatus(row.status),
        startedAt: row.startedAt,
        endedAt: row.endedAt,
        durationMs: row.durationMs,
        auditRowKey: row.key,
        sourceEventSeqs: row.sourceEvents?.map((ev) => ev.sequence),
        rawAuditDetail: row.detail ? redactExportText(row.detail, { limit: 4000 }) : undefined,
      });
    }
  }

  // Merge host-measured file changes (verified by PugPort snapshots).
  for (const measuredPath of effectiveRun.measuredFileChanges?.paths ?? []) {
    const canonicalKey = canonicalRawPathKey(measuredPath, effectiveRun.projectPath);
    const display = normalizeDisplayPath(measuredPath, effectiveRun.projectPath);
    if (!canonicalKey || !display) continue;
    const existing = fileChangeMap.get(canonicalKey);
    const cp = lookupCheckpoint(measuredPath, canonicalKey, undefined, undefined, input.checkpointsByPath);
    fileChangeMap.set(canonicalKey, {
      path: existing?.path ?? measuredPath,
      displayPath: display,
      action: existing?.action ?? 'modified',
      checkpointId: existing?.checkpointId ?? cp,
      auditRowKey: existing?.auditRowKey,
      verified: true,
    });
  }

  // Final answer step (from last model reply row or run.output)
  const replyRows = trajectory.rows.filter((row) => row.lane === 'model' && row.label === 'Model reply');
  const lastReply = replyRows.at(-1);
  const finalAnswer = redactExportText(effectiveRun.output || lastReply?.detail || lastReply?.text || '', {
    limit: 32_000,
  });
  const answerStatus: StoryStepStatus =
    effectiveRun.status === 'failed' || effectiveRun.status === 'cancelled' || effectiveRun.status === 'interrupted'
      ? 'failed'
      : effectiveRun.status === 'running'
        ? 'running'
        : effectiveRun.status === 'queued' || effectiveRun.status === 'waiting-approval'
          ? 'pending'
          : 'completed';
  if (finalAnswer || effectiveRun.status === 'completed' || effectiveRun.status === 'failed') {
    steps.push({
      id: `step-${steps.length + 1}`,
      index: steps.length + 1,
      kind: 'answer',
      title:
        effectiveRun.status === 'failed' || effectiveRun.status === 'cancelled' || effectiveRun.status === 'interrupted'
          ? '任务中断并说明原因'
          : '整理并输出最终回复',
      inputSummary:
        steps.length > 0
          ? `综合前面 ${steps.length} 步的观察与结果`
          : userPrompt
            ? `基于你的问题：${shortSnippet(userPrompt, 120)}`
            : '直接响应当前请求',
      actionSummary: `${routeDecision.executorLabel}（${routeDecision.model}）生成答复`,
      outputSummary:
        answerStatus === 'failed'
          ? shortSnippet(effectiveRun.error || finalAnswer || '执行失败', 200)
          : shortSnippet(finalAnswer, 200) || '回复已生成',
      outputIsRaw: Boolean(answerStatus === 'failed' ? effectiveRun.error || finalAnswer : finalAnswer),
      exportOutputSummary: answerStatus === 'failed' ? '任务未完成' : '回复已生成',
      status: answerStatus,
      startedAt: lastReply?.startedAt ?? effectiveRun.endedAt,
      endedAt: lastReply?.endedAt ?? effectiveRun.endedAt,
      durationMs: lastReply?.durationMs,
      auditRowKey: lastReply?.key,
      sourceEventSeqs: lastReply?.sourceEvents?.map((ev) => ev.sequence),
      rawAuditDetail: lastReply?.detail ? redactExportText(lastReply.detail, { limit: 8000 }) : undefined,
    });
  }

  const startMs = Date.parse(effectiveRun.startedAt);
  const endMs = effectiveRun.endedAt ? Date.parse(effectiveRun.endedAt) : Number.NaN;
  const durationMs =
    Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs ? endMs - startMs : undefined;
  const estimatedCostUsd =
    typeof trajectory.usage.estimatedCostUsd === 'number' && Number.isFinite(trajectory.usage.estimatedCostUsd)
      ? trajectory.usage.estimatedCostUsd
      : undefined;

  const sources = [...sourceMap.values()];
  const fileChanges = [...fileChangeMap.values()];
  const failedStepCount = steps.filter((step) => step.status === 'failed').length;
  const summaryBase = {
    stepCount: steps.length,
    sourceCount: sources.length,
    fileChangeCount: fileChanges.length,
    durationMs,
    estimatedCostUsd,
    failedStepCount,
  };
  // A broadcast summary has no events: its counts come from the bounded summary the server kept at completion.
  const stored = !mergedEvents.length ? effectiveRun.storySummary : undefined;
  const shownBase = stored
    ? {
        stepCount: stored.stepCount,
        sourceCount: stored.sourceCount,
        fileChangeCount: stored.fileChangeCount,
        durationMs: stored.durationMs ?? durationMs,
        estimatedCostUsd: stored.estimatedCostUsd,
        failedStepCount: stored.failedStepCount,
      }
    : summaryBase;
  const summary: StorySummary = {
    ...shownBase,
    compactText: formatStorySummaryStrip(shownBase),
  };

  const incomplete = Boolean(
    effectiveRun.summary ||
    (effectiveRun.auditEventsMissing !== undefined && effectiveRun.auditEventsMissing > 0) ||
    (effectiveRun.eventsDropped !== undefined && effectiveRun.eventsDropped > 0),
  );

  return {
    runId: effectiveRun.id,
    workflowId: effectiveRun.workflowId ?? input.workflow?.id,
    status: effectiveRun.status,
    userPrompt,
    finalAnswer,
    routeDecision,
    steps,
    sources,
    fileChanges,
    summary,
    startedAt: effectiveRun.startedAt,
    endedAt: effectiveRun.endedAt,
    incomplete,
  };
}

const terminalRunStatuses = new Set<RunRecord['status']>(['completed', 'failed', 'cancelled', 'interrupted']);

/**
 * The bounded counts a finished run's story shows, derived once from its full events so the event-free summary that
 * state broadcasts carry can still show them. Undefined while the run is unfinished or has no events.
 */
export function runStorySummary(run: RunRecord): RunStorySummary | undefined {
  if (!run.events.length || !terminalRunStatuses.has(run.status)) return undefined;
  const story = deriveStoryTrajectory({ run });
  return {
    stepCount: story.summary.stepCount,
    toolCallCount: story.steps.filter((step) => step.rawToolName).length,
    sourceCount: story.summary.sourceCount,
    fileChangeCount: story.summary.fileChangeCount,
    failedStepCount: story.summary.failedStepCount,
    ...(story.summary.durationMs !== undefined ? { durationMs: story.summary.durationMs } : {}),
    ...(story.summary.estimatedCostUsd !== undefined ? { estimatedCostUsd: story.summary.estimatedCostUsd } : {}),
    outcome: run.status,
    ...(story.routeDecision.executorLabel ? { routeLabel: story.routeDecision.executorLabel.slice(0, 80) } : {}),
  };
}

const kindBadgeMarkdown: Record<StoryStepKind, string> = {
  read: '读取',
  search: '搜索',
  edit: '修改',
  run: '运行',
  ask: '确认',
  delegate: '委派',
  answer: '回复',
};

function defaultExportOutputSummary(step: StoryStep): string {
  if (step.exportOutputSummary) return step.exportOutputSummary;
  if (step.status === 'failed') return '步骤执行失败';
  if (step.status === 'running') return '步骤执行中';
  if (step.status === 'pending') return '步骤等待中';
  switch (step.kind) {
    case 'read':
      return '读取完成';
    case 'search':
      return '已获取参考结果';
    case 'edit':
      return '已写入变更';
    case 'ask':
      return '已收到确认';
    case 'delegate':
      return '已提交协作任务';
    case 'answer':
      return '回复已生成';
    default:
      return '执行完成';
  }
}

/**
 * Export Story Trajectory as clean, automatically redacted Markdown.
 * Raw tool payloads are omitted unless `includeRawToolPayloads: true` is explicitly opted in.
 */
export function exportStoryMarkdown(story: StoryTrajectory, options: StoryExportOptions = {}): string {
  const exportedAt = options.exportedAt ?? new Date().toISOString();
  const includeRaw = options.includeRawToolPayloads === true;
  const redact = (value: string) => redactExportText(value, { homeDirs: options.homeDirs });
  const lines: string[] = [];

  lines.push(`# ${redact(options.conversationTitle || '执行故事轨迹')}`);
  lines.push('');
  lines.push(`- **摘要**：${story.summary.compactText}`);
  lines.push(`- **路由决策**：${redact(story.routeDecision.headline)}`);
  lines.push(`- **导出时间**：${exportedAt}`);
  lines.push(
    `- **隐私保护**：已自动替换主目录路径为 \`~\` 并脱敏凭据；原始工具载荷${includeRaw ? '已按选择包含（已脱敏）' : '已默认省略'}。`,
  );
  lines.push('');

  if (story.userPrompt) {
    lines.push('## 用户请求');
    lines.push('');
    lines.push(redact(story.userPrompt));
    lines.push('');
  }

  lines.push('## 执行步骤');
  lines.push('');
  for (const step of story.steps) {
    const dur = formatStoryDuration(step.durationMs);
    lines.push(`### ${step.index}. [${kindBadgeMarkdown[step.kind]}] ${redact(step.title)}${dur ? ` (${dur})` : ''}`);
    lines.push('');
    lines.push(`- **输入**：${redact(step.inputSummary)}`);
    lines.push(`- **动作**：${redact(step.actionSummary)}`);
    lines.push(`- **输出**：${redact(includeRaw ? step.outputSummary : defaultExportOutputSummary(step))}`);
    if (includeRaw && step.rawAuditDetail) {
      lines.push('');
      lines.push('<details><summary>原始工具记录（已脱敏）</summary>');
      lines.push('');
      lines.push('```json');
      lines.push(redact(step.rawAuditDetail));
      lines.push('```');
      lines.push('');
      lines.push('</details>');
    }
    lines.push('');
  }

  if (story.sources.length) {
    lines.push('## 参考来源');
    lines.push('');
    for (const source of story.sources) {
      lines.push(`- ${redact(source.label)} — \`${redact(source.location)}\``);
    }
    lines.push('');
  }

  if (story.fileChanges.length) {
    lines.push('## 文件变更');
    lines.push('');
    for (const change of story.fileChanges) {
      lines.push(`- \`${redact(change.displayPath)}\` (${change.action}${change.verified ? ' · 已核验' : ''})`);
    }
    lines.push('');
  }

  if (story.finalAnswer) {
    lines.push('## 最终回复');
    lines.push('');
    lines.push(redact(story.finalAnswer));
    lines.push('');
  }

  return lines.join('\n');
}

/**
 * Export Story Trajectory as automatically redacted ShareGPT JSON (`conversations: [{ from, value }]`).
 * Raw tool payloads are omitted unless `includeRawToolPayloads: true` is explicitly opted in.
 */
export function exportStoryShareGPT(story: StoryTrajectory, options: StoryExportOptions = {}): ShareGPTExport {
  const exportedAt = options.exportedAt ?? new Date().toISOString();
  const includeRaw = options.includeRawToolPayloads === true;
  const redact = (value: string) => redactExportText(value, { homeDirs: options.homeDirs });

  const conversations: ShareGPTMessage[] = [];
  if (story.userPrompt) {
    conversations.push({ from: 'human', value: redact(story.userPrompt) });
  }

  for (const step of story.steps) {
    if (step.kind === 'answer') continue;
    if (includeRaw && step.rawAuditDetail) {
      conversations.push({
        from: 'function_call',
        value: JSON.stringify({
          tool: step.rawToolName ?? step.kind,
          title: redact(step.title),
          input: redact(step.inputSummary),
        }),
      });
      conversations.push({
        from: 'observation',
        value: redact(step.rawAuditDetail),
      });
    } else {
      conversations.push({
        from: 'function_call',
        value: `[${kindBadgeMarkdown[step.kind]}] ${redact(step.title)} — ${redact(step.inputSummary)}`,
      });
      conversations.push({
        from: 'observation',
        value: redact(defaultExportOutputSummary(step)),
      });
    }
  }

  const answerStep = story.steps.find((s) => s.kind === 'answer');
  const gptValue = story.finalAnswer
    ? story.finalAnswer
    : answerStep
      ? includeRaw
        ? answerStep.outputSummary
        : defaultExportOutputSummary(answerStep)
      : '';
  conversations.push({
    from: 'gpt',
    value: redact(gptValue),
  });

  return {
    format: 'sharegpt',
    version: 1,
    redacted: true,
    exportedAt,
    metadata: {
      runId: story.runId,
      ...(story.workflowId ? { workflowId: story.workflowId } : {}),
      ...(options.conversationTitle ? { conversationTitle: redact(options.conversationTitle) } : {}),
      model: story.routeDecision.model,
      executor: redact(story.routeDecision.executorLabel),
      stepCount: story.summary.stepCount,
      ...(story.summary.durationMs !== undefined ? { durationMs: story.summary.durationMs } : {}),
      ...(story.summary.estimatedCostUsd !== undefined ? { estimatedCostUsd: story.summary.estimatedCostUsd } : {}),
      includeRawToolPayloads: includeRaw,
    },
    conversations,
  };
}
