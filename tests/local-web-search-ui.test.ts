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
  // The limit, plainly: only the model's short query leaves, and what could end up in it.
  assert.match(text(tree), /发出去的只有本地模型写的搜索词：每次最多 200 个字符，每轮最多 6\s*次/);
  assert.match(text(tree), /对话内容也可能被写进搜索词/);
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
  // A set address that does not work: searches fail, nothing goes to Wikipedia instead.
  status = {
    engine: 'searxng',
    url: 'http://nas.example:8888',
    problem: { reason: 'json-off', url: 'http://nas.example:8888' },
  };
  tree = await render({ localWebSearch: true, localSearchUrl: 'http://nas.example:8888' });
  assert.match(text(tree), /http:\/\/nas\.example:8888 的 SearXNG 没有打开 JSON 输出：搜索会失败，不会改用维基百科/);
  assert.doesNotMatch(text(tree), /正在用 SearXNG/);
  // A SearXNG found on this computer that failed: Wikipedia meanwhile.
  status = { engine: 'wikipedia', problem: { reason: 'failed', url: 'http://127.0.0.1:8888' } };
  tree = await render({ localWebSearch: true, localSearchUrl: '' });
  assert.match(text(tree), /http:\/\/127\.0\.0\.1:8888 的 SearXNG 刚才搜索失败，现在只搜维基百科/);
  status = { engine: 'wikipedia' };
  tree = await render({ localWebSearch: true });
  assert.match(text(tree), /没找到 SearXNG，现在只搜维基百科/);
  assert.doesNotMatch(text(tree), /「本机轮也关掉联网工具」打开时/);
  // On, but local turns are kept away from online tools: Settings says those turns do not search.
  tree = await render({ localWebSearch: true, localTurnOfflineTools: true });
  assert.match(text(tree), /「本机轮也关掉联网工具」打开时，只选本地模型的这一轮不搜索。/);
  harness.unmount();
});

test('Settings warns when the SearXNG address sends the query unencrypted to another machine', async () => {
  const harness = uiHarness(await uiBundle('src/ui/LocalWebSearchSettings.tsx'));
  const props = (localSearchUrl: string) => ({
    settings: { localWebSearch: true, localSearchUrl },
    api: async () => ({ engine: 'searxng', url: localSearchUrl }),
    reload: async () => {},
    notify: () => {},
  });
  const warned = (address: string) =>
    !!findNode(harness.render('LocalWebSearchSettings', props(address)), (node: UiNode) =>
      Object.hasOwn(node.props ?? {}, 'data-plain-http'),
    );
  assert.equal(warned('http://nas.example:8888'), true);
  assert.equal(warned('http://192.168.1.20:8080'), true);
  for (const safe of [
    'https://search.example',
    'http://127.0.0.1:8888',
    'http://localhost:8080',
    'http://[::1]:8888',
    '',
  ])
    assert.equal(warned(safe), false, safe);
  assert.match(
    text(harness.render('LocalWebSearchSettings', props('http://nas.example:8888'))),
    /这个地址用 http：搜索词会不加密地经过网络/,
  );
  harness.unmount();
});
