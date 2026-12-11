import './platform/under-test.mjs';
import { access, realpath } from 'node:fs/promises';
import { isAbsolute, relative, sep } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  canonicalDestination,
  containsCanonicalPath,
  expandToolPath,
  isExactAllowedFile,
  isProtectedPath,
  isSafeSearchPattern,
} from './platform/path-scope.mjs';

export const permissionCommand = 'studio-permissions-v1';
export const hostBridgeCommand = 'studio-host-bridge-v1';
export const budgetCommand = 'studio-api-budget-v1';
export const codemodeCommand = 'studio-codemode-v1';
const readTools = new Set(['read', 'grep', 'find', 'ls']);
const fileTools = new Set(['read', 'grep', 'find', 'ls', 'edit', 'write']);
const shellTools = new Set(['bash', 'powershell']);
/** Matches Pi 1.10.0's `normalizeUnicodeSpaces` regex in `utils/paths.js`. */
const piUnicodeSpaces = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
const realpathNative = (target) => (typeof realpath.native === 'function' ? realpath.native(target) : realpath(target));
const blocked = (reason) => ({ block: true, reason });
/** Credentials and PugPort internals a command must never see: tests would bill the card's key outside its budget. */
const hiddenFromCommands =
  /^(?:COMBORUNNER_|PUGPORT_)|^ELECTRON_RUN_AS_NODE$|API_?KEY|SECRET|ACCESS_KEY|SESSION_TOKEN/i;
const variableName = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * A trusted turn's command, preceded by removing those variables and restoring the user's own home folders (the API
 * card's process points HOME at its private folder). Pi passes its whole environment to commands.
 */
export function commandForTrustedTurn(tool, command, env = process.env) {
  const drop = Object.keys(env).filter((name) => variableName.test(name) && hiddenFromCommands.test(name));
  let home = {};
  try {
    home = JSON.parse(env.COMBORUNNER_PI_USER_HOME || '{}');
  } catch {
    home = {};
  }
  const restore = Object.entries(home).filter(([name, value]) => variableName.test(name) && typeof value === 'string');
  if (tool === 'powershell') {
    const quote = (value) => `'${value.replace(/'/g, "''")}'`;
    const lines = [
      ...drop.map((name) => `Remove-Item -LiteralPath Env:${name} -ErrorAction SilentlyContinue`),
      ...restore.map(([name, value]) => `$env:${name} = ${quote(value)}`),
    ];
    return lines.length ? `${lines.join('; ')}; ${command}` : command;
  }
  const quote = (value) => `'${value.replace(/'/g, "'\\''")}'`;
  const lines = [
    ...(drop.length ? [`unset ${drop.join(' ')}`] : []),
    ...restore.map(([name, value]) => `export ${name}=${quote(value)}`),
  ];
  return lines.length ? [...lines, command].join('\n') : command;
}

/**
 * The provider attribution headers Pi adds by itself: OpenRouter's app headers, NVIDIA NIM's billing origin and
 * OpenCode's client name, also sent to a custom API whose address is on those hosts. Pi 1.6 left them out under
 * PI_TELEMETRY=0; Pi 1.7 removed that switch and always adds them.
 */
export const piAttributionHeaders = [
  'HTTP-Referer',
  'X-OpenRouter-Title',
  'X-OpenRouter-Categories',
  'X-BILLING-INVOKE-ORIGIN',
  'x-opencode-client',
];

/**
 * PugPort's requests do not advertise Pi to the provider. A null request header removes Pi's default; a value the
 * user configured for the provider or model is already in `headers` and is sent unchanged.
 */
export function registerPiNoAttribution(pi) {
  pi.on('before_provider_headers', (event) => {
    const present = new Set(Object.keys(event.headers).map((name) => name.toLowerCase()));
    for (const name of piAttributionHeaders) if (!present.has(name.toLowerCase())) event.headers[name] = null;
  });
}

/** Reuse Pi's isolated runner; extra model calls must go through the host's routed, metered tools. */
export async function registerPiCodemode(pi) {
  const { createCodemodeExtension } = await import('@earendil-works/pi-coding-agent');
  createCodemodeExtension({ mode: 'on', models: false })(pi);
  pi.registerCommand(codemodeCommand, {
    description: 'PugPort mixed Code Mode with host permissions and no direct model calls v1',
    handler: async (_args, ctx) => ctx.ui.notify('PugPort Code Mode ready.', 'info'),
  });
}

/** Local cost estimates can stop later requests; a provider hard limit remains the billing boundary. */
export function registerPiBudgetGuard(pi, budget, now = Date.now) {
  const expiresAt = budget.expiresAt === undefined ? undefined : Date.parse(budget.expiresAt);
  if (
    typeof budget.maxCostUsd !== 'number' ||
    !Number.isFinite(budget.maxCostUsd) ||
    budget.maxCostUsd <= 0 ||
    (expiresAt !== undefined && !Number.isFinite(expiresAt))
  )
    throw new Error('runtime-permission-or-sandbox-error');
  let cost = 0;
  let stopped;
  const check = (ctx, forced) => {
    const reason =
      stopped ||
      forced ||
      (expiresAt !== undefined && now() >= expiresAt
        ? 'api-budget-expired'
        : cost >= budget.maxCostUsd
          ? 'api-budget-exhausted'
          : undefined);
    if (reason) {
      // Pi catches extension exceptions, so abort the real request signal before returning.
      ctx.abort();
      if (!stopped) ctx.ui.notify(reason, 'error');
      stopped = reason;
    }
    return reason;
  };
  pi.on('message_end', (event, ctx) => {
    if (event.message?.role !== 'assistant') return;
    const observed = event.message.usage?.cost?.total;
    if (typeof observed !== 'number' || !Number.isFinite(observed) || observed < 0) {
      check(ctx, 'api-budget-usage-unknown');
      return;
    }
    cost += observed;
    check(ctx);
  });
  pi.on('before_provider_request', (_event, ctx) => {
    check(ctx);
    ctx.signal?.throwIfAborted();
  });
  pi.on('tool_call', (_event, ctx) => {
    const reason = check(ctx);
    return reason ? blocked(reason) : undefined;
  });
  pi.registerCommand(budgetCommand, {
    description: 'PugPort host-owned per-run API spending and cutoff guard v1',
    handler: async (_args, ctx) => ctx.ui.notify('PugPort API budget guard ready.', 'info'),
  });
}

/** Register only tools granted by the live host token; no provider credential crosses this bridge. */
export async function registerPiHostBridge(pi, environment, fetchImpl = fetch) {
  const url = new URL(environment.COMBORUNNER_AGENT_BRIDGE_URL);
  const token = environment.COMBORUNNER_AGENT_BRIDGE_TOKEN;
  const expected = JSON.parse(environment.COMBORUNNER_AGENT_BRIDGE_TOOLS || 'null');
  if (
    url.protocol !== 'http:' ||
    !['127.0.0.1', '[::1]'].includes(url.hostname) ||
    url.username ||
    url.password ||
    typeof token !== 'string' ||
    !token ||
    !Array.isArray(expected) ||
    expected.length > 256 ||
    expected.some((name) => typeof name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_-]{0,119}$/.test(name)) ||
    new Set(expected).size !== expected.length
  )
    throw new Error('runtime-permission-or-sandbox-error');
  const request = async (method, params, signal, timeout) => {
    signal?.throwIfAborted();
    const response = await fetchImpl(url, {
      method: 'POST',
      redirect: 'error',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: randomUUID(), method, params }),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeout)]) : AbortSignal.timeout(timeout),
    });
    if (!response.ok) throw new Error('PugPort host tool authorization or connection failed.');
    const text = await response.text();
    if (text.length > 8 * 1024 * 1024) throw new Error('PugPort host tool response exceeded the protocol limit.');
    const data =
      response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() === 'text/event-stream'
        ? text
            .split(/\r\n|\r|\n/)
            .filter((line) => line.startsWith('data:'))
            .at(-1)
            ?.slice(5)
        : text;
    const packet = JSON.parse(data ?? '');
    if (packet.error || !packet.result || typeof packet.result !== 'object')
      throw new Error('PugPort host tool request failed.');
    return packet.result;
  };
  const catalogue = await request('tools/list', {}, undefined, 20_000);
  if (!Array.isArray(catalogue.tools) || catalogue.tools.length !== expected.length)
    throw new Error('PugPort host tool catalogue changed.');
  const names = new Set();
  for (const tool of catalogue.tools) {
    if (!expected.includes(tool.name) || names.has(tool.name) || tool.inputSchema?.type !== 'object')
      throw new Error('PugPort host tool catalogue is invalid.');
    const name = `pugport_${tool.name}`;
    names.add(tool.name);
    pi.registerTool({
      name,
      label: `PugPort · ${tool.name}`,
      description: tool.description || `PugPort host tool ${tool.name}`,
      parameters: tool.inputSchema,
      async execute(toolCallId, args, signal, _onUpdate, ctx) {
        const signals = [signal, ctx.signal].filter(Boolean);
        const activeSignal = signals.length ? AbortSignal.any(signals) : undefined;
        const result = await request('tools/call', { name: tool.name, arguments: args }, activeSignal, 660_000);
        const content = Array.isArray(result.content) ? result.content : [];
        if (result.isError === true)
          throw new Error(
            `PugPort host tool failed: ${content
              .filter((part) => part.type === 'text')
              .map((part) => part.text)
              .join('\n')
              .slice(0, 20000)}`,
          );
        return {
          content: content.length ? content : [{ type: 'text', text: JSON.stringify(result.structuredContent ?? {}) }],
          details: { source: 'pugport', tool: tool.name, nativeToolCallId: toolCallId },
        };
      },
    });
  }
  pi.registerCommand(hostBridgeCommand, {
    description: 'PugPort run-scoped host tools and delegation bridge v1',
    handler: async (_args, ctx) => ctx.ui.notify('PugPort host tool bridge ready.', 'info'),
  });
  return new Set(expected.map((name) => `pugport_${name}`));
}

/** Resolve the actual file scope alongside the approval description; this is not an OS sandbox. */
export async function describePiToolCall(event, cwd) {
  const tool = event.toolName;
  const input = event.input && typeof event.input === 'object' ? event.input : {};
  const call = typeof event.toolCallId === 'string' ? event.toolCallId.slice(0, 200) : 'unknown';
  if (shellTools.has(tool)) {
    if (typeof input.command !== 'string' || !input.command.trim()) throw new Error('Missing shell command');
    if (input.command.length > 12000) throw new Error('Shell command is too long for a complete approval preview');
    return {
      kind: 'shell',
      title: `Pi · ${tool} · 执行命令`,
      message: `工具调用：${call}\n工作目录：${cwd}\n\n将运行以下命令：\n${input.command}\n\nPi 没有操作系统沙箱。此命令可能读写工作区外文件、访问网络或启动其他程序；本次批准只针对这一条工具调用。`,
    };
  }
  if (!fileTools.has(tool)) throw new Error('Tool is not allowed by the PugPort bridge');
  const path = typeof input.path === 'string' ? input.path : ['grep', 'find', 'ls'].includes(tool) ? '.' : undefined;
  if (!path || path.length > 4096 || path.includes('\0')) throw new Error('Invalid file-tool path');
  // Mirror Pi 1.10.0's `resolveToCwd` (unicode space normalization) and `resolveReadPath` fallback chain so
  // authorization evaluates the exact filesystem target Pi will open, plus all fallback candidates.
  const normalizedPath = path.replace(piUnicodeSpaces, ' ');
  const primaryExpanded = expandToolPath(normalizedPath, cwd);
  const rawVariants = [primaryExpanded];
  if (tool === 'read') {
    const amPm = primaryExpanded.replace(/ (AM|PM)\./gi, '\u202F$1.');
    const nfd = primaryExpanded.normalize('NFD');
    const curly = primaryExpanded.replace(/'/g, '\u2019');
    const nfdCurly = nfd.replace(/'/g, '\u2019');
    for (const variant of [amPm, nfd, curly, nfdCurly]) {
      if (!rawVariants.includes(variant)) rawVariants.push(variant);
    }
  }
  if (normalizedPath !== path) {
    const literalExpanded = expandToolPath(path, cwd);
    if (!rawVariants.includes(literalExpanded)) rawVariants.push(literalExpanded);
  }
  const root = await realpathNative(cwd);
  let effectiveExpanded = primaryExpanded;
  if (tool === 'read') {
    for (const variant of rawVariants) {
      const exists = await access(variant)
        .then(() => true)
        .catch(() => false);
      if (exists) {
        effectiveExpanded = variant;
        break;
      }
    }
  }
  const destination = await canonicalDestination(effectiveExpanded);
  const candidateDestinations = [destination];
  for (const variant of rawVariants) {
    const dest =
      variant === effectiveExpanded ? destination : await canonicalDestination(variant).catch(() => undefined);
    if (dest && !candidateDestinations.includes(dest)) candidateDestinations.push(dest);
  }
  const isOutside = (dest) => {
    const rel = relative(root, dest);
    return !containsCanonicalPath(root, dest) && (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel));
  };
  const outside = candidateDestinations.some(isOutside);
  const mutates = tool === 'write' || tool === 'edit';
  const scope = outside ? '工作区外' : '工作区内';
  let preview = '';
  if (tool === 'write') preview = `\n\n写入内容预览：\n${String(input.content ?? '').slice(0, 10000)}`;
  if (tool === 'edit') {
    // Pi groups changes to one file in edits[]. Never show an empty legacy preview.
    if (!Array.isArray(input.edits) || !input.edits.length) throw new Error('Missing edit operations');
    preview = `\n\n共 ${input.edits.length} 处替换：\n${input.edits
      .map(
        (edit, index) =>
          `第 ${index + 1} 处替换前：\n${String(edit.oldText ?? '')}\n替换后：\n${String(edit.newText ?? '')}`,
      )
      .join('\n\n')
      .slice(0, 10000)}`;
  }
  if (tool === 'grep' || tool === 'find')
    preview = `\n\n检索参数：${JSON.stringify({ pattern: input.pattern, glob: input.glob, limit: input.limit }).slice(0, 3000)}`;
  return {
    kind: 'file',
    outside,
    destination,
    candidateDestinations,
    title: `Pi · ${tool} · ${scope}${mutates ? '写入' : '读取'}`,
    message: `工具调用：${call}\n项目目录：${root}\n请求路径：${path}\n解析目标：${destination}\n范围：${scope}\n${outside ? `本次操作将${mutates ? '修改' : '读取'}所选项目目录之外的内容。` : `本次操作将${mutates ? '修改' : '读取'}项目中的内容。`}${preview}\n\n内容预览可能截断。路径范围仅用于提示，不能替代操作系统沙箱；符号链接和并发文件变化仍由本机文件系统决定。本次批准只针对这一条工具调用。`,
  };
}

/** The folders besides the project a local model card's read-only file tools may read, or undefined (no limit set). */
function readRootsFrom(value) {
  if (!value) return undefined;
  try {
    const roots = JSON.parse(value);
    return Array.isArray(roots) ? roots.filter((root) => typeof root === 'string' && isAbsolute(root)) : [];
  } catch {
    return [];
  }
}

async function withinReadRoots(destination, roots) {
  for (const given of roots) {
    const root = await realpathNative(given).catch(() => undefined);
    if (root && containsCanonicalPath(root, destination)) return true;
  }
  return false;
}

export default function studioPermissions(pi) {
  // Set by PugPort before spawning Pi. Never take this policy from a model/tool argument.
  const approvalMode = process.env.COMBORUNNER_TOOL_APPROVAL_MODE === 'auto' ? 'auto' : 'ask';
  const readOnly = process.env.COMBORUNNER_PI_PERMISSION_MODE === 'read-only';
  // Set by PugPort for a local model card only: its read-only file tools read the project and these folders (PugPort's
  // attachments), nothing else. Other cards' read-only file tools are unchanged.
  const readRoots = readRootsFrom(process.env.COMBORUNNER_PI_READ_ROOTS);
  const attachmentFiles = readRootsFrom(process.env.COMBORUNNER_PI_ATTACHMENT_FILES) ?? [];
  // Host-computed protected read/write lists cover the owner's real HOME/APPDATA/CLI env even when API cards
  // isolate HOME/USERPROFILE to target.agentDir; child's own protectedPaths() are merged by isProtectedPath().
  const legacyProtected = readRootsFrom(process.env.COMBORUNNER_PI_PROTECTED_ROOTS) ?? [];
  const protectedReadRoots = [
    ...(readRootsFrom(process.env.COMBORUNNER_PI_PROTECTED_READ_ROOTS) ?? []),
    ...legacyProtected,
  ];
  const protectedWriteRoots = [
    ...(readRootsFrom(process.env.COMBORUNNER_PI_PROTECTED_WRITE_ROOTS) ?? []),
    ...protectedReadRoots,
  ];
  const prohibitCommands = process.env.COMBORUNNER_PI_PROHIBIT_COMMANDS === '1';
  const webDriven = process.env.COMBORUNNER_PI_WEB_DRIVEN === '1';
  // A trusted project's writable turn runs commands like Codex and Claude do there (decided by PugPort, never a tool).
  const trustedCommands = process.env.COMBORUNNER_PI_TRUSTED_COMMANDS === '1';
  const codemode = process.env.COMBORUNNER_PI_CODEMODE === 'on';
  registerPiNoAttribution(pi);
  if (process.env.COMBORUNNER_PI_API_BUDGET)
    registerPiBudgetGuard(pi, JSON.parse(process.env.COMBORUNNER_PI_API_BUDGET));
  let hostTools = new Set();
  const isAuthorizedAttachment = async (destination, recursive) => {
    if (!recursive && attachmentFiles.length && (await isExactAllowedFile(destination, attachmentFiles))) return true;
    return false;
  };
  const checkReadTool = async (event, ctx) => {
    const request = await describePiToolCall(event, ctx.cwd);
    if (ctx.signal?.aborted) return blocked('PugPort cancelled this tool call.');
    const recursive = ['grep', 'find', 'ls'].includes(event.toolName);
    const input = event.input && typeof event.input === 'object' ? event.input : {};
    const candidateDestinations = request.candidateDestinations ?? [request.destination];
    // Validate filesystem glob parameters (find.pattern, grep.glob) — never content regex grep.pattern.
    const unsafeGlob =
      (event.toolName === 'find' && !isSafeSearchPattern(input.pattern)) ||
      (event.toolName === 'grep' && !isSafeSearchPattern(input.glob));
    // Always check protected credential/config paths FIRST so secret reads never get mislabeled as outside-denials.
    for (const dest of candidateDestinations) {
      if (await isProtectedPath(dest, 'read', protectedReadRoots, process.env, recursive)) {
        ctx.ui?.notify?.(`pugport-secret-denied:${event.toolCallId ?? ''}`, 'info');
        return blocked('PugPort 保护系统凭据与账号目录，本次读取未执行。');
      }
    }
    const bindCanonicalReadPath = () => {
      // Bind read input to the exact validated canonical destination so Pi cannot fall back to an alternate path.
      if (
        event.toolName === 'read' &&
        event.input &&
        typeof event.input === 'object' &&
        !Object.isFrozen(event.input)
      ) {
        event.input.path = request.destination;
      }
    };
    if (readRoots) {
      if (
        unsafeGlob ||
        (request.outside &&
          !(await withinReadRoots(request.destination, readRoots)) &&
          !(await isAuthorizedAttachment(request.destination, recursive)))
      ) {
        if (approvalMode === 'auto') ctx.ui?.notify?.(`pugport-outside-denied:${event.toolCallId ?? ''}`, 'info');
        return blocked(
          'PugPort 只让本机模型读这次的项目文件夹和 PugPort 的附件文件夹；这个路径在它们之外，本次没有读。',
        );
      }
      bindCanonicalReadPath();
      return undefined;
    }
    if (readOnly || approvalMode === 'auto') {
      // On web-driven turns (both read-only and untrusted auto), restrict outside reads to authorized attachments.
      if (
        webDriven &&
        !trustedCommands &&
        (unsafeGlob || (request.outside && !(await isAuthorizedAttachment(request.destination, recursive))))
      ) {
        ctx.ui?.notify?.(`pugport-outside-denied:${event.toolCallId ?? ''}`, 'info');
        return blocked('本轮上下文含网页结果，PugPort 自动模式只允许读取工作区和附件目录内的文件。');
      }
      if (unsafeGlob) {
        ctx.ui?.notify?.(`pugport-outside-denied:${event.toolCallId ?? ''}`, 'info');
        return blocked('PugPort 自动模式拒绝了超出范围的检索模式。');
      }
      bindCanonicalReadPath();
      return undefined;
    }
    // Ask mode: reads inside the workspace or this turn's authorized attachments run without prompting.
    if (!unsafeGlob && (!request.outside || (await isAuthorizedAttachment(request.destination, recursive)))) {
      bindCanonicalReadPath();
      return undefined;
    }
    const allowed = await ctx.ui.confirm(request.title, request.message, { signal: ctx.signal, timeout: 600_000 });
    if (!allowed || ctx.signal?.aborted) return blocked('PugPort denied or cancelled this tool call.');
    bindCanonicalReadPath();
    return undefined;
  };
  pi.on('tool_call', async (event, ctx) => {
    if (ctx.signal?.aborted) return blocked('PugPort cancelled this tool call.');
    if (prohibitCommands && shellTools.has(event.toolName))
      return blocked('The user prohibited commands for this run.');
    // Only the orchestration is allowed here. Pi sends every nested call back through these hooks.
    if (codemode && event.toolName === 'codemode') return undefined;
    // Authorization and operation scope are enforced again by the same host AgentBridge.
    if (hostTools.has(event.toolName)) return undefined;
    if (readOnly) {
      if (readTools.has(event.toolName)) {
        try {
          return await checkReadTool(event, ctx);
        } catch {
          return blocked(
            readRoots
              ? 'PugPort 只让本机模型读这次的项目文件夹和 PugPort 的附件文件夹；这个路径在它们之外，本次没有读。'
              : 'PugPort could not validate this file path; it was not read.',
          );
        }
      }
      return blocked('PugPort read-only mode does not authorize this tool.');
    }
    if (approvalMode === 'ask' && !ctx.hasUI)
      return blocked('PugPort approval bridge is unavailable; this tool was not executed.');
    try {
      if (readTools.has(event.toolName)) return await checkReadTool(event, ctx);
      if (approvalMode === 'auto' && shellTools.has(event.toolName) && trustedCommands) {
        await describePiToolCall(event, ctx.cwd);
        if (ctx.signal?.aborted) return blocked('PugPort cancelled this tool call.');
        event.input.command = commandForTrustedTurn(event.toolName, event.input.command);
        return undefined;
      }
      if (approvalMode === 'auto' && shellTools.has(event.toolName)) {
        ctx.ui?.notify?.(`pugport-command-untrusted:${event.toolCallId}`, 'info');
        return blocked(
          'PugPort 自动模式不执行 Pi shell 命令：Pi 没有操作系统沙箱。请使用 Codex 原生执行器完成需要 shell 的任务；本次命令未执行。',
        );
      }
      const request = await describePiToolCall(event, ctx.cwd);
      if (ctx.signal?.aborted) return blocked('PugPort cancelled this tool call.');
      // Hard-block protected credential/config writes across BOTH auto and ask modes.
      if (request.kind === 'file') {
        const writeCandidates = request.candidateDestinations ?? [request.destination];
        for (const dest of writeCandidates) {
          if (await isProtectedPath(dest, 'write', protectedWriteRoots)) {
            ctx.ui?.notify?.(`pugport-secret-denied:${event.toolCallId ?? ''}`, 'info');
            return blocked('PugPort 保护系统凭据与配置目录，本次写入未执行。');
          }
        }
      }
      if (approvalMode === 'auto') {
        if (request.kind !== 'file') {
          ctx.ui?.notify?.(`pugport-outside-denied:${event.toolCallId ?? ''}`, 'info');
          return blocked('PugPort 自动模式不允许执行此工具操作；本次未执行。');
        }
        if (request.outside && !trustedCommands) {
          ctx.ui?.notify?.(`pugport-outside-denied:${event.toolCallId ?? ''}`, 'info');
          return blocked(
            'PugPort 自动模式仅允许所选工作区内的文件工具；当前路径解析到了工作区之外，本次操作未执行。请在所选项目内完成任务。',
          );
        }
        return undefined;
      }
      const allowed = await ctx.ui.confirm(request.title, request.message, { signal: ctx.signal, timeout: 600_000 });
      if (!allowed || ctx.signal?.aborted) return blocked('PugPort denied or cancelled this tool call.');
      return undefined;
    } catch {
      return blocked(
        approvalMode === 'auto'
          ? 'PugPort 自动模式无法验证此工具或路径；只支持所选工作区内的 read、grep、find、ls、edit、write，本次操作未执行。需要 shell 时请使用 Codex 原生执行器。'
          : 'PugPort could not validate or approve this tool call; it was not executed.',
      );
    }
  });

  // Discovery checks this marker before enabling any model work. The optional probe exercises
  // RPC confirmation without prompting a model, reading project files, or changing them.
  pi.registerCommand(permissionCommand, {
    description: 'PugPort scoped file automation and per-call permission bridge v1',
    handler: async (args, ctx) => {
      if (args.trim() !== 'probe') {
        ctx.ui.notify('PugPort permission bridge ready.', 'info');
        return;
      }
      const allowed = await ctx.ui.confirm(
        'PugPort permission bridge probe',
        '无模型验证：确认这一项不会读取或修改项目文件。',
        { signal: ctx.signal, timeout: 5000 },
      );
      ctx.ui.notify(allowed ? 'studio-permissions-probe:approved' : 'studio-permissions-probe:denied', 'info');
    },
  });
  const registrations = [];
  if (codemode) registrations.push(registerPiCodemode(pi));
  if (process.env.COMBORUNNER_AGENT_BRIDGE_URL || process.env.COMBORUNNER_AGENT_BRIDGE_TOKEN)
    registrations.push(
      registerPiHostBridge(pi, { ...process.env }).then((names) => {
        hostTools = names;
      }),
    );
  if (registrations.length) return Promise.all(registrations).then(() => undefined);
}
