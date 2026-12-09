import type { SyncStatus } from './account-sync.ts';

/** Public account state. Secrets must never be added to this contract. */
export type AccountAuthState = {
  phase: 'signed-out' | 'signing-in' | 'signed-in';
  email?: string;
  memoryOnly?: boolean;
  error?: string;
};
export type AccountCounts = { chats: number; folders: number; projects: number; memories: number };
export type AccountDevice = {
  id: string;
  name: string;
  platform: string;
  last_seen_at?: string;
  cli_providers: string[];
};
export type AccountView = {
  configured: boolean;
  /** Nonsecret identity of this sign-in; protects confirmations held by another window. */
  sessionId?: string;
  auth: AccountAuthState;
  sync: SyncStatus;
  lastSyncedAt?: string;
  firstPullComplete?: boolean;
  deviceName?: string;
  devices: AccountDevice[];
  missingProviders: string[];
  /** clearing: a sign-in waits until clearing the last account's data from this computer finishes (clearPending). */
  setup: 'none' | 'loading' | 'upgrading' | 'waiting-upgrade' | 'merge' | 'clearing' | 'ready';
  merge?: {
    local: AccountCounts;
    cloud: AccountCounts;
    accountChange: boolean;
    /** API cards, remote servers and server nodes of the previous account that the merge takes off this computer. */
    leaving?: AccountItems;
  };
  /** Queued changes the cloud refused for good; each goes again once it changes here. */
  held?: { code: string; kind: string; title?: string }[];
  /** Changes waiting because the cloud is full. */
  cloudFull?: number;
  /** What the last sign-out removed from this computer when the owner ticked "also clear"; `failed` names steps. */
  cleared?: AccountCleared;
  /**
   * A sign-out that clears this computer's account data and did not finish: it is tried again at each start (up to
   * a limit) until it does, and Settings says so meanwhile.
   */
  clearPending?: AccountClearPending;
  error?: string;
};
export type AccountClearPending = {
  attempts: number;
  /** Steps that failed in the last attempt (keys, backups, chats); empty when it was cut short. */
  failed: string[];
  /** Retries stopped: too many attempts, or an account synced here again before it finished. */
  stopped?: 'retries' | 'signed-in';
  /** What is still to go. */
  left: { chats: number; apiCards: number; nodes: number; backups: number };
};
export type AccountItems = { apiCards: number; servers: number; nodes: number };
/**
 * What clearing would lose for good: changes not in the cloud yet, files on chats and imported history, and whether
 * the cloud was confirmed, online, to hold what is on this computer.
 */
export type AccountClearPreview = { unuploaded: number; files: number; imported: number; cloud: AccountCloudCheck };
/**
 * An online check before clearing: the cloud's sync generation is the one this computer synced with, and it holds at
 * least as many of each kind as this computer. An empty outbox alone does not show that the cloud has a copy.
 */
export type AccountCloudCheck =
  | { confirmed: true }
  | {
      confirmed: false;
      /** offline: no answer; error: an answer that was not usable; reset: the cloud was deleted or started over
       * since this computer synced; behind: it holds fewer of some kind than this computer. */
      reason: 'offline' | 'error' | 'reset' | 'behind';
      /** For "behind": how many of each are on this computer and not (or not all) in the cloud. */
      missing?: Partial<Record<AccountCloudKind, number>>;
    };
export type AccountCloudKind = 'chats' | 'messages' | 'folders' | 'projects' | 'memories' | 'apiCards' | 'nodes';
export type AccountCleared = {
  chats: number;
  chatsLeft: number;
  apiCards: number;
  nodes: number;
  backups: number;
  failed: string[];
};
export type AccountSession = { userId: string; email: string; accessToken: string; expiresAt: number };
/** These messages travel only on the existing Node parent/child IPC channel. */
export type AccountMainMessage =
  | { type: 'account-session'; session: AccountSession }
  | { type: 'account-clear' }
  | { type: 'account-key'; userId: string; key: string; keyId: string }
  | { type: 'account-auth'; auth: AccountAuthState }
  | { type: 'account-active'; active: boolean };
export type AccountBackendMessage =
  | { type: 'account-action'; action: 'sign-in' | 'cancel' | 'sign-out' | 'refresh' }
  | { type: 'account-persist-key'; userId: string; key?: string; keyId?: string };
