import { randomUUID } from 'node:crypto';
import { unlink } from 'node:fs/promises';
import { migrateLegacyCloud } from './account-sync-legacy.ts';
import { hostname } from 'node:os';
import { configuredSync, readSyncConfig, type SyncConfig, type SyncValue } from '../shared/account-sync.ts';
import type {
  AccountBackendMessage,
  AccountClearPending,
  AccountClearPreview,
  AccountCloudCheck,
  AccountCloudKind,
  AccountCounts,
  AccountMainMessage,
  AccountSession,
  AccountView,
} from '../shared/account-ui.ts';
import { readLocalSealKey } from './account-sync-crypto.ts';
import { PostgrestSyncRemote, type ServerStatusRow, type SyncRemote } from './account-sync-remote.ts';
import { APP_VERSION } from '../shared/identity.ts';
import { secretsDirectory } from './api-providers.ts';
import { SyncStore, type AccountClearTargets } from './account-sync-store.ts';
import { SyncEngine, type SyncProblems } from './account-sync.ts';
import type { WorkspaceStore } from './workspace-store.ts';
import type { NativeAccountView } from '../shared/accounts.ts';
import type { RuntimeSnapshot } from '../shared/types.ts';

const providers = new Set(['codex', 'claude', 'grok', 'cursor']);
export function accountCliProviders(
  accounts: readonly Pick<
    NativeAccountView,
    'runtimeId' | 'provider' | 'enabled' | 'identityKnown' | 'status' | 'availability'
  >[],
  snapshots: readonly Pick<RuntimeSnapshot, 'id' | 'installed' | 'status'>[],
): string[] {
  const installed = new Set(
    snapshots
      .filter((snapshot) => snapshot.installed && snapshot.status !== 'missing' && snapshot.status !== 'auth-required')
      .map((snapshot) => snapshot.id),
  );
  return accounts
    .filter(
      (account) =>
        installed.has(account.runtimeId) &&
        account.enabled &&
        account.identityKnown &&
        account.status !== 'missing' &&
        account.status !== 'auth-required' &&
        account.availability?.reason !== 'authentication' &&
        providers.has(account.provider),
    )
    .map((account) => account.provider);
}
const emptyCounts = (): AccountCounts => ({ chats: 0, folders: 0, projects: 0, memories: 0 });
const countKind: Record<string, keyof AccountCounts> = {
  conversation: 'chats',
  'conversation-folder': 'folders',
  project: 'projects',
  memory: 'memories',
};
/** The cloud's record kind for each thing the online check before clearing compares. */
const cloudKinds: Record<AccountCloudKind, string> = {
  chats: 'conversation',
  messages: 'message',
  folders: 'conversation-folder',
  projects: 'project',
  memories: 'memory',
  apiCards: 'api-provider',
  nodes: 'server-node',
};
function errorCode(error: unknown) {
  return error instanceof Error && /^[A-Z][A-Z0-9_]+$/.test(error.message) ? error.message : 'SYNC_FAILED';
}

export type AccountServiceOptions = {
  files?: import('./account-sync-files.ts').AccountSyncFiles;
  workspace: WorkspaceStore;
  directory: string;
  desktop: boolean;
  config?: SyncConfig;
  send?: (message: AccountBackendMessage) => void;
  remote?: (session: AccountSession, token: () => string | undefined) => SyncRemote;
  providers?: () => string[];
  changed?: () => void;
  applied?: (settings: SyncValue) => void;
  /** Folder for the local seal key; defaults to the API key folder. */
  secretsDirectory?: string;
  /** Throws while a task runs: clearing this computer's account data waits for them. */
  assertIdle?: () => void;
  /**
   * Removes this account's chats here, or with ids only those; `left` counts those that stay (removed project, own
   * worktree, busy).
   */
  clearChats?: (ids?: readonly string[]) => Promise<{ deleted: number; left: number }>;
  /**
   * The chats clearing would take, recorded when the account is forgotten so a retry takes only those. With a time,
   * a chat created after it is left out.
   */
  chatIds?: (createdBefore?: string) => string[];
  /** Removes the access key folders of server nodes this computer no longer has. */
  pruneAccessFiles?: () => Promise<void>;
};
/** Attempts at finishing a sign-out that clears this computer's account data, one per start, before asking. */
export const maxClearAttempts = 5;
/** How long clearing waits for the API card and device files to be set up at launch before it counts as a failure. */
const filesWaitMs = 30000;
/** How long the online check before clearing may take. */
const cloudCheckMs = 15000;
/** How long a computer without the old key waits before checking whether the cloud was upgraded. */
const upgradeCheckMs = 60000;
/** server_status: at most one write a minute per server; an unchanged state only refreshes checked_at this often. */
const serverStatusIntervalMs = 60000;
const serverStatusRefreshMs = 10 * 60000;
export type ServerStatusReport = { state: ServerStatusRow['state']; detail?: string; checkedAt: string };
type StatusWrite = { at: number; sent?: string; next?: ServerStatusRow; timer?: ReturnType<typeof setTimeout> };
const statusKey = (row: Pick<ServerStatusRow, 'state' | 'detail'>) => `${row.state}\0${row.detail ?? ''}`;

/** No files, timers, tables or network until a configured main-process session arrives. */
export class AccountService {
  private readonly config: SyncConfig;
  private readonly local: SyncStore;
  private state: AccountView;
  private session?: AccountSession;
  private remote?: SyncRemote;
  private engine?: SyncEngine;
  private generation?: string;
  private sealKey?: Buffer;
  /** Old end-to-end key handed over by Electron; only used for the one-time cloud upgrade. */
  private legacyKey?: { userId: string; key: Buffer; keyId: string };
  private epoch = 0;
  private active = true;
  private closed = false;
  private retry?: ReturnType<typeof setTimeout>;
  private deviceTimer?: ReturnType<typeof setTimeout>;
  private preparing?: Promise<void>;
  private draining: Promise<unknown> = Promise.resolve();
  private deleteRunning?: Promise<void>;
  private failures = 0;
  private busy = false;
  private deleting = false;
  /** This computer just emptied the cloud: the next first sync asks even with nothing local. */
  private cloudDeleted = false;
  private deviceId?: string;
  private statusWrites = new Map<string, StatusWrite>();
  /** Settles once the API card and device files are set up (setSyncFiles): clearing waits for it at launch. */
  private filesReady: Promise<void>;
  private settleFiles?: () => void;
  constructor(private readonly options: AccountServiceOptions) {
    this.filesReady =
      options.files || !options.desktop
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            this.settleFiles = resolve;
          });
    this.config = options.config ?? readSyncConfig();
    this.local = new SyncStore(options.workspace, options.directory);
    if (options.desktop) {
      this.local.deactivate();
      this.draining = this.local.cleanupBackups().catch(() => {});
    }
    this.state = {
      configured: configuredSync(this.config) && options.desktop,
      auth: { phase: 'signed-out' },
      sync: 'off',
      devices: [],
      missingProviders: [],
      setup: 'none',
    };
  }
  view(): AccountView {
    const view = structuredClone(this.state);
    const pending = this.clearPending();
    if (pending) view.clearPending = pending;
    return view;
  }
  /** A clearing that has not finished yet, for the notice in Settings. */
  private clearPending(): AccountClearPending | undefined {
    if (!this.state.configured) return undefined;
    const marker = this.local.clearing();
    if (!marker || this.clearRun || (!marker.attempts && !marker.stopped)) return undefined;
    return {
      attempts: marker.attempts ?? 0,
      failed: marker.failed ?? [],
      ...(marker.stopped ? { stopped: marker.stopped } : {}),
      left: {
        chats: marker.targets?.chats.length ?? 0,
        apiCards: marker.targets?.apiCards.length ?? 0,
        nodes: marker.targets?.nodes.length ?? 0,
        backups: marker.backups.length,
      },
    };
  }
  problemReportSession() {
    return (
      this.session && {
        userId: this.session.userId,
        accessToken: this.session.accessToken,
        sessionId: this.state.sessionId,
      }
    );
  }
  async refreshServerEnrollments(): Promise<boolean> {
    if (this.state.auth.phase === 'signed-out') return true;
    if (!this.engine || !this.state.firstPullComplete || this.state.setup !== 'ready') return false;
    const engine = this.engine;
    await engine.syncNow();
    return this.engine === engine && engine.status === 'idle';
  }
  setSyncFiles(files: NonNullable<AccountServiceOptions['files']>) {
    this.options.files = files;
    this.settleFiles?.();
    this.settleFiles = undefined;
  }
  /** Waits for setSyncFiles, at most filesWaitMs; false if the files are still not there. */
  private async syncFilesReady(): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      this.filesReady,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, filesWaitMs);
        timer.unref?.();
      }),
    ]);
    clearTimeout(timer);
    return !!this.options.files || !this.options.desktop;
  }
  assertSession(sessionId: unknown) {
    if (!this.session || typeof sessionId !== 'string' || sessionId !== this.state.sessionId)
      throw Error('ACCOUNT_SESSION_CHANGED');
  }
  private changed() {
    this.options.changed?.();
  }
  private send(message: AccountBackendMessage) {
    this.options.send?.(message);
  }
  action(action: 'sign-in' | 'cancel' | 'sign-out') {
    if (!this.state.configured) throw Error('NOT_CONFIGURED');
    if (action === 'sign-out') this.clear();
    this.send({ type: 'account-action', action });
    return this.view();
  }
  /**
   * What clearing would lose for good, shown before the owner confirms: changes the cloud does not have yet, files on
   * chats (attachment and generated image bytes never sync), imported history (never syncs), and whether the cloud was
   * confirmed online to hold what is on this computer.
   */
  async clearPreview(): Promise<AccountClearPreview> {
    this.clearable();
    const count = (sql: string) => (this.options.workspace.db.prepare(sql).get() as { n: number }).n;
    const synced = `FROM workspace_records m JOIN workspace_records c ON c.kind='conversation' AND c.id=m.owner
      WHERE m.kind='message' AND COALESCE(json_extract(c.value,'$.incognito'),0)=0`;
    const preview = {
      unuploaded: this.local.unuploaded(),
      files: count(
        `SELECT COALESCE(SUM(COALESCE(json_array_length(json_extract(m.value,'$.attachments')),0) + COALESCE(json_array_length(json_extract(m.value,'$.generatedImages')),0)),0) AS n ${synced}`,
      ),
      imported: count(`SELECT COUNT(*) AS n ${synced} AND json_extract(m.value,'$.importedFrom') IS NOT NULL`),
    };
    return { ...preview, cloud: await this.cloudCheck() };
  }
  /**
   * Online, before clearing: an empty outbox does not show that the cloud has a copy (another computer may have
   * deleted the cloud, or rows may never have arrived). Confirmed only when the cloud answers, its sync generation is
   * the one this computer synced with, and it holds at least as many of each kind as this computer.
   */
  private async cloudCheck(): Promise<AccountCloudCheck> {
    const userId = this.clearable();
    const remote = this.remote;
    if (!remote) return { confirmed: false, reason: 'offline' };
    const known = this.options.workspace.get<{ generation: string }>('account-sync-cloud', userId)?.generation;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(Error('TIMEOUT')), cloudCheckMs);
      timer.unref?.();
    });
    try {
      const cloud = await Promise.race([remote.account(), late]);
      if (!known || cloud.generation !== known) return { confirmed: false, reason: 'reset' };
      const local = { ...this.local.counts(), messages: this.local.syncedCount('message') };
      // Every card this computer syncs, keyless ones too: the cloud's count includes them, so leaving them out could
      // hide a missing card that carries a key. Cards or nodes that cannot be read are not confirmed: a read error
      // reaches the catch below as 'error', never a count of zero.
      if (this.options.desktop && !this.options.files) throw Error('FILES_NOT_READY');
      const items = await this.options.files?.syncedCounts();
      const here: Partial<Record<AccountCloudKind, number>> = { ...local, ...items };
      const missing: Partial<Record<AccountCloudKind, number>> = {};
      await Promise.race([
        Promise.all(
          (Object.keys(cloudKinds) as AccountCloudKind[]).map(async (field) => {
            const mine = here[field] ?? 0;
            if (!mine) return;
            const there = await remote.count(cloudKinds[field]);
            if (there < mine) missing[field] = mine - there;
          }),
        ),
        late,
      ]);
      return Object.keys(missing).length ? { confirmed: false, reason: 'behind', missing } : { confirmed: true };
    } catch (error) {
      return { confirmed: false, reason: ['OFFLINE', 'TIMEOUT'].includes(errorCode(error)) ? 'offline' : 'error' };
    } finally {
      clearTimeout(timer);
    }
  }
  private clearable(): string {
    if (!this.state.configured) throw Error('NOT_CONFIGURED');
    const userId = this.session?.userId;
    if (!userId) throw Error('SIGNED_OUT');
    if (this.local.state()?.account !== userId) throw Error('NO_ACCOUNT_DATA_HERE');
    return userId;
  }
  /**
   * Sign-out. With clearLocalData (an explicit tick and a confirmation in Settings), this account's data also leaves
   * this computer, and nothing else. First, in one transaction, the computer forgets the account (sync baseline,
   * queue, mirrors, manifest) and records exactly what is still to delete; if that fails, nothing is deleted. Only
   * then go:
   * - API cards that carry a key, with the key, and server nodes with their tokens, access keys and key folders;
   * - the backups taken before the account's first sync here;
   * - its chats and their copies (incognito chats never sync and stay).
   * A later sign-in therefore starts afresh and uploads no deletion. Changes the cloud does not have yet are refused
   * unless the owner accepted losing that many, and so is clearing when the cloud could not be confirmed online to
   * hold this computer's data, unless the owner accepted that. A step that fails is tried again at the next start.
   */
  async signOut(options: { clearLocalData?: boolean; acceptUnuploaded?: number; acceptUnconfirmed?: boolean } = {}) {
    if (!options.clearLocalData) return this.action('sign-out');
    this.clearable();
    const idle = () => {
      try {
        this.options.assertIdle?.();
      } catch {
        throw Error('TASKS_RUNNING');
      }
    };
    // While sync is paused here the outbox does not record chats and messages, so changes made since then are not
    // counted above and cannot be accepted: refused while still signed in, before anything changes.
    const paused = () => {
      if (this.local.changedSinceStop() > 0) throw Error('SYNC_PAUSED_CHANGES');
    };
    if (this.local.unuploaded() > (options.acceptUnuploaded ?? 0)) throw Error('UNUPLOADED_CHANGES');
    paused();
    idle();
    const epoch = this.epoch;
    const check = await this.cloudCheck();
    if (epoch !== this.epoch) throw Error('ACCOUNT_SESSION_CHANGED');
    if (!check.confirmed && !options.acceptUnconfirmed) throw Error('CLOUD_NOT_CONFIRMED');
    // The check went online: what it saw may have changed meanwhile.
    const userId = this.clearable();
    if (this.local.unuploaded() > (options.acceptUnuploaded ?? 0)) throw Error('UNUPLOADED_CHANGES');
    paused();
    idle();
    this.clear();
    this.send({ type: 'account-action', action: 'sign-out' });
    const drained = this.draining;
    const work = (async () => {
      await drained;
      let targets: AccountClearTargets;
      try {
        if (!(await this.syncFilesReady())) throw Error('FILES_NOT_READY');
        const items = (await this.options.files?.accountTargets()) ?? { apiCards: [], nodes: [] };
        targets = { chats: this.options.chatIds?.() ?? [], ...items };
        // Last check, with nothing awaited before the account is forgotten: a change made after the checks above is not
        // lost without the owner having accepted it. Since the sign-out the outbox no longer records chats and
        // messages, so those changed since then count too.
        if (this.local.unuploaded() > (options.acceptUnuploaded ?? 0) || this.local.changedSinceStop() > 0)
          throw Error('UNUPLOADED_CHANGES');
        this.local.forgetAccount(userId, targets);
      } catch (error) {
        // Nothing was deleted: the sync state is as it was, so signing in again simply resumes.
        const step = errorCode(error) === 'UNUPLOADED_CHANGES' ? 'changes' : 'sync';
        this.state.cleared = { chats: 0, chatsLeft: 0, apiCards: 0, nodes: 0, backups: 0, failed: [step] };
        this.changed();
        return this.view();
      }
      return this.finishClearing();
    })();
    // A new sign-in waits until this computer has finished clearing.
    this.draining = work.then(
      () => undefined,
      () => undefined,
    );
    return work;
  }
  /**
   * A clearing that did not finish (a quit, or a step that failed): tried again at each launch, before any sign-in can
   * prepare sync, so nothing here is deleted while a new sync baseline exists. It waits for the API card and device
   * files to be set up first.
   */
  resumeClearing(): Promise<void> {
    if (!this.resuming && !this.session) {
      const marker = this.local.clearing();
      if (marker && !marker.stopped) {
        const before = this.draining;
        this.resuming = before
          .then(() => this.resumeOnce())
          .then(
            () => undefined,
            () => undefined,
          );
        this.draining = this.resuming;
      }
    }
    return this.resuming ?? Promise.resolve();
  }
  private resuming?: Promise<void>;
  private async resumeOnce() {
    const marker = this.local.clearing();
    if (!marker || marker.stopped) return;
    // An account synced here again before the clearing finished (an older version let a sign-in go on): what is left
    // may now be that account's own data, so nothing more is deleted. Settings says what stayed.
    if (this.local.state()) {
      this.local.updateClearing({ ...marker, stopped: 'signed-in' });
      this.changed();
      return;
    }
    // Each attempt is counted before it deletes anything, so one that ended the app counts too.
    if ((marker.attempts ?? 0) >= maxClearAttempts) {
      this.local.updateClearing({ ...marker, stopped: 'retries' });
      this.changed();
      return;
    }
    await this.finishClearing();
  }
  /** The owner's "try again" on the notice: one more attempt now, also after retries stopped. */
  async retryClearing() {
    const current = () => {
      const marker = this.local.clearing();
      if (marker && (marker.stopped === 'signed-in' || this.local.state())) throw Error('CLEAR_SUPERSEDED');
      return marker;
    };
    if (!current()) return this.view();
    try {
      this.options.assertIdle?.();
    } catch {
      throw Error('TASKS_RUNNING');
    }
    if (this.resuming) await this.resuming;
    while (this.clearRun) await this.clearRun.catch(() => undefined);
    // Read again after waiting: an attempt that just finished removed the record, and must not get it back.
    const marker = current();
    if (!marker) return this.view();
    this.local.updateClearing({ ...marker, stopped: undefined, attempts: 0 });
    this.resuming = undefined;
    const work = this.draining.then(() => this.finishClearing());
    this.draining = work.then(
      () => undefined,
      () => undefined,
    );
    await work;
    return this.view();
  }
  /**
   * The owner's "keep what is left": the record goes, the items stay on this computer as its own. Refused while an
   * attempt is deleting, so it never keeps going (or brings the record back) after the owner chose to keep.
   */
  dismissClearing() {
    if (this.clearRun) throw Error('CLEAR_RUNNING');
    if (!this.local.clearing()) return this.view();
    this.local.finishClearing();
    this.changed();
    if (this.session && this.state.setup === 'clearing') void this.prepare(this.epoch);
    return this.view();
  }
  /** The attempt at finishing a clearing that is deleting now, if any. */
  private clearRun?: Promise<boolean>;
  private async finishClearing(): Promise<AccountView> {
    const run = this.attemptClearing();
    this.clearRun = run;
    let finished = false;
    try {
      finished = await run;
    } finally {
      if (this.clearRun === run) this.clearRun = undefined;
    }
    this.changed();
    // A sign-in that waited for this clearing goes on once it has finished.
    if (finished && this.session && this.state.setup === 'clearing') void this.prepare(this.epoch);
    return this.view();
  }
  /** One attempt; true when nothing is left to delete. */
  private async attemptClearing(): Promise<boolean> {
    const found = this.local.clearing();
    if (!found) return true;
    // The card and device files may still be set up at launch: removing nothing because they are not there yet would
    // leave this account's keys for the next account.
    const files = await this.syncFilesReady();
    // A record from a version that did not list what goes (0.1.6) is listed now, before anything is deleted, so this
    // and every later attempt never take what is made later. Only what was here when the account was forgotten
    // (startedAt) is listed: chats by when they were created, server nodes by when they were paired. API cards record
    // no such time, and an item whose time cannot be read is taken as before, as that clearing would have done. If the
    // list cannot be read, nothing is deleted this time.
    let targets = found.targets;
    if (!targets)
      try {
        if (!files) throw Error('FILES_NOT_READY');
        const items = (await this.options.files?.accountTargets(found.startedAt)) ?? { apiCards: [], nodes: [] };
        targets = { chats: this.options.chatIds?.(found.startedAt) ?? [], ...items };
      } catch {
        const attempts = (found.attempts ?? 0) + 1;
        this.local.updateClearing({
          ...found,
          attempts,
          failed: ['keys'],
          ...(attempts >= maxClearAttempts ? { stopped: 'retries' as const } : {}),
        });
        this.state.cleared = { chats: 0, chatsLeft: 0, apiCards: 0, nodes: 0, backups: 0, failed: ['keys'] };
        return false;
      }
    // Counted before anything is deleted, so an attempt that ends the app counts towards the limit too.
    const marker = { ...found, targets, attempts: (found.attempts ?? 0) + 1 };
    this.local.updateClearing(marker);
    const failed: string[] = [];
    const step = async <T>(name: string, run: () => Promise<T> | T, fallback: T): Promise<T> => {
      try {
        return await run();
      } catch {
        failed.push(name);
        return fallback;
      }
    };
    const none = { apiCards: 0, nodes: 0 };
    const items = await step(
      'keys',
      async () => {
        if (!files) throw Error('FILES_NOT_READY');
        return (await this.options.files?.removeAccountItems(targets)) ?? none;
      },
      none,
    );
    await step('keys', async () => await this.options.pruneAccessFiles?.(), undefined);
    let backups = 0;
    const backupsLeft: string[] = [];
    for (const path of marker.backups)
      await step(
        'backups',
        async () => {
          try {
            await unlink(path).catch((error: NodeJS.ErrnoException) => {
              if (error.code !== 'ENOENT') throw error;
            });
          } catch (error) {
            backupsLeft.push(path);
            throw error;
          }
          backups++;
        },
        undefined,
      );
    const chats = await step(
      'chats',
      async () => (await this.options.clearChats?.(targets.chats)) ?? { deleted: 0, left: 0 },
      { deleted: 0, left: 0 },
    );
    this.state.cleared = {
      chats: chats.deleted,
      chatsLeft: chats.left,
      apiCards: items.apiCards,
      nodes: items.nodes,
      backups,
      failed: [...new Set(failed)],
    };
    if (!failed.length) {
      this.local.finishClearing();
      return true;
    }
    // Tried again at the next start, only on what is left, until it finishes or the attempts run out.
    const left = await this.options.files?.accountTargets().catch(() => undefined);
    const present = new Set(this.options.chatIds?.() ?? []);
    this.local.updateClearing({
      ...marker,
      backups: backupsLeft,
      failed: [...new Set(failed)],
      targets: {
        chats: targets.chats.filter((id) => present.has(id)),
        apiCards: left ? targets.apiCards.filter((id) => left.apiCards.includes(id)) : targets.apiCards,
        nodes: left ? targets.nodes.filter((id) => left.nodes.includes(id)) : targets.nodes,
      },
      ...(marker.attempts >= maxClearAttempts ? { stopped: 'retries' as const } : {}),
    });
    return false;
  }
  private assertCurrent(epoch: number) {
    if (epoch !== this.epoch || !this.session) throw Error('SIGNED_OUT');
  }
  private async operation<T>(fn: (epoch: number) => Promise<T>): Promise<T> {
    if (!this.session || !this.remote) throw Error('SIGNED_OUT');
    if (this.busy || this.preparing || this.deleting) throw Error('ACCOUNT_BUSY');
    this.busy = true;
    const epoch = this.epoch;
    try {
      this.state.error = undefined;
      return await fn(epoch);
    } catch (error) {
      if (epoch === this.epoch) {
        this.state.error = errorCode(error);
        if (!this.deleting && this.generation && ['OFFLINE', 'TIMEOUT', 'AUTH_REQUIRED'].includes(errorCode(error)))
          this.retryPreparation(epoch, error);
        this.changed();
      }
      throw Error(errorCode(error));
    } finally {
      if (epoch === this.epoch) this.busy = false;
    }
  }
  async handleMainMessage(message: AccountMainMessage): Promise<void> {
    if (!this.state.configured) return;
    if (message.type === 'account-active') {
      this.active = message.active;
      this.engine?.setActive(message.active);
      return;
    }
    if (message.type === 'account-auth') {
      this.state.auth = {
        phase: message.auth.phase,
        email: message.auth.email,
        memoryOnly: message.auth.memoryOnly,
        error: message.auth.error,
      };
      this.changed();
      return;
    }
    if (message.type === 'account-clear') {
      this.clear();
      return;
    }
    if (message.type === 'account-key') {
      const key = Buffer.from(message.key, 'base64');
      if (key.length !== 32 || !message.keyId) return;
      this.legacyKey?.key.fill(0);
      this.legacyKey = { userId: message.userId, key, keyId: message.keyId };
      if (this.session?.userId === message.userId && this.state.setup === 'waiting-upgrade' && !this.preparing)
        await this.prepare(this.epoch);
      return;
    }
    if (message.type !== 'account-session') return;
    const next = message.session;
    if (!next.userId || !next.accessToken || !Number.isFinite(next.expiresAt)) return;
    if (this.session?.userId === next.userId) {
      this.session = { ...next };
      return;
    }
    // An interrupted clearing finishes before this sign-in can prepare sync (clear keeps waiting on it).
    void this.resumeClearing();
    this.clear(false);
    const epoch = this.epoch;
    this.session = { ...next };
    this.state.sessionId = randomUUID();
    this.state.auth = { ...this.state.auth, phase: 'signed-in', email: next.email, error: undefined };
    this.remote =
      this.options.remote?.(next, () => this.session?.accessToken) ??
      new PostgrestSyncRemote(this.config, next.userId, () => this.session?.accessToken);
    this.state.setup = 'loading';
    this.changed();
    await this.draining;
    if (epoch === this.epoch) await this.prepare(epoch);
  }
  private clear(clearKeys = true) {
    ++this.epoch;
    this.resetStatusWrites();
    if (this.retry) clearTimeout(this.retry);
    if (this.deviceTimer) clearTimeout(this.deviceTimer);
    this.deviceTimer = undefined;
    this.preparing = undefined;
    this.retry = undefined;
    this.failures = 0;
    this.busy = false;
    this.deleting = false;
    this.cloudDeleted = false;
    this.engine?.stop();
    this.draining = Promise.all([this.draining, this.engine?.drain(), this.deleteRunning?.catch(() => {})]).then(
      async () => {
        if (!this.closed) await this.local.cleanupBackups().catch(() => {});
      },
    );
    this.engine = undefined;
    this.session = undefined;
    this.remote = undefined;
    this.generation = undefined;
    // Electron hands the key over right before a new session, so a session switch keeps it.
    if (clearKeys) {
      this.legacyKey?.key.fill(0);
      this.legacyKey = undefined;
    }
    // What a sign-out cleared stays on show until the next sign-in.
    const cleared = clearKeys ? this.state.cleared : undefined;
    this.state = {
      ...(cleared ? { cleared } : {}),
      configured: this.state.configured,
      auth: { phase: 'signed-out', memoryOnly: this.state.auth.memoryOnly },
      sync: 'off',
      setup: 'none',
      devices: [],
      missingProviders: [],
    };
    this.changed();
  }
  private prepare(epoch: number): Promise<void> {
    if (epoch !== this.epoch || !this.session || this.deleting) return Promise.resolve();
    if (this.busy) {
      this.retry = setTimeout(() => {
        this.retry = undefined;
        void this.prepare(epoch);
      }, 1000);
      this.retry.unref();
      return Promise.resolve();
    }
    if (this.preparing) return this.preparing;
    const work = this.prepareSession(epoch).finally(() => {
      if (this.preparing === work) this.preparing = undefined;
    });
    this.preparing = work;
    return work;
  }
  private retryPreparation(epoch: number, error: unknown) {
    if (epoch !== this.epoch) return;
    const code = errorCode(error);
    this.state.sync = code === 'OFFLINE' ? 'offline' : `error: ${code}`;
    this.state.setup = 'loading';
    if (code === 'AUTH_REQUIRED') this.send({ type: 'account-action', action: 'refresh' });
    if (this.retry) clearTimeout(this.retry);
    this.retry = setTimeout(
      () => {
        this.retry = undefined;
        void this.prepare(epoch);
      },
      Math.min(300000, 1000 * 2 ** Math.min(this.failures++, 9)),
    );
    this.retry.unref();
    this.changed();
  }
  private async prepareSession(epoch: number) {
    try {
      // Clearing the last account's data from this computer has not finished: no sync until it has, or until the owner
      // keeps what is left, so it neither deletes this account's data nor uploads the last one's. One stopped because
      // an account already synced here deletes nothing more, so it does not hold that account's sync.
      const clearing = this.local.clearing();
      if (clearing && clearing.stopped !== 'signed-in') {
        this.state.setup = 'clearing';
        this.changed();
        return;
      }
      const userId = this.session!.userId;
      if (this.options.workspace.get('account-cloud-delete', userId)) {
        this.deleting = true;
        this.state.setup = 'loading';
        await this.deleteAttempt(epoch);
        return;
      }
      const cloud = await this.remote!.account();
      this.assertCurrent(epoch);
      this.state.sync = 'off';
      this.state.error = undefined;
      const legacy = this.legacyKey;
      if (legacy?.userId === userId && legacy.keyId === cloud.legacyKeyId) {
        this.state.setup = 'upgrading';
        this.changed();
        this.deviceId ??= this.options.workspace.get<{ id: string }>('account-device', 'local')?.id ?? randomUUID();
        this.options.workspace.save('account-device', 'local', '', { id: this.deviceId });
        // A retained key also retries an interrupted drain after the cloud mark.
        try {
          await migrateLegacyCloud({
            remote: this.remote!,
            key: legacy.key,
            generation: cloud.generation,
            deviceId: this.deviceId,
            isCurrent: () => epoch === this.epoch && !!this.session,
          });
        } catch (error) {
          this.assertCurrent(epoch);
          if (cloud.legacyPending || errorCode(error) === 'CLOUD_DATA_RESET') throw error;
          console.warn('[account-sync] Legacy retry failed after upgrade:', errorCode(error));
        }
        this.assertCurrent(epoch);
      } else if (cloud.legacyPending) {
        // The old encrypted copy is upgraded once by a computer that still holds its key.
        this.state.setup = 'waiting-upgrade';
        if (this.retry) clearTimeout(this.retry);
        this.retry = setTimeout(() => {
          this.retry = undefined;
          void this.prepare(epoch);
        }, upgradeCheckMs);
        this.retry.unref();
        this.changed();
        return;
      }
      if (this.legacyKey) this.forgetLegacyKey(this.legacyKey.userId);
      this.failures = 0;
      const known = this.options.workspace.get<{ generation: string }>('account-sync-cloud', userId);
      // A new generation means the cloud was deleted on some computer: start over, and ask before uploading.
      const reset = !!known && known.generation !== cloud.generation;
      if (reset && this.local.state()?.account === userId) this.local.resetAfterCloudDeletion();
      // A legacy cursor may be ahead of plain rows imported by another computer. Keep the merge base.
      if (!known && this.local.state()?.account === userId) this.local.cursor = 0;
      this.generation = cloud.generation;
      if (!reset && this.local.state()?.account === userId) await this.enable(epoch, false);
      else await this.showMerge(epoch, reset || this.cloudDeleted);
      this.changed();
    } catch (error) {
      if (epoch !== this.epoch) return;
      if (this.deleting) return; // The confirmed deletion owns its retry until acknowledged.
      this.retryPreparation(epoch, error);
    }
  }
  private forgetLegacyKey(userId: string) {
    this.legacyKey?.key.fill(0);
    this.legacyKey = undefined;
    this.send({ type: 'account-persist-key', userId });
  }
  /**
   * Asks only when the first sync would mix this computer's data into the cloud, the computer last synced to another
   * account, or the cloud was just deleted. Otherwise the first sync starts on its own (backup first, as confirmed).
   */
  private async showMerge(epoch: number, afterDeletion: boolean) {
    const accountChange = !!this.local.state()?.account && this.local.state()?.account !== this.session!.userId;
    if (!afterDeletion && !accountChange && !(await this.hasLocalData(epoch))) {
      try {
        await this.enable(epoch, false);
      } catch (error) {
        if (epoch === this.epoch) this.state.error = errorCode(error);
        throw error;
      }
      return;
    }
    const local = this.local.counts(),
      cloud = emptyCounts();
    await Promise.all(
      Object.entries(countKind).map(async ([kind, field]) => {
        cloud[field] = await this.remote!.count(kind);
        this.assertCurrent(epoch);
      }),
    );
    // Read under the previous account, whose ids the files were recorded with.
    const leaving = accountChange
      ? await this.options.files?.accountItems(this.local).catch(() => undefined)
      : undefined;
    this.assertCurrent(epoch);
    this.state.merge = { local, cloud, accountChange, ...(leaving ? { leaving } : {}) };
    this.state.setup = 'merge';
    this.changed();
  }
  private async hasLocalData(epoch: number) {
    if (this.local.hasLocalRecords()) return true;
    // A file that cannot be read counts as data: the owner decides.
    const files = await this.options.files?.hasLocalEntries().catch(() => true);
    this.assertCurrent(epoch);
    return !!files;
  }
  async merge(confirmed: boolean, allowAccountChange: boolean, keepAccountItems = false) {
    return this.operation(async (epoch) => {
      if (!confirmed) throw Error('MERGE_CONFIRMATION_REQUIRED');
      if (this.state.setup !== 'merge' || !this.state.merge) throw Error('MERGE_NOT_READY');
      if (this.state.merge.accountChange && !allowAccountChange) throw Error('ACCOUNT_CHANGE_REQUIRES_CONSENT');
      await this.enable(epoch, allowAccountChange, this.state.merge.accountChange && keepAccountItems);
      return this.view();
    });
  }
  private async enable(epoch: number, allowAccountChange: boolean, keepAccountItems = false) {
    this.assertCurrent(epoch);
    const workspace = this.options.workspace;
    this.deviceId ??= workspace.get<{ id: string }>('account-device', 'local')?.id ?? randomUUID();
    if (!workspace.get('account-device', 'local')) workspace.save('account-device', 'local', '', { id: this.deviceId });
    this.state.deviceName = hostname();
    this.sealKey ??= await readLocalSealKey(this.options.secretsDirectory ?? secretsDirectory());
    this.assertCurrent(epoch);
    const generation = this.generation;
    if (!generation) throw Error('GENERATION_REQUIRED');
    const engine = new SyncEngine({
      files: this.options.files,
      local: this.local,
      remote: this.remote!,
      deviceId: this.deviceId,
      config: this.config,
      sealKey: this.sealKey,
      onFirstPull: () => {
        if (epoch !== this.epoch) return;
        this.state.firstPullComplete = true;
        this.changed();
      },
      onReset: () => {
        if (epoch !== this.epoch) return;
        this.generation = undefined;
        this.state.setup = 'loading';
        this.state.firstPullComplete = false;
        if (this.deviceTimer) clearTimeout(this.deviceTimer);
        this.deviceTimer = undefined;
        this.changed();
        void engine.drain().then(() => {
          if (epoch === this.epoch) return this.prepare(epoch);
        });
      },
      onStatus: (status) => {
        if (epoch !== this.epoch) return;
        if (status === 'idle' && this.state.sync === 'syncing') this.state.lastSyncedAt = new Date().toISOString();
        this.state.sync = status;
        if (status !== 'syncing') this.showProblems(engine.problems());
        if (status === 'error: AUTH_REQUIRED') this.send({ type: 'account-action', action: 'refresh' });
        this.changed();
      },
      onApplied: () => {
        if (epoch !== this.epoch) return;
        workspace.invalidateRevision();
        this.options.applied?.(this.local.settings());
        this.changed();
      },
    });
    this.engine = engine;
    this.resetStatusWrites();
    await engine.enable({ userId: this.session!.userId, generation, allowAccountChange });
    this.assertCurrent(epoch);
    if (engine.status.startsWith('error')) throw Error(engine.status.slice(7));
    // Only once the new account is active: if it fails to start, the previous account's items stay recognisable, so a
    // retry without "keep" still removes them. No await before this, so the engine's first round sees the choice.
    if (keepAccountItems) this.options.files?.keepAccountItems(this.local);
    workspace.save('account-sync-cloud', this.session!.userId, '', { generation });
    engine.setActive(this.active);
    this.state.setup = 'ready';
    this.state.merge = undefined;
    this.cloudDeleted = false;
    await this.refreshDevices(epoch);
    this.changed();
  }
  private showProblems({ held, cloudFull }: SyncProblems) {
    const workspace = this.options.workspace;
    const name = (kind: string, id: string, field: 'title' | 'name') => {
      const value = workspace.get<Record<string, unknown>>(kind, id)?.[field];
      return typeof value === 'string' && value ? value : undefined;
    };
    this.state.held = held.slice(0, 20).map((record) => ({
      code: record.code,
      kind: record.kind,
      title: ['message', 'human-message'].includes(record.kind)
        ? name('conversation', record.owner, 'title')
        : record.kind === 'conversation'
          ? name('conversation', record.id, 'title')
          : record.kind === 'project' || record.kind === 'memory'
            ? name('project', record.kind === 'memory' ? record.owner : record.id, 'name')
            : record.kind === 'conversation-folder'
              ? name('conversation-folder', record.id, 'name')
              : undefined,
    }));
    this.state.cloudFull = cloudFull;
  }
  private async refreshDevices(epoch: number) {
    try {
      const installed = (this.options.providers?.() ?? []).filter((p) => providers.has(p));
      await this.engine!.upsertDevice({
        name: hostname(),
        platform: process.platform,
        cli_providers: installed,
        app_version: APP_VERSION,
      });
      this.assertCurrent(epoch);
      const devices = await this.remote!.listDevices();
      this.assertCurrent(epoch);
      this.state.error = undefined;
      this.state.devices = devices.map((device) => ({
        id: device.id,
        name: device.name,
        platform: device.platform,
        last_seen_at: device.last_seen_at,
        cli_providers: device.cli_providers.filter((p) => providers.has(p)),
      }));
      this.state.missingProviders = [
        ...new Set(this.state.devices.filter((d) => d.id !== this.deviceId).flatMap((d) => d.cli_providers)),
      ].filter((p) => !installed.includes(p));
    } catch (error) {
      if (epoch !== this.epoch) return;
      this.state.error = errorCode(error);
    } finally {
      if (epoch === this.epoch && this.state.setup === 'ready' && !this.deleting) {
        this.changed();
        this.deviceTimer = setTimeout(() => {
          void this.refreshDevices(epoch);
        }, 60000);
        this.deviceTimer.unref();
      }
    }
  }
  /**
   * Live server state for the web account console (public.server_status), only while signed in with sync on.
   * Written on a change (or unchanged every ten minutes), at most once a minute per server; a failed write is retried
   * on the next report.
   */
  reportServerStatus(name: string, report: ServerStatusReport) {
    if (!this.syncReady() || !this.deviceId) return;
    let serverId: string;
    try {
      serverId = this.local.opaqueId('remote-server', name);
    } catch {
      return;
    }
    const row: ServerStatusRow = {
      server_id: serverId,
      state: report.state,
      detail: report.detail ?? null,
      checked_at: report.checkedAt,
      device_id: this.deviceId,
    };
    const entry = this.statusWrites.get(serverId) ?? { at: -Infinity };
    this.statusWrites.set(serverId, entry);
    const now = Date.now();
    if (entry.sent === statusKey(row) && now - entry.at < serverStatusRefreshMs) {
      entry.next = undefined;
      return;
    }
    entry.next = row;
    if (entry.timer) return;
    const epoch = this.epoch;
    const wait = entry.at + serverStatusIntervalMs - now;
    if (wait <= 0) return void this.writeServerStatus(entry, epoch);
    entry.timer = setTimeout(() => void this.writeServerStatus(entry, epoch), wait);
    entry.timer.unref();
  }
  private syncReady() {
    return !!this.remote && !!this.engine && this.state.setup === 'ready' && !this.deleting;
  }
  private async writeServerStatus(entry: StatusWrite, epoch: number) {
    entry.timer = undefined;
    const row = entry.next;
    if (!row || epoch !== this.epoch || !this.syncReady()) return;
    entry.next = undefined;
    entry.at = Date.now();
    try {
      await this.remote!.upsertServerStatus(row);
      entry.sent = statusKey(row);
    } catch {
      entry.sent = undefined;
    }
  }
  private resetStatusWrites() {
    for (const entry of this.statusWrites.values()) if (entry.timer) clearTimeout(entry.timer);
    this.statusWrites = new Map();
  }
  async deleteCloud(confirmed: boolean) {
    return this.operation(async (epoch) => {
      if (!confirmed) throw Error('DELETE_CONFIRMATION_REQUIRED');
      this.deleting = true;
      this.state.setup = 'loading';
      this.failures = 0;
      if (this.retry) clearTimeout(this.retry);
      this.retry = undefined;
      const engine = this.engine;
      if (this.deviceTimer) clearTimeout(this.deviceTimer);
      this.deviceTimer = undefined;
      engine?.stop();
      await engine?.drain();
      this.assertCurrent(epoch);
      this.options.workspace.save('account-cloud-delete', this.session!.userId, '', { pending: true });
      await this.deleteAttempt(epoch);
      return this.view();
    });
  }
  private deleteAttempt(epoch: number): Promise<void> {
    const running = this.performDelete(epoch).finally(() => {
      if (this.deleteRunning === running) this.deleteRunning = undefined;
    });
    this.deleteRunning = running;
    return running;
  }
  private async performDelete(epoch: number): Promise<void> {
    try {
      this.assertCurrent(epoch);
      await this.remote!.deleteMyCloudData();
      this.assertCurrent(epoch);
      if (this.local.state()?.account === this.session!.userId) this.local.resetAfterCloudDeletion();
      this.options.workspace.deleteRecord('account-cloud-delete', this.session!.userId);
      this.generation = undefined;
      this.engine = undefined;
      this.state.setup = 'loading';
      this.state.merge = undefined;
      this.state.devices = [];
      this.state.missingProviders = [];
      this.state.sync = 'off';
      this.state.error = undefined;
      this.deleting = false;
      this.cloudDeleted = true;
      this.changed();
      // Start over like a new computer, except that the new generation always stops at the merge confirmation.
      this.retry = setTimeout(() => {
        this.retry = undefined;
        void this.prepare(epoch);
      }, 0);
      this.retry.unref();
    } catch (error) {
      if (epoch !== this.epoch) return;
      const code = errorCode(error);
      this.state.sync = code === 'OFFLINE' ? 'offline' : `error: ${code}`;
      this.state.error = code;
      if (code === 'AUTH_REQUIRED') this.send({ type: 'account-action', action: 'refresh' });
      // The RPC is idempotent. Retry the confirmed deletion, never upload after an uncertain response.
      this.retry = setTimeout(
        () => {
          this.retry = undefined;
          void this.deleteAttempt(epoch).catch(() => {});
        },
        Math.min(300000, 1000 * 2 ** Math.min(this.failures++, 9)),
      );
      this.retry.unref();
      this.changed();
      throw Error(code);
    }
  }
  async close() {
    this.closed = true;
    this.clear();
    await this.draining;
    this.local.dispose();
    this.sealKey?.fill(0);
    this.sealKey = undefined;
  }
}
