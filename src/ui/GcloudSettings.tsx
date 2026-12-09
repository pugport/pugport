import { useCallback, useEffect, useState } from 'react';
import type { GcloudSetup } from '../shared/remote-servers';
import type { Api } from './Workspace';
import { desktopBridge } from './desktop';
import { withNames } from './i18n';

/**
 * This computer's gcloud for the remote server list's Google Cloud VMs. Shown once a listed server has a `gcp` block
 * (or something is already chosen). Both stay on this computer; only the desktop window can change them. A choice is
 * one of what PugPort found, by id; another location comes from the system's own file dialog, never typed in.
 */
export function GcloudSettings({ api }: { api: Api }) {
  const [setup, setSetup] = useState<GcloudSetup>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const load = useCallback(
    () =>
      api<GcloudSetup>('/api/remote-servers/gcloud', undefined, 'GET').then((value) => {
        if (value && typeof value.needed === 'boolean' && Array.isArray(value.programs)) setSetup(value);
      }),
    [api],
  );
  useEffect(() => {
    void load().catch(() => undefined);
  }, [load]);
  if (!setup || (!setup.needed && !setup.path && !setup.configDir)) return null;
  const run = async (work: () => Promise<unknown>) => {
    setSaving(true);
    setError(undefined);
    try {
      await work();
      await load();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '没有保存，请重试。');
    } finally {
      setSaving(false);
    }
  };
  const choose = (body: { program?: string; config?: string }) =>
    void run(() => api<GcloudSetup>('/api/remote-servers/gcloud', body, 'PUT'));
  const pick = desktopBridge()?.pickGcloud;
  const program = setup.programs.find((item) => item.path === setup.path)?.id ?? 'auto';
  const config = setup.configs.find((item) => item.path === setup.configDir)?.id ?? 'default';
  return (
    <section className="panel settings-section">
      <div className="section-title">
        <h2>Google Cloud 云主机</h2>
      </div>
      <p className="quiet-text">
        远程服务器里的 Google Cloud 云主机用这台电脑上已登录的 gcloud
        只读查询开关机状态和预算。这两项只存在这台电脑上，不随账号同步。
      </p>
      <label className="field">
        <span>gcloud 位置</span>
        <select
          aria-label="gcloud 位置"
          value={program}
          disabled={saving}
          onChange={(event) => choose({ program: event.target.value })}
        >
          <option value="auto">自动查找</option>
          {setup.programs.map((item) => (
            <option key={item.id} value={item.id} translate="no">
              {item.path}
            </option>
          ))}
        </select>
        <small translate={setup.found ? 'no' : undefined}>
          {setup.found
            ? withNames('正在使用 {0}', [setup.found])
            : '没找到 gcloud。先选配置目录（旁边的 google-cloud-sdk 会被找到），或选择它所在的位置。'}
        </small>
      </label>
      {pick && (
        <button
          type="button"
          className="button secondary tiny"
          disabled={saving}
          onClick={() => void run(() => pick('program'))}
        >
          选择其他位置…
        </button>
      )}
      <label className="field">
        <span>
          配置目录 <span className="field-en">CLOUDSDK_CONFIG</span>
        </span>
        <select
          aria-label="配置目录"
          value={config}
          disabled={saving}
          onChange={(event) => choose({ config: event.target.value })}
        >
          <option value="default">gcloud 默认位置</option>
          {setup.configs.map((item) => (
            <option key={item.id} value={item.id} translate="no">
              {item.path}
            </option>
          ))}
        </select>
        <small>gcloud 登录信息所在的文件夹；默认用 gcloud 自己的位置。</small>
      </label>
      {pick && (
        <button
          type="button"
          className="button secondary tiny"
          disabled={saving}
          onClick={() => void run(() => pick('config'))}
        >
          选择文件夹…
        </button>
      )}
      {error && (
        <p className="inline-error" role="alert">
          {error}
        </p>
      )}
    </section>
  );
}
