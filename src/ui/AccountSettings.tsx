import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { Cloud, CloudOff, RefreshCw, AlertCircle, CheckCircle2, Clock } from 'lucide-react';
import type {
  AccountCleared,
  AccountClearPending,
  AccountClearPreview,
  AccountCloudKind,
  AccountItems,
  AccountView,
} from '../shared/account-ui';
import type { AppState } from '../shared/types';
import type { Api, Notice } from './Workspace';
import { SettingsGroup, SettingsRow } from './SettingsRow';
import { CliConnectionAction } from './Executors';
import { confirmDialog } from './confirm-dialog';
import { currentLocale, translateInterfaceText, withNames } from './i18n';

export type AccountAction = <T = AccountView>(name: string, body?: unknown) => Promise<T>;
const dismissedKey = 'pugport-account-welcome-dismissed';
const supportedProviders: Record<string, string> = { codex: 'Codex', claude: 'Claude', grok: 'Grok', cursor: 'Cursor' };
const errors: Record<string, string> = {
  ACCOUNT_SESSION_CHANGED: '账号已更改，请重新确认。',
  TASKS_RUNNING: '有任务正在运行。先停止它们，再清除这台电脑上的账号数据。',
  NO_ACCOUNT_DATA_HERE: '这台电脑还没有和这个账号同步，没有可清除的账号数据。',
  CLEAR_CONFIRMATION_REQUIRED: '清除前需要确认。',
  UNUPLOADED_CHANGES: '刚才又有改动没上传。请再点一次「退出并清除」，看看现在会丢失多少。',
  SYNC_PAUSED_CHANGES:
    '同步暂停期间，这台电脑上的对话又有改动，还没上传。为了不丢掉它们，没有退出登录，也没有删除任何东西。等同步恢复、这些改动上传后，再退出并清除；也可以只退出登录，不清除。',
  CLOUD_NOT_CONFIRMED: '刚才没能确认云端有这台电脑的数据。请再点一次「退出并清除」，看看会丢失什么。',
  CLEAR_SUPERSEDED: '之后又同步过账号，剩下的项目可能已属于那个账号，不会再删除。',
  CLEAR_RUNNING: '清除正在进行。等它结束后，再选择是否保留剩下的。',
  SESSION_EXPIRED: '登录已过期，请重新登录。',
  REFRESH_REJECTED: '登录已过期，请重新登录。',
  UPGRADE_FAILED: '云端数据升级没有完成，会自动重试。',
  ACCOUNT_CHANGE_REQUIRES_CONSENT: '这台电脑曾同步到另一个账号。请确认是否合并本地数据。',
  OFFLINE: '暂时无法连接。恢复联网后会自动重试。',
  AUTH_TIMEOUT: '登录超时，请重试。',
  CALLBACK_TIMEOUT: '登录超时，请重试。',
  STATE_MISMATCH: '登录验证失败，请重试。',
};
const errorText = (code: string) => errors[code] ?? '操作未完成，请重试。';
const syncErrors: Record<string, string> = {
  TIMEOUT: '网络太慢，正在分成更小的批次重试',
  AUTH_REQUIRED: '登录需要刷新，正在重试',
  SYNC_SERVER_FILE_INVALID: '远程服务器列表文件格式不对，修好后会继续同步',
  INVALID_RESPONSE: '收到无法识别的云端数据，会自动重试',
  INVALID_RECORD: '收到无法识别的云端数据，会自动重试',
  CLIENT_UPGRADE_REQUIRED: '需要更新 PugPort 才能继续同步',
  CLOUD_DATA_RESET: '云端数据已在另一台电脑上删除，正在重新准备',
  ACCOUNT_CHANGE_REQUIRES_CONSENT: '这台电脑曾同步到另一个账号，等待确认合并',
  KEY_REQUIRED: '这台电脑的本地密钥不可用',
};
/** Why sync stopped, by the cloud's or the engine's error code. */
function syncErrorText(code: string) {
  if (syncErrors[code]) return syncErrors[code];
  if (/^HTTP_5\d\d$/.test(code)) return '云端服务暂时不可用，会自动重试';
  return withNames('同步出错（{0}）', [code]);
}
const heldReasons: Record<string, string> = {
  RECORD_TOO_LARGE: '超过 512 KiB，云端放不下。改短后会自动重试。',
  SECRET_IN_BODY: '含有不能放进云端的密钥字段。',
  INVALID_SECRET: '含有不能放进云端的密钥字段。',
  SECRET_LIMIT: '云端保存的密钥已达上限（500 个）。',
};
const heldKinds: Record<string, string> = {
  message: '一条消息',
  'human-message': '一条消息',
  conversation: '一个对话',
  project: '一个项目',
  memory: '一份项目记忆',
  'conversation-folder': '一个文件夹',
  'api-provider': '一张 API 卡片',
  'server-node': '一台服务器节点',
  'remote-server': '一个远程服务器',
  settings: '偏好设置',
};
function heldTitle({ kind, title }: { kind: string; title?: string }) {
  if (!title) return heldKinds[kind] ?? kind;
  if (kind === 'message' || kind === 'human-message') return withNames('对话「{0}」里的一条消息', [title]);
  if (kind === 'conversation') return withNames('对话「{0}」', [title]);
  if (kind === 'memory') return withNames('项目「{0}」的记忆', [title]);
  if (kind === 'project') return withNames('项目「{0}」', [title]);
  return withNames('文件夹「{0}」', [title]);
}
/** Exactly what "also clear this computer's account data" removes; the confirmation lists it before anything goes. */
const clearedItems = [
  '这个账号的对话和它们的附件（隐身对话不同步，会保留）',
  '带 Key 的 API 卡片和它们的 Key',
  '已登记的服务器节点：devices.json 里的令牌和访问凭据，以及 server-access 文件夹里的密钥文件（「Slack 由哪台运行」「GitHub 维护由哪台运行」选的是它们时也会清空）',
  '这个账号第一次同步前留下的本机备份',
];
const clearSteps: Record<string, string> = {
  keys: 'API 卡片或服务器凭据',
  sync: '同步记录',
  backups: '同步前的备份',
  chats: '对话',
};
function ClearedNotice({ cleared }: { cleared: AccountCleared }) {
  if (cleared.failed.includes('changes'))
    return (
      <div className="account-cleared" role="status">
        <p className="inline-error">
          清除没有开始：退出时又有改动没上传，为了不丢掉它们，什么都没有删除。重新登录同步后，可以再退出并清除。
        </p>
      </div>
    );
  if (cleared.failed.includes('sync'))
    return (
      <div className="account-cleared" role="status">
        <p className="inline-error">清除没有开始：没能让这台电脑忘掉这个账号的同步记录，所以什么都没有删除。</p>
      </div>
    );
  return (
    <div className="account-cleared" role="status" data-names>
      <p>
        {withNames('已从这台电脑清除这个账号的 {0} 个对话、{1} 张 API 卡片、{2} 台服务器节点和 {3} 个同步前的备份。', [
          String(cleared.chats),
          String(cleared.apiCards),
          String(cleared.nodes),
          String(cleared.backups),
        ])}
      </p>
      {cleared.chatsLeft > 0 && (
        <p>
          {withNames('还有 {0} 个对话没有删除：它们在已移除的项目里、带自己的工作副本，或当时正在运行。', [
            String(cleared.chatsLeft),
          ])}
        </p>
      )}
      {cleared.failed.length > 0 && (
        <p className="inline-error">
          {withNames('这些没能清除：{0}。下次启动时会自动再试，账号设置里会一直显示进度。', [
            cleared.failed.map((step) => translateInterfaceText(clearSteps[step] ?? step)).join('、'),
          ])}
        </p>
      )}
    </div>
  );
}
/** For the confirmation when the cloud could not be confirmed online to hold what is on this computer. */
const cloudKindText: Record<AccountCloudKind, string> = {
  chats: '{0} 个对话',
  messages: '{0} 条消息',
  folders: '{0} 个文件夹',
  projects: '{0} 个项目',
  memories: '{0} 份项目记忆',
  apiCards: '{0} 张 API 卡片',
  nodes: '{0} 台服务器节点',
};
const cloudReasons: Record<'offline' | 'error' | 'reset' | 'behind', string> = {
  offline:
    '现在连不上云端，没法确认云端有这台电脑上的对话、API 卡片和服务器节点。清除后，云端没有的部分找不回。可以先联网，再退出并清除。',
  error: '云端的回答没法核对，没法确认云端有这台电脑上的数据。清除后，云端没有的部分找不回。',
  reset:
    '云端数据在另一台电脑上删除过，或已经重新开始：这台电脑上的数据不在现在的云端里。清除后找不回。想保留的话，先取消，再重新打开 PugPort：它会询问是否把这台电脑的数据合并到现在的云端。合并上传后，再退出并清除。',
  behind: '云端比这台电脑少了下面这些。清除后，它们找不回：',
};
/**
 * A clearing that did not finish: it is tried again at each start until it does (up to a limit), and this stays on
 * show meanwhile. The owner can try again now, or keep what is left on this computer.
 */
function ClearPendingNotice({
  pending,
  setup,
  busy,
  onRetry,
  onKeep,
}: {
  pending: AccountClearPending;
  setup: AccountView['setup'];
  busy: boolean;
  onRetry: () => void;
  onKeep: () => void;
}) {
  const left = [
    pending.left.chats ? withNames('{0} 个对话', [String(pending.left.chats)]) : '',
    pending.left.apiCards ? withNames('{0} 张 API 卡片', [String(pending.left.apiCards)]) : '',
    pending.left.nodes ? withNames('{0} 台服务器节点', [String(pending.left.nodes)]) : '',
    pending.left.backups ? withNames('{0} 个同步前的备份', [String(pending.left.backups)]) : '',
  ].filter(Boolean);
  return (
    <section className="account-setup" role="status" aria-label="清除没有完成" data-account-clear-pending data-names>
      <h3>清除没有完成</h3>
      <p>
        {pending.stopped === 'signed-in'
          ? '之后又同步过账号，剩下的项目可能已经属于那个账号，所以不会再删除。需要的话请手动处理。'
          : pending.stopped === 'retries'
            ? withNames('已经试了 {0} 次，暂时停止自动重试。', [String(pending.attempts)])
            : withNames('试了 {0} 次还没完成，下次启动时会自动再试。', [String(pending.attempts)])}
      </p>
      {left.length > 0 && <p>{withNames('还在这台电脑上：{0}。', [left.join('、')])}</p>}
      {pending.failed.length > 0 && (
        <p className="quiet-text">
          {withNames('上次没能清除：{0}。', [
            pending.failed.map((step) => translateInterfaceText(clearSteps[step] ?? step)).join('、'),
          ])}
        </p>
      )}
      {setup === 'clearing' && <p className="quiet-text">同步要等清除完成，或你选择保留剩下的项目之后才开始。</p>}
      <div className="account-setup-actions">
        {pending.stopped !== 'signed-in' && (
          <button className="button secondary" data-account-clear-retry disabled={busy} onClick={onRetry}>
            再试一次
          </button>
        )}
        <button className="button secondary" data-account-clear-keep disabled={busy} onClick={onKeep}>
          保留剩下的
        </button>
      </div>
    </section>
  );
}
const expiredErrors = ['SESSION_EXPIRED', 'REFRESH_REJECTED'];
/** Signed out because the sign-in expired, not by choice: sync has stopped until the owner signs in again. */
export const accountSignInExpired = (view?: AccountView) =>
  !!view?.configured && view.auth.phase === 'signed-out' && expiredErrors.includes(view.auth.error ?? '');
function leavingItems(items?: AccountItems) {
  return [
    items?.apiCards ? `${items.apiCards} 张 API 卡片和它们的密钥` : '',
    items?.servers ? `${items.servers} 个远程服务器` : '',
    items?.nodes ? `${items.nodes} 台已登记的服务器节点和它们的访问凭据` : '',
  ].filter(Boolean);
}
const dateText = (value?: string) => (value ? new Date(value).toLocaleString(currentLocale()) : '尚未同步');
type SyncTone = 'ok' | 'busy' | 'wait' | 'error';
/** One plain status for the whole account: setup steps first, then the engine. */
function syncState(view: AccountView, merging: boolean): { tone: SyncTone; text: string } {
  if (view.setup === 'merge')
    return merging ? { tone: 'busy', text: '正在合并并上传…' } : { tone: 'wait', text: '等待确认合并' };
  if (view.setup === 'waiting-upgrade') return { tone: 'wait', text: '等待另一台电脑' };
  if (view.setup === 'upgrading') return { tone: 'busy', text: '正在升级云端数据…' };
  if (view.setup === 'clearing') return { tone: 'wait', text: '等清除完成后再同步' };
  if (view.setup !== 'ready') return { tone: 'busy', text: '正在准备…' };
  if (view.sync === 'idle') return { tone: 'ok', text: '已同步' };
  if (view.sync === 'off') return { tone: 'wait', text: '等待设置' };
  if (view.sync === 'syncing') return { tone: 'busy', text: view.lastSyncedAt ? '正在同步…' : '正在进行第一次同步…' };
  if (view.sync === 'offline') return { tone: 'error', text: '离线，联网后自动继续' };
  return { tone: 'error', text: syncErrorText(view.sync.slice(7)) };
}
const syncIcons = { ok: CheckCircle2, busy: RefreshCw, wait: Clock, error: AlertCircle };
function SyncStateText({ view, merging }: { view: AccountView; merging: boolean }) {
  const { tone, text } = syncState(view, merging);
  const Icon = view.sync === 'offline' && view.setup === 'ready' ? CloudOff : syncIcons[tone];
  return (
    <span className={`account-sync-state ${tone}`}>
      <Icon size={13} className={tone === 'busy' ? 'spinning' : undefined} aria-hidden />
      {text}
    </span>
  );
}

export function useAccount(api: Api, enabled: boolean, broadcastView?: AccountView) {
  const view = enabled ? broadcastView : undefined;
  const [busy, setBusy] = useState(false);
  const [dismissed, setDismissed] = useState(() => {
    try {
      return localStorage.getItem(dismissedKey) === '1';
    } catch {
      return false;
    }
  });
  const pending = useRef(false);
  const skip = useCallback(() => {
    setDismissed(true);
    try {
      localStorage.setItem(dismissedKey, '1');
    } catch {
      /* Memory-only preference. */
    }
  }, []);
  useEffect(() => {
    if (view?.auth.phase === 'signed-in') skip();
  }, [view?.auth.phase, skip]);
  const action: AccountAction = useCallback(
    async <T,>(name: string, body: unknown = {}) => {
      if (pending.current) throw Error('BUSY');
      pending.current = true;
      setBusy(true);
      try {
        return await api<T>('/api/account/' + name, { ...(body as object), sessionId: view?.sessionId });
      } finally {
        pending.current = false;
        setBusy(false);
      }
    },
    [api, view?.sessionId],
  );
  return { view, busy, dismissed, skip, action };
}

/** The merge step the main window points at; nothing syncs until the owner confirms it. */
export const accountMergeTarget = 'account-merge';
export function accountMergeWaiting(view?: AccountView) {
  return !!view?.configured && view.auth.phase === 'signed-in' && view.setup === 'merge' && !!view.merge;
}
export function AccountSyncPill({ view, onOpen }: { view?: AccountView; onOpen: () => void }) {
  if (accountSignInExpired(view))
    return (
      <button className="account-sync-pill error" onClick={onOpen} title="打开账号设置">
        <AlertCircle size={13} />
        <span>同步已停：请重新登录</span>
      </button>
    );
  const waiting = accountMergeWaiting(view);
  const partial = view?.sync === 'idle' && (!!view.held?.length || !!view.cloudFull);
  if (
    !view?.configured ||
    view.auth.phase !== 'signed-in' ||
    (!waiting && !partial && ['off', 'idle'].includes(view.sync))
  )
    return null;
  const syncing = !waiting && view.sync === 'syncing';
  const offline = !waiting && view.sync === 'offline';
  const failed = !waiting && !partial && view.sync.startsWith('error: ');
  const Icon = waiting || partial ? Clock : syncing ? RefreshCw : offline ? CloudOff : AlertCircle;
  return (
    <button
      className={`account-sync-pill ${waiting || partial ? 'wait' : syncing ? 'syncing' : offline ? 'offline' : 'error'}`}
      onClick={onOpen}
      title={failed ? syncErrorText(view.sync.slice(7)) : '打开账号设置'}
    >
      <Icon size={13} className={syncing ? 'spinning' : undefined} />
      <span>
        {waiting
          ? '待合并'
          : partial
            ? '部分内容未同步'
            : syncing
              ? '正在同步'
              : offline
                ? '离线'
                : view.sync === 'error: TIMEOUT'
                  ? '网络太慢'
                  : '同步出错'}
      </span>
    </button>
  );
}

export function AccountWelcome({
  view,
  dismissed,
  onSkip,
  onOpen,
}: {
  view?: AccountView;
  dismissed: boolean;
  onSkip: () => void;
  onOpen: () => void;
}) {
  if (!view?.configured || dismissed || view.auth.phase === 'signed-in') return null;
  return (
    <section className="account-welcome" aria-label="跨设备同步">
      <Cloud size={20} />
      <div>
        <strong>登录以跨设备同步</strong>
        <p>可选。本地对话始终保留。</p>
      </div>
      <div className="account-actions">
        <button className="button secondary tiny" onClick={onOpen}>
          登录
        </button>
        <button className="button quiet tiny" data-account-skip onClick={onSkip}>
          跳过
        </button>
      </div>
    </section>
  );
}
export const AccountWelcomeContext = createContext<Parameters<typeof AccountWelcome>[0] | undefined>(undefined);
export function AccountWelcomeCard() {
  const props = useContext(AccountWelcomeContext);
  return props ? <AccountWelcome {...props} /> : null;
}

export function AccountSettings({
  view,
  action,
  busy,
  state,
  api,
  reload,
  notify,
  onOpenAccounts,
}: {
  view?: AccountView;
  action: AccountAction;
  busy: boolean;
  state: AppState;
  api: Api;
  reload: () => Promise<void>;
  notify: (notice: Notice) => void;
  onOpenAccounts: () => void;
}) {
  const [error, setError] = useState('');
  const [merging, setMerging] = useState(false);
  const [keepItems, setKeepItems] = useState(false);
  const [clearLocal, setClearLocal] = useState(false);
  const mounted = useRef(true);
  const generation = useRef(0);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      ++generation.current;
    };
  }, []);
  useEffect(() => {
    ++generation.current;
    setError('');
    setClearLocal(false);
  }, [view?.auth.phase, view?.auth.email, view?.sessionId, view?.setup]);
  if (!view?.configured) return null;
  const perform = async (name: string, body?: unknown) => {
    setError('');
    try {
      await action(name, body);
    } catch (failure) {
      if (mounted.current) setError(errorText(failure instanceof Error ? failure.message : ''));
    }
  };
  const button = (name: string, label: string, body?: unknown, disabled = false) => (
    <button
      type="button"
      className="button secondary"
      data-account-action={name}
      disabled={busy || disabled}
      onClick={() => void perform(name, body)}
    >
      {label}
    </button>
  );
  const deleteCloud = async () => {
    const current = generation.current;
    if (
      (await confirmDialog({
        title: '删除云端数据？',
        summary: '所有设备的云端副本将被删除。本地数据保留。',
        action: '删除云端数据',
        tone: 'danger',
      })) &&
      mounted.current &&
      current === generation.current
    )
      await perform('delete-cloud', { confirmed: true });
  };
  const signOut = async () => {
    if (!clearLocal) return perform('sign-out');
    const current = generation.current;
    setError('');
    let preview: AccountClearPreview;
    try {
      preview = await action<AccountClearPreview>('clear-preview');
    } catch (failure) {
      if (mounted.current) setError(errorText(failure instanceof Error ? failure.message : ''));
      return;
    }
    const live = () => mounted.current && current === generation.current;
    if (!live()) return;
    const gone = [
      preview.files ? withNames('其中 {0} 个附件和生成的图片会彻底删除', [String(preview.files)]) : '',
      preview.imported ? withNames('其中 {0} 条导入的历史会彻底删除', [String(preview.imported)]) : '',
    ].filter(Boolean);
    if (
      !(await confirmDialog({
        title: '退出登录并清除本机账号数据？',
        summary:
          '下面这些会从这台电脑删除，不能撤销。云端已有的对话、API 卡片和服务器节点，用这个账号再登录会重新下载；附件和生成的图片的文件、导入的历史不同步，删除后找不回。',
        points: [...clearedItems, ...gone],
        action: '退出并清除',
        tone: 'danger',
      })) ||
      !live()
    )
      return;
    if (
      preview.unuploaded > 0 &&
      (!(await confirmDialog({
        title: withNames('还有 {0} 条改动没有上传', [String(preview.unuploaded)]),
        summary:
          '这些对话、API 卡片或服务器节点的改动还没到云端：离线时做的、太大被拒的，或云端已满时排队的。清除后找不回。可以先等同步完成再退出。',
        action: withNames('仍然清除，{0} 条未上传的会丢失', [String(preview.unuploaded)]),
        tone: 'danger',
      })) ||
        !live())
    )
      return;
    const cloud = preview.cloud;
    if (
      !cloud.confirmed &&
      (!(await confirmDialog({
        title: '没能确认云端有这台电脑的数据',
        summary: cloudReasons[cloud.reason],
        points:
          cloud.reason === 'behind'
            ? (Object.entries(cloud.missing ?? {}) as [AccountCloudKind, number][])
                .filter(([, count]) => count > 0)
                .map(([kind, count]) => withNames(cloudKindText[kind], [String(count)]))
            : [],
        action: '仍然清除',
        tone: 'danger',
      })) ||
        !live())
    )
      return;
    await perform('sign-out', {
      clearLocalData: true,
      confirmed: true,
      ...(preview.unuploaded ? { acceptUnuploaded: preview.unuploaded } : {}),
      ...(!cloud.confirmed ? { acceptUnconfirmed: true } : {}),
    });
  };
  const retryClearing = async () => {
    const current = generation.current;
    if (
      (await confirmDialog({
        title: '再试一次清除？',
        summary: '只删除这次清除开始时记下的项目；之后在这台电脑上新建的对话、新加的 Key 不会动。',
        action: '再试一次',
        tone: 'danger',
      })) &&
      mounted.current &&
      current === generation.current
    )
      await perform('clear-retry', { confirmed: true });
  };
  const keepLeft = async () => {
    const current = generation.current;
    if (
      (await confirmDialog({
        title: '保留剩下的项目？',
        summary:
          '剩下的对话、API 卡片和服务器节点会留在这台电脑上，当作这台电脑自己的数据；之后登录账号时，会询问是否合并到账号。',
        action: '保留',
      })) &&
      mounted.current &&
      current === generation.current
    )
      await perform('clear-dismiss', { confirmed: true });
  };
  const leaving = view.merge?.accountChange ? leavingItems(view.merge.leaving) : [];
  const merge = async () => {
    if (!view.merge) return;
    const changed = view.merge.accountChange;
    const keep = changed && keepItems && leaving.length > 0;
    const current = generation.current;
    if (
      changed &&
      !(await confirmDialog({
        title: '合并到另一个账号？',
        summary: !leaving.length
          ? '这台电脑曾同步到另一个账号。只有确认后，本地数据才会合并到当前账号。'
          : keep
            ? '对话、文件夹、项目和记忆会合并到当前账号。下面这些会保留，并上传到当前账号：'
            : '对话、文件夹、项目和记忆会合并到当前账号。下面这些属于上一个账号，会从这台电脑移除：',
        points: leaving,
        action: '确认合并',
        tone: 'danger',
      }))
    )
      return;
    if (!mounted.current || current !== generation.current) return;
    setMerging(true);
    try {
      await perform('merge', { confirmed: true, allowAccountChange: changed, keepAccountItems: keep });
    } finally {
      if (mounted.current) setMerging(false);
    }
  };
  return (
    <div className="account-settings">
      {(error || view.error || view.auth.error) && (
        <p className="inline-error" role="alert">
          {error || errorText(view.error || view.auth.error || '')}
        </p>
      )}
      {view.auth.memoryOnly && <p className="quiet-text">系统密钥库不可用。关闭应用后需要重新登录。</p>}
      <SettingsGroup>
        {view.auth.phase === 'signed-out' && view.cleared && <ClearedNotice cleared={view.cleared} />}
        {view.clearPending && (
          <ClearPendingNotice
            pending={view.clearPending}
            setup={view.setup}
            busy={busy}
            onRetry={() => void retryClearing()}
            onKeep={() => void keepLeft()}
          />
        )}
        {view.auth.phase === 'signed-out' ? (
          <SettingsRow
            title="PugPort 账号"
            description="登录后，对话和偏好设置会自动同步。"
            control={button('sign-in', '使用 Google 继续')}
          />
        ) : view.auth.phase === 'signing-in' ? (
          <SettingsRow title="等待浏览器完成登录…" control={button('cancel', '取消')} />
        ) : (
          <>
            <SettingsRow
              title={<span translate="no">{view.auth.email}</span>}
              description="对话和偏好设置自动同步。"
              control={
                <button
                  type="button"
                  className="button secondary"
                  data-account-action="sign-out"
                  disabled={busy}
                  onClick={() => void signOut()}
                >
                  {clearLocal ? '退出并清除' : '退出登录'}
                </button>
              }
            />
            {view.setup === 'ready' && (
              <SettingsRow
                title="同时清除本机账号数据"
                description="隐私选项，默认关闭。退出登录时，从这台电脑删除这个账号的对话、带 Key 的 API 卡片、服务器节点的令牌和访问凭据，以及同步前的本机备份；「Slack 由哪台运行」「GitHub 维护由哪台运行」选的是被删除的节点时也会清空。项目、文件夹、项目记忆、个人指令、remote-servers.json 里的服务器名和没有 Key 的卡片会保留。适合交还或共用的电脑。退出登录不会撤销服务器上的隧道密钥：要让这台电脑再也连不上某台服务器，请在那台服务器上删除它的密钥。"
                control={
                  <span className="switch">
                    <input
                      type="checkbox"
                      aria-label="同时清除本机账号数据"
                      data-account-clear-local
                      checked={clearLocal}
                      disabled={busy}
                      onChange={(event) => setClearLocal(event.target.checked)}
                    />
                    <span />
                  </span>
                }
              />
            )}
            <SettingsRow title="同步状态" status={<SyncStateText view={view} merging={merging} />} />
            <SettingsRow
              title="上次同步"
              status={<span translate={view.lastSyncedAt ? 'no' : undefined}>{dateText(view.lastSyncedAt)}</span>}
            />
            <SettingsRow title="这台设备" status={<span translate="no">{view.deviceName}</span>} />
          </>
        )}
      </SettingsGroup>
      {view.auth.phase === 'signed-in' && (!!view.held?.length || !!view.cloudFull) && (
        <SettingsGroup title="没有同步的内容" description="其余内容照常同步。下面这些改动之后会自动重试。">
          {!!view.cloudFull && (
            <SettingsRow
              title="云端空间已满"
              description={`${view.cloudFull} 项改动等待上传。删除一些对话可以腾出空间，删除会先上传。`}
            />
          )}
          {view.held?.map((record, index) => (
            <SettingsRow
              key={index}
              title={<span translate={record.title ? 'no' : undefined}>{heldTitle(record)}</span>}
              description={heldReasons[record.code] ?? syncErrorText(record.code)}
            />
          ))}
        </SettingsGroup>
      )}
      {view.auth.phase === 'signed-in' && (
        <>
          {view.setup === 'loading' && (
            <p role="status" className="quiet-text">
              正在读取云端数据…
            </p>
          )}
          {view.setup === 'upgrading' && (
            <p role="status" className="quiet-text">
              正在升级云端数据…
            </p>
          )}
          {view.setup === 'waiting-upgrade' && (
            <section className="account-setup" aria-label="等待另一台电脑">
              <h3>等待另一台电脑</h3>
              <p>云端副本还是旧格式。在上次同步过的电脑上打开 PugPort，它会自动升级，这台电脑随后自动开始同步。</p>
              <details>
                <summary>那台电脑用不了了？</summary>
                <p>删除云端数据并从这台电脑重新开始。本地数据保留。</p>
                <button className="button danger secondary" disabled={busy} onClick={() => void deleteCloud()}>
                  删除云端数据
                </button>
              </details>
            </section>
          )}
          {view.setup === 'merge' && view.merge && (
            <section
              className="account-setup"
              aria-label="首次同步"
              data-settings-item={accountMergeTarget}
              tabIndex={-1}
            >
              <h3>合并你的数据</h3>
              <p>合并前会先备份本地数据。两边的数据都会保留。</p>
              <table className="account-merge">
                <thead>
                  <tr>
                    <th scope="col">内容</th>
                    <th scope="col">这台设备</th>
                    <th scope="col">云端</th>
                  </tr>
                </thead>
                <tbody>
                  {(
                    [
                      ['chats', '对话'],
                      ['folders', '文件夹'],
                      ['projects', '项目'],
                      ['memories', '记忆'],
                    ] as const
                  ).map(([key, label]) => (
                    <tr key={key}>
                      <th scope="row">{label}</th>
                      <td>{view.merge!.local[key]}</td>
                      <td>{view.merge!.cloud[key]}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {view.merge.accountChange && (
                <p className="inline-warning">这台电脑曾同步到另一个账号。请确认是否合并本地数据。</p>
              )}
              {!!leaving.length && (
                <div className="account-leaving">
                  <p>下面这些属于上一个账号。合并后会从这台电脑移除，不会带进当前账号：</p>
                  <ul>
                    {leaving.map((item) => (
                      <li key={item}>{item}</li>
                    ))}
                  </ul>
                  <label>
                    <input
                      type="checkbox"
                      data-account-keep-items
                      checked={keepItems}
                      disabled={busy || merging}
                      onChange={(event) => setKeepItems(event.target.checked)}
                    />
                    保留它们，并同步到当前账号
                  </label>
                </div>
              )}
              <button className="button primary" data-account-merge disabled={busy} onClick={() => void merge()}>
                {merging ? (
                  <>
                    <RefreshCw size={14} className="spinning" aria-hidden />
                    正在合并…
                  </>
                ) : (
                  '确认合并并同步'
                )}
              </button>
              {merging && <p className="quiet-text">正在备份本地数据并上传，数据多时需要几分钟。可以离开这个页面。</p>}
            </section>
          )}
          {!!view.devices.length && (
            <SettingsGroup title="你的设备">
              {view.devices.map((device) => (
                <SettingsRow
                  key={device.id}
                  title={<span translate="no">{device.name}</span>}
                  description={
                    <span translate="no">
                      {({ win32: 'Windows', darwin: 'macOS', linux: 'Linux' } as Record<string, string>)[
                        device.platform
                      ] ?? device.platform}
                    </span>
                  }
                  status={
                    <span translate={device.last_seen_at ? 'no' : undefined}>
                      {device.last_seen_at ? dateText(device.last_seen_at) : '尚未观测'}
                    </span>
                  }
                />
              ))}
            </SettingsGroup>
          )}
          {view.missingProviders.some((provider) => Object.hasOwn(supportedProviders, provider)) && (
            <SettingsGroup title="完成这台设备的设置" description="CLI 登录信息不会同步。">
              {view.missingProviders
                .filter((provider) => Object.hasOwn(supportedProviders, provider))
                .map((provider) => {
                  const target = state.targets.find(
                    (t) => t.provider === provider && t.environment === 'native' && !t.gateway,
                  );
                  return (
                    <SettingsRow
                      key={provider}
                      title={<span translate="no">{withNames('登录 {0}', [supportedProviders[provider]])}</span>}
                      control={
                        target ? (
                          <CliConnectionAction
                            {...{ state, api, reload, notify, target }}
                            snapshot={state.runtimes.find((r) => r.id === target.id)}
                          />
                        ) : (
                          <button className="button secondary tiny" onClick={onOpenAccounts}>
                            登录
                          </button>
                        )
                      }
                    />
                  );
                })}
            </SettingsGroup>
          )}
          <SettingsGroup>
            <SettingsRow
              title="删除云端数据"
              description="仅删除云端副本。本地数据保留。"
              control={
                <button className="button quiet danger" disabled={busy} onClick={() => void deleteCloud()}>
                  删除云端数据
                </button>
              }
            />
          </SettingsGroup>
        </>
      )}
    </div>
  );
}
