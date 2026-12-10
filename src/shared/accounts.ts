import type { Provider, RuntimeSnapshot, RuntimeTarget } from './types.ts';

/** PugPort's own labels for the CLIs it finds on this computer: interface text, unlike labels the user gives. */
export const defaultAccountLabels = {
  codex: 'Codex · 本机',
  claude: 'Claude · 本机',
  grok: 'Grok · 本机',
  cursor: 'Cursor · 本机',
  antigravity: 'Antigravity · 本机',
} as const;

export type ExternalClaudeProfileSource = 'orca';

export type ExternalClaudeProfileRef = {
  kind: 'externalProfile';
  source: ExternalClaudeProfileSource;
  /** Folder identifier under the external tool's profile root. */
  profileId: string;
  /** Exact canonical config directory path (`CLAUDE_CONFIG_DIR`) verified at link time. */
  home: string;
  /** ISO timestamp when the user explicitly linked this profile in PugPort. */
  linkedAt: string;
};

/**
 * RuntimeTarget extended with optional external-profile metadata.
 * External profiles NEVER set `accountId`, keeping managed-account creation, mirroring,
 * login launch, and removal invariants strictly separate.
 */
export type ExternalClaudeRuntimeTarget = RuntimeTarget & {
  externalProfile?: ExternalClaudeProfileRef;
};

export type AccountKind = 'native' | 'managed' | 'externalProfile';

/**
 * Metadata discovered by listing an external profile root (directory names only).
 * Discovery reads ZERO files inside any profile directory until the user explicitly links it.
 */
export type DiscoveredExternalClaudeProfile = {
  source: ExternalClaudeProfileSource;
  profileId: string;
  /** Editable short label suggested solely from source + folder id. */
  suggestedLabel: string;
  /** True when PugPort already holds a linked target for this profile. */
  linked: boolean;
  /** Linked runtime target ID when `linked` is true. */
  linkedRuntimeId?: string;
  /** True when PugPort's default native Claude entry already uses this config directory. */
  matchesDefaultNative?: boolean;
  /** True when path, ownership, and permission checks allow linking. */
  linkable: boolean;
  /** Human-readable explanation when `linkable` is false. */
  reason?: string;
};

export type ExternalClaudeProfilesDiscovery = {
  source: ExternalClaudeProfileSource;
  profiles: DiscoveredExternalClaudeProfile[];
  /** Concise notice about shared quota and concurrent token refresh. */
  concurrentRefreshNotice: string;
};

/** One-line concurrent-refresh & non-destructive unlink notice for Orca-managed Claude profiles. */
export const EXTERNAL_ORCA_CONCURRENT_REFRESH_NOTICE =
  '与 Orca 共用额度，同时运行可能触发并发令牌刷新；取消关联仅移除 PugPort 引用，不会改动 Orca 目录。';

/** Strict folder identifier pattern: alphanumeric, hyphen, underscore only (no dots or separators). */
export const EXTERNAL_CLAUDE_PROFILE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

const EXTERNAL_ORCA_TARGET_ID_RE = /^claude-external-orca-([a-zA-Z0-9][a-zA-Z0-9_-]{0,63})$/;

export function formatExternalClaudeTargetId(source: ExternalClaudeProfileSource, profileId: string): string {
  return `claude-external-${source}-${profileId}`;
}

export function parseExternalClaudeTargetId(
  id: string,
): { source: ExternalClaudeProfileSource; profileId: string } | undefined {
  const match = EXTERNAL_ORCA_TARGET_ID_RE.exec(id);
  if (!match?.[1]) return undefined;
  return { source: 'orca', profileId: match[1] };
}

/**
 * Fail-closed check for an external Claude profile target.
 * Identity is anchored in `target.id` (`claude-external-orca-<profileId>`) and NEVER accepts a target
 * carrying `accountId` (so a managed target can never spoof `externalProfile` to weaken managed checks).
 */
export function isExternalClaudeTarget(
  target: Pick<RuntimeTarget, 'id' | 'provider' | 'environment' | 'gateway' | 'accountId'> & {
    externalProfile?: ExternalClaudeProfileRef;
  },
): boolean {
  if (target.provider !== 'claude' || target.environment !== 'native' || target.gateway || target.accountId)
    return false;
  const parsed = parseExternalClaudeTargetId(target.id);
  if (!parsed) return false;
  if (target.externalProfile) {
    if (
      target.externalProfile.kind !== 'externalProfile' ||
      target.externalProfile.source !== parsed.source ||
      target.externalProfile.profileId !== parsed.profileId
    )
      return false;
  }
  return true;
}

export function accountKindOf(
  target: Pick<RuntimeTarget, 'id' | 'provider' | 'environment' | 'gateway' | 'accountId'> & {
    externalProfile?: ExternalClaudeProfileRef;
  },
  account?: Pick<NativeAccountView, 'managed' | 'accountKind' | 'externalProfile'>,
): AccountKind {
  if (account?.accountKind === 'externalProfile' || account?.externalProfile || isExternalClaudeTarget(target))
    return 'externalProfile';
  if (account?.accountKind === 'managed' || account?.managed || target.accountId) return 'managed';
  return 'native';
}

export function accountSourcePill(kind: AccountKind): string {
  if (kind === 'externalProfile') return '外部 · Orca';
  if (kind === 'managed') return '托管';
  return '本机';
}

export function accountSourceDetail(kind: AccountKind): string {
  if (kind === 'externalProfile') return '外部 · 由 Orca 管理';
  if (kind === 'managed') return '由 PugPort 托管';
  return '本机默认配置';
}

export type AccountRequestFailure = {
  runId: string;
  model?: string;
  at: string;
  source: 'Grok Build ACP';
  statusCode: 402;
  errorCode: 'quota-or-rate-limit';
  /** Fixed sanitized diagnostic, never the provider's raw response. */
  message: string;
  /** A later run on the same account completed; the 402 is no longer its latest request outcome. */
  laterSuccessAt?: string;
};
export type AccountAvailability = {
  reason: 'quota' | 'authentication';
  observedAt: string;
  retryAt?: string;
  billingFailure?: AccountRequestFailure;
};
export type NativeAccountView = {
  runtimeId: string;
  id: string;
  label: string;
  provider: Provider;
  home: string;
  enabled: boolean;
  managed: boolean;
  accountKind?: AccountKind;
  externalProfile?: ExternalClaudeProfileRef;
  subscription?: RuntimeSnapshot['subscription'];
  status: RuntimeSnapshot['status'];
  modelCount: number;
  quota: RuntimeSnapshot['quota'];
  availability?: AccountAvailability;
  /** Last actual request failure, retained after the dispatch cooldown expires. */
  lastRequestFailure?: AccountRequestFailure;
  lastConnectionTest?: RuntimeSnapshot['lastConnectionTest'];
  loginPending?: boolean;
  inUse: boolean;
  duplicateOf?: string;
  identityKnown: boolean;
};
export type NativeAccountsState = {
  accounts: NativeAccountView[];
  providers: Array<{ id: string; supported: boolean; reason?: string }>;
};
