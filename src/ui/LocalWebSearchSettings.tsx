import { useEffect, useState } from 'react';
import { isLoopbackUrl } from '../shared/api-providers';
import type { Settings } from '../shared/types';
import { withNames } from './i18n';
import type { Api, Notice } from './Workspace';
import { saveSettings } from './settings-permissions';

type SearchStatus = {
  engine: 'searxng' | 'wikipedia';
  url?: string;
  problem?: { reason: 'unreachable' | 'not-searxng' | 'json-off' | 'failed'; url: string };
};
/** A SearXNG found on this computer that stopped working: searches go to Wikipedia meanwhile. */
const problemText = {
  unreachable: '连不上 {0}，现在只搜维基百科。',
  'not-searxng': '{0} 不像 SearXNG，现在只搜维基百科。',
  'json-off': '{0} 的 SearXNG 没有打开 JSON 输出，现在只搜维基百科。',
  failed: '{0} 的 SearXNG 刚才搜索失败，现在只搜维基百科。',
} as const;
/** The address the owner set does not work: searches fail, and nothing goes to Wikipedia instead. */
const setProblemText = {
  unreachable: '连不上 {0}：搜索会失败，不会改用维基百科。',
  'not-searxng': '{0} 不像 SearXNG：搜索会失败，不会改用维基百科。',
  'json-off': '{0} 的 SearXNG 没有打开 JSON 输出：搜索会失败，不会改用维基百科。',
  failed: '{0} 的 SearXNG 刚才搜索失败：设了地址就只用它，不会改用维基百科。',
} as const;
/** A typed address that sends the search words unencrypted across the network. */
const plainHttpElsewhere = (value: string) => {
  try {
    return new URL(value.trim()).protocol === 'http:' && !isLoopbackUrl(value.trim());
  } catch {
    return false;
  }
};

/**
 * Settings › Local models › Local web search: off unless the owner turns it on. Only the keywords the local model
 * picks go to the owner's SearXNG, or to Wikipedia when none answers; pages are read on this computer.
 */
export function LocalWebSearchSettings({
  settings,
  api,
  reload,
  notify,
}: {
  settings: Pick<Settings, 'localWebSearch' | 'localSearchUrl' | 'localTurnOfflineTools'>;
  api: Api;
  reload: () => Promise<void>;
  notify: (notice: Notice) => void;
}) {
  const on = settings.localWebSearch === true;
  const [address, setAddress] = useState(settings.localSearchUrl ?? '');
  const [status, setStatus] = useState<SearchStatus>();
  useEffect(() => setAddress(settings.localSearchUrl ?? ''), [settings.localSearchUrl]);
  useEffect(() => {
    if (!on) return;
    let live = true;
    api<SearchStatus>('/api/local-web-search')
      .then((next) => live && setStatus(next))
      .catch(() => live && setStatus(undefined));
    return () => {
      live = false;
    };
  }, [api, on, settings.localSearchUrl]);
  async function save(next: Partial<Settings>) {
    try {
      await saveSettings(api, settings, next);
      await reload();
    } catch (error) {
      notify({ tone: 'error', message: error instanceof Error ? error.message : String(error) });
    }
  }
  return (
    <div className="local-web-search" data-settings-item="local-web-search">
      <label className="setting-row">
        <span className="setting-label">
          本机搜索
          <small>
            只选本地模型时，让它在需要时联网搜索。发出去的只有本地模型写的搜索词：每次最多 200 个字符，每轮最多 6
            次。设了 SearXNG 地址就只发给它；没设时用这台电脑上的
            SearXNG，没有就用维基百科。网页在这台电脑上读取，不经过任何线上模型，也不用
            Key。搜索词是模型写的：模型出错，或读到的网页里藏了指令时，对话内容也可能被写进搜索词。
          </small>
        </span>
        <span className="switch">
          <input
            type="checkbox"
            aria-label="本机搜索"
            checked={on}
            onChange={(event) => void save({ localWebSearch: event.target.checked })}
          />
          <span />
        </span>
      </label>
      {on && settings.localTurnOfflineTools === true && (
        <p className="quiet-text" role="status" data-local-search-offline>
          「本机轮也关掉联网工具」打开时，只选本地模型的这一轮不搜索。
        </p>
      )}
      {on && (
        <>
          <label className="field">
            <span>SearXNG 地址</span>
            <input
              type="url"
              aria-label="SearXNG 地址"
              placeholder="留空：在这台电脑上找（端口 8888、8080）"
              value={address}
              onChange={(event) => setAddress(event.target.value)}
              onBlur={() => {
                if (address.trim() !== (settings.localSearchUrl ?? '')) void save({ localSearchUrl: address.trim() });
              }}
            />
            <small>SearXNG 要打开 JSON 输出：在它的 settings.yml 的 search.formats 里加上 json。</small>
            {plainHttpElsewhere(address) && (
              <small role="note" data-plain-http>
                这个地址用 http：搜索词会不加密地经过网络。最好用 https，或在这台电脑上运行 SearXNG。
              </small>
            )}
          </label>
          {status && (
            <p className="quiet-text" role="status" data-names>
              {status.problem
                ? withNames(
                    (status.engine === 'searxng' ? setProblemText : problemText)[status.problem.reason] ??
                      problemText.failed,
                    [status.problem.url],
                  )
                : status.engine === 'searxng'
                  ? withNames('正在用 SearXNG：{0}', [status.url ?? ''])
                  : '没找到 SearXNG，现在只搜维基百科。想搜全网，在这台电脑上运行 SearXNG 并打开它的 JSON 输出。'}
            </p>
          )}
        </>
      )}
    </div>
  );
}
