import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import { localModelValue } from '../src/shared/local-models.ts';
import { findNode, uiBundle, uiHarness, type UiNode } from './helpers/ui-harness.ts';

let workspaceCode: string;
let settingsCode: string;
before(async () => {
  workspaceCode = await uiBundle('src/ui/Workspace.tsx');
  settingsCode = await uiBundle('src/ui/LocalServers.tsx');
});

const target = (id: string, provider: string, label: string) => ({
  id,
  provider,
  label,
  enabled: true,
  command: 'fixture',
  environment: 'native',
});
const runtime = (id: string, provider: string, label: string, models: string[]) => ({
  id,
  provider,
  label,
  status: 'ready',
  models: models.map((model) => ({ id: model, label: model.split('/').at(-1), efforts: [] })),
});
const qwen = { runtimeId: 'omlx', model: 'pugport-omlx/qwen' };
const gemma = { runtimeId: 'omlx', model: 'pugport-omlx/gemma' };
const llama = { runtimeId: 'ollama', model: 'pugport-ollama/llama3' };
const ollamaCloud = { runtimeId: 'ollama', model: 'pugport-ollama/gemma4:cloud' };
const state = {
  targets: [
    target('codex', 'codex', 'Codex'),
    target('deepseek', 'pi', 'DeepSeek'),
    target('omlx', 'pi', 'oMLX'),
    { ...target('lan', 'pi', 'Ollama on the LAN'), apiProvider: 'ollama' },
    { ...target('ollama', 'pi', 'Ollama'), apiProvider: 'ollama' },
  ],
  runtimes: [
    runtime('codex', 'codex', 'Codex', ['gpt-5.5']),
    runtime('deepseek', 'pi', 'DeepSeek', ['deepseek-chat']),
    runtime('omlx', 'pi', 'oMLX', [qwen.model, gemma.model]),
    runtime('lan', 'pi', 'Ollama on the LAN', ['pugport-ollama/llama3']),
    runtime('ollama', 'pi', 'Ollama', [llama.model, ollamaCloud.model]),
  ],
  apiProviders: [
    { targetId: 'deepseek', preset: 'deepseek', label: 'DeepSeek', enabled: true, local: false },
    { targetId: 'omlx', preset: 'omlx', label: 'oMLX', enabled: true, local: true, onThisComputer: true },
    // A local preset synced from another computer, pointing at that computer's address.
    { targetId: 'lan', preset: 'ollama', label: 'Ollama on the LAN', enabled: true, local: true },
    { targetId: 'ollama', preset: 'ollama', label: 'Ollama', enabled: true, local: true, onThisComputer: true },
  ],
  settings: { localModelsShown: [qwen, gemma, ollamaCloud], defaultLocalModel: gemma },
};
function all(tree: unknown, check: (node: UiNode) => boolean, found: UiNode[] = []): UiNode[] {
  if (Array.isArray(tree)) for (const item of tree) all(item, check, found);
  else if (tree && typeof tree === 'object' && 'props' in (tree as UiNode)) {
    if (check(tree as UiNode)) found.push(tree as UiNode);
    all((tree as UiNode).props?.children, check, found);
  }
  return found;
}
const text = (node: unknown): string =>
  typeof node === 'string' || typeof node === 'number'
    ? String(node)
    : Array.isArray(node)
      ? node.map(text).join('')
      : node && typeof node === 'object'
        ? text((node as UiNode).props?.children)
        : '';

test('the composer lists cloud and local choices apart, with the models turned on in Settings, default first', () => {
  const harness = uiHarness(workspaceCode);
  const picks: [string, string | undefined][] = [];
  const render = (selection: string, model = '') =>
    harness.render('WorkspaceExecutionFields', {
      state,
      policy: 'cli-first',
      selection,
      model,
      onSelection: (value: string, picked?: string) => picks.push([value, picked]),
      onModel() {},
    });
  const tree = render('');
  const groups = all(tree, (node) => node.type === 'optgroup');
  assert.deepEqual(
    groups.map((group) => [group.props['data-group'], group.props.label]),
    [
      ['cli', '线上 · CLI 订阅'],
      ['api', '线上 · API 按量'],
      ['local', '本地模型'],
    ],
  );
  const local = groups.find((group) => group.props['data-group'] === 'local')!;
  assert.deepEqual(
    all(local, (node) => node.type === 'option').map((option) => [option.props.value, text(option)]),
    [
      [localModelValue(gemma), 'oMLX · gemma'],
      [localModelValue(qwen), 'oMLX · qwen'],
      ['omlx', 'oMLX'],
      ['ollama', 'Ollama'],
    ],
    'an Ollama cloud model is no local choice',
  );
  assert.deepEqual(
    all(groups[1], (node) => node.type === 'option').map((option) => option.props.value),
    ['deepseek', 'lan'],
    'a local preset at another address is online',
  );
  assert.ok(!all(groups[1], (node) => node.type === 'option').some((option) => option.props.value === 'omlx'));
  const executor = findNode(tree, (node) => node.props?.ariaLabel === '任务执行器')!;
  executor.props.onChange(localModelValue(qwen));
  executor.props.onChange('codex');
  assert.deepEqual(picks, [
    ['omlx', qwen.model],
    ['codex', undefined],
  ]);
  assert.equal(
    findNode(tree, (node) => node.props?.['data-local-turn'] !== undefined),
    undefined,
  );
  const pinned = render('omlx', qwen.model);
  assert.equal(findNode(pinned, (node) => node.props?.ariaLabel === '任务执行器')!.props.value, localModelValue(qwen));
  assert.match(
    text(findNode(pinned, (node) => node.props?.['data-local-turn'] !== undefined)),
    /这一轮的模型全部在本机：不用线上模型、不联网搜索；MCP、连接器和 GitHub 这类联网工具仍可用。/,
  );
  // With 本机搜索 on, the line says what leaves: only search keywords; with online tools off too, nothing is searched.
  const searching = (settings: Record<string, unknown>) =>
    text(
      findNode(
        harness.render('WorkspaceExecutionFields', {
          state: { ...state, app: { localModelSources: true }, settings: { ...state.settings, ...settings } },
          policy: 'cli-first',
          selection: 'omlx',
          model: qwen.model,
          onSelection() {},
          onModel() {},
        }),
        (node) => node.props?.['data-local-turn'] !== undefined,
      ),
    );
  assert.match(searching({ localWebSearch: true }), /本机搜索已打开，只有搜索关键词会发给搜索引擎/);
  assert.match(searching({ localWebSearch: true, localTurnOfflineTools: true }), /不联网搜索，联网工具也已关掉/);
  // Elsewhere than macOS the switch does nothing, so the line keeps saying nothing is searched.
  assert.match(
    text(
      findNode(
        harness.render('WorkspaceExecutionFields', {
          state: { ...state, settings: { ...state.settings, localWebSearch: true } },
          policy: 'cli-first',
          selection: 'omlx',
          model: qwen.model,
          onSelection() {},
          onModel() {},
        }),
        (node) => node.props?.['data-local-turn'] !== undefined,
      ),
    ),
    /不用线上模型、不联网搜索；/,
  );
  // A model not turned on is still the card in the list, with its model in the model chip.
  assert.equal(
    findNode(render('omlx', 'pugport-omlx/other'), (node) => node.props?.ariaLabel === '任务执行器')!.props.value,
    'omlx',
  );
  assert.equal(
    findNode(render('codex'), (node) => node.props?.['data-local-turn'] !== undefined),
    undefined,
  );
  assert.ok(findNode(render('ollama', llama.model), (node) => node.props?.['data-local-turn'] !== undefined));
  assert.equal(
    findNode(render('ollama', ollamaCloud.model), (node) => node.props?.['data-local-turn'] !== undefined),
    undefined,
    'an Ollama cloud model runs on ollama.com',
  );
  assert.equal(
    findNode(render('lan'), (node) => node.props?.['data-local-turn'] !== undefined),
    undefined,
  );
});

test('Settings lists the local cards and their models; turning one on shows it in the composer and can make it default', async () => {
  const harness = uiHarness(settingsCode);
  const calls: [string, unknown, string | undefined][] = [];
  const props = {
    state: {
      ...state,
      apiProviders: [{ ...state.apiProviders[1], enabled: false }],
      settings: { localModelsShown: [qwen], defaultLocalModel: undefined },
      app: { localModelSources: true },
    },
    api: async (path: string, body: unknown, method?: string) => {
      calls.push(JSON.parse(JSON.stringify([path, body, method])));
      return {};
    },
    reload: async () => {},
    notify: (notice: unknown) => assert.fail(JSON.stringify(notice)),
  };
  const tree = harness.render('LocalModelSettings', props);
  assert.match(text(tree), /本地模型/);
  assert.match(text(tree), /2 个模型/);
  const switches = all(tree, (node) => node.type === 'input' && node.props['data-local-model'] !== undefined);
  assert.deepEqual(
    switches.map((input) => [input.props['data-local-model'], input.props.checked]),
    [
      [localModelValue(qwen), true],
      [localModelValue(gemma), false],
    ],
  );
  switches[1]!.props.onChange({ target: { checked: true } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, [
    ['/api/targets/omlx', { enabled: true }, 'PATCH'],
    ['/api/settings', { localModelsShown: [qwen, gemma] }, 'PATCH'],
  ]);
  calls.length = 0;
  const select = findNode(tree, (node) => node.type === 'select' && node.props['aria-label'] === '默认本地模型')!;
  assert.deepEqual(
    all(select, (node) => node.type === 'option').map((option) => option.props.value),
    ['', localModelValue(qwen)],
  );
  select.props.onChange({ target: { value: localModelValue(qwen) } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, [['/api/settings', { defaultLocalModel: qwen }, 'PATCH']]);
  calls.length = 0;
  switches[0]!.props.onChange({ target: { checked: false } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, [['/api/settings', { localModelsShown: [] }, 'PATCH']]);

  // 本机搜索 sits in this section, with these settings (its own test covers the switch, off by default).
  assert.match(text(tree), /除非打开下面的「本机搜索」，也不联网搜索/);
  const search = findNode(
    tree,
    (node) => typeof node.type === 'function' && /^LocalWebSearchSettings/.test((node.type as () => void).name),
  );
  assert.ok(search, 'the 本机搜索 switch is in Settings › Local models');
  assert.equal(search.props.settings, props.state.settings);
  assert.equal(search.props.settings.localWebSearch, undefined, 'never turned on');
  const offline = all(
    tree,
    (node) => node.type === 'input' && node.props['data-local-offline-tools'] !== undefined,
  )[0]!;
  assert.equal(offline.props.checked, false, 'off by default');
  calls.length = 0;
  offline.props.onChange({ target: { checked: true } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls, [['/api/settings', { localTurnOfflineTools: true }, 'PATCH']]);
  const withCloud = harness.render('LocalModelSettings', {
    ...props,
    state: { ...props.state, apiProviders: [state.apiProviders[3]] },
  });
  assert.deepEqual(
    all(withCloud, (node) => node.type === 'input' && node.props['data-local-model'] !== undefined).map(
      (input) => input.props['data-local-model'],
    ),
    [localModelValue(llama)],
  );
  assert.match(text(withCloud), /另有 1 个 Ollama 云端模型，在 ollama\.com 上运行，不列在这里。/);
  assert.match(text(tree), /pugport --local 也用它/);
  const none = harness.render('LocalModelSettings', {
    ...props,
    state: { ...props.state, apiProviders: [], app: { localModelSources: false } },
  });
  assert.match(text(none), /装好并打开 Ollama 或 LM Studio 后，PugPort 会自动发现/);
  const windows = harness.render('LocalModelSettings', {
    ...props,
    state: { ...props.state, settings: { localModelsShown: [qwen] }, app: { localModelSources: false } },
  });
  assert.match(text(windows), /对话框里排在本地模型一组的最前面。/);
  assert.doesNotMatch(text(windows), /--local/, '--local is macOS only');
  // 本机搜索 is macOS only too: no switch, and the intro does not point to one.
  assert.equal(
    findNode(
      windows,
      (node) => typeof node.type === 'function' && /^LocalWebSearchSettings/.test((node.type as () => void).name),
    ),
    undefined,
  );
  assert.doesNotMatch(text(windows), /本机搜索/);
  assert.doesNotMatch(text(none), /oMLX/);
});

test('a local model whose own server says it reads images is marked in the local group and in Settings, and only there', () => {
  const seeing = {
    ...state,
    runtimes: state.runtimes.map((item) =>
      item.id === 'omlx'
        ? {
            ...item,
            local: true,
            models: item.models.map((model) => (model.id === qwen.model ? { ...model, imageInput: true } : model)),
          }
        : item,
    ),
  };
  const options = all(
    uiHarness(workspaceCode).render('WorkspaceExecutionFields', {
      state: seeing,
      policy: 'cli-first',
      selection: '',
      model: '',
      onSelection() {},
      onModel() {},
    }),
    (node) => node.type === 'option' && node.props['data-local-model'] !== undefined,
  );
  assert.deepEqual(
    options.map((option) => [text(option), !!option.props['data-reads-images']]),
    [
      ['oMLX · gemma', false],
      ['oMLX · qwen · 能看图', true],
    ],
  );
  const settings = (runtimes: typeof seeing.runtimes) =>
    all(
      uiHarness(settingsCode).render('LocalModelSettings', {
        state: { ...seeing, runtimes, apiProviders: [state.apiProviders[1]], app: { localModelSources: true } },
        api: async () => ({}),
        reload: async () => {},
        notify() {},
      }),
      (node) => node.props['data-reads-images'] !== undefined,
    ).map(text);
  assert.deepEqual(settings(seeing.runtimes), ['能看图']);
  // The server's word counts only for a card on this computer.
  assert.deepEqual(
    settings(seeing.runtimes.map((item) => (item.id === 'omlx' ? { ...item, local: false } : item))),
    [],
  );
});

test('resending a message sends the composer’s current choice for that chat, and nothing when it never chose', async () => {
  const code = await uiBundle('src/ui/MessageBranchActions.tsx');
  for (const saved of [JSON.stringify({ runtimeId: 'omlx', model: qwen.model, effort: '', mode: 'auto' }), undefined]) {
    const calls: unknown[] = [];
    const harness = uiHarness(code, {
      localStorage: {
        getItem: (key: string) => (key === 'comborunner.composer-selection.v2:chat' ? (saved ?? null) : null),
        setItem() {},
      },
    });
    const tree = harness.render('MessageBranchActions', {
      message: { id: 'message', conversationId: 'chat', role: 'user', content: 'Again.', createdAt: '' },
      api: async (path: string, body: unknown) => {
        calls.push(JSON.parse(JSON.stringify([path, body])));
        return {};
      },
      notify: (notice: unknown) => assert.fail(JSON.stringify(notice)),
      onConversation() {},
      onEdit() {},
      lastUserMessage: true,
    });
    findNode(tree, (node) => node.props?.['aria-label'] === '重新发送')!.props.onClick();
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(calls, [
      [
        '/api/conversations/chat/messages/message/resend',
        saved ? { selection: { runtimeId: 'omlx', model: qwen.model, effort: '' } } : {},
      ],
    ]);
  }
});
