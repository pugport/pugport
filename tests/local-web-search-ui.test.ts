import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findNode, nextTurn, text, uiBundle, uiHarness, type UiNode } from './helpers/ui-harness.ts';

test('Settings: local search is off by default, says only keywords leave, and names the engine in use', async () => {
  const harness = uiHarness(await uiBundle('src/ui/LocalWebSearchSettings.tsx'));
  const saved: unknown[] = [];
  let status: unknown = { engine: 'searxng', url: 'http://127.0.0.1:8888' };
  const api = async (path: string, body?: unknown, method?: string) => {
    if (path === '/api/local-web-search') return status;
    saved.push(JSON.parse(JSON.stringify({ path, body, method })));
    return {};
  };
  const render = async (settings: Record<string, unknown>) => {
    const props = { settings, api, reload: async () => {}, notify: () => {} };
    harness.render('LocalWebSearchSettings', props);
    await nextTurn();
    return harness.render('LocalWebSearchSettings', props);
  };
  const toggle = (tree: unknown) =>
    findNode(tree, (node: UiNode) => node.type === 'input' && node.props['aria-label'] === '本机搜索')!;
  let tree = await render({});
  assert.equal(toggle(tree).props.checked, false);
  assert.match(text(tree), /只有搜索关键词会发给搜索引擎/);
  assert.equal(
    findNode(tree, (node: UiNode) => node.props?.['aria-label'] === 'SearXNG 地址'),
    undefined,
  );
  await toggle(tree).props.onChange({ target: { checked: true } });
  assert.deepEqual(saved.pop(), { path: '/api/settings', body: { localWebSearch: true }, method: 'PATCH' });
  tree = await render({ localWebSearch: true });
  assert.match(text(tree), /正在用 SearXNG：http:\/\/127\.0\.0\.1:8888/);
  const field = findNode(tree, (node: UiNode) => node.props?.['aria-label'] === 'SearXNG 地址')!;
  field.props.onChange({ target: { value: ' http://nas.example:8888 ' } });
  tree = harness.render('LocalWebSearchSettings', {
    settings: { localWebSearch: true },
    api,
    reload: async () => {},
    notify: () => {},
  });
  await findNode(tree, (node: UiNode) => node.props?.['aria-label'] === 'SearXNG 地址')!.props.onBlur();
  assert.deepEqual(saved.pop(), {
    path: '/api/settings',
    body: { localSearchUrl: 'http://nas.example:8888' },
    method: 'PATCH',
  });
  status = { engine: 'wikipedia', problem: { reason: 'json-off', url: 'http://nas.example:8888' } };
  tree = await render({ localWebSearch: true, localSearchUrl: 'http://nas.example:8888' });
  assert.match(text(tree), /http:\/\/nas\.example:8888 的 SearXNG 没有打开 JSON 输出，现在只搜维基百科/);
  status = { engine: 'wikipedia' };
  tree = await render({ localWebSearch: true });
  assert.match(text(tree), /没找到 SearXNG，现在只搜维基百科/);
  assert.doesNotMatch(text(tree), /「本机轮也关掉联网工具」打开时/);
  // On, but local turns are kept away from online tools: Settings says those turns do not search.
  tree = await render({ localWebSearch: true, localTurnOfflineTools: true });
  assert.match(text(tree), /「本机轮也关掉联网工具」打开时，只选本地模型的这一轮不搜索。/);
  harness.unmount();
});
