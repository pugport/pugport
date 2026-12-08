import { useEffect, useState, useSyncExternalStore } from 'react';
import { CircleArrowUp, LoaderCircle, X } from 'lucide-react';
import type { AppState } from '../shared/types';
import {
  isNewerVersion,
  releaseNotesUrl,
  type AppUpdateCheckResult,
  type MacUpdateError,
  type MacUpdateStatus,
} from '../shared/app-update';
import { desktopBridge } from './desktop';
import { SettingsRow } from './SettingsRow';
import type { Api, Notice } from './Workspace';

type Update = NonNullable<AppState['appUpdate']>;
const storageKey = 'pugport-dismissed-app-update';
const errorText: Record<MacUpdateError, string> = {
  network: '升级失败：无法连接更新服务器。',
  manifest: '升级失败：更新信息校验未通过。',
  download: '升级失败：下载没有完成。',
  checksum: '升级失败：更新包校验未通过。',
  package: '升级失败：更新包内容不正确。',
  install: '升级失败：无法替换当前应用，请手动下载。',
  space: '升级失败：磁盘空间不足，请清理后重试。',
  'not-newer': '当前已是最新版本。',
};

/** The latest check the user started, shared by the menu, the settings row, the notice and the sidebar button. */
type ManualCheck = { checking: boolean; requested: boolean; result?: AppUpdateCheckResult; reveal?: string };
let manual: ManualCheck = { checking: false, requested: false };
let running: Promise<AppUpdateCheckResult> | undefined;
const listeners = new Set<() => void>();
function setManual(next: Partial<ManualCheck>) {
  manual = { ...manual, ...next };
  for (const listener of listeners) listener();
}
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
const snapshot = () => manual;
const useManualCheck = () => useSyncExternalStore(subscribe, snapshot, snapshot);

/**
 * Checks now: the Windows native updater where it runs, the backend everywhere else. `reveal` brings a closed notice
 * back for the version found, as the menu item does.
 */
export function checkForUpdates(api: Api, options: { reveal?: boolean } = {}): Promise<AppUpdateCheckResult> {
  running ??= (async () => {
    setManual({ checking: true, requested: true, result: undefined });
    let result: AppUpdateCheckResult;
    try {
      result =
        (await desktopBridge()
          ?.checkForUpdates?.()
          .catch(() => undefined)) ?? (await api<AppUpdateCheckResult>('/api/app-update/check', {}, 'POST'));
    } catch {
      result = { status: 'error' };
    }
    setManual({ checking: false, result });
    return result;
  })().finally(() => {
    running = undefined;
  });
  return running.then((result) => {
    if (options.reveal && result.status === 'available') setManual({ reveal: result.version });
    return result;
  });
}

export function useUpdateCheckRequests(api: Api, notify: (notice: Notice) => void) {
  useEffect(
    () =>
      desktopBridge()?.onCheckForUpdates?.(() => {
        void checkForUpdates(api, { reveal: true }).then((result) => {
          if (result.status === 'latest') notify({ tone: 'success', message: '当前已是最新版本。' });
          else if (result.status === 'error') notify({ tone: 'error', message: '检查更新失败，请稍后重试。' });
        });
      }),
    [api, notify],
  );
}

/**
 * The Mac updater's status from the desktop app. `none` means no updater answers here (a browser tab, or a desktop
 * without one), so only the download link is offered; undefined means the first answer is still on its way.
 */
function useMacUpdate(enabled: boolean) {
  const bridge = enabled ? desktopBridge()?.appUpdate : undefined;
  const [status, setStatus] = useState<MacUpdateStatus | 'none'>();
  useEffect(() => {
    if (!bridge) return;
    let live = true;
    const stop = bridge.onStatus((next) => live && setStatus(next));
    bridge.status().then(
      (next) => live && setStatus(next),
      () => live && setStatus('none'),
    );
    return () => {
      live = false;
      stop();
    };
  }, [bridge]);
  if (!enabled) return undefined;
  return bridge && status !== 'none' ? (status ? { bridge, status } : undefined) : ('none' as const);
}
type MacUpdate = ReturnType<typeof useMacUpdate>;

/**
 * The Mac updater's status for the update shown. An install that failed for an older version (the updater remembers
 * it across launches) does not block a newer release, which is offered as usual.
 */
function macStatus(mac: MacUpdate, version: string): MacUpdateStatus | undefined {
  if (typeof mac !== 'object') return;
  const { status } = mac;
  return status.phase === 'error' &&
    status.error === 'install' &&
    !!status.version &&
    isNewerVersion(version, status.version)
    ? { installable: status.installable, phase: 'idle' }
    : status;
}

/**
 * The update to show. The backend already leaves out an automatic result while automatic checks are off; the Windows
 * native updater's result then shows only after a check the user started.
 */
function useAppUpdate(source: AppState['appUpdate'], enabled: boolean) {
  const [native, setNative] = useState<AppState['appUpdate']>();
  useEffect(() => desktopBridge()?.onAppUpdate?.(setNative), []);
  const check = useManualCheck();
  const update = native && (enabled || check.requested) ? native : source;
  const mac = useMacUpdate(!!update?.mac);
  return { update, mac, native: !!native && update === native, check };
}

type Step = {
  text: string;
  kind: 'install' | 'restart' | 'retry' | 'link' | 'busy' | 'none';
  label?: string;
  run?: () => void;
  href?: string;
};
function updateStep(update: Update, mac: MacUpdate, native: boolean): Step | undefined {
  if (!update.mac) {
    if (update.status === 'ready')
      return {
        text: `PugPort ${update.version} 已准备好`,
        kind: 'restart',
        label: '重启更新',
        run: () =>
          void desktopBridge()
            ?.restartToUpdate?.()
            .catch(() => {}),
      };
    if (update.status === 'waiting')
      return { text: `任务结束后更新到 PugPort ${update.version}`, kind: 'busy', label: '任务结束后更新' };
    // The native updater downloads on its own; elsewhere the release page is the way to update.
    return native
      ? { text: `PugPort ${update.version} 已可用，正在下载…`, kind: 'busy', label: '正在下载…' }
      : { text: `PugPort ${update.version} 已可用`, kind: 'link', label: '下载新版本', href: update.url };
  }
  if (!mac) return;
  const status = macStatus(mac, update.version);
  if (mac === 'none' || !status || !status.installable || (status.phase === 'error' && status.error === 'install'))
    return {
      text: status?.phase === 'error' ? errorText.install : `PugPort ${update.version} 已可用`,
      kind: 'link',
      label: '下载新版本',
      href: update.url,
    };
  const version = status.version ?? update.version;
  const download = () => void mac.bridge.download().catch(() => {});
  const percent = status.total ? Math.min(100, Math.floor(((status.received ?? 0) * 100) / status.total)) : 0;
  switch (status.phase) {
    case 'idle':
      return { text: `PugPort ${version} 已可用`, kind: 'install', label: '升级', run: download };
    case 'downloading':
      return { text: `正在下载 PugPort ${version}… ${percent}%`, kind: 'busy', label: `正在下载 ${percent}%` };
    case 'verifying':
      return { text: '正在校验更新…', kind: 'busy', label: '正在校验…' };
    case 'ready':
      return {
        text: `PugPort ${version} 已准备好`,
        kind: 'restart',
        label: '重启并升级',
        run: () => void mac.bridge.install().catch(() => {}),
      };
    case 'installing':
      return { text: '正在重启并升级…', kind: 'busy', label: '正在重启…' };
    default:
      return status.error === 'not-newer'
        ? { text: errorText['not-newer'], kind: 'none' }
        : { text: errorText[status.error ?? 'download'], kind: 'retry', label: '重试', run: download };
  }
}

const notesLink = (version: string) => (
  <a className="app-update-notes" href={releaseNotesUrl(version)} target="_blank" rel="noreferrer">
    更新说明
  </a>
);

/**
 * One notice, a path per platform: the Windows native updater pushes its downloaded update (`status`), a signed Mac
 * feed entry (`mac`) drives one-click install, and anything else is the plain release link.
 */
export function AppUpdateNotice({
  update: sourceUpdate,
  enabled = true,
}: {
  update?: AppState['appUpdate'];
  enabled?: boolean;
}) {
  const { update, mac, check } = useAppUpdate(sourceUpdate, enabled);
  const [dismissed, setDismissed] = useState(() => {
    try {
      return localStorage.getItem(storageKey);
    } catch {
      return null;
    }
  });
  const status = update && macStatus(mac, update.version);
  // A failure shows until its own close button is pressed, even for a version closed earlier.
  const [closedError, setClosedError] = useState(false);
  useEffect(() => {
    if (status?.phase !== 'error') setClosedError(false);
  }, [status?.phase]);
  // While the Mac updater works the notice stays, even for a version whose notice was closed earlier.
  const busy = !!status && status.phase !== 'idle' && !(status.phase === 'error' && closedError);
  if (!update || (dismissed === update.version && check.reveal !== update.version && !busy)) return null;
  const dismiss = (
    <button
      type="button"
      className="icon-button"
      aria-label="关闭更新提醒"
      onClick={() => {
        setDismissed(update.version);
        if (status?.phase === 'error') setClosedError(true);
        if (manual.reveal) setManual({ reveal: undefined });
        try {
          localStorage.setItem(storageKey, update.version);
        } catch {
          /* Dismiss for this window. */
        }
      }}
    >
      <X size={13} />
    </button>
  );
  if (!update.mac)
    return (
      <div className="ui-update-notice app-update-notice" role="status">
        <span>
          {update.status === 'waiting'
            ? `任务结束后更新到 PugPort ${update.version}`
            : update.status === 'ready'
              ? `PugPort ${update.version} 已准备好`
              : `PugPort ${update.version} 已可用`}
        </span>
        {update.status !== 'waiting' && (
          <>
            <span aria-hidden="true"> · </span>
            {update.status === 'ready' ? (
              <button
                type="button"
                className="app-update-action"
                onClick={() =>
                  void desktopBridge()
                    ?.restartToUpdate?.()
                    .catch(() => {})
                }
              >
                重启更新
              </button>
            ) : (
              <a href={update.url} target="_blank" rel="noreferrer">
                更新说明
              </a>
            )}
          </>
        )}
        {dismiss}
      </div>
    );
  // The desktop updater answers within a moment; the plain link is for a Mac that cannot install in place.
  if (!mac) return null;
  if (mac === 'none' || !status || !status.installable || (status.phase === 'error' && status.error === 'install'))
    return (
      <div className="ui-update-notice app-update-notice" role="status">
        <span>{status?.phase === 'error' ? errorText.install : `PugPort ${update.version} 已可用`}</span>
        <span aria-hidden="true"> · </span>
        <a href={update.url} target="_blank" rel="noreferrer">
          下载新版本
        </a>
        <span aria-hidden="true"> · </span>
        {notesLink(update.version)}
        {/* After a failed install the user may try once more; nothing retries on its own. */}
        {typeof mac === 'object' && status?.phase === 'error' && status.installable && (
          <button type="button" className="button tiny" onClick={() => void mac.bridge.download().catch(() => {})}>
            重试
          </button>
        )}
        {dismiss}
      </div>
    );
  const { bridge } = mac;
  const version = status.version ?? update.version;
  const download = () => void bridge.download().catch(() => {});
  const percent = status.total ? Math.min(100, Math.floor(((status.received ?? 0) * 100) / status.total)) : 0;
  return (
    <div className="ui-update-notice app-update-notice mac-update-notice" role="status" aria-live="polite">
      {status.phase === 'idle' ? (
        <>
          <span>{`PugPort ${version} 已可用`}</span>
          {notesLink(version)}
          <button type="button" className="button primary tiny" onClick={download}>
            升级
          </button>
          {dismiss}
        </>
      ) : status.phase === 'downloading' ? (
        <>
          <span>{`正在下载 PugPort ${version}…`}</span>
          <span className="mac-update-percent">{`${percent}%`}</span>
          <span className="mac-update-progress" aria-hidden="true">
            <span style={{ width: `${percent}%` }} />
          </span>
        </>
      ) : status.phase === 'verifying' ? (
        <span>正在校验更新…</span>
      ) : status.phase === 'ready' ? (
        <>
          <span>{`PugPort ${version} 已准备好`}</span>
          {notesLink(version)}
          <button type="button" className="button primary tiny" onClick={() => void bridge.install().catch(() => {})}>
            重启并升级
          </button>
        </>
      ) : status.phase === 'installing' ? (
        <span>正在重启并升级…</span>
      ) : (
        <>
          <span>{errorText[status.error ?? 'download']}</span>
          {status.error !== 'not-newer' && (
            <button type="button" className="button tiny" onClick={download}>
              重试
            </button>
          )}
          {dismiss}
        </>
      )}
    </div>
  );
}

/** The sidebar's update button: it stays while an update waits, even after the notice was closed. */
export function AppUpdatePill({
  update: source,
  enabled = true,
}: {
  update?: AppState['appUpdate'];
  enabled?: boolean;
}) {
  const { update, mac, native } = useAppUpdate(source, enabled);
  const step = update && updateStep(update, mac, native);
  if (!update || !step || step.kind === 'none') return null;
  const title = `PugPort ${update.version} 已可用`;
  const content = (
    <>
      {step.kind === 'busy' ? (
        <LoaderCircle size={13} className="spinning" aria-hidden="true" />
      ) : (
        <CircleArrowUp size={13} aria-hidden="true" />
      )}
      <span>
        {step.kind === 'restart' || step.kind === 'busy' ? step.label : step.kind === 'retry' ? '重试更新' : '更新'}
      </span>
    </>
  );
  return step.href ? (
    <a className="app-update-pill" href={step.href} target="_blank" rel="noreferrer" title={title}>
      {content}
    </a>
  ) : (
    <button
      type="button"
      className={`app-update-pill ${step.kind}`}
      title={title}
      disabled={!step.run}
      onClick={step.run}
    >
      {content}
    </button>
  );
}

export function AppUpdateSettings({
  api,
  update: source,
  enabled,
  version,
  pending,
  hourly = false,
  onEnabled,
}: {
  api: Api;
  update?: AppState['appUpdate'];
  enabled: boolean;
  version: string;
  pending: boolean;
  /** From `state.app.updateHourly`: this computer checks hourly and at every launch. */
  hourly?: boolean;
  onEnabled: (value: boolean) => void;
}) {
  const { update, mac, native, check } = useAppUpdate(source, enabled);
  const step = update && updateStep(update, mac, native);
  const status = step
    ? step.text
    : check.checking
      ? undefined
      : check.result?.status === 'latest'
        ? '当前已是最新版本。'
        : check.result?.status === 'error'
          ? '检查更新失败，请稍后重试。'
          : undefined;
  const action = step?.run ? (
    <button type="button" className="button primary" onClick={step.run}>
      {step.label}
    </button>
  ) : step?.href ? (
    <a className="button secondary" href={step.href} target="_blank" rel="noreferrer">
      {step.label}
    </a>
  ) : (
    <button
      type="button"
      className="button secondary"
      disabled={check.checking || step?.kind === 'busy'}
      onClick={() => void checkForUpdates(api)}
    >
      {check.checking ? '正在检查…' : '检查更新'}
    </button>
  );
  return (
    <SettingsRow
      title="自动检查更新"
      description={
        <>
          {hourly
            ? `当前版本 ${version}。开启后每小时检查一次新版本，每次打开应用时也会检查。`
            : `当前版本 ${version}。开启后每 6 小时检查一次新版本。`}
          {status && (
            <span
              className={`app-update-settings-status${!step && check.result?.status === 'error' ? ' danger' : ''}`}
              role="status"
            >
              <span>{status}</span>
              {update && step && step.kind !== 'none' && notesLink(update.version)}
            </span>
          )}
        </>
      }
      control={
        <>
          {action}
          <label className="switch">
            <input
              type="checkbox"
              aria-label="自动检查更新"
              checked={enabled}
              disabled={pending}
              onChange={(event) => onEnabled(event.target.checked)}
            />
            <span />
          </label>
        </>
      }
    />
  );
}
