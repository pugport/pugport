import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { Loader2, Pencil, Plus, Send, Trash2, Unlink } from 'lucide-react';
import {
  calendarDay,
  gcpConsoleLinks,
  idleCountdown,
  remoteServerExpiry,
  type LimaMachine,
  type LimaView,
  type RemoteServerBudget,
  type RemoteServerCloud,
  type RemoteServer,
  type RemoteServerExpiry,
  type RemoteServerLive,
  type RemoteServerView,
  type RemoteServersView,
  type InstaboxMachineView,
  type RemoteServerEntryInput,
  type RemoteServerEntryPatch,
} from '../shared/remote-servers';
import { dateLabel } from './App';
import { deviceBytes, DeviceQuotaChips } from './DeviceUsage';
import { EvenCards } from './QuotaZoom';
import type { Api, Notice } from './Workspace';
import { failure, sendFilesToDevice } from './Devices';
import { desktopBridge } from './desktop';
import { translateInterfaceText, withNames } from './i18n';
import type { DeviceView, DevicesView } from '../shared/devices';
import { ServerEnroll, EnrollmentStatus, type Enrollment } from './ServerEnroll';
import { ConfirmDialog } from './ConfirmDialog';
import { CardMenu, type CardMenuItem } from './controls';

export function remoteServerExpiryLabel(expiry: RemoteServerExpiry): string {
  if (expiry.state === 'unknown') return '到期日未记录';
  if (expiry.days < 0) return '已到期';
  if (expiry.days === 0) return '今天到期';
  // Its own literal, so the catalog gets a singular entry.
  return expiry.days === 1 ? '还剩 1 天' : `还剩 ${expiry.days} 天`;
}

const share = (used?: number, total?: number) =>
  used !== undefined && total ? Math.max(0, Math.min(100, (used / total) * 100)) : undefined;
const gib = (value: number) => Number((value / 1024 ** 3).toFixed(1));
const serviceStates: Record<string, { label: string; tone: string }> = {
  active: { label: '运行中', tone: 'healthy' },
  inactive: { label: '已停止', tone: 'unknown' },
  failed: { label: '失败', tone: 'danger' },
};

/** The device card's resource cells, with the root disk in place of the GPU. */
function LiveReadings({ live, metricsOnly = false }: { live?: RemoteServerLive; metricsOnly?: boolean }) {
  const online = live?.online === true;
  const memoryUsed =
    live?.memoryTotal !== undefined && live.memoryAvailable !== undefined
      ? Math.max(0, live.memoryTotal - live.memoryAvailable)
      : undefined;
  const diskUsed =
    live?.diskTotal !== undefined && live.diskFree !== undefined
      ? Math.max(0, live.diskTotal - live.diskFree)
      : undefined;
  const items = [
    {
      id: 'cpu',
      name: 'CPU',
      value: online ? live.cpuPercent : undefined,
      detail:
        [live?.cores ? withNames('{0} 核', [String(live.cores)]) : '', live?.arch].filter(Boolean).join(' · ') || '—',
    },
    {
      id: 'memory',
      name: '内存',
      value: online ? share(memoryUsed, live.memoryTotal) : undefined,
      detail:
        memoryUsed !== undefined && live?.memoryTotal
          ? `${gib(Math.min(memoryUsed, live.memoryTotal))} / ${gib(live.memoryTotal)} GiB`
          : '—',
    },
    {
      id: 'disk',
      name: '磁盘',
      value: online ? share(diskUsed, live.diskTotal) : undefined,
      detail:
        live?.diskTotal !== undefined && live.diskFree !== undefined
          ? withNames('{0} 可用 / {1}', [deviceBytes(live.diskFree), deviceBytes(live.diskTotal)])
          : '—',
    },
  ];
  return (
    <div className="remote-server-live" style={online ? undefined : { opacity: 0.55 }}>
      <div className="device-resources">
        {items
          .filter((item) => !metricsOnly || (item.id !== 'disk' && item.value !== undefined))
          .map(({ id, name, value, detail }) => (
            <div className="device-resource" data-resource={id} key={id}>
              <div className="device-resource-label quota-window-heading">
                <span>{name}</span>
                <strong>{value === undefined ? '—' : `${Math.round(value)}%`}</strong>
              </div>
              <div
                className="device-resource-bar"
                role={value === undefined ? undefined : 'progressbar'}
                aria-label={name}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={value}
              >
                <i style={{ width: `${value ?? 0}%` }} />
              </div>
              <small title={detail} translate="no">
                {detail}
              </small>
            </div>
          ))}
      </div>
      {!!live?.services?.length && (
        <div className="device-quota-chips">
          {live.services.map((service, index) => {
            const state = serviceStates[service.state];
            return (
              <span key={index} className={`device-quota-chip ${state?.tone ?? 'warning'}`} title={service.state}>
                <span translate="no">{service.name}</span> {state?.label ?? service.state}
              </span>
            );
          })}
        </div>
      )}
      {live?.status &&
        (live.status.includes('\n') ? (
          <div className="remote-server-status lines" translate="no">
            {live.status.split('\n').map((line, index) => (
              <span key={index} title={line}>
                {line}
              </span>
            ))}
          </div>
        ) : (
          <p className="remote-server-status" translate="no" title={live.status}>
            {live.status}
          </p>
        ))}
    </div>
  );
}

/** Compute Engine's status words; anything else is shown as gcloud wrote it. */
const gcpStates: Record<string, { label: string; tone: string }> = {
  RUNNING: { label: '运行中', tone: 'running' },
  TERMINATED: { label: '已关机', tone: 'off' },
  STOPPED: { label: '已关机', tone: 'off' },
  STOPPING: { label: '正在关机…', tone: 'changing' },
  SUSPENDED: { label: '已挂起', tone: 'off' },
  SUSPENDING: { label: '正在挂起…', tone: 'changing' },
  PROVISIONING: { label: '正在开机…', tone: 'changing' },
  STAGING: { label: '正在开机…', tone: 'changing' },
  REPAIRING: { label: '正在修复…', tone: 'changing' },
};

/** The VM's power state from gcloud, its machine type and current address; a stopped VM is neutral, not an error. */
function CloudPower({ cloud }: { cloud?: RemoteServerCloud }) {
  if (!cloud?.status)
    return (
      <p className="remote-server-power" role="status">
        <span className="plan-badge">{cloud?.reason ? '状态未知' : '正在读取状态…'}</span>
      </p>
    );
  const state = gcpStates[cloud.status];
  const detail = [cloud.machineType, cloud.ip].filter(Boolean).join(' · ');
  return (
    <p className="remote-server-power" role="status">
      <span
        className={`plan-badge remote-server-expiry instabox-state ${state?.tone ?? ''}`}
        translate={state ? undefined : 'no'}
        title={cloud.status}
      >
        {state?.label ?? cloud.status}
      </span>
      {(cloud.status === 'TERMINATED' || cloud.status === 'STOPPED') && <span>CPU/内存已停止计费</span>}
      {detail && <span translate="no">{detail}</span>}
    </p>
  );
}

/** The `idle_min` status line as a countdown to the VM powering itself off. */
function IdleCountdown({ status }: { status?: string }) {
  const idle = idleCountdown(status);
  if (!idle) return null;
  const left = Math.max(0, idle.limit - idle.idle);
  return (
    <p className={`remote-server-countdown ${left <= 5 ? 'soon' : ''}`}>
      <strong>{withNames('约 {0} 分钟后自动关机', [String(left)])}</strong>
      <span>{withNames('已空闲 {0} / {1} 分钟', [String(idle.idle), String(idle.limit)])}</span>
    </p>
  );
}

const amount = (value: number, currency?: string) =>
  `${value.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}${currency ? ` ${currency}` : ''}`;

/** Gross spend from the newest budget notification against the budget, with the budget's alert levels. */
function CloudBudget({ budget }: { budget?: RemoteServerBudget }) {
  if (!budget) return null;
  const spend = budget.spend;
  const listed = budget.budgets?.find((item) => spend?.name && item.name === spend.name) ?? budget.budgets?.[0];
  const total = spend?.budget || listed?.amount;
  const currency = spend?.currency ?? listed?.currency;
  const percent = spend && total ? Math.max(0, (spend.cost / total) * 100) : undefined;
  return (
    <div className="remote-server-budget">
      <div className="device-resource-label quota-window-heading">
        <span>赠金预算</span>
        <strong>{percent === undefined ? '—' : `${percent < 10 ? percent.toFixed(1) : Math.round(percent)}%`}</strong>
      </div>
      <div
        className={`device-resource-bar ${percent !== undefined && percent >= 90 ? 'danger' : ''}`}
        role={percent === undefined ? undefined : 'progressbar'}
        aria-label="赠金预算"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent === undefined ? undefined : Math.min(100, percent)}
      >
        <i style={{ width: `${Math.min(100, percent ?? 0)}%` }} />
      </div>
      {spend ? (
        <small translate="no">
          {withNames('已花（毛额）{0} / {1}', [
            amount(spend.cost, spend.currency),
            total ? amount(total, currency) : '—',
          ])}
        </small>
      ) : (
        <small>
          {budget.noSpend
            ? withNames('还没收到预算通知 · 预算 {0}', [listed?.amount ? amount(listed.amount, currency) : '—'])
            : listed?.amount
              ? withNames('预算 {0}', [amount(listed.amount, currency)])
              : '—'}
        </small>
      )}
      {!!listed?.thresholds.length && (
        <small>{withNames('告警档位 {0}', [listed.thresholds.map((value) => `${value}%`).join(' · ')])}</small>
      )}
      {spend && <small>{withNames('通知时间 {0}', [dateLabel(spend.at)])}</small>}
      {budget.readAt && <small>{withNames('读取于 {0}', [dateLabel(budget.readAt)])}</small>}
      {budget.reason && <small className="remote-server-reason">{budget.reason}</small>}
    </div>
  );
}

function CloudLinks({ server }: { server: RemoteServer & { gcp: NonNullable<RemoteServer['gcp']> } }) {
  const links = gcpConsoleLinks(server.gcp);
  return (
    <p className="remote-server-links">
      <a href={links.instance} target="_blank" rel="noreferrer">
        实例页
      </a>
      {links.credits && (
        <a href={links.credits} target="_blank" rel="noreferrer">
          赠金
        </a>
      )}
      {links.reports && (
        <a href={links.reports} target="_blank" rel="noreferrer">
          费用报表
        </a>
      )}
    </p>
  );
}

const limaStates: Record<string, { label: string; tone: string }> = {
  Running: { label: '运行中', tone: 'running' },
  Stopped: { label: '已停止', tone: '' },
  Broken: { label: '异常', tone: 'broken' },
};

/** A Lima VM on this Mac, read with `limactl list`. */
function LimaCard({ machine, lima }: { machine: LimaMachine; lima: LimaView }) {
  const state = limaStates[machine.status];
  const spec = [
    machine.cpus !== undefined ? `${machine.cpus} CPU` : '',
    machine.memory !== undefined ? withNames('内存 {0}', [deviceBytes(machine.memory)]) : '',
    machine.disk !== undefined ? withNames('磁盘 {0}', [deviceBytes(machine.disk)]) : '',
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <article className="quota-card compact-quota-card remote-server-card unknown">
      <div className="quota-heading">
        <h3 translate="no" title={machine.name}>
          {machine.name}
        </h3>
        <span className="plan-badge" translate="no">
          Lima
        </span>
        <span
          className={`plan-badge remote-server-expiry instabox-state ${state?.tone ?? ''}`}
          translate={state ? undefined : 'no'}
        >
          {state?.label ?? machine.status}
        </span>
      </div>
      <div className="quota-body">
        {spec && (
          <p className="remote-server-spec" translate="no">
            {spec}
          </p>
        )}
        {machine.arch && (
          <p className="quota-note" translate="no">
            {machine.arch}
          </p>
        )}
        <p className="remote-server-note">这台 Mac 上的虚拟机</p>
        {lima.error && <p className="remote-server-reason">{lima.error}</p>}
      </div>
      <footer className="quota-footer">
        <div className="quota-footer-line">
          <time dateTime={lima.checkedAt} translate="no">
            {dateLabel(lima.checkedAt)}
          </time>
        </div>
      </footer>
    </article>
  );
}

/** A paired server without the account's access key, on a computer that sets it up with its own SSH. */
function AccessUpgrade({ upgrade }: { upgrade: NonNullable<DeviceView['accessUpgrade']> }) {
  return (
    <p className="remote-server-reason" role="status" title={upgrade.reason}>
      {upgrade.state === 'running'
        ? '正在开通账号直连…'
        : upgrade.state === 'failed'
          ? withNames('账号直连没开通成功，稍后自动重试：{0}', [upgrade.reason ?? ''])
          : '还没开通账号直连：这台电脑会自动开通，之后登录同一账号的电脑不用配 SSH 也能用它。'}
    </p>
  );
}

function LiveState({ server }: { server: RemoteServerView }) {
  if (server.gcp) {
    const cloud = server.cloud;
    if (!cloud) return <span className="device-status">正在检查…</span>;
    // When gcloud last answered: the state above stays from then if a later read failed.
    return (
      <span className="remote-server-state" title={cloud.reason}>
        <span className="device-status">云端状态</span>
        {cloud.readAt && (
          <time dateTime={cloud.readAt} translate="no">
            {dateLabel(cloud.readAt)}
          </time>
        )}
      </span>
    );
  }
  if (server.missingSsh) return null;
  const live = server.live;
  if (!server.ssh) return null;
  if (!live) return <span className="device-status">正在检查…</span>;
  return (
    <span className="remote-server-state" title={live.reason}>
      <span className={`device-status ${live.online ? 'online' : ''}`}>{live.online ? '在线' : '离线'}</span>
      {(live.online || live.lastSeenAt) && (
        <time dateTime={live.online ? live.checkedAt : live.lastSeenAt} translate="no">
          {dateLabel(live.online ? live.checkedAt : live.lastSeenAt)}
        </time>
      )}
    </span>
  );
}

export function RemoteServerCard({
  api,
  notify,
  server,
  now,
  device,
  onConnect,
  onDisconnect,
  retry,
  onRetry,
  disconnecting = false,
  enrollment,
  machine,
  busy,
  onInstaboxAction,
  onMachineConnect,
  onMachineDisconnect,
  onEdit,
  onRemoveServer,
}: {
  api: Api;
  notify: (notice: Notice) => void;
  server: RemoteServerView;
  now: number;
  device?: DeviceView;
  onConnect?: (server: RemoteServerView & { ssh: string }) => void;
  onDisconnect?: (server: RemoteServerView & { ssh: string }) => void;
  retry?: { message: string; purge: boolean };
  onRetry?: () => void;
  disconnecting?: boolean;
  enrollment?: Enrollment;
  machine?: InstaboxMachineView;
  busy?: string;
  onInstaboxAction?: (machine: InstaboxMachineView, action: 'pause' | 'resume') => void;
  onMachineConnect?: (machine: InstaboxMachineView) => void;
  onMachineDisconnect?: (machine: InstaboxMachineView) => void;
  onEdit?: (server: RemoteServerView) => void;
  onRemoveServer?: (server: RemoteServerView, device?: DeviceView) => void;
}) {
  const [sending, setSending] = useState(false);
  const sendFiles = async () => {
    if (!device || sending || disconnecting) return;
    setSending(true);
    try {
      const paths = await sendFilesToDevice(api, device);
      if (paths.length)
        notify({ tone: 'success', message: '已保存到「{0}」：{1}', names: [server.name, paths.join('\n')] });
    } catch (error) {
      notify({ tone: 'error', message: failure(error) });
    } finally {
      setSending(false);
    }
  };
  if (machine) {
    const pending = machine.pendingAction;
    const knownState = Object.hasOwn(instaboxStates, machine.state);
    const state = pending
      ? pending === 'pause'
        ? '正在暂停…'
        : '正在恢复…'
      : knownState
        ? instaboxStates[machine.state]
        : machine.state;
    const until = Date.parse(machine.runStartedAt ?? '') + (machine.maxRunMinutes ?? 0) * 60_000;
    const maxRun =
      machine.state === 'running' &&
      !pending &&
      Number.isFinite(until) &&
      (machine.maxRunMinutes ?? 0) > 0 &&
      Number.isFinite(new Date(until).getTime());
    const spec = [
      machine.spec?.vcpus !== undefined ? `${machine.spec.vcpus} vCPU` : '',
      machine.spec?.memMiB !== undefined ? `${machine.spec.memMiB / 1024} GiB` : '',
      machine.spec?.persistentDiskGiB !== undefined
        ? withNames('持久盘 {0} GiB', [String(machine.spec.persistentDiskGiB)])
        : '',
    ]
      .filter(Boolean)
      .join(' · ');
    const action = machine.state === 'running' ? 'pause' : machine.state === 'paused' ? 'resume' : undefined;
    // Discovered from instabox, not listed by hand: nothing here to edit or remove from the list.
    const sendBlocked =
      device?.online !== true || machine.state !== 'running' || machine.stale || pending
        ? '设备不在线，无法发送文件。'
        : !desktopBridge()?.pickFiles
          ? '请在桌面应用中选择要发送的文件。'
          : undefined;
    const machineMenu: CardMenuItem[] = device
      ? [
          {
            id: 'send-files',
            label: '发送文件…',
            icon: <Send size={14} />,
            disabled: sending || disconnecting || !!sendBlocked,
            title: sendBlocked,
            onSelect: () => void sendFiles(),
          },
          ...(onMachineDisconnect
            ? [
                {
                  id: 'disconnect',
                  label: '断开',
                  icon: <Unlink size={14} />,
                  disabled: disconnecting,
                  onSelect: () => onMachineDisconnect(machine),
                },
              ]
            : []),
        ]
      : [];
    return (
      <article
        className="quota-card compact-quota-card remote-server-card unknown"
        data-runtime-id={device?.id}
        tabIndex={device ? 0 : undefined}
        aria-label={device ? withNames('{0} 详情', [device.name]) : undefined}
      >
        <div className="quota-heading">
          <h3 translate="no" title={machine.name}>
            {machine.name}
          </h3>
          <span className="plan-badge" translate="no">
            instabox
          </span>
          <span
            className={`plan-badge remote-server-expiry instabox-state ${pending ? 'changing' : machine.state}`}
            translate={knownState || pending ? undefined : 'no'}
          >
            {state}
          </span>
          <CardMenu label={withNames('更多操作：{0}', [machine.name])} hasNames items={machineMenu} />
        </div>
        <div className="quota-body">
          {onMachineConnect && !device && (
            <button type="button" className="button secondary" onClick={() => onMachineConnect(machine)}>
              接入
            </button>
          )}
          {device && (
            <div className="remote-server-connection">
              <span>已接入</span>
              <button
                type="button"
                className="button secondary tiny"
                disabled={disconnecting}
                onClick={() => onMachineDisconnect?.(machine)}
              >
                断开
              </button>
              {device.online === true && machine.state === 'running' && !machine.stale && !pending && (
                <button
                  type="button"
                  className="icon-button tiny"
                  title="发送文件…"
                  aria-label="发送文件…"
                  disabled={sending || disconnecting || !desktopBridge()?.pickFiles}
                  onClick={() => void sendFiles()}
                >
                  {sending ? <Loader2 size={14} className="spinning" /> : <Send size={14} />}
                </button>
              )}
            </div>
          )}
          {machine.state === 'running' && !pending && !machine.stale && machine.live && (
            <LiveReadings live={machine.live} metricsOnly />
          )}
          {machine.state === 'paused' && <p className="remote-server-reason">已暂停，不读实时状态</p>}
          <EnrollmentStatus job={enrollment} disabled={server.enrollmentDisabled} />
          {!machine.ssh && !server.enrollmentDisabled && <p className="remote-server-reason">首次发任务时自动接入</p>}

          {spec && (
            <p className="remote-server-spec" translate="no">
              {spec}
            </p>
          )}
          {machine.template && (
            <p className="quota-note" translate="no">
              {machine.template}
            </p>
          )}
          {machine.free && <span className="plan-badge">免费方案</span>}
          {machine.autoSuspendAfterSeconds !== undefined && machine.autoSuspendAfterSeconds >= 0 && (
            <p className="remote-server-note">
              {machine.autoSuspendAfterSeconds === 0
                ? '闲置时不暂停'
                : withNames('闲置 {0} 分钟后暂停', [String(Number((machine.autoSuspendAfterSeconds / 60).toFixed(1)))])}
            </p>
          )}
          {maxRun && (
            <p className="remote-server-note">
              {withNames('预计最晚 {0} 暂停（最长运行时间）', [
                new Date(until).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false }),
              ])}
            </p>
          )}
          {machine.stale && <p className="remote-server-reason">状态待更新</p>}
          {action && (
            <button
              type="button"
              className="button secondary tiny"
              disabled={!!busy || !!pending || machine.stale || !onInstaboxAction}
              onClick={() => onInstaboxAction?.(machine, action)}
            >
              {action === 'pause' ? '暂停' : '恢复运行'}
            </button>
          )}
        </div>
        <footer className="quota-footer">
          <div className="quota-footer-line">
            <time dateTime={machine.checkedAt}>
              {withNames('{0} 分钟前检查', [
                String(Math.max(0, Math.floor((now - Date.parse(machine.checkedAt)) / 60_000))),
              ])}
            </time>
          </div>
        </footer>
      </article>
    );
  }
  const expiry = remoteServerExpiry(server.expiresOn, now);
  const place = [server.provider, server.region].filter(Boolean).join(' · ');
  const gcp = server.gcp;
  const running = server.cloud?.status === 'RUNNING';
  // Readings are fresh only while gcloud keeps saying it runs; after a failed read they are the last ones, dated.
  const stale = !running || !!server.cloud?.reason;
  const enrolling = isEnrolling(enrollment);
  const menu: CardMenuItem[] = [
    ...(onEdit ? [{ id: 'edit', label: '编辑…', icon: <Pencil size={14} />, onSelect: () => onEdit(server) }] : []),
    ...(device && server.ssh && onDisconnect
      ? [
          {
            id: 'disconnect',
            label: '断开',
            icon: <Unlink size={14} />,
            disabled: disconnecting || sending,
            onSelect: () => onDisconnect({ ...server, ssh: server.ssh! }),
          },
        ]
      : []),
  ];
  if (onRemoveServer) {
    if (menu.length) menu.push('separator');
    menu.push({
      id: 'remove',
      label: '移除服务器…',
      icon: <Trash2 size={14} />,
      danger: true,
      disabled: disconnecting || enrolling,
      title: enrolling ? '正在接入，请等待完成后再移除。' : undefined,
      onSelect: () => onRemoveServer(server, device),
    });
  }
  return (
    <article
      className={`quota-card compact-quota-card remote-server-card ${expiry.state}`}
      data-runtime-id={device?.id}
      tabIndex={device ? 0 : undefined}
      aria-label={device ? withNames('{0} 详情', [device.name]) : undefined}
    >
      <div className="quota-heading">
        <h3 translate="no" title={server.name}>
          {server.name}
        </h3>
        <span className={`plan-badge remote-server-expiry ${expiry.state}`}>{remoteServerExpiryLabel(expiry)}</span>
        <CardMenu label={withNames('更多操作：{0}', [server.name])} hasNames items={menu} />
      </div>
      <div className="quota-body">
        {gcp && <CloudPower cloud={server.cloud} />}
        {gcp && device && (
          <div className="remote-server-connection">
            <p className="remote-server-reason">只做监控：这台云主机不作为节点使用，PugPort 不会连它。请断开节点。</p>
            <button
              type="button"
              className="button secondary tiny"
              disabled={disconnecting}
              onClick={() => onDisconnect?.({ ...server, ssh: server.ssh! })}
            >
              断开
            </button>
          </div>
        )}
        {server.ssh &&
          // A Google Cloud VM is only watched: connecting would start it and keep it on.
          !gcp &&
          onConnect &&
          (device ? (
            <div className="remote-server-connection">
              <p>
                已接入 ·{' '}
                <span className={`device-status ${device.online === true ? 'online' : ''}`}>
                  {device.online === undefined ? '正在检查…' : device.online ? '在线' : device.reason || '离线'}
                </span>
              </p>
              <div className="heading-actions">
                <button
                  type="button"
                  className="button secondary tiny"
                  disabled={disconnecting || sending}
                  onClick={() => onDisconnect?.({ ...server, ssh: server.ssh! })}
                >
                  断开
                </button>
                {device.online === true && (
                  <button
                    type="button"
                    className="icon-button tiny"
                    title={desktopBridge()?.pickFiles ? '发送文件…' : '请在桌面应用中选择要发送的文件。'}
                    aria-label="发送文件…"
                    disabled={sending || disconnecting || !desktopBridge()?.pickFiles}
                    onClick={() => void sendFiles()}
                  >
                    {sending ? <Loader2 size={14} className="spinning" /> : <Send size={14} />}
                  </button>
                )}
              </div>
            </div>
          ) : (
            <button
              type="button"
              className="button secondary"
              onClick={() => onConnect({ ...server, ssh: server.ssh! })}
            >
              接入
            </button>
          ))}
        <EnrollmentStatus job={enrollment} disabled={!device && !!server.ssh && !gcp && server.enrollmentDisabled} />
        {retry && (
          <div>
            <p className="inline-error" role="alert">
              {retry.message}
            </p>
            <button type="button" className="button secondary" onClick={onRetry}>
              重试卸载
            </button>
          </div>
        )}
        {place && (
          <p className="quota-note" translate="no">
            {place}
          </p>
        )}
        {server.spec && (
          <p className="remote-server-spec" translate="no">
            {server.spec}
          </p>
        )}
        {server.purpose && (
          <p className="remote-server-purpose" translate="no">
            {server.purpose}
          </p>
        )}
        {gcp && stale && server.live?.lastSeenAt && (
          <p className="remote-server-note">{withNames('上次读数 {0}', [dateLabel(server.live.lastSeenAt)])}</p>
        )}
        {gcp && stale ? (
          server.live && <LiveReadings live={{ ...server.live, online: false }} />
        ) : server.ssh ? (
          <LiveReadings live={server.live} />
        ) : (
          <p className="remote-server-reason">没有 SSH 别名，不读实时状态</p>
        )}
        {gcp && !stale && server.live?.online && <IdleCountdown status={server.live.status} />}
        {server.missingSsh && gcp && (
          <p className="remote-server-reason">
            {withNames('这台电脑没有 SSH 别名 {0}，只显示云端状态。', [server.missingSsh])}
          </p>
        )}
        {server.missingSsh && !gcp && (
          <p className="remote-server-reason">
            {withNames(
              '这台电脑没有 SSH 别名 {0}，这台服务器也还没开通账号直连。在一台能 SSH 登录它的电脑上打开 PugPort，接入后会自动开通。',
              [server.missingSsh],
            )}
          </p>
        )}
        {device?.accessUpgrade && <AccessUpgrade upgrade={device.accessUpgrade} />}
        {device && <DeviceQuotaChips device={device} />}
        {server.live && !server.live.online && server.live.reason && (!gcp || !stale) && (
          <p className="remote-server-reason">{server.live.reason}</p>
        )}
        {gcp && server.cloud?.reason && <p className="remote-server-reason">{server.cloud.reason}</p>}
        {gcp && <CloudBudget budget={server.cloud?.budget} />}
        {server.credit && (
          <p className="remote-server-credit" translate="no">
            {withNames('剩余赠金 {0}', [server.credit])}
          </p>
        )}
        {server.note && (
          <p className="remote-server-note" translate="no">
            {server.note}
          </p>
        )}
        {gcp && <CloudLinks server={{ ...server, gcp }} />}
      </div>
      {(expiry.state !== 'unknown' || server.ssh || gcp) && (
        <footer className="quota-footer">
          <div className="quota-footer-line">
            {expiry.state !== 'unknown' && (
              <time dateTime={expiry.date} translate="no">
                {withNames('到期日 {0}', [expiry.date])}
              </time>
            )}
            <LiveState server={server} />
          </div>
        </footer>
      )}
    </article>
  );
}

/** Soonest expiry first; boxes without a recorded expiry last, in the file's order. */
const daysLeft = (server: RemoteServer, now: number) => {
  const expiry = remoteServerExpiry(server.expiresOn, now);
  return expiry.state === 'unknown' ? Infinity : expiry.days;
};

const instaboxStates: Record<string, string> = {
  running: '运行中',
  paused: '已暂停',
  starting: '正在启动…',
  pausing: '正在暂停…',
  stopping: '正在停止…',
  stopped: '已停止',
};

export function RemoteServerCards({
  api,
  notify,
  view,
  now,
  devices = [],
  onOpen,
  onConnect,
  onDisconnect,
  retry,
  onRetry,
  disconnecting = false,
  busy,
  onInstaboxAction,
  onMachineConnect,
  onMachineDisconnect,
  onRemoveSsh,
  enrollments = [],
  onEdit,
  onRemoveServer,
  onAdd,
}: {
  api: Api;
  notify: (notice: Notice) => void;
  view?: RemoteServersView;
  now: number;
  devices?: DeviceView[];
  onOpen: (id: string, from: DOMRect) => void;
  onConnect?: (server: RemoteServerView & { ssh: string }) => void;
  onDisconnect?: (server: RemoteServerView & { ssh: string }) => void;
  retry?: Record<string, { message: string; purge: boolean }>;
  busy?: string;
  onInstaboxAction?: (machine: InstaboxMachineView, action: 'pause' | 'resume') => void;
  onMachineConnect?: (machine: InstaboxMachineView) => void;
  onMachineDisconnect?: (machine: InstaboxMachineView) => void;
  onRemoveSsh?: () => void;
  enrollments?: Enrollment[];
  disconnecting?: boolean;
  onRetry?: (server: RemoteServerView & { ssh: string }) => void;
  onEdit?: (server: RemoteServerView) => void;
  onRemoveServer?: (server: RemoteServerView, device?: DeviceView) => void;
  /** Shows 添加服务器, and the section even while nothing is listed, so the first server can be added. */
  onAdd?: () => void;
}) {
  if (
    !view ||
    (!onAdd &&
      !view.servers.length &&
      !view.error &&
      !view.instabox?.machines.length &&
      !view.instabox?.error &&
      !view.instabox?.sshManaged &&
      !view.lima?.machines.length)
  )
    return null;
  const servers = view.servers
    .filter((server) => !view.instabox?.machines.some((machine) => machine.machineId === server.name))
    .sort((a, b) => daysLeft(a, now) - daysLeft(b, now));
  return (
    <section aria-label="远程服务器" className="web-quota-section remote-server-section">
      {onAdd ? (
        <div className="remote-server-header">
          <h2>远程服务器</h2>
          <button type="button" className="button secondary tiny" onClick={onAdd}>
            <Plus size={12} />
            添加服务器
          </button>
        </div>
      ) : (
        <h2>远程服务器</h2>
      )}
      {view.instabox?.error && (
        <p className="inline-error" role="alert">
          无法连接 instabox
        </p>
      )}
      {view.instabox?.sshManaged && onRemoveSsh && (
        <button type="button" className="button secondary tiny" onClick={onRemoveSsh}>
          移除 instabox SSH 配置
        </button>
      )}
      {view.error && (
        <p className="inline-error" role="alert">
          <span>{view.error}</span>
          <code translate="no">{[view.file, view.errorAt].filter(Boolean).join(' → ')}</code>
        </p>
      )}
      <EvenCards onOpen={onOpen}>
        {[
          ...servers.map((server, index) => (
            <RemoteServerCard
              api={api}
              notify={notify}
              key={`${index}-${server.name}`}
              server={server}
              enrollment={enrollments.find((job) => job.server === server.name)}
              now={now}
              device={server.ssh ? devices.find((device) => device.tunnel?.ssh === server.ssh) : undefined}
              onConnect={onConnect}
              onDisconnect={onDisconnect}
              retry={retry && Object.hasOwn(retry, server.name) ? retry[server.name] : undefined}
              disconnecting={disconnecting}
              onRetry={server.ssh ? () => onRetry?.({ ...server, ssh: server.ssh! }) : undefined}
              onEdit={onEdit}
              onRemoveServer={onRemoveServer}
            />
          )),
          ...(view.instabox?.machines ?? []).map((machine) => (
            <RemoteServerCard
              key={machine.machineId}
              api={api}
              notify={notify}
              server={{
                ...view.servers.find((server) => server.name === machine.machineId),
                name: machine.name,
                ssh: machine.ssh,
              }}
              enrollment={enrollments.find((job) => job.server === machine.machineId)}
              machine={machine}
              now={now}
              busy={busy}
              onInstaboxAction={onInstaboxAction}
              onMachineConnect={onMachineConnect}
              onMachineDisconnect={onMachineDisconnect}
              device={machine.ssh ? devices.find((d) => d.tunnel?.ssh === machine.ssh) : undefined}
              disconnecting={disconnecting}
            />
          )),
          ...(view.lima?.machines ?? []).map((machine) => (
            <LimaCard key={`lima-${machine.name}`} machine={machine} lima={view.lima!} />
          )),
        ]}
      </EvenCards>
    </section>
  );
}

const isEnrolling = (job?: Enrollment) => !!job && job.status !== 'completed' && job.status !== 'failed';
const sshAliasPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/;

const entryFields = [
  { key: 'name', label: '名称', required: true, maxLength: 60 },
  { key: 'ssh', label: 'SSH 别名', maxLength: 63, placeholder: '例如 my-vps（留空则不读实时状态）' },
  { key: 'provider', label: '服务商', maxLength: 60 },
  { key: 'region', label: '地区', maxLength: 60 },
  { key: 'spec', label: '配置', maxLength: 120, placeholder: '例如 4 vCPU · 8 GB' },
  { key: 'purpose', label: '用途', maxLength: 200 },
  { key: 'expiresOn', label: '到期日', maxLength: 10, placeholder: 'YYYY-MM-DD' },
  { key: 'credit', label: '剩余赠金', maxLength: 60 },
  { key: 'note', label: '备注', maxLength: 300 },
] as const;
type EntryKey = (typeof entryFields)[number]['key'];
type EntryValues = Record<EntryKey, string>;

/** Adds a server to remote-servers.json, or edits the listed fields of one; other fields in the file stay. */
export function RemoteServerDialog({
  api,
  initial,
  identityLocked = false,
  onSaved,
  onClose,
}: {
  api: Api;
  /** The server being edited; absent adds a new one. */
  initial?: RemoteServer;
  /** Locks name and SSH alias while paired or enrolling so device identity stays aligned. */
  identityLocked?: boolean;
  onSaved: (view: RemoteServersView, added: boolean) => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const [values, setValues] = useState<EntryValues>(
    () => Object.fromEntries(entryFields.map(({ key }) => [key, initial?.[key] ?? ''])) as EntryValues,
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [errorField, setErrorField] = useState('');
  const latestClose = useRef(onClose);
  latestClose.current = onClose;
  const mounted = useRef(true);
  const isFieldLocked = (key: EntryKey) => !!initial && identityLocked && (key === 'name' || key === 'ssh');
  useEffect(() => {
    mounted.current = true;
    const previous = document.activeElement as HTMLElement | null;
    const dialog = ref.current;
    if (!dialog)
      return () => {
        mounted.current = false;
      };
    dialog.showModal();
    dialog.querySelector<HTMLInputElement>('input:not(:disabled)')?.focus();
    return () => {
      mounted.current = false;
      dialog.close();
      if (previous?.isConnected) previous.focus();
    };
  }, []);
  const close = () => {
    if (!saving) latestClose.current();
  };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (saving) return;
    const trimmed = Object.fromEntries(entryFields.map(({ key }) => [key, values[key].trim()])) as EntryValues;
    const fail = (message: string) => {
      setErrorField('');
      setError(message);
    };
    if (!trimmed.name) return fail('请填写名称。');
    if (!isFieldLocked('name') && (trimmed.name === '.' || trimmed.name === '..')) return fail('名称不能是 . 或 ..。');
    if (!isFieldLocked('ssh') && trimmed.ssh && !sshAliasPattern.test(trimmed.ssh))
      return fail('SSH 别名只能包含字母、数字、点、下划线或连字符，且以字母或数字开头。');
    if (trimmed.expiresOn && calendarDay(trimmed.expiresOn) === undefined) return fail('到期日要写成 YYYY-MM-DD。');
    let request: Promise<RemoteServersView>;
    if (initial) {
      const patch: Record<string, string | boolean | null> = {};
      for (const { key } of entryFields) {
        if (isFieldLocked(key)) continue;
        if (trimmed[key] !== (initial[key] ?? '').trim()) patch[key] = trimmed[key] || null;
      }
      // Adding or re-pointing an SSH alias on an unpaired entry must not trigger silent background enrollment.
      if (typeof patch.ssh === 'string' && initial.enrollmentDisabled !== true) patch.enrollmentDisabled = true;
      if (!Object.keys(patch).length) return latestClose.current();
      request = api<RemoteServersView>(
        `/api/remote-servers/entries/${encodeURIComponent(initial.name)}`,
        patch as RemoteServerEntryPatch,
        'PATCH',
      );
    } else {
      const input: Record<string, string | boolean> = Object.fromEntries(
        entryFields.map(({ key }) => [key, trimmed[key]]).filter(([, value]) => value),
      );
      // Entries added from the UI never silently auto-enroll until the owner explicitly clicks 接入.
      input.enrollmentDisabled = true;
      request = api<RemoteServersView>('/api/remote-servers/entries', input as RemoteServerEntryInput, 'POST');
    }
    setSaving(true);
    setError('');
    setErrorField('');
    try {
      const next = await request;
      if (!mounted.current) return;
      setSaving(false);
      onSaved(next, !initial);
    } catch (failed) {
      if (!mounted.current) return;
      setSaving(false);
      const at =
        failed && typeof failed === 'object' && 'errorAt' in failed
          ? String((failed as { errorAt?: unknown }).errorAt ?? '')
          : '';
      setErrorField(entryFields.find((field) => field.key === at)?.label ?? '');
      setError(failure(failed));
    }
  };
  return (
    <dialog
      ref={ref}
      className="modal remote-server-dialog"
      aria-modal="true"
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        close();
      }}
      onClick={(event) => {
        if (event.target !== event.currentTarget) return;
        const bounds = event.currentTarget.getBoundingClientRect();
        if (
          event.clientX < bounds.left ||
          event.clientX > bounds.right ||
          event.clientY < bounds.top ||
          event.clientY > bounds.bottom
        )
          close();
      }}
      onKeyDown={(event) => {
        event.stopPropagation();
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (event.key === 'Escape') {
          event.preventDefault();
          close();
        }
      }}
    >
      <form onSubmit={(event) => void submit(event)}>
        <h2 id={titleId}>{initial ? '编辑服务器' : '添加服务器'}</h2>
        <div className="dialog-body">
          {initial && identityLocked && (
            <p className="remote-server-reason" style={{ gridColumn: '1 / -1' }}>
              已配对或正在接入的服务器不可修改名称和 SSH 别名；如需更改请先断开。
            </p>
          )}
          {entryFields.map((field) => (
            <label key={field.key}>
              <span>
                {field.label}
                {'required' in field ? '' : <small> （可选）</small>}
              </span>
              <input
                name={field.key}
                value={values[field.key]}
                required={'required' in field}
                maxLength={field.maxLength}
                placeholder={'placeholder' in field ? field.placeholder : undefined}
                spellCheck={false}
                autoComplete="off"
                disabled={saving || isFieldLocked(field.key)}
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  setValues((previous) => ({ ...previous, [field.key]: value }));
                }}
              />
            </label>
          ))}
          {error && (
            <p className="inline-error" role="alert">
              {errorField ? (
                <>
                  <strong>{errorField}</strong>
                  {'：'}
                  {error}
                </>
              ) : (
                error
              )}
            </p>
          )}
        </div>
        <div className="modal-actions">
          <button type="button" className="button secondary" disabled={saving} onClick={close}>
            取消
          </button>
          <button type="submit" className="button primary" disabled={saving || !values.name.trim()}>
            {saving && <Loader2 size={12} className="spinning" />}
            {initial ? '保存' : '添加'}
          </button>
        </div>
      </form>
    </dialog>
  );
}

/**
 * The last readings at once, then a refresh; every minute while the window is visible after that, and every 30
 * seconds while a Google Cloud VM is listed (its power state is one light gcloud call). The backend checks each
 * box over SSH at most every few minutes, so most refreshes just return what it already has.
 */
export function RemoteServers({
  api,
  notify,
  now,
  devices,
  reload,
  onOpen,
  refreshRevision = 0,
}: {
  api: Api;
  notify: (notice: Notice) => void;
  now: number;
  devices: DeviceView[];
  reload: () => Promise<void>;
  refreshRevision?: number;
  onOpen: (id: string, from: DOMRect) => void;
}) {
  const [view, setView] = useState<RemoteServersView>();
  const [enrollments, setEnrollments] = useState<Enrollment[]>([]);
  const [enroll, setEnroll] = useState<RemoteServerView>();
  const [enrollMachine, setEnrollMachine] = useState<InstaboxMachineView>();
  const [removeSsh, setRemoveSsh] = useState(false);
  const [disconnect, setDisconnect] = useState<RemoteServerView & { ssh: string }>();
  const [purge, setPurge] = useState(false);
  const [retry, setRetry] = useState<Record<string, { message: string; purge: boolean }>>({});
  const [disconnecting, setDisconnecting] = useState(false);
  const disconnectingRef = useRef(false);
  const [editing, setEditing] = useState<{ server?: RemoteServerView }>();
  const [removing, setRemoving] = useState<{ server: RemoteServerView; device?: DeviceView }>();
  /** Takes a server off the list; an enrolled one is unpaired locally first, leaving PugPort on the box. */
  const removeServer = async (server: RemoteServerView, device?: DeviceView) => {
    setDisconnecting(true);
    try {
      const enrolled = !!(device && server.ssh);
      let unpairNote: string | undefined;
      if (enrolled) {
        try {
          // Non-GCP servers use local unpair (DELETE /api/devices/:id) so PugPort on the box is never uninstalled
          // and computers without own SSH still work. GCP servers use /disconnect, which is local-only (forgetWatched).
          const result = server.gcp
            ? await api<DevicesView & { note?: string }>(
                '/api/remote-servers/disconnect',
                { name: server.name, purge: false },
                'POST',
              )
            : await api<DevicesView & { note?: string }>(
                `/api/devices/${encodeURIComponent(device.id)}`,
                undefined,
                'DELETE',
              );
          const stillPaired = Array.isArray(result?.devices) && result.devices.some((item) => item.id === device.id);
          if (stillPaired) {
            notify({ tone: 'error', message: !server.gcp && result.note ? result.note : '未能断开设备配对，请重试。' });
            return;
          }
          if (result?.note) unpairNote = result.note;
        } catch (error) {
          notify({ tone: 'error', message: failure(error) });
          return;
        }
      }
      let next: RemoteServersView;
      try {
        next = await api<RemoteServersView>(
          `/api/remote-servers/entries/${encodeURIComponent(server.name)}`,
          undefined,
          'DELETE',
        );
      } catch (error) {
        if (enrolled) {
          await reload().catch(() => undefined);
          notify({
            tone: 'error',
            message: '已在本机断开，但未能从列表移除：{0}',
            names: [translateInterfaceText(failure(error))],
          });
        } else notify({ tone: 'error', message: failure(error) });
        return;
      }
      generation.current++;
      setView(next);
      setRetry((previous) => {
        const rest = { ...previous };
        delete rest[server.name];
        return rest;
      });
      if (enrolled) await reload().catch(() => undefined);
      if (unpairNote) notify({ tone: 'info', message: unpairNote });
      else notify({ tone: 'success', message: '已从列表移除「{0}」。', names: [server.name] });
    } finally {
      setDisconnecting(false);
    }
  };
  const remove = async (server: RemoteServerView & { ssh: string }, removeFiles: boolean) => {
    setDisconnecting(true);
    try {
      const result = await api<DevicesView & { note?: string }>(
        '/api/remote-servers/disconnect',
        { name: server.name, purge: removeFiles },
        'POST',
      );
      await reload();
      await reloadServers.current();
      setRetry((previous) => {
        const next = { ...previous };
        if (result.note) next[server.name] = { message: result.note, purge: removeFiles };
        else delete next[server.name];
        return next;
      });
    } catch (error) {
      setRetry((previous) => ({
        ...previous,
        [server.name]: {
          message: error instanceof Error ? error.message : '操作没有完成，请重试。',
          purge: removeFiles,
        },
      }));
    } finally {
      setDisconnecting(false);
    }
  };
  const latestApi = useRef(api);
  latestApi.current = api;
  const latestReload = useRef(reload);
  latestReload.current = reload;
  const reloadServers = useRef<() => Promise<void>>(async () => {});
  const generation = useRef(0);
  const acting = useRef(false);
  const cloudListed = useRef(false);
  const [busy, setBusy] = useState<string>();
  const act = async (machine: InstaboxMachineView, action: 'pause' | 'resume') => {
    if (acting.current || machine.pendingAction || machine.stale) return;
    acting.current = true;
    generation.current++;
    setBusy(machine.machineId);
    setView(
      (previous) =>
        previous && {
          ...previous,
          instabox: previous.instabox && {
            ...previous.instabox,
            machines: previous.instabox.machines.map((item) =>
              item.machineId === machine.machineId ? { ...item, pendingAction: action } : item,
            ),
          },
        },
    );
    try {
      const result = await latestApi.current<RemoteServersView>(
        '/api/remote-servers/instabox/action',
        { machineId: machine.machineId, action },
        'POST',
      );
      setView(result);
    } catch (error) {
      setView(
        (previous) =>
          previous && {
            ...previous,
            instabox: previous.instabox && {
              ...previous.instabox,
              machines: previous.instabox.machines.map((item) =>
                item.machineId === machine.machineId ? { ...item, pendingAction: undefined } : item,
              ),
            },
          },
      );
      notify({ tone: 'error', message: failure(error) });
    } finally {
      acting.current = false;
      setBusy(undefined);
      await reloadServers.current();
    }
  };
  useEffect(() => {
    let live = true;
    let pending: Promise<void> | undefined;
    const load = async (refresh: boolean) => {
      if (pending || acting.current || document.visibilityState === 'hidden') return;
      const version = generation.current;
      pending = (async () => {
        try {
          const value = await latestApi.current<RemoteServersView>(
            refresh ? '/api/remote-servers?refresh=1' : '/api/remote-servers',
            undefined,
            'GET',
          );
          if (live && version === generation.current && Array.isArray(value?.servers)) {
            setView(value);
            cloudListed.current = value.servers.some((server) => server.gcp);
          }
        } catch {
          /* Keep the last reading until a request succeeds. */
        } finally {
          pending = undefined;
        }
      })();
      await pending;
    };
    reloadServers.current = async () => {
      await pending;
      if (live) await load(true);
    };
    void load(false).then(() => {
      if (live) return load(true);
    });
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void load(true);
    }, 60_000);
    const cloudTimer = setInterval(() => {
      if (cloudListed.current && document.visibilityState === 'visible') void load(true);
    }, 30_000);
    return () => {
      live = false;
      clearInterval(timer);
      clearInterval(cloudTimer);
    };
  }, []);
  useEffect(() => {
    let live = true;
    let pending = false;
    const completed = new Set<string>();
    const poll = async () => {
      if (pending || document.visibilityState === 'hidden') return;
      pending = true;
      try {
        const value = await latestApi.current<{ enrollments: Enrollment[] }>(
          '/api/remote-servers/enrollments',
          undefined,
          'GET',
        );
        if (live && Array.isArray(value?.enrollments)) {
          setEnrollments(value.enrollments);
          const fresh = value.enrollments.filter((job) => job.status === 'completed' && !completed.has(job.id));
          if (fresh.length) {
            await latestReload.current();
            for (const job of fresh) completed.add(job.id);
            if (live) await reloadServers.current();
          }
        }
      } catch {
        // Keep the last known progress until the next successful read.
      } finally {
        pending = false;
      }
    };
    void poll();
    const timer = setInterval(() => void poll(), 3000);
    return () => {
      live = false;
      clearInterval(timer);
    };
  }, []);
  const lastRevision = useRef(refreshRevision);
  useEffect(() => {
    if (lastRevision.current !== refreshRevision) {
      lastRevision.current = refreshRevision;
      void reloadServers.current();
    }
  }, [refreshRevision]);
  return (
    <>
      <RemoteServerCards
        api={api}
        notify={notify}
        view={view}
        enrollments={enrollments}
        now={now}
        devices={devices}
        onOpen={onOpen}
        busy={busy}
        onInstaboxAction={(machine, action) => void act(machine, action)}
        onMachineConnect={(machine) => {
          setEnrollMachine(machine);
          setEnroll({ name: machine.name, ssh: machine.ssh });
        }}
        onMachineDisconnect={(machine) => {
          if (disconnectingRef.current || disconnecting) return;
          disconnectingRef.current = true;
          setDisconnecting(true);
          void (async () => {
            try {
              const result = await api<DevicesView & { note?: string }>(
                '/api/remote-servers/disconnect',
                { machineId: machine.machineId, purge: false },
                'POST',
              );
              if (result?.note) notify({ tone: 'info', message: result.note });
              await reload().catch(() => undefined);
              await reloadServers.current().catch(() => undefined);
            } catch (error) {
              notify({ tone: 'error', message: failure(error) });
            } finally {
              disconnectingRef.current = false;
              setDisconnecting(false);
            }
          })();
        }}
        onRemoveSsh={() => setRemoveSsh(true)}
        onConnect={(server) => {
          setEnrollMachine(undefined);
          setEnroll(server);
        }}
        onDisconnect={(server) => {
          setPurge(false);
          setDisconnect(server);
        }}
        retry={retry}
        disconnecting={disconnecting}
        onRetry={(server) => {
          const entry = Object.hasOwn(retry, server.name) ? retry[server.name] : undefined;
          if (!disconnecting) void remove(server, entry?.purge ?? false);
        }}
        onAdd={() => setEditing({})}
        onEdit={(server) => setEditing({ server })}
        onRemoveServer={(server, device) => {
          if (!disconnecting) setRemoving({ server, device });
        }}
      />
      {editing && (
        <RemoteServerDialog
          api={api}
          initial={editing.server}
          identityLocked={
            !!editing.server &&
            (!!(editing.server.ssh && devices.some((d) => d.tunnel?.ssh === editing.server!.ssh)) ||
              enrollments.some((job) => job.server === editing.server!.name && isEnrolling(job)))
          }
          onClose={() => setEditing(undefined)}
          onSaved={(next, added) => {
            generation.current++;
            setView(next);
            setEditing(undefined);
            notify({ tone: 'success', message: added ? '已添加服务器。' : '服务器信息已保存。' });
          }}
        />
      )}
      {removing && (
        <ConfirmDialog
          options={{
            title: '移除服务器「{0}」？',
            names: [removing.server.name],
            summary:
              removing.device && removing.server.ssh
                ? '只从列表移除，不会卸载服务器上的 PugPort；会先断开本机与它的配对。'
                : '只从列表移除，不动服务器上的任何东西。',
            action: '移除服务器',
            tone: 'danger',
          }}
          onAnswer={(answer) => {
            const { server, device } = removing;
            setRemoving(undefined);
            if (answer) void removeServer(server, device);
          }}
        />
      )}
      {enroll && (
        <ServerEnroll
          api={api}
          server={enroll}
          machine={enrollMachine}
          onClose={() => {
            setEnroll(undefined);
            void reload().catch(() => undefined);
            void reloadServers.current();
          }}
        />
      )}
      {removeSsh && (
        <ConfirmDialog
          options={{ title: '移除 instabox SSH 配置？', action: '移除', tone: 'danger' }}
          onAnswer={(answer) => {
            setRemoveSsh(false);
            if (answer)
              void api<RemoteServersView>('/api/remote-servers/instabox/ssh', undefined, 'DELETE')
                .then(setView)
                .catch((error) => notify({ tone: 'error', message: failure(error) }));
          }}
        />
      )}
      {disconnect && (
        <ConfirmDialog
          options={{ title: '断开服务器？', action: '断开', tone: 'danger' }}
          onAnswer={(answer) => {
            const server = disconnect;
            setDisconnect(undefined);
            if (answer) void remove(server, purge);
          }}
        >
          {disconnect.gcp ? (
            <p>只在这台电脑上断开，不会连这台 Google Cloud 云主机；节点留在上面。</p>
          ) : (
            <label>
              <input type="checkbox" checked={purge} onChange={(event) => setPurge(event.currentTarget.checked)} />{' '}
              同时删除服务器上的 PugPort
            </label>
          )}
        </ConfirmDialog>
      )}
    </>
  );
}
