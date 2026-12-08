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
  setup: 'none' | 'loading' | 'upgrading' | 'waiting-upgrade' | 'merge' | 'ready';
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
  error?: string;
};
export type AccountItems = { apiCards: number; servers: number; nodes: number };
/** What clearing would lose for good: changes not in the cloud yet, files on chats and imported history. */
export type AccountClearPreview = { unuploaded: number; files: number; imported: number };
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
