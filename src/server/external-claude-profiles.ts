import type { Express, Request, Response } from 'express';
import {
  EXTERNAL_CLAUDE_PROFILE_ID_RE,
  EXTERNAL_ORCA_CONCURRENT_REFRESH_NOTICE,
  formatExternalClaudeTargetId,
  isExternalClaudeTarget,
  parseExternalClaudeTargetId,
  type DiscoveredExternalClaudeProfile,
  type ExternalClaudeProfileSource,
  type ExternalClaudeProfilesDiscovery,
  type ExternalClaudeRuntimeTarget,
  type NativeAccountsState,
} from '../shared/accounts.ts';
import type { RuntimeTarget } from '../shared/types.ts';
import { appDirs } from './platform/dirs.ts';
import { isDirectExecutable } from './platform/executables.ts';
import { currentHost, type Host } from './platform/host.ts';
import { trustedDirectory } from './platform/trusted-path.ts';

const MAX_DISCOVERED_PROFILES = 32;
const LABEL_LIMIT = 80;
const CONTROL_CHARS = /[\x00-\x1f\x7f]/;

export type ExternalClaudeProfilesOptions = {
  host?: Host;
  /** Injectable profiles root for tests (defaults to `<userConfig>/orca/claude-profiles`). */
  orcaProfilesRoot?: string;
  /** Environment used to detect if the default native Claude entry already points at a profile. */
  env?: NodeJS.ProcessEnv;
  now?: () => number;
};

export type ExternalClaudeProfileValidationFailureCode =
  | 'invalid-id'
  | 'invalid-root'
  | 'not-found'
  | 'not-directory'
  | 'symlink'
  | 'unsafe-owner'
  | 'unsafe-permissions'
  | 'path-mismatch';

export type ExternalClaudeProfileValidation =
  | {
      ok: true;
      source: ExternalClaudeProfileSource;
      profileId: string;
      /** Exact canonical directory path verified to exist with safe ownership and permissions. */
      home: string;
    }
  | {
      ok: false;
      code: ExternalClaudeProfileValidationFailureCode;
      reason: string;
    };

export class ExternalClaudeProfileError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(code: string, message: string, statusCode = 400) {
    super(message);
    this.name = 'ExternalClaudeProfileError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

/** Case-fold paths only on non-POSIX hosts (where `host.uid()` is undefined). */
function comparablePath(value: string, host: Host): string {
  const resolved = host.path.resolve(value);
  return host.uid() === undefined ? resolved.toLowerCase() : resolved;
}

/**
 * Default Orca Claude profiles root (`<userConfig>/orca/claude-profiles`).
 * Delegates OS-specific user config resolution to `src/server/platform/dirs.ts`.
 */
export function defaultOrcaClaudeProfilesRoot(host: Host = currentHost()): string {
  return host.path.join(appDirs(host).userConfig, 'orca', 'claude-profiles');
}

function resolveProfilesRoot(options: ExternalClaudeProfilesOptions = {}): {
  host: Host;
  root: string;
} {
  const host = options.host ?? currentHost();
  const rawRoot = options.orcaProfilesRoot ?? defaultOrcaClaudeProfilesRoot(host);
  return { host, root: rawRoot };
}

/**
 * Check a single directory component without mutating it or reading any files inside it.
 * Rejects missing entries, non-directories, symbolic links, canonical-path mismatches,
 * wrong POSIX owner, and group/world-writable modes (`mode & 0o022 !== 0`).
 */
function checkSafeDirectory(
  directory: string,
  host: Host,
): { ok: true; canonical: string } | { ok: false; code: ExternalClaudeProfileValidationFailureCode; reason: string } {
  let info: ReturnType<Host['fs']['lstatSync']>;
  try {
    info = host.fs.lstatSync(directory);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR')
      return { ok: false, code: 'not-found', reason: '找不到对应的外部配置目录。' };
    return { ok: false, code: 'not-directory', reason: '无法检查外部配置目录状态。' };
  }
  if (info.isSymbolicLink())
    return { ok: false, code: 'symlink', reason: '外部配置目录包含符号链接，出于安全考虑拒绝关联。' };
  if (!info.isDirectory()) return { ok: false, code: 'not-directory', reason: '外部配置路径不是有效目录。' };

  let real: string;
  try {
    real = host.fs.realpathSync(directory);
  } catch {
    return { ok: false, code: 'symlink', reason: '无法解析外部配置目录的真实路径。' };
  }
  if (comparablePath(real, host) !== comparablePath(directory, host))
    return { ok: false, code: 'symlink', reason: '外部配置目录路径经过链接重定向，出于安全考虑拒绝关联。' };

  const uid = host.uid();
  if (uid !== undefined) {
    if (info.uid !== uid)
      return { ok: false, code: 'unsafe-owner', reason: '外部配置目录不属于当前系统用户，无法关联。' };
    if ((info.mode & 0o022) !== 0)
      return {
        ok: false,
        code: 'unsafe-permissions',
        reason: '外部配置目录对同组或其他用户可写，出于安全考虑拒绝关联。',
      };
  }
  return { ok: true, canonical: directory };
}

/**
 * Validate `<orcaProfilesRoot>/<profileId>/home` strictly using metadata checks only.
 * Reads ZERO files inside the profile directory and performs ZERO mutations.
 */
export function validateExternalClaudeProfileHome(
  source: ExternalClaudeProfileSource,
  profileId: string,
  options: ExternalClaudeProfilesOptions = {},
): ExternalClaudeProfileValidation {
  if (source !== 'orca' || !EXTERNAL_CLAUDE_PROFILE_ID_RE.test(profileId))
    return { ok: false, code: 'invalid-id', reason: '外部配置标识无效。' };

  const { host, root: rawRoot } = resolveProfilesRoot(options);
  if (!rawRoot || !host.path.isAbsolute(rawRoot) || /[\0\r\n]/.test(rawRoot))
    return { ok: false, code: 'invalid-root', reason: '外部配置根目录无效。' };

  let trustedRoot: string;
  try {
    trustedRoot = trustedDirectory(rawRoot, host);
  } catch {
    return { ok: false, code: 'invalid-root', reason: '无法解析外部配置根目录。' };
  }

  const rootCheck = checkSafeDirectory(trustedRoot, host);
  if (!rootCheck.ok) return rootCheck;

  const profileDir = host.path.join(rootCheck.canonical, profileId);
  const profileCheck = checkSafeDirectory(profileDir, host);
  if (!profileCheck.ok) return profileCheck;

  const homeDir = host.path.join(profileCheck.canonical, 'home');
  const homeCheck = checkSafeDirectory(homeDir, host);
  if (!homeCheck.ok) return homeCheck;

  return { ok: true, source, profileId, home: homeCheck.canonical };
}

/**
 * Re-validate an existing linked external Claude target before runtime use or fingerprinting.
 * Always re-derives the expected path from `target.id` (`claude-external-orca-<profileId>`) and verifies
 * that `target.accountHome` (and optional `target.externalProfile.home`) match the verified canonical directory.
 */
export function assertValidExternalClaudeProfileTarget(
  target: ExternalClaudeRuntimeTarget,
  options: ExternalClaudeProfilesOptions = {},
): string {
  const host = options.host ?? currentHost();
  if (target.accountId || !isExternalClaudeTarget(target))
    throw new ExternalClaudeProfileError('invalid-target', '外部配置标识无效，无法使用。', 400);
  const parsed = parseExternalClaudeTargetId(target.id);
  if (!parsed) throw new ExternalClaudeProfileError('invalid-target', '外部配置标识无效，无法使用。', 400);

  const accountHome = target.accountHome;
  if (!accountHome || !host.path.isAbsolute(accountHome) || /[\0\r\n]/.test(accountHome))
    throw new ExternalClaudeProfileError('invalid-home', '外部配置目录无效。', 400);

  // Never derive the trust root from target data; always validate against the configured/default Orca root.
  const validated = validateExternalClaudeProfileHome(parsed.source, parsed.profileId, options);
  if (!validated.ok) throw new ExternalClaudeProfileError(validated.code, validated.reason, 400);

  if (comparablePath(accountHome, host) !== comparablePath(validated.home, host))
    throw new ExternalClaudeProfileError('path-mismatch', '外部配置目录与预期路径不一致，拒绝使用。', 400);
  if (
    target.externalProfile?.home &&
    comparablePath(target.externalProfile.home, host) !== comparablePath(validated.home, host)
  )
    throw new ExternalClaudeProfileError('path-mismatch', '外部配置元数据与目录路径不一致，拒绝使用。', 400);

  return validated.home;
}

function defaultNativeClaudeDir(env: NodeJS.ProcessEnv, host: Host): string | undefined {
  const configured = env.CLAUDE_CONFIG_DIR?.trim();
  if (!configured || !host.path.isAbsolute(configured) || /[\0\r\n]/.test(configured)) return undefined;
  try {
    return host.fs.realpathSync(configured);
  } catch {
    return host.path.resolve(configured);
  }
}

function suggestedProfileLabel(profileId: string, totalCount: number): string {
  if (totalCount <= 1) return 'Claude · Orca';
  return `Claude · Orca (${profileId.slice(0, 6)})`;
}

/**
 * Safely discover Orca-managed Claude profile folders.
 * Lists folder IDs only (`<root>/<id>/home`) and reads ZERO files inside any profile directory.
 */
export function discoverExternalClaudeProfiles(
  existingTargets: readonly RuntimeTarget[] = [],
  options: ExternalClaudeProfilesOptions = {},
): ExternalClaudeProfilesDiscovery {
  const { host, root: rawRoot } = resolveProfilesRoot(options);
  const env = options.env ?? host.env;
  const empty: ExternalClaudeProfilesDiscovery = {
    source: 'orca',
    profiles: [],
    concurrentRefreshNotice: EXTERNAL_ORCA_CONCURRENT_REFRESH_NOTICE,
  };
  if (!rawRoot || !host.path.isAbsolute(rawRoot) || /[\0\r\n]/.test(rawRoot)) return empty;

  let trustedRoot: string;
  try {
    trustedRoot = trustedDirectory(rawRoot, host);
  } catch {
    return empty;
  }

  const rootCheck = checkSafeDirectory(trustedRoot, host);
  if (!rootCheck.ok) return empty;

  let entries: Array<{ name: string }>;
  try {
    entries = host.fs.readdirSync(rootCheck.canonical, { withFileTypes: true }) as Array<{ name: string }>;
  } catch {
    return empty;
  }

  const candidateIds = entries
    .map((entry) => String(entry.name))
    .filter((name) => EXTERNAL_CLAUDE_PROFILE_ID_RE.test(name))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .slice(0, MAX_DISCOVERED_PROFILES);

  const defaultNativeDir = defaultNativeClaudeDir(env, host);
  const linkedByProfileId = new Map<string, RuntimeTarget>();
  for (const target of existingTargets) {
    if (!isExternalClaudeTarget(target)) continue;
    const parsed = parseExternalClaudeTargetId(target.id);
    if (parsed?.source === 'orca') linkedByProfileId.set(parsed.profileId, target);
  }

  // First identify which folders actually contain a `home` entry (via lstat only, zero reads inside `home`).
  const presentIds = candidateIds.filter((profileId) => {
    const profileDir = host.path.join(rootCheck.canonical, profileId);
    try {
      const profileStat = host.fs.lstatSync(profileDir);
      if (profileStat.isSymbolicLink() || !profileStat.isDirectory()) return true; // Keep so validation reports unsafe.
      host.fs.lstatSync(host.path.join(profileDir, 'home'));
      return true;
    } catch {
      return false;
    }
  });

  const profiles: DiscoveredExternalClaudeProfile[] = presentIds.map((profileId) => {
    const linkedTarget = linkedByProfileId.get(profileId);
    const validation = validateExternalClaudeProfileHome('orca', profileId, options);
    const matchesDefaultNative =
      validation.ok &&
      !!defaultNativeDir &&
      comparablePath(validation.home, host) === comparablePath(defaultNativeDir, host);
    const suggestedLabel = suggestedProfileLabel(profileId, presentIds.length);
    if (linkedTarget) {
      return {
        source: 'orca',
        profileId,
        suggestedLabel: linkedTarget.label || suggestedLabel,
        linked: true,
        linkedRuntimeId: linkedTarget.id,
        ...(matchesDefaultNative ? { matchesDefaultNative: true } : {}),
        linkable: false,
        reason: '已关联此配置。',
      };
    }
    if (!validation.ok) {
      return {
        source: 'orca',
        profileId,
        suggestedLabel,
        linked: false,
        linkable: false,
        reason: validation.reason,
      };
    }
    if (matchesDefaultNative) {
      return {
        source: 'orca',
        profileId,
        suggestedLabel,
        linked: false,
        matchesDefaultNative: true,
        linkable: false,
        reason: '当前本机 Claude 账号已直接使用此配置目录，无需重复关联。',
      };
    }
    return {
      source: 'orca',
      profileId,
      suggestedLabel,
      linked: false,
      linkable: true,
    };
  });

  return {
    source: 'orca',
    profiles,
    concurrentRefreshNotice: EXTERNAL_ORCA_CONCURRENT_REFRESH_NOTICE,
  };
}

function validateExecutableForExternal(command: string, host: Host): string {
  if (!command || !host.path.isAbsolute(command) || /[\0\r\n]/.test(command) || /\.(cmd|bat|ps1)$/i.test(command))
    throw new ExternalClaudeProfileError('invalid-executable', '关联外部配置需要有效的原生 Claude CLI 可执行文件。');
  let valid = false;
  try {
    valid = host.uid() === undefined ? host.fs.lstatSync(command).isFile() : isDirectExecutable(command, host);
  } catch {
    valid = false;
  }
  if (!valid) throw new ExternalClaudeProfileError('missing-executable', '找不到原生 Claude CLI 可执行文件。');
  return host.path.resolve(command);
}

/**
 * Create a linked external Claude profile target after explicit user opt-in.
 * NEVER copies credentials, NEVER modifies permissions, NEVER writes to the external directory.
 */
export function linkExternalClaudeProfile(
  baseTarget: RuntimeTarget,
  input: { source: ExternalClaudeProfileSource; profileId: string; label?: string },
  existingTargets: readonly RuntimeTarget[] = [],
  options: ExternalClaudeProfilesOptions = {},
): ExternalClaudeRuntimeTarget {
  const host = options.host ?? currentHost();
  const env = options.env ?? host.env;
  const now = options.now ?? Date.now;
  if (baseTarget.provider !== 'claude' || baseTarget.environment !== 'native' || baseTarget.gateway)
    throw new ExternalClaudeProfileError('unsupported-provider', '仅支持关联外部 Claude 原生配置。');

  const command = validateExecutableForExternal(baseTarget.command, host);
  const validation = validateExternalClaudeProfileHome(input.source, input.profileId, options);
  if (!validation.ok) throw new ExternalClaudeProfileError(validation.code, validation.reason, 400);

  const defaultNativeDir = defaultNativeClaudeDir(env, host);
  if (defaultNativeDir && comparablePath(validation.home, host) === comparablePath(defaultNativeDir, host))
    throw new ExternalClaudeProfileError(
      'already-default-native',
      '当前本机 Claude 账号已直接使用此配置目录，无需重复关联。',
      409,
    );

  const targetId = formatExternalClaudeTargetId(validation.source, validation.profileId);
  if (
    existingTargets.some(
      (existing) =>
        existing.id === targetId ||
        (existing.accountHome && comparablePath(existing.accountHome, host) === comparablePath(validation.home, host)),
    )
  )
    throw new ExternalClaudeProfileError('already-linked', '该外部 Claude 配置已经关联。', 409);

  const customLabel = input.label?.trim();
  const safeLabel = customLabel || `Claude · Orca (${validation.profileId.slice(0, 6)})`;
  if (!safeLabel || safeLabel.length > LABEL_LIMIT || CONTROL_CHARS.test(safeLabel))
    throw new ExternalClaudeProfileError('invalid-label', '账号名称需要 1–80 个可见字符。', 400);

  return {
    id: targetId,
    // Intentionally omit `accountId`: external profiles are never PugPort-managed accounts.
    accountHome: validation.home,
    externalProfile: {
      kind: 'externalProfile',
      source: validation.source,
      profileId: validation.profileId,
      home: validation.home,
      linkedAt: new Date(now()).toISOString(),
    },
    provider: 'claude',
    label: safeLabel,
    command,
    args: [],
    environment: 'native',
    enabled: true,
    commandDiscovery: baseTarget.commandDiscovery === 'auto' ? 'auto' : 'fixed',
    accountingMode: 'auto',
  };
}

/**
 * Unlink an external Claude profile reference from PugPort.
 * Removes ONLY PugPort's target reference; NEVER touches, deletes, logs out, or modifies the external directory.
 */
export function unlinkExternalClaudeProfile(
  targetId: string,
  existingTargets: readonly RuntimeTarget[],
): {
  removed: ExternalClaudeRuntimeTarget;
  remaining: RuntimeTarget[];
  externalDirectoryModified: false;
} {
  const target = existingTargets.find((item) => item.id === targetId);
  if (!target || !isExternalClaudeTarget(target))
    throw new ExternalClaudeProfileError('not-found', '找不到已关联的外部 Claude 配置。', 404);
  return {
    removed: target as ExternalClaudeRuntimeTarget,
    remaining: existingTargets.filter((item) => item.id !== targetId),
    externalDirectoryModified: false,
  };
}

export type ExternalClaudeProfileRouteDeps = {
  getTargets: () => readonly RuntimeTarget[];
  isAccountBusy: (runtimeId: string) => boolean;
  addLinkedTarget: (target: ExternalClaudeRuntimeTarget) => Promise<void> | void;
  removeLinkedTarget: (runtimeId: string) => Promise<void> | void;
  refreshAccounts?: () => Promise<NativeAccountsState> | NativeAccountsState;
  checkAccount?: (runtimeId: string) => Promise<unknown>;
  options?: ExternalClaudeProfilesOptions;
};

const ALLOWED_LINK_BODY_KEYS = new Set(['source', 'profileId', 'label']);

function parseLinkBody(raw: unknown): {
  source: ExternalClaudeProfileSource;
  profileId: string;
  label?: string;
} {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw new ExternalClaudeProfileError('invalid-request', '外部配置参数无效。', 400);
  const record = raw as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    if (!ALLOWED_LINK_BODY_KEYS.has(key))
      throw new ExternalClaudeProfileError('invalid-request', '外部配置参数无效。', 400);
  }
  if (record.source !== 'orca') throw new ExternalClaudeProfileError('invalid-request', '外部配置参数无效。', 400);
  if (typeof record.profileId !== 'string' || !EXTERNAL_CLAUDE_PROFILE_ID_RE.test(record.profileId))
    throw new ExternalClaudeProfileError('invalid-request', '外部配置参数无效。', 400);
  let label: string | undefined;
  if (record.label !== undefined) {
    if (typeof record.label !== 'string')
      throw new ExternalClaudeProfileError('invalid-request', '外部配置参数无效。', 400);
    const trimmed = record.label.trim();
    if (!trimmed || trimmed.length > LABEL_LIMIT || CONTROL_CHARS.test(trimmed))
      throw new ExternalClaudeProfileError('invalid-request', '外部配置参数无效。', 400);
    label = trimmed;
  }
  return { source: 'orca', profileId: record.profileId, ...(label !== undefined ? { label } : {}) };
}

function sendError(res: Response, error: unknown): void {
  if (error instanceof ExternalClaudeProfileError) {
    res.status(error.statusCode).json({ error: error.message, code: error.code });
    return;
  }
  res.status(500).json({ error: '外部配置操作失败，请稍后重试。', code: 'internal-error' });
}

/**
 * Clean Express route module ready for Wave 2B wiring into `src/server/main.ts`.
 * IMPORTANT for Wave 2B wiring: register BEFORE wildcard `/api/accounts/:id` routes so
 * `external-claude-profiles` is never matched as `:id`.
 *
 * Exposes:
 * - `GET /api/accounts/external-claude-profiles` (safe folder-name-only discovery)
 * - `POST /api/accounts/external-claude-profiles/link` (serialized explicit opt-in linking)
 * - `POST /api/accounts/external-claude-profiles/:id/check` (re-validates and checks an external profile)
 * - `DELETE /api/accounts/external-claude-profiles/:id` (reference-only unlink; zero external fs mutations)
 */
export function registerExternalClaudeProfileRoutes(
  app: Express,
  deps: ExternalClaudeProfileRouteDeps & { onCacheInvalidate?: (runtimeId?: string) => void },
): void {
  // Serialize link/unlink mutations so concurrent requests cannot create duplicate targets.
  let mutationQueue: Promise<unknown> = Promise.resolve();
  const serializeMutation = <T>(work: () => Promise<T>): Promise<T> => {
    const run = mutationQueue.then(work, work);
    mutationQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };

  app.get('/api/accounts/external-claude-profiles', (_req: Request, res: Response) => {
    try {
      res.json(discoverExternalClaudeProfiles(deps.getTargets(), deps.options));
    } catch (error) {
      sendError(res, error);
    }
  });

  app.post('/api/accounts/external-claude-profiles/link', async (req: Request, res: Response) => {
    try {
      const body = parseLinkBody(req.body ?? {});
      const linked = await serializeMutation(async () => {
        const targets = deps.getTargets();
        const base = targets.find(
          (target) =>
            target.provider === 'claude' &&
            target.environment === 'native' &&
            !target.accountId &&
            !target.gateway &&
            !isExternalClaudeTarget(target),
        );
        if (!base)
          throw new ExternalClaudeProfileError('missing-base-cli', '尚未发现本机 Claude CLI，请先安装后再关联。', 400);
        const created = linkExternalClaudeProfile(base, body, targets, deps.options);
        await deps.addLinkedTarget(created);
        return created;
      });
      deps.onCacheInvalidate?.(linked.id);
      if (deps.checkAccount) await deps.checkAccount(linked.id).catch(() => undefined);
      const accounts = deps.refreshAccounts
        ? await Promise.resolve(deps.refreshAccounts()).catch(() => undefined)
        : undefined;
      res.status(201).json({
        target: linked,
        ...(accounts ? { accounts } : {}),
        externalDirectoryModified: false,
      });
    } catch (error) {
      sendError(res, error);
    }
  });

  app.post('/api/accounts/external-claude-profiles/:id/check', async (req: Request, res: Response) => {
    try {
      const id = String(req.params.id ?? '');
      if (deps.isAccountBusy(id))
        throw new ExternalClaudeProfileError('account-busy', '请先结束正在使用此配置的对话或任务。', 409);
      const target = deps.getTargets().find((item) => item.id === id);
      if (!target || !isExternalClaudeTarget(target))
        throw new ExternalClaudeProfileError('not-found', '找不到已关联的外部 Claude 配置。', 404);
      assertValidExternalClaudeProfileTarget(target as ExternalClaudeRuntimeTarget, deps.options);
      deps.onCacheInvalidate?.(id);
      if (deps.checkAccount) await deps.checkAccount(id);
      const accounts = deps.refreshAccounts
        ? await Promise.resolve(deps.refreshAccounts()).catch(() => undefined)
        : undefined;
      res.json({
        ok: true,
        runtimeId: id,
        ...(accounts ? { accounts } : {}),
      });
    } catch (error) {
      sendError(res, error);
    }
  });

  app.delete('/api/accounts/external-claude-profiles/:id', async (req: Request, res: Response) => {
    try {
      const id = String(req.params.id ?? '');
      const removed = await serializeMutation(async () => {
        if (deps.isAccountBusy(id))
          throw new ExternalClaudeProfileError('account-busy', '请先结束正在使用此配置的对话或任务。', 409);
        const result = unlinkExternalClaudeProfile(id, deps.getTargets());
        await deps.removeLinkedTarget(result.removed.id);
        return result.removed;
      });
      deps.onCacheInvalidate?.(removed.id);
      const accounts = deps.refreshAccounts
        ? await Promise.resolve(deps.refreshAccounts()).catch(() => undefined)
        : undefined;
      res.json({
        ok: true,
        unlinked: true,
        runtimeId: removed.id,
        externalDirectoryModified: false,
        ...(accounts ? { accounts } : {}),
      });
    } catch (error) {
      sendError(res, error);
    }
  });
}
