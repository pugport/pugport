import { localServerIdleStopDefault, type LocalServerView } from '../shared/api-providers';
import type { Settings } from '../shared/types';

export function LocalServerNote({ view, down }: { view: LocalServerView; down: boolean }) {
  if (view.starting) return <small role="status">{view.starting}</small>;
  const idle = view.startedByPugPort?.idleStopMinutes;
  return (
    <>
      {down && view.failed && <small role="alert">{view.failed}</small>}
      {down && view.launcher && <small>{`没有在运行。用到它时，PugPort 会用 ${view.launcher} 启动它。`}</small>}
      {down && view.problem && !view.install && <small>{view.problem}</small>}
      {down && view.install && (
        <small className="local-server-install">
          这台 Mac 上没找到它。
          {view.install.command && <code translate="no">{view.install.command}</code>}{' '}
          <a className="inline-link" href={view.install.url} target="_blank" rel="noreferrer">
            {view.install.command ? '或下载 macOS 应用' : '下载安装'}
          </a>
        </small>
      )}
      {!down && view.startedByPugPort && (
        <small>{idle ? `由 PugPort 启动，闲置 ${idle} 分钟后会停止。` : '由 PugPort 启动。'}</small>
      )}
    </>
  );
}

const idleChoices: [number, string][] = [
  [5, '5 分钟'],
  [10, '10 分钟'],
  [30, '30 分钟'],
  [60, '1 小时'],
  [0, '一直运行'],
];

/** The macOS settings for starting local model servers; shown only where the server reports local model sources. */
export function LocalServerSettings({
  settings,
  busy,
  onAutoStart,
  onIdleStop,
}: {
  settings: Pick<Settings, 'localServerAutoStart' | 'localServerIdleStopMinutes'>;
  busy?: boolean;
  onAutoStart: (on: boolean) => void;
  onIdleStop: (minutes: number) => void;
}) {
  return (
    <section className="panel settings-section">
      <div className="section-title">
        <h2>本机模型</h2>
      </div>
      <label className="setting-row">
        <span className="setting-label">
          需要时自动启动本地模型服务
          <small>
            选定本机模型卡片、用 --local、混合模式或检查来源时，如果它的服务没在运行，PugPort 会用这台 Mac 上已装好的
            oMLX、Ollama 或 LM Studio 启动它。不会安装任何东西。
          </small>
        </span>
        <span className="switch">
          <input
            type="checkbox"
            checked={settings.localServerAutoStart !== false}
            aria-busy={busy}
            onChange={(event) => onAutoStart(event.target.checked)}
          />
          <span />
        </span>
      </label>
      <label className="field">
        <span>PugPort 启动的服务闲置多久后停止</span>
        <select
          aria-label="PugPort 启动的服务闲置多久后停止"
          value={String(settings.localServerIdleStopMinutes ?? localServerIdleStopDefault)}
          onChange={(event) => onIdleStop(Number(event.target.value))}
        >
          {idleChoices.map(([minutes, label]) => (
            <option key={minutes} value={minutes}>
              {label}
            </option>
          ))}
        </select>
      </label>
      <p className="quiet-text">只停止 PugPort 自己启动的服务，你自己启动的不会停。大模型常驻会占用几十 GB 内存。</p>
    </section>
  );
}
