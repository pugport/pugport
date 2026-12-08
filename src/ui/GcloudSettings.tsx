import { useEffect, useState } from 'react';
import type { GcloudSetup } from '../shared/remote-servers';
import type { Api } from './Workspace';
import { withNames } from './i18n';

/**
 * This computer's gcloud for the remote server list's Google Cloud VMs. Shown once a listed server has a `gcp` block
 * (or something is already set). Both values stay on this computer; only the desktop window can change them.
 */
export function GcloudSettings({ api }: { api: Api }) {
  const [setup, setSetup] = useState<GcloudSetup>();
  const [path, setPath] = useState('');
  const [configDir, setConfigDir] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const show = (value: GcloudSetup) => {
    setSetup(value);
    setPath(value.path ?? '');
    setConfigDir(value.configDir ?? '');
  };
  useEffect(() => {
    let live = true;
    api<GcloudSetup>('/api/remote-servers/gcloud', undefined, 'GET')
      .then((value) => {
        if (live && value && typeof value.needed === 'boolean') show(value);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [api]);
  if (!setup || (!setup.needed && !setup.path && !setup.configDir)) return null;
  const changed = path.trim() !== (setup.path ?? '') || configDir.trim() !== (setup.configDir ?? '');
  const save = async () => {
    setSaving(true);
    setError(undefined);
    try {
      show(
        await api<GcloudSetup>('/api/remote-servers/gcloud', { path: path.trim(), configDir: configDir.trim() }, 'PUT'),
      );
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : '没有保存，请重试。');
    } finally {
      setSaving(false);
    }
  };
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
        <input
          value={path}
          placeholder="自动查找"
          spellCheck={false}
          translate="no"
          onChange={(event) => setPath(event.target.value)}
        />
        <small translate={setup.found ? 'no' : undefined}>
          {setup.found
            ? withNames('正在使用 {0}', [setup.found])
            : '没找到 gcloud。填它的完整路径，例如 …/google-cloud-sdk/bin/gcloud。'}
        </small>
      </label>
      <label className="field">
        <span>
          配置目录 <span className="field-en">CLOUDSDK_CONFIG</span>
        </span>
        <input
          value={configDir}
          placeholder="gcloud 默认位置"
          spellCheck={false}
          translate="no"
          onChange={(event) => setConfigDir(event.target.value)}
        />
        <small>gcloud 登录信息所在的文件夹；留空用 gcloud 自己的默认位置。</small>
      </label>
      {error && (
        <p className="inline-error" role="alert">
          {error}
        </p>
      )}
      <button type="button" className="button secondary" disabled={saving || !changed} onClick={() => void save()}>
        保存
      </button>
    </section>
  );
}
