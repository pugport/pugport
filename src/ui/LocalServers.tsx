import { localServerIdleStopDefault, type LocalServerView } from '../shared/api-providers';
import { localModelValue, ollamaCloudModel, readLocalModelValue, sameLocalModel } from '../shared/local-models';
import type { AppState, LocalModelChoice, Settings } from '../shared/types';
import { shownName, withNames } from './i18n';
import type { Api, Notice } from './Workspace';
import { saveSettings } from './settings-permissions';
import { readsImagesTitle } from './model-options';
import { LocalWebSearchSettings } from './LocalWebSearchSettings';

export function LocalServerNote({ view, down, onStop }: { view: LocalServerView; down: boolean; onStop?: () => void }) {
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
      {!down && view.startedByPugPort && onStop && (
        <button type="button" className="button quiet tiny" onClick={onStop}>
          现在关闭
        </button>
      )}
    </>
  );
}

const idleChoices: [number, string][] = [
  [2, '2 分钟'],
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
        <h2>本地模型服务</h2>
      </div>
      <label className="setting-row">
        <span className="setting-label">
          需要时自动启动本地模型服务
          <small>
            只有真的要用时才启动：给本机模型发消息、本地脱敏的消息、--local 或检查来源。打开开关、选模型都不会启动它。
            用这台 Mac 上已装好的 oMLX、Ollama 或 LM Studio，不会安装任何东西。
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

/** The settings route reads null as "no default"; undefined would not be sent at all. */
const clearDefault = { defaultLocalModel: null } as unknown as Partial<Settings>;

/**
 * Settings › Local models: the local model cards this computer found (oMLX, Ollama, LM Studio), their models, which
 * of them the composer lists under Local models, and the one listed first.
 */
export function LocalModelSettings({
  state,
  api,
  reload,
  notify,
}: {
  state: Pick<AppState, 'apiProviders' | 'runtimes' | 'settings'> & {
    app?: Pick<AppState['app'], 'localModelSources'>;
  };
  api: Api;
  reload: () => Promise<void>;
  notify: (notice: Notice) => void;
}) {
  const cards = (state.apiProviders ?? []).filter((provider) => provider.onThisComputer);
  const shown = state.settings.localModelsShown ?? [];
  const chosen = state.settings.defaultLocalModel;
  const modelLabel = ({ runtimeId, model }: LocalModelChoice) =>
    state.runtimes.find((runtime) => runtime.id === runtimeId)?.models.find((item) => item.id === model)?.label ??
    model;
  const cardLabel = (id: string) => shownName(cards.find((card) => card.targetId === id)?.label ?? id);
  async function save(work: () => Promise<unknown>) {
    try {
      await work();
      await reload();
    } catch (error) {
      notify({ tone: 'error', message: error instanceof Error ? error.message : String(error) });
    }
  }
  const show = (choice: LocalModelChoice, on: boolean) =>
    save(async () => {
      const card = cards.find((item) => item.targetId === choice.runtimeId);
      // A card found by itself starts off; showing one of its models turns it on, or the composer could not list it.
      if (on && card && !card.enabled)
        await api(`/api/targets/${encodeURIComponent(card.targetId)}`, { enabled: true }, 'PATCH');
      await saveSettings(api, state.settings, {
        localModelsShown: on
          ? [...shown.filter((item) => !sameLocalModel(item, choice)), choice]
          : shown.filter((item) => !sameLocalModel(item, choice)),
        ...(!on && sameLocalModel(chosen, choice) ? clearDefault : {}),
      });
    });
  return (
    <section className="panel settings-section local-model-settings" data-settings-item="local-models">
      <div className="section-title">
        <h2>本地模型</h2>
      </div>
      <p className="quiet-text">
        {state.app?.localModelSources
          ? '打开的模型会出现在对话框的执行器列表里，单独成一组“本地模型”。只选本地模型时，这一轮的模型全部在本机：不用线上模型；除非打开下面的「本机搜索」，也不联网搜索。'
          : '打开的模型会出现在对话框的执行器列表里，单独成一组“本地模型”。只选本地模型时，这一轮的模型全部在本机：不用线上模型，也不联网搜索。'}
      </p>
      <label className="setting-row">
        <span className="setting-label">
          本机轮也关掉联网工具
          <small>
            默认关闭：只选本地模型时，MCP、连接器、GitHub、远程服务器和自己装的扩展工具仍可用，它们会连到别的机器。打开后，这一轮只用留在本机的工具。
          </small>
        </span>
        <span className="switch">
          <input
            type="checkbox"
            data-local-offline-tools
            checked={state.settings.localTurnOfflineTools === true}
            onChange={(event) =>
              void save(() => saveSettings(api, state.settings, { localTurnOfflineTools: event.target.checked }))
            }
          />
          <span />
        </span>
      </label>
      {/* macOS only, with the other local model features. */}
      {state.app?.localModelSources && (
        <LocalWebSearchSettings settings={state.settings} api={api} reload={reload} notify={notify} />
      )}
      {!cards.length && (
        <p className="quiet-text" role="status">
          {state.app?.localModelSources
            ? '还没发现本地模型服务。装好并打开 oMLX、Ollama 或 LM Studio 后，PugPort 会自动发现。'
            : '还没发现本地模型服务。装好并打开 Ollama 或 LM Studio 后，PugPort 会自动发现。'}
        </p>
      )}
      {cards.map((card) => {
        const runtime = state.runtimes.find((item) => item.id === card.targetId);
        // Ollama's cloud models run on ollama.com: they are not offered as local models.
        const cloud = (runtime?.models ?? []).filter((item) => card.preset === 'ollama' && ollamaCloudModel(item.id));
        const models = (runtime?.models ?? []).filter((item) => !cloud.includes(item));
        return (
          <div className="local-model-card" key={card.targetId} data-local-card={card.targetId}>
            <div className="setting-row">
              <span className="setting-label">
                <strong translate="no">{shownName(card.label)}</strong>
                <small>{models.length ? `${models.length} 个模型` : '没有在运行，暂时列不出它的模型'}</small>
                {!!cloud.length && (
                  <small>{`另有 ${cloud.length} 个 Ollama 云端模型，在 ollama.com 上运行，不列在这里。`}</small>
                )}
                {card.localServer && (
                  <LocalServerNote
                    view={card.localServer}
                    down={runtime?.installed === false}
                    onStop={() => void save(() => api('/api/local-models/stop', {}))}
                  />
                )}
              </span>
            </div>
            {models.map((model) => {
              const choice = { runtimeId: card.targetId, model: model.id };
              return (
                <label className="setting-row local-model-row" key={model.id}>
                  <span className="setting-label">
                    <span translate="no">{model.label}</span>
                    {runtime?.local === true && model.imageInput === true && (
                      <small data-reads-images title={readsImagesTitle}>
                        能看图
                      </small>
                    )}
                  </span>
                  <span className="switch">
                    <input
                      type="checkbox"
                      data-names
                      data-local-model={localModelValue(choice)}
                      aria-label={withNames('在对话框里列出 {0}', [model.label])}
                      checked={shown.some((item) => sameLocalModel(item, choice))}
                      onChange={(event) => void show(choice, event.target.checked)}
                    />
                    <span />
                  </span>
                </label>
              );
            })}
          </div>
        );
      })}
      {shown.length > 0 && (
        <label className="field">
          <span>默认本地模型</span>
          <select
            aria-label="默认本地模型"
            value={chosen && shown.some((item) => sameLocalModel(item, chosen)) ? localModelValue(chosen) : ''}
            onChange={(event) =>
              void save(() => {
                const picked = readLocalModelValue(event.target.value);
                return saveSettings(api, state.settings, picked ? { defaultLocalModel: picked } : clearDefault);
              })
            }
          >
            <option value="">列表里的第一个</option>
            {shown.map((choice) => (
              <option key={localModelValue(choice)} value={localModelValue(choice)} translate="no">
                {`${cardLabel(choice.runtimeId)} · ${modelLabel(choice)}`}
              </option>
            ))}
          </select>
          <small>
            {state.app?.localModelSources
              ? '对话框里排在本地模型一组的最前面；pugport --local 也用它。'
              : '对话框里排在本地模型一组的最前面。'}
          </small>
        </label>
      )}
    </section>
  );
}
