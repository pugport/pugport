import './platform/under-test.ts';
import { createHash } from 'node:crypto';
import { constants, realpath } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { isExternalClaudeTarget, type ExternalClaudeRuntimeTarget } from '../shared/accounts.ts';
import type { RuntimeTarget, SubscriptionPlan } from '../shared/types.ts';
import { captureTarget } from './adapters/process.ts';
import {
  assertValidExternalClaudeProfileTarget,
  type ExternalClaudeProfilesOptions,
} from './external-claude-profiles.ts';
import { nativeAccountEnvironment } from './native-accounts.ts';
import { cliEnvironment } from './platform/executables.ts';
import { currentHost, type Host } from './platform/host.ts';
import { subscriptionPlan } from './subscription-plan.ts';

const PROFILE_URL = 'https://api.anthropic.com/api/oauth/profile';
const MAX_BYTES = 256 * 1024;
const DEFAULT_CLI_TIMEOUT_MS = 5000;
const AUTH_STATUS_CACHE_TTL_MS = 60_000;
const AUTH_STATUS_CACHE_MAX_ENTRIES = 64;
const SOURCE = 'Claude 官方账户资料';
const CLI_AUTH_SOURCE = 'Claude CLI auth status';
const CONTROL_CHARS = /[\0\r\n]/;
const INHERITED_CLAUDE_AUTH_ENV =
  /^(?:ANTHROPIC_|CLAUDE_CODE_(?:OAUTH_TOKEN|USE_(?:BEDROCK|VERTEX|FOUNDRY))|AWS_BEARER_TOKEN_BEDROCK$)/i;

type Row = Record<string, unknown>;
const object = (value: unknown): Row =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Row) : {};
const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
const comparable = (value: string) => (process.platform === 'win32' ? resolve(value).toLowerCase() : resolve(value));
// Unlike fs/promises.realpath's native Windows implementation, this resolver preserves
// harmless 8.3 spellings (including hosted runners' TEMP) while still resolving links.
const credentialRealpath = promisify(realpath);
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

export type ClaudeSubscriptionDependencies = {
  readCredentials: (path: string, signal: AbortSignal) => Promise<string>;
  /**
   * Runs `claude auth status --json` so Claude CLI resolves OS Keychain credentials cleanly
   * without PugPort touching raw OAuth tokens.
   * For a default local login without an explicit `CLAUDE_CONFIG_DIR`, `configDirectory` may be empty.
   */
  runAuthStatus?: (command: string, configDirectory: string, signal: AbortSignal) => Promise<unknown>;
  fetch: typeof fetch;
  now: () => number;
  /** Tests may shorten the deadline; production reads never exceed ten seconds. */
  timeoutMs: number;
  host?: Host;
  /** Optional external profile root override for tests. */
  externalOptions?: ExternalClaudeProfilesOptions;
};

export type ParsedClaudeAuthStatus = {
  loggedIn?: boolean;
  subscription?: SubscriptionPlan;
  note?: string;
  /** True when the CLI explicitly identified the tier (e.g. `max_20x`, `pro`, `ultra`) or rejected auth. */
  authoritativeTier: boolean;
  identityMismatch?: boolean;
  configDirectoryMismatch?: boolean;
};

/**
 * Minimized non-PII representation cached for signed-in `claude auth status --json` probes.
 * Raw email, orgId, and orgName are NEVER stored in memory; only salted-namespace hashes are kept
 * for identity-consistency verification.
 */
type MinimizedAuthStatus = {
  loggedIn: true;
  authMethodNormalized: string;
  apiProvider: string;
  emailHash?: string;
  orgIdHash?: string;
  configDirectory?: string;
  label?: string;
  authoritativeTier: boolean;
};

type CachedAuthStatus = {
  at: number;
  summary: MinimizedAuthStatus;
};

const authStatusCache = new Map<string, CachedAuthStatus>();
const authStatusInFlight = new Map<string, Promise<MinimizedAuthStatus | { loggedIn: false } | null>>();

function evictExpiredAuthStatusCache(now: number): void {
  for (const [key, entry] of authStatusCache) {
    if (now < entry.at || now - entry.at >= AUTH_STATUS_CACHE_TTL_MS) authStatusCache.delete(key);
  }
  while (authStatusCache.size > AUTH_STATUS_CACHE_MAX_ENTRIES) {
    const oldestKey = authStatusCache.keys().next().value;
    if (oldestKey === undefined) break;
    authStatusCache.delete(oldestKey);
  }
}

export function clearClaudeSubscriptionCache(targetId?: string): void {
  if (!targetId) {
    authStatusCache.clear();
    authStatusInFlight.clear();
    return;
  }
  const prefix = `${targetId}\0`;
  for (const key of authStatusCache.keys()) if (key.startsWith(prefix)) authStatusCache.delete(key);
  for (const key of authStatusInFlight.keys()) if (key.startsWith(prefix)) authStatusInFlight.delete(key);
}

/** Diagnostic/test helper exposing only cached key count, never any cached payloads. */
export function claudeSubscriptionCacheSize(now = Date.now()): number {
  evictExpiredAuthStatusCache(now);
  return authStatusCache.size;
}

async function validateConfigDirectory(directory: string): Promise<void> {
  if (!directory || !isAbsolute(directory) || CONTROL_CHARS.test(directory)) throw new Error('path');
  const info = await lstat(directory);
  if (info.isSymbolicLink() || !info.isDirectory()) throw new Error('path');
  if (comparable(await credentialRealpath(directory)) !== comparable(directory)) throw new Error('path');
}

async function readCredentials(path: string, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted();
  // Use only the profile reported by this CLI. Do not follow an alias to another account's credentials.
  for (const entry of [dirname(path), path]) {
    const info = await lstat(entry);
    if (
      info.isSymbolicLink() ||
      (entry === path ? !info.isFile() : !info.isDirectory()) ||
      comparable(await credentialRealpath(entry)) !== comparable(entry)
    )
      throw new Error('path');
  }
  signal.throwIfAborted();
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > MAX_BYTES) throw new Error('size');
    const buffer = Buffer.alloc(MAX_BYTES + 1);
    let count = 0;
    while (count < buffer.length) {
      signal.throwIfAborted();
      const read = await file.read(buffer, count, buffer.length - count, count);
      if (read.bytesRead === 0) break;
      count += read.bytesRead;
    }
    signal.throwIfAborted();
    if (count > MAX_BYTES) throw new Error('size');
    return buffer.subarray(0, count).toString('utf8');
  } finally {
    await file.close();
  }
}

/**
 * Build a strictly isolated environment for `claude auth status --json`.
 * Fails closed (`undefined`) if `nativeAccountEnvironment` rejects the target.
 * Crucially, for a default local Claude login (no `accountId`, not external), `CLAUDE_CONFIG_DIR`
 * is ONLY preserved if already set in `host.env` — forcing `CLAUDE_CONFIG_DIR=~/.claude` on macOS
 * changes Claude Code's Keychain service hash and hides the default Keychain login!
 */
function buildAuthStatusEnv(
  target: RuntimeTarget,
  explicitConfigDir: string | undefined,
  host: Host,
  externalOptions?: ExternalClaudeProfilesOptions,
): NodeJS.ProcessEnv | undefined {
  let env: NodeJS.ProcessEnv;
  try {
    env = nativeAccountEnvironment(target, host.env, externalOptions);
  } catch {
    return undefined;
  }
  for (const key of Object.keys(env)) {
    if (INHERITED_CLAUDE_AUTH_ENV.test(key) && !/^CLAUDE_CODE_GIT_BASH_PATH$/i.test(key)) delete env[key];
  }
  const isExternal = isExternalClaudeTarget(target as ExternalClaudeRuntimeTarget);
  if (target.accountId || isExternal) {
    if (!explicitConfigDir) return undefined;
    env.CLAUDE_CONFIG_DIR = explicitConfigDir;
  } else {
    const inheritedDir = host.env.CLAUDE_CONFIG_DIR?.trim();
    if (inheritedDir) env.CLAUDE_CONFIG_DIR = inheritedDir;
    else delete env.CLAUDE_CONFIG_DIR;
  }
  const pathEnv = cliEnvironment(target.command, env);
  if (pathEnv.PATH) env.PATH = pathEnv.PATH;
  return env;
}

function parseJsonObject(raw: string): unknown {
  if (!raw || Buffer.byteLength(raw, 'utf8') > MAX_BYTES) return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function minimizeAuthStatusPayload(payload: unknown): MinimizedAuthStatus | { loggedIn: false } | null {
  const status = object(payload);
  if (status.loggedIn === false) return { loggedIn: false };
  if (status.loggedIn !== true) return null;
  const authMethodNormalized = text(status.authMethod)
    .toLowerCase()
    .replace(/[^a-z]/g, '');
  const apiProvider = text(status.apiProvider);
  const email = text(status.email).toLowerCase();
  const orgId = text(status.orgId);
  const configDirectory = text(status.configDirectory);
  const { label, authoritativeTier } = normalizeClaudePlanLabel({
    organizationType: text(status.organizationType || status.organization_type),
    subscriptionType: text(status.subscriptionType || status.subscription_type),
    planTier: text(status.planTier || status.plan_tier || status.rateLimitTier || status.rate_limit_tier),
    planDisplayName: text(status.planDisplayName || status.plan_display_name),
    source: CLI_AUTH_SOURCE,
  });
  return {
    loggedIn: true,
    authMethodNormalized,
    apiProvider,
    ...(email ? { emailHash: sha256(`claude-email:${email}`) } : {}),
    ...(orgId ? { orgIdHash: sha256(`claude-org:${orgId}`) } : {}),
    ...(configDirectory ? { configDirectory } : {}),
    ...(label ? { label } : {}),
    authoritativeTier,
  };
}

function evaluateMinimizedAuthStatus(
  summary: MinimizedAuthStatus | { loggedIn: false },
  options: {
    email?: string;
    orgId?: string;
    configDirectory?: string;
    now?: number;
  } = {},
): ParsedClaudeAuthStatus {
  if (summary.loggedIn === false) {
    return {
      loggedIn: false,
      authoritativeTier: true,
      note: '当前 Claude CLI 没有有效登录；未读取订阅套餐。',
    };
  }
  if (summary.authMethodNormalized !== 'claudeai' || summary.apiProvider !== 'firstParty') {
    return {
      loggedIn: true,
      authoritativeTier: true,
      note: '当前认证方式不支持读取 Claude 原生订阅资料。',
    };
  }
  const reportedDir = summary.configDirectory ?? '';
  if (options.configDirectory) {
    if (
      !reportedDir ||
      !isAbsolute(reportedDir) ||
      CONTROL_CHARS.test(reportedDir) ||
      comparable(reportedDir) !== comparable(options.configDirectory)
    )
      return { loggedIn: true, authoritativeTier: false, configDirectoryMismatch: true };
  }
  if (options.email && summary.emailHash !== sha256(`claude-email:${options.email.trim().toLowerCase()}`)) {
    return {
      loggedIn: true,
      authoritativeTier: true,
      identityMismatch: true,
      note: '官方账户资料与当前 CLI 账号不一致，未采用该套餐。',
    };
  }
  if (options.orgId && summary.orgIdHash !== sha256(`claude-org:${options.orgId.trim()}`)) {
    return {
      loggedIn: true,
      authoritativeTier: true,
      identityMismatch: true,
      note: '官方账户资料与当前 CLI 账号不一致，未采用该套餐。',
    };
  }
  if (!summary.label) {
    return {
      loggedIn: true,
      authoritativeTier: false,
      note: 'CLI 未返回可识别的订阅类型；未推测套餐。',
    };
  }
  const now = options.now ?? Date.now();
  return {
    loggedIn: true,
    authoritativeTier: summary.authoritativeTier,
    subscription: {
      label: summary.label,
      source: CLI_AUTH_SOURCE,
      observedAt: new Date(now).toISOString(),
    },
  };
}

async function runCliAuthStatusUncached(
  target: RuntimeTarget,
  command: string,
  explicitConfigDir: string | undefined,
  signal: AbortSignal,
  timeoutMs: number,
  host: Host,
  externalOptions?: ExternalClaudeProfilesOptions,
): Promise<MinimizedAuthStatus | { loggedIn: false } | null> {
  const targetArgs = target.args ?? [];
  if (!command || CONTROL_CHARS.test(command) || targetArgs.some((arg) => CONTROL_CHARS.test(arg))) return null;
  signal.throwIfAborted();
  const env = buildAuthStatusEnv(target, explicitConfigDir, host, externalOptions);
  if (!env) return null;
  const cliTimeout = Math.max(1, Math.min(DEFAULT_CLI_TIMEOUT_MS, timeoutMs));
  // Delegate `.cmd`/`.bat` launchers on the real host to `captureTarget` (which safely wraps cmd.exe
  // and handles `target.args` without syncing account config).
  if (host === currentHost() && /\.(?:cmd|bat)$/i.test(command)) {
    try {
      const result = await captureTarget(target, ['auth', 'status', '--json'], {
        env,
        timeoutMs: cliTimeout,
        signal,
        syncAccountConfig: false,
        acceptedExitCodes: [0, 1],
      });
      return minimizeAuthStatusPayload(parseJsonObject(result.stdout));
    } catch {
      return null;
    }
  }
  if (/\.ps1$/i.test(command)) return null;
  const argv = [...targetArgs, 'auth', 'status', '--json'];
  try {
    const { stdout } = await host.run(command, argv, {
      env,
      timeout: cliTimeout,
      signal,
      maxBuffer: MAX_BYTES,
      windowsHide: true,
    });
    return minimizeAuthStatusPayload(parseJsonObject(stdout));
  } catch (error) {
    // Claude CLI exits with status 1 when signed out while still emitting valid JSON on stdout.
    const failure = error as { code?: unknown; stdout?: unknown };
    if (failure?.code === 1 && typeof failure.stdout === 'string')
      return minimizeAuthStatusPayload(parseJsonObject(failure.stdout));
    return null;
  }
}

function raceWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('aborted'));
  return new Promise<T>((resolveRace, rejectRace) => {
    const onAbort = () => rejectRace(signal.reason ?? new Error('aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolveRace(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        rejectRace(error);
      },
    );
  });
}

async function runCliAuthStatusCached(
  target: RuntimeTarget,
  command: string,
  explicitConfigDir: string | undefined,
  signal: AbortSignal,
  timeoutMs: number,
  now: () => number,
  host: Host,
  externalOptions?: ExternalClaudeProfilesOptions,
): Promise<MinimizedAuthStatus | { loggedIn: false } | null> {
  const current = now();
  evictExpiredAuthStatusCache(current);
  const dirKey = explicitConfigDir ? comparable(explicitConfigDir) : '<default>';
  const argsKey = JSON.stringify(target.args ?? []);
  const key = `${target.id}\0${command}\0${argsKey}\0${dirKey}`;
  const cached = authStatusCache.get(key);
  if (cached && current >= cached.at && current - cached.at < AUTH_STATUS_CACHE_TTL_MS) return cached.summary;

  let pending = authStatusInFlight.get(key);
  if (!pending) {
    // Shared in-flight probe uses its own AbortController so one caller cancelling never kills another caller's probe.
    const internalController = new AbortController();
    const internalTimeout = Math.max(1, Math.min(DEFAULT_CLI_TIMEOUT_MS, timeoutMs));
    const timer = setTimeout(() => internalController.abort(), internalTimeout);
    pending = runCliAuthStatusUncached(
      target,
      command,
      explicitConfigDir,
      internalController.signal,
      internalTimeout,
      host,
      externalOptions,
    )
      .then((summary) => {
        // Cache only confirmed signed-in minimized summaries (never raw PII, never signed-out results).
        if (summary && summary.loggedIn === true) {
          const observedAt = now();
          evictExpiredAuthStatusCache(observedAt);
          authStatusCache.set(key, { at: observedAt, summary });
          evictExpiredAuthStatusCache(observedAt);
        }
        return summary;
      })
      .finally(() => {
        clearTimeout(timer);
        authStatusInFlight.delete(key);
      });
    authStatusInFlight.set(key, pending);
  }
  return raceWithSignal(pending, signal);
}

function normalizeClaudePlanLabel(fields: {
  organizationType?: string;
  subscriptionType?: string;
  planTier?: string;
  planDisplayName?: string;
  source: string;
}): { label?: string; authoritativeTier: boolean } {
  const rawKind = (fields.organizationType || fields.subscriptionType || '').toLowerCase();
  const baseLabels: Record<string, string> = {
    claude_pro: 'Pro',
    pro: 'Pro',
    claude_max: 'Max',
    max: 'Max',
    claude_ultra: 'Ultra',
    ultra: 'Ultra',
    claude_team: 'Team',
    team: 'Team',
    claude_enterprise: 'Enterprise',
    enterprise: 'Enterprise',
  };
  let label = baseLabels[rawKind];
  const tier = (fields.planTier || '').toLowerCase();
  let authoritativeTier = Boolean(label && rawKind !== 'claude_max' && rawKind !== 'max');

  if (!label && tier) {
    if (/(?:^|_)ultra\b|20x\b/i.test(tier)) {
      label = 'Ultra';
      authoritativeTier = true;
    } else if (/(?:^|_)max(?:_5x)?\b|5x\b/i.test(tier)) {
      label = 'Max';
      authoritativeTier = /(?:5x|max_5x)\b/i.test(tier);
    } else if (/(?:^|_)pro\b/i.test(tier)) {
      label = 'Pro';
      authoritativeTier = true;
    } else if (/(?:^|_)team\b/i.test(tier)) {
      label = 'Team';
      authoritativeTier = true;
    } else if (/(?:^|_)enterprise\b/i.test(tier)) {
      label = 'Enterprise';
      authoritativeTier = true;
    }
  }
  if (!label) return { authoritativeTier: false };

  const isMaxFamily =
    rawKind === 'claude_max' ||
    rawKind === 'max' ||
    rawKind === 'claude_ultra' ||
    rawKind === 'ultra' ||
    label === 'Max' ||
    label === 'Ultra';

  const displayName = (fields.planDisplayName || '').replace(/^Claude\s+/i, '');
  const display = subscriptionPlan(displayName, fields.source);
  const family = isMaxFamily ? /^(?:Max|Ultra)\b/i : new RegExp(`^${label}(?:\\b|$)`, 'i');
  if (display && family.test(display.label)) label = display.label;

  if (isMaxFamily) {
    const tierMultiplier = tier.match(/(?:^|_)(5|20)x$/)?.[1];
    if (tierMultiplier) {
      label = tierMultiplier === '20' ? 'Ultra' : 'Max';
      authoritativeTier = true;
    } else if (/(?:^|_)ultra$/i.test(tier)) {
      label = 'Ultra';
      authoritativeTier = true;
    }
    // Since 2026-10-31 Max 20x is called Ultra and Max 5x just Max; older profile names still say 20x/5x.
    if (/\b20x\b/i.test(label)) {
      label = 'Ultra';
      authoritativeTier = true;
    } else if (/\b5x\b/i.test(label)) {
      label = 'Max';
      authoritativeTier = true;
    }
  }
  return { label, authoritativeTier };
}

/**
 * Parse the JSON output of `claude auth status --json`.
 * Verifies authentication mode, optional identity/configDirectory consistency, and resolves plan labels
 * (`Pro` / `Max` / `Ultra` / `Team` / `Enterprise`) without ever touching Keychain or raw OAuth tokens.
 */
export function parseClaudeAuthStatusSubscription(
  payload: unknown,
  options: {
    email?: string;
    orgId?: string;
    configDirectory?: string;
    now?: number;
  } = {},
): ParsedClaudeAuthStatus {
  const minimized = minimizeAuthStatusPayload(payload);
  if (!minimized) return { authoritativeTier: false };
  return evaluateMinimizedAuthStatus(minimized, options);
}

/**
 * Directly query a native, managed, or external Claude account's subscription status via
 * `claude auth status --json` (macOS Keychain-safe, zero raw token reads).
 */
export async function readClaudeCliSubscription(
  target: RuntimeTarget,
  overrides: Partial<
    Pick<ClaudeSubscriptionDependencies, 'runAuthStatus' | 'now' | 'timeoutMs' | 'host' | 'externalOptions'>
  > = {},
): Promise<{ loggedIn?: boolean; subscription?: SubscriptionPlan; note?: string }> {
  if (target.provider !== 'claude' || target.environment !== 'native' || target.gateway)
    return { note: '当前认证方式不支持读取 Claude 原生订阅资料。' };
  const host = overrides.host ?? currentHost();
  const now = overrides.now ?? Date.now;
  const external = target as ExternalClaudeRuntimeTarget;
  const externalOpts = overrides.externalOptions ?? { host };

  // Fail closed on spoofed managed + external metadata.
  if (target.accountId && external.externalProfile) return { note: 'CLI 配置目录无效或包含符号链接；未读取订阅状态。' };

  let explicitConfigDir: string | undefined;
  if (isExternalClaudeTarget(external)) {
    try {
      explicitConfigDir = assertValidExternalClaudeProfileTarget(external, externalOpts);
    } catch {
      return { note: '外部配置目录未通过安全校验；未读取订阅状态。' };
    }
  } else if (target.accountId) {
    // Managed accounts MUST pass `nativeAccountEnvironment` (enforcing `<dataDir>/accounts/<uuid>` + no symlinks).
    try {
      explicitConfigDir = nativeAccountEnvironment(target, host.env, externalOpts).CLAUDE_CONFIG_DIR;
    } catch {
      return { note: 'CLI 配置目录无效或包含符号链接；未读取订阅状态。' };
    }
    if (!explicitConfigDir) return { note: '未找到可用的 Claude 配置目录；未读取订阅状态。' };
  } else {
    // Default native login: ignore any untrusted `target.accountHome`; only pass `CLAUDE_CONFIG_DIR`
    // if already configured in `host.env`, preserving macOS default Keychain lookup.
    if (target.accountHome) return { note: 'CLI 配置目录无效或包含符号链接；未读取订阅状态。' };
    const inheritedDir = host.env.CLAUDE_CONFIG_DIR?.trim();
    if (inheritedDir) {
      try {
        await validateConfigDirectory(inheritedDir);
      } catch {
        return { note: 'CLI 配置目录无效或包含符号链接；未读取订阅状态。' };
      }
      explicitConfigDir = inheritedDir;
    }
  }

  const timeoutMs = Number.isFinite(overrides.timeoutMs)
    ? Math.max(1, Math.min(10000, overrides.timeoutMs!))
    : DEFAULT_CLI_TIMEOUT_MS;
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error('timeout'));
    }, timeoutMs);
  });

  const load = async (): Promise<{ loggedIn?: boolean; subscription?: SubscriptionPlan; note?: string }> => {
    const summary = overrides.runAuthStatus
      ? minimizeAuthStatusPayload(
          await overrides.runAuthStatus(target.command, explicitConfigDir ?? '', controller.signal),
        )
      : await runCliAuthStatusCached(
          target,
          target.command,
          explicitConfigDir,
          controller.signal,
          timeoutMs,
          now,
          host,
          externalOpts,
        );
    controller.signal.throwIfAborted();
    if (!summary) return { note: '无法通过 Claude CLI 读取订阅状态；请确认 CLI 已安装并登录。' };
    const parsed = evaluateMinimizedAuthStatus(summary, {
      ...(explicitConfigDir ? { configDirectory: explicitConfigDir } : {}),
      now: now(),
    });
    if (parsed.configDirectoryMismatch) return { note: 'CLI 返回的配置目录与当前账号不一致；未采用该套餐。' };
    return {
      ...(parsed.loggedIn !== undefined ? { loggedIn: parsed.loggedIn } : {}),
      ...(parsed.subscription ? { subscription: parsed.subscription } : {}),
      ...(parsed.note && !parsed.subscription ? { note: parsed.note } : {}),
    };
  };

  try {
    return await Promise.race([load(), timeout]);
  } catch {
    return { note: '实时套餐查询未完成；暂时保留 CLI 套餐缓存，稍后会再次刷新。' };
  } finally {
    clearTimeout(timer!);
    controller.abort();
  }
}

async function readProfile(response: Response, signal: AbortSignal): Promise<unknown> {
  const length = response.headers.get('content-length');
  if (length && Number(length) > MAX_BYTES) {
    void response.body?.cancel().catch(() => {});
    throw new Error('size');
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error('body');
  const abort = () => void reader.cancel().catch(() => {});
  signal.addEventListener('abort', abort, { once: true });
  let count = 0;
  const chunks: Uint8Array[] = [];
  let complete = false;
  try {
    for (;;) {
      signal.throwIfAborted();
      const next = await reader.read();
      if (next.done) {
        complete = true;
        break;
      }
      count += next.value.byteLength;
      if (count > MAX_BYTES) throw new Error('size');
      chunks.push(next.value);
    }
    return JSON.parse(Buffer.concat(chunks, count).toString('utf8'));
  } finally {
    signal.removeEventListener('abort', abort);
    if (!complete) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** Read fresh native account metadata without refreshing, copying, or modifying its credentials. */
export async function readClaudeSubscription(
  target: RuntimeTarget,
  authPayload: unknown,
  overrides: Partial<ClaudeSubscriptionDependencies> = {},
): Promise<{ subscription?: SubscriptionPlan; note?: string }> {
  const status = object(authPayload);
  const method = text(status.authMethod)
    .toLowerCase()
    .replace(/[^a-z]/g, '');
  if (
    target.provider !== 'claude' ||
    target.environment !== 'native' ||
    target.gateway ||
    status.loggedIn !== true ||
    method !== 'claudeai' ||
    status.apiProvider !== 'firstParty'
  )
    return { note: '当前认证方式不支持读取 Claude 原生订阅资料。' };
  const email = text(status.email).toLowerCase();
  const organizationId = text(status.orgId);
  const directory = text(status.configDirectory);
  if (!email.includes('@') || !organizationId || !directory || !isAbsolute(directory) || CONTROL_CHARS.test(directory))
    return { note: 'CLI 未提供可核验的账号或配置目录；套餐仍以 CLI 缓存为准。' };

  const host = overrides.host ?? currentHost();
  const external = target as ExternalClaudeRuntimeTarget;
  const externalOpts = overrides.externalOptions ?? { host };
  if (target.accountId && external.externalProfile) return { note: 'CLI 配置目录无效或包含符号链接；未读取订阅状态。' };

  const isExternal = isExternalClaudeTarget(external);
  const deps: ClaudeSubscriptionDependencies = {
    readCredentials,
    fetch: globalThis.fetch,
    now: Date.now,
    timeoutMs: 10000,
    host,
    ...overrides,
  };
  const controller = new AbortController();
  const timeoutMs = Number.isFinite(deps.timeoutMs) ? Math.max(1, Math.min(10000, deps.timeoutMs)) : 10000;
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error('timeout'));
    }, timeoutMs);
  });

  const queryCliAuthStatus = async (
    effectiveDirectory: string,
    cliConfigArg: string | undefined,
  ): Promise<ParsedClaudeAuthStatus | null> => {
    if (!overrides.runAuthStatus && !isExternal) {
      try {
        await validateConfigDirectory(effectiveDirectory);
      } catch {
        return null;
      }
    }
    controller.signal.throwIfAborted();
    let summary: MinimizedAuthStatus | { loggedIn: false } | null = null;
    try {
      summary = overrides.runAuthStatus
        ? minimizeAuthStatusPayload(
            await overrides.runAuthStatus(target.command, effectiveDirectory, controller.signal),
          )
        : await runCliAuthStatusCached(
            target,
            target.command,
            cliConfigArg,
            controller.signal,
            timeoutMs,
            deps.now,
            host,
            externalOpts,
          );
    } catch {
      controller.signal.throwIfAborted();
      summary = null;
    }
    controller.signal.throwIfAborted();
    if (!summary) return null;
    return evaluateMinimizedAuthStatus(summary, {
      email,
      orgId: organizationId,
      configDirectory: effectiveDirectory,
      now: deps.now(),
    });
  };

  const load = async (): Promise<{ subscription?: SubscriptionPlan; note?: string }> => {
    let effectiveDirectory = directory;
    if (isExternal) {
      // External profiles MUST pass strict external-profile validation and NEVER read raw `.credentials.json`.
      try {
        effectiveDirectory = assertValidExternalClaudeProfileTarget(external, externalOpts);
      } catch {
        return { note: '外部配置目录未通过安全校验；未采用该套餐。' };
      }
      if (comparable(effectiveDirectory) !== comparable(directory))
        return { note: 'CLI 返回的配置目录与外部配置不一致；未采用该套餐。' };

      const parsed = await queryCliAuthStatus(effectiveDirectory, effectiveDirectory);
      if (parsed) {
        if (parsed.loggedIn === false || parsed.identityMismatch) return { note: parsed.note };
        if (!parsed.configDirectoryMismatch && parsed.subscription) return { subscription: parsed.subscription };
      }
      return { note: '无法通过 Claude CLI 读取此外部配置的订阅状态；请确认 Orca 中的登录有效。' };
    }

    if (target.accountId) {
      // Managed accounts MUST verify that `authPayload.configDirectory` matches the target's own validated home.
      let expectedDir: string | undefined;
      try {
        expectedDir = nativeAccountEnvironment(target, host.env, externalOpts).CLAUDE_CONFIG_DIR;
      } catch {
        return { note: 'CLI 配置目录无效或包含符号链接；未读取订阅状态。' };
      }
      if (!expectedDir || comparable(expectedDir) !== comparable(directory))
        return { note: 'CLI 返回的配置目录与当前账号不一致；未采用该套餐。' };
      effectiveDirectory = expectedDir;
    }

    // For non-external targets: keep `.credentials.json` + official PROFILE_URL primary when readable so live
    // plan upgrades (e.g. Pro -> Max/Ultra) supersede stale login-time CLI caches. When `.credentials.json` is
    // absent/Keychain-backed on macOS (ENOENT, zero OS prompt) or PROFILE_URL fails, fall back cleanly to
    // `claude auth status --json` so Claude CLI resolves OS Keychain credentials without PugPort touching tokens.
    const canFallbackToCli = Boolean(overrides.runAuthStatus || !overrides.readCredentials);
    const cliConfigArg = target.accountId ? effectiveDirectory : host.env.CLAUDE_CONFIG_DIR?.trim();
    const fallbackToCli = async (fallbackNote: string): Promise<{ subscription?: SubscriptionPlan; note?: string }> => {
      if (!canFallbackToCli) return { note: fallbackNote };
      const parsed = await queryCliAuthStatus(effectiveDirectory, cliConfigArg);
      if (parsed) {
        if (parsed.loggedIn === false || parsed.identityMismatch) return { note: parsed.note };
        if (!parsed.configDirectoryMismatch && parsed.subscription) return { subscription: parsed.subscription };
      }
      return { note: fallbackNote };
    };

    let token: Row;
    try {
      const raw = await deps.readCredentials(join(effectiveDirectory, '.credentials.json'), controller.signal);
      controller.signal.throwIfAborted();
      if (Buffer.byteLength(raw, 'utf8') > MAX_BYTES) throw new Error('size');
      token = object(object(JSON.parse(raw)).claudeAiOauth);
    } catch {
      controller.signal.throwIfAborted();
      return fallbackToCli('无法读取此 CLI 的本地订阅凭据（可能由系统凭据库保管）；套餐仍以 CLI 缓存为准。');
    }
    const accessToken = text(token.accessToken);
    if (!accessToken || accessToken.length > 16384 || /\s/.test(accessToken))
      return fallbackToCli('此 CLI 没有可用于读取套餐的本地访问令牌；未改变登录状态。');
    if (typeof token.expiresAt === 'number' && token.expiresAt <= deps.now())
      return fallbackToCli('CLI 访问令牌待原生客户端刷新；暂时保留套餐缓存，未要求重新登录。');
    if (Array.isArray(token.scopes) && !token.scopes.includes('user:profile'))
      return fallbackToCli('此 CLI 的令牌没有账户资料读取权限；套餐仍以 CLI 缓存为准。');
    controller.signal.throwIfAborted();
    const response = await deps.fetch(PROFILE_URL, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
        'Cache-Control': 'no-cache',
      },
      redirect: 'error',
      signal: controller.signal,
    });
    controller.signal.throwIfAborted();
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      return fallbackToCli(
        response.status === 401 || response.status === 403
          ? '官方账户资料暂未通过认证或授权；未改变 CLI 登录状态，套餐仍以缓存为准。'
          : '官方账户资料暂时不可用；套餐仍以 CLI 缓存为准。',
      );
    }
    const profile = object(await readProfile(response, controller.signal));
    controller.signal.throwIfAborted();
    const account = object(profile.account);
    const organization = object(profile.organization);
    if (text(account.email).toLowerCase() !== email || text(organization.uuid) !== organizationId)
      return { note: '官方账户资料与当前 CLI 账号不一致，未采用该套餐。' };
    const { label } = normalizeClaudePlanLabel({
      organizationType: text(organization.organization_type),
      planTier: text(organization.rate_limit_tier),
      planDisplayName: text(organization.plan_display_name),
      source: SOURCE,
    });
    if (!label) return { note: '官方尚未返回可识别的订阅类型；未推测套餐。' };
    return { subscription: { label, source: SOURCE, observedAt: new Date(deps.now()).toISOString() } };
  };
  try {
    return await Promise.race([load(), timeout]);
  } catch {
    // Never surface fetch errors, credential text or profile response bodies to logs/UI.
    return { note: '实时套餐查询未完成；暂时保留 CLI 套餐缓存，稍后会再次刷新。' };
  } finally {
    clearTimeout(timer!);
    controller.abort();
  }
}
