import type { Conversation, ConversationMessage, Project, RunRecord, Workflow } from '../shared/types.ts';
import type { WorkspaceStore } from './workspace-store.ts';

/**
 * The caller gate shared by the memory tool, past-chat recall and prompt assembly. Kept free of zod and the memory
 * service so the workspace can use it without loading either.
 */
const LOCAL_ORIGINS = new Set(['user', 'text', 'role']);

export type MemoryCallerContext = {
  conversationId?: string;
  workflowId?: string;
  runId?: string;
  projectId?: string;
  projectScope?: Project['scope'];
  incognito?: boolean;
  memoryDisabled?: boolean;
  untrustedContent?: boolean;
  thirdParty?: boolean;
  externalAgent?: boolean;
  sideChat?: boolean;
  toolless?: boolean;
  textOnly?: boolean;
  background?: boolean;
  /** Explicit run/workflow permission mode; read-only runs never get mutating memory writes. */
  permissionMode?: 'read-only' | 'workspace-write';
  /** True when invoked from a delegated sub-agent (scout/worker/reviewer). */
  delegated?: boolean;
  /** True when invoked from an agent-spawned work line (conversation.lane). */
  lane?: boolean;
  /** True when invoked from a local-only model turn (workflow.localTurn) that must not spill into cloud prompts. */
  localTurn?: boolean;
  /** Explicit origin source; must be local human ('user' | 'text' | 'role'). Undefined is rejected (fail-closed). */
  permissionOriginSource?: string;
  webInformationUsed?: boolean;
  /** Untrusted web/file text observed during this run, used for deterministic copy-paste overlap checks. */
  untrustedSnippets?: readonly string[];
  /** The turn runs for, or came from, a paired device. */
  deviceTask?: boolean;
  /** Host-marked work from a paired device or other people, or delegated from such work. */
  sharedOrigin?: boolean;
};

/** The run fields the caller gate reads; a prompt built before any run exists passes just the workflow id. */
export type MemoryCallerRun = Pick<RunRecord, 'id' | 'workflowId'> &
  Partial<Pick<RunRecord, 'permissionOrigin' | 'permissionMode' | 'toolless' | 'textOnly' | 'webInformationUsed'>>;

/** Fail-closed caller gate: requires an explicit local human origin and trusted foreground context. */
export function checkMemoryCallerAllowed(
  context: MemoryCallerContext,
): { ok: true } | { ok: false; code: 'incognito_blocked' | 'untrusted_blocked'; message: string } {
  if (context.incognito) {
    return { ok: false, code: 'incognito_blocked', message: '隐身对话禁止读取或写入个人记忆。' };
  }
  if (context.memoryDisabled) {
    return { ok: false, code: 'untrusted_blocked', message: '当前对话已关闭记忆功能。' };
  }
  if (context.permissionMode === 'read-only' || context.delegated || context.lane || context.localTurn) {
    return {
      ok: false,
      code: 'untrusted_blocked',
      message: '只读模式、本地专用轮次或委派子任务禁止写入个人记忆。',
    };
  }
  if (
    context.untrustedContent ||
    context.thirdParty ||
    context.externalAgent ||
    context.sideChat ||
    context.toolless ||
    context.textOnly ||
    context.background
  ) {
    return {
      ok: false,
      code: 'untrusted_blocked',
      message: '不可信内容、外部代理、侧聊、纯聊天或后台唤醒轮次禁止写入记忆。',
    };
  }
  if (!context.permissionOriginSource || !LOCAL_ORIGINS.has(context.permissionOriginSource)) {
    return {
      ok: false,
      code: 'untrusted_blocked',
      message: '仅本机用户的受信任会话允许写入个人记忆。',
    };
  }
  return { ok: true };
}

/** Derive a fail-closed MemoryCallerContext from WorkspaceStore + RunRecord (helper for Wave 2B bridge wiring). */
export function buildMemoryCallerContext(
  store: WorkspaceStore,
  run: MemoryCallerRun & Partial<RunRecord>,
  options: { background?: boolean; untrustedSnippets?: readonly string[] } = {},
): MemoryCallerContext {
  const workflow = run.workflowId ? store.get<Workflow>('workflow', run.workflowId) : undefined;
  const conversation = workflow ? store.get<Conversation>('conversation', workflow.conversationId) : undefined;
  const project = conversation ? store.get<Project>('project', conversation.projectId) : undefined;
  const userMessage = workflow ? store.get<ConversationMessage>('message', workflow.userMessageId) : undefined;
  const externalConversation = conversation ? !!store.get('external-conversation', conversation.id) : false;
  const isBackground = Boolean(
    options.background ||
    workflow?.input?.backgroundTrigger ||
    workflow?.input?.routineId ||
    workflow?.input?.deviceId ||
    workflow?.remoteProgress,
  );
  // A foreground task typed directly in PugPort has no external permissionOrigin; require a matching local user message.
  const explicitOrigin = run.permissionOrigin?.source ?? workflow?.input.permissionOrigin?.source;
  const isLocalHumanTyped =
    !explicitOrigin &&
    !isBackground &&
    !externalConversation &&
    !!workflow &&
    !!conversation &&
    !!userMessage &&
    userMessage.role === 'user' &&
    userMessage.conversationId === conversation.id &&
    !userMessage.externalAgent &&
    !userMessage.externalRequest &&
    !userMessage.device &&
    !userMessage.importedFrom;
  const permissionOriginSource = explicitOrigin ?? (isLocalHumanTyped ? 'user' : undefined);

  const permissionMode =
    run.permissionMode === 'read-only' || workflow?.input?.permissionMode === 'read-only'
      ? 'read-only'
      : (run.permissionMode ?? workflow?.input?.permissionMode);

  return {
    conversationId: conversation?.id,
    workflowId: workflow?.id,
    runId: run.id,
    projectId: project?.id,
    projectScope: project?.scope,
    incognito: !!conversation?.incognito,
    memoryDisabled: conversation?.memory === 'off',
    untrustedContent:
      !!workflow?.input?.untrustedContent ||
      !!conversation?.untrustedContent ||
      !!userMessage?.untrustedContent ||
      (conversation ? store.untrustedConversation(conversation.id) : false),
    thirdParty: !!userMessage?.externalRequest?.thirdParty || !!userMessage?.combinedFrom,
    externalAgent: !!userMessage?.externalAgent || externalConversation,
    sideChat: !!conversation?.sideChat,
    toolless: !!run.toolless,
    textOnly: !!run.textOnly,
    background: isBackground,
    permissionMode,
    delegated: Boolean(workflow?.delegation),
    lane: Boolean(conversation?.lane),
    localTurn: Boolean(workflow?.localTurn),
    permissionOriginSource,
    webInformationUsed: !!run.webInformationUsed,
    untrustedSnippets: options.untrustedSnippets,
    deviceTask: Boolean(workflow?.input?.deviceId || userMessage?.device),
    sharedOrigin: Boolean(run.permissionOrigin?.shared || workflow?.input.permissionOrigin?.shared),
  };
}

/** Origins that are someone or something other than the owner at this computer. */
const FOREIGN_ORIGINS = new Set(['external', 'device', 'caller', 'untrusted']);

/**
 * How much personal memory a turn's prompt may carry, read from the same caller context as the memory/recall tools.
 * Unlike the write gate, it does not look at read-only mode, delegation, work lines or local-only turns.
 * - 'none': incognito; or a third-party message, an outside agent or external conversation, untrusted content, a
 *   paired-device task, host-marked shared work, or an 'external' / 'caller' / 'device' / 'untrusted' origin.
 * - 'owner': only the owner's own instructions, when memory is off for the chat, the turn is a background wakeup,
 *   side chat, toolless or text-only, or its origin is missing or not a local human one ('user' / 'text' / 'role'),
 *   e.g. a sub-task whose origin is 'parent' or a Mods author turn ('mode').
 * - 'full': the owner's instructions plus agent-curated memory, otherwise (a local foreground turn the owner typed).
 */
export function memoryInjectionLevel(context: MemoryCallerContext): 'none' | 'owner' | 'full' {
  if (context.incognito) return 'none';
  if (
    context.thirdParty ||
    context.externalAgent ||
    context.untrustedContent ||
    context.deviceTask ||
    context.sharedOrigin ||
    (context.permissionOriginSource !== undefined && FOREIGN_ORIGINS.has(context.permissionOriginSource))
  )
    return 'none';
  if (
    context.memoryDisabled ||
    context.background ||
    context.sideChat ||
    context.toolless ||
    context.textOnly ||
    !context.permissionOriginSource ||
    !LOCAL_ORIGINS.has(context.permissionOriginSource)
  )
    return 'owner';
  return 'full';
}
