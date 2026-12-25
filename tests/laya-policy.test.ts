import assert from 'node:assert/strict';
import test from 'node:test';
import { layaPolicy } from '../src/server/laya-policy.ts';
import { chooseTier } from '../src/server/tier-choice.ts';
import { route } from '../src/server/routing.ts';
import { referencedBrief } from '../src/server/referenced-brief.ts';
import type { LayaChoices, LayaInference, LayaState } from '../src/shared/laya.ts';
import type { RuntimeTarget } from '../src/shared/types.ts';

const targets: RuntimeTarget[] = [
  { id: 'account-a', label: 'Muse', provider: 'codex', command: 'codex', enabled: true, environment: 'native' },
  { id: 'account-b', label: 'Nova Prime', provider: 'claude', command: 'claude', enabled: true, environment: 'native' },
];
const state = (message: string, extra: Partial<LayaState> = {}): LayaState => ({
  message,
  recent_context: '',
  reference_text: '',
  attachments: [],
  candidate_executors: [],
  ...extra,
});
const inference = (choices: Partial<LayaChoices> = {}): LayaInference => ({
  status: 'ok',
  reason: 'fixture',
  modelVersion: 'pugport-laya-v4',
  latencyMs: 1,
  choices: {
    task_type: 'coding',
    difficulty: 'complex',
    web_search: 'no',
    input_modality: 'text',
    document_read: 'no',
    media_output: 'none',
    project_access: 'write',
    run_commands: 'yes',
    browser_use: 'no',
    // Laya undecided: the deterministic text rules below are what these cases exercise.
    executor_intent: 'unclear',
    ...choices,
  },
});

test('creating a plan file with write access does not trigger unreadable-brief escalation', () => {
  const prompt = '新建 docs/plan.md 写下周计划';
  const policy = layaPolicy(
    state(prompt),
    inference({ difficulty: 'simple' }),
    { permissionMode: 'workspace-write', briefUnreadable: referencedBrief(prompt, process.cwd()) === null },
    targets,
  );
  assert.notEqual(policy.suggestedTier, 'strong');
  assert.notEqual(policy.needsAssessment, true);
});

test('compaction is provisional strong advice, never a trusted weak classification or permission grant', () => {
  for (const usage of [
    { input_compacted: true },
    { truncated: true },
    { source_compacted: true, message_truncated: false },
    { message_truncated: true, context_truncated: true },
    { input_compacted: true, compacted_fields: ['message'] },
    { input_compacted: true, compacted_fields: ['reference_text', 'recent_context'] },
    { message_truncated: false, compacted_fields: ['reference_text'] },
  ]) {
    const result = layaPolicy(
      state('不要修改文件。请研究训练和部署需要的设备。'),
      {
        ...inference({ difficulty: 'simple', task_type: 'automation', project_access: 'write' }),
        raw: { usage },
      },
      {},
      targets,
    );
    assert.equal(result.suggestedTier, 'strong');
    assert.equal(result.suggestedEffort, 'high');
    assert.equal(result.needsAssessment, true);
    assert.equal(result.category, undefined);
    assert.equal(result.permissionMode, 'read-only');
    assert.deepEqual(result.conflicts, []);
  }
});

test('compaction never overrides a manually selected model or effort', () => {
  const result = layaPolicy(
    state('A long research request'),
    {
      ...inference(),
      raw: { usage: { input_compacted: true } },
    },
    { model: 'chosen-model', effort: 'low' },
    targets,
  );
  assert.equal(result.suggestedTier, undefined);
  assert.equal(result.suggestedEffort, undefined);
});

test('multibyte transport overflow gets the same provisional protection as token compaction', () => {
  const result = layaPolicy(
    state('Explain the final requirement'),
    {
      status: 'fallback',
      reason: 'input_too_large',
      modelVersion: 'pugport-laya-v4',
      latencyMs: 0,
    },
    {},
    targets,
  );
  assert.equal(result.needsAssessment, true);
  assert.equal(result.suggestedTier, 'strong');
  assert.equal(result.suggestedEffort, 'high');
});

test('suggests category, tier and effort without granting execution or write permission', () => {
  const policy = layaPolicy(state('Implement the feature'), inference(), {}, targets);
  assert.equal(policy.category?.id, 'code');
  assert.equal(policy.suggestedTier, 'strong');
  assert.equal(policy.suggestedEffort, 'high');
  assert.equal(policy.permissionMode, undefined);
  assert.equal(policy.prohibitCommands, undefined);
  assert.equal(policy.runtimeId, undefined);
});

test('explicit UI selections are retained and conflicting text cannot reroute them', () => {
  const policy = layaPolicy(
    state('用Muse完成'),
    inference(),
    { runtimeId: 'account-b', model: 'pinned-model', effort: 'low' },
    targets,
  );
  assert.equal(policy.runtimeId, undefined);
  assert.ok(policy.conflicts.length);
  assert.equal(policy.suggestedTier, undefined);
  assert.equal(policy.suggestedEffort, undefined);
  assert.equal(policy.category?.id, 'code');
  const pinned = layaPolicy(state('实现功能'), inference(), { model: 'pinned-model', effort: 'low' }, targets);
  assert.equal(pinned.suggestedTier, undefined);
  assert.equal(pinned.suggestedEffort, undefined);
});

test('resolves current card labels, quoted names, IDs and renamed cards dynamically', () => {
  for (const prompt of ["用'Muse'完成", '让Muse运行', 'use account-a', '调用“Nova Prime”完成']) {
    assert.equal(
      layaPolicy(state(prompt), inference(), {}, targets).runtimeId,
      prompt.includes('Nova') ? 'account-b' : 'account-a',
    );
  }
  const renamed = targets.map((target) => ({ ...target, label: target.id === 'account-a' ? '夜航' : target.label }));
  assert.equal(layaPolicy(state('让夜航运行'), inference(), {}, renamed).runtimeId, 'account-a');
  assert.equal(layaPolicy(state('用Muse完成'), inference(), {}, renamed).runtimeId, undefined);
});

test('quoted sentences, code, references and previous context cannot assign executors', () => {
  for (const prompt of [
    '解释“让Muse运行”这句话',
    'Explain "use Muse".',
    '翻译让Muse运行这句话',
    '> 用Muse执行',
    '```text\nuse Muse\n```',
  ]) {
    assert.equal(
      layaPolicy(
        state(prompt, { reference_text: '用Muse执行', recent_context: '让Muse运行' }),
        inference(),
        {},
        targets,
      ).runtimeId,
      undefined,
    );
  }
  assert.equal(
    layaPolicy(state('这次正常实现', { recent_context: '只读，不要执行，让Muse运行' }), inference(), {}, targets)
      .permissionMode,
    undefined,
  );
  const corrected = layaPolicy(state('之前只读、不要执行、用Muse，这次改用Nova Prime实现'), inference(), {}, targets);
  assert.equal(corrected.permissionMode, undefined);
  assert.equal(corrected.prohibitCommands, undefined);
  assert.equal(corrected.runtimeId, 'account-b');
});

test('reassignment and exclusion are deterministic and do not contradict a fixed card', () => {
  for (const prompt of [
    '不要用Muse，改用Nova Prime',
    '不用Muse，交给Nova Prime',
    "don't use Muse, switch to Nova Prime",
  ]) {
    const policy = layaPolicy(state(prompt), inference(), {}, targets);
    assert.equal(policy.runtimeId, 'account-b');
    assert.deepEqual(policy.excludeRuntimeIds, ['account-a']);
  }
  const fixed = layaPolicy(state('不要用Muse'), inference(), { runtimeId: 'account-a' }, targets);
  assert.deepEqual(fixed.excludeRuntimeIds, ['account-a']);
  assert.ok(fixed.conflicts.length);
  const contractions = layaPolicy(state("don't use Muse, don't use Nova Prime"), inference(), {}, targets);
  assert.equal(contractions.runtimeId, undefined);
  assert.deepEqual(contractions.excludeRuntimeIds, ['account-a', 'account-b']);
});

test('conditional, hesitant, competing and ambiguous requests produce conflicts without executor suggestions', () => {
  for (const prompt of [
    '如果有空，用Muse完成',
    '也许让Muse来做',
    '用Muse还是Nova Prime',
    'use Muse or Nova Prime',
    '用Muse；用Nova Prime',
    '不要用Muse；用Muse',
  ]) {
    const policy = layaPolicy(state(prompt), inference(), {}, targets);
    assert.equal(policy.runtimeId, undefined, prompt);
    assert.ok(policy.conflicts.length, prompt);
    assert.equal(policy.category?.id, 'code', prompt);
    assert.equal(policy.suggestedTier, 'strong', prompt);
  }
  const duplicate = [...targets, { ...targets[0]!, id: 'account-c' }];
  assert.ok(layaPolicy(state("用'Muse'完成"), inference(), {}, duplicate).conflicts.length);
  const partial = targets.map((target, index) => ({ ...target, label: index ? 'Muse Two' : 'Muse One' }));
  assert.ok(layaPolicy(state('用Muse完成'), inference(), {}, partial).conflicts.length);
});

test('disabled, opted-out or provider-ambiguous executors are never selected', () => {
  assert.ok(
    layaPolicy(
      state('用Muse完成'),
      inference(),
      {},
      targets.map((target) => ({ ...target, enabled: false })),
    ).conflicts.length,
  );
  assert.ok(
    layaPolicy(
      state('用Muse完成'),
      inference(),
      {},
      targets.map((target) => ({ ...target, executionDisabledByUser: true })),
    ).conflicts.length,
  );
  // A service with several accounts names no card, but it does say whose: routing picks among them.
  const sameProvider = targets.map((target) => ({ ...target, provider: 'codex' as const }));
  const either = layaPolicy(state('use codex'), inference(), {}, sameProvider);
  assert.deepEqual([either.runtimeId, either.provider, either.conflicts], [undefined, 'codex', []]);
  assert.ok(layaPolicy(state('use codex'), inference(), { runtimeId: 'gone' }, sameProvider).conflicts.length);
});

test('explicit read-only and no-execution limits only narrow permissions', () => {
  const policy = layaPolicy(
    state('只读分析，不要实际执行任何命令'),
    inference(),
    { permissionMode: 'workspace-write' },
    targets,
  );
  assert.equal(policy.permissionMode, 'read-only');
  assert.equal(policy.prohibitCommands, true);
  assert.ok(policy.conflicts.length);
  assert.equal(policy.suggestedTier, undefined);
  const modelOnly = layaPolicy(
    state('分析问题'),
    inference({ project_access: 'read', run_commands: 'no' }),
    { permissionMode: 'read-only' },
    targets,
  );
  assert.equal(modelOnly.permissionMode, undefined);
  assert.equal(modelOnly.prohibitCommands, undefined);
  assert.equal(
    layaPolicy(state('只读'), inference(), { permissionMode: 'workspace-write', permissionReauthorized: true }, targets)
      .permissionMode,
    undefined,
  );
  assert.equal(
    layaPolicy(
      state('Do not edit any files'),
      inference(),
      { permissionMode: 'workspace-write', explicitWrite: true },
      targets,
    ).permissionMode,
    undefined,
  );
  const specific = layaPolicy(state('不要运行测试，但可以用命令读取文件'), inference(), {}, targets);
  assert.equal(specific.prohibitCommands, undefined);
  for (const message of ['不要修改 config.json，修改 src/task.ts', 'Do not edit config.json; update src/task.ts'])
    assert.equal(
      layaPolicy(state(message), inference(), { permissionMode: 'workspace-write' }, targets).permissionMode,
      undefined,
    );
  for (const message of ['给文件属性添加只读模式切换按钮', 'Implement a toggle for read-only mode']) {
    const feature = layaPolicy(state(message), inference(), {}, targets);
    assert.equal(feature.permissionMode, undefined);
    assert.deepEqual(feature.conflicts, []);
  }
  const conditional = layaPolicy(state('如果只读分析就不要运行测试'), inference(), {}, targets);
  assert.equal(conditional.permissionMode, undefined);
  assert.equal(conditional.prohibitCommands, undefined);
  assert.ok(conditional.conflicts.length);
});

test('explicit run and authenticated-browser requests reveal conflicting model judgments', () => {
  for (const prompt of ['运行测试', 'run the tests', '执行npm test']) {
    const policy = layaPolicy(state(prompt), inference({ run_commands: 'no' }), {}, targets);
    assert.ok(policy.conflicts.some((reason) => reason.includes('command')));
    assert.equal(policy.suggestedTier, undefined);
  }
  const prompt = '在已登录网页点击按钮';
  const browser = layaPolicy(state(prompt), inference(), {}, targets);
  assert.ok(browser.conflicts.some((reason) => reason.includes('browser')));
  assert.equal(browser.category, undefined);
  // The built-in judgment is no part of the advice that is dropped.
  const choice = chooseTier({ text: prompt });
  assert.equal(layaPolicy(state(prompt), inference(), { choice }, targets).suggestedTier, choice.why.tier);
});

test('attachments remain metadata, explicit opt-outs win and unsupported modality is not forced', () => {
  const attachments = [{ kind: 'image', name: 'fixture.png', mime_type: 'image/png' }];
  const neutral = layaPolicy(state('写一个函数', { attachments }), inference(), {}, targets);
  assert.equal(neutral.category?.id, 'code');
  assert.deepEqual(neutral.conflicts, []);
  const ignored = layaPolicy(state('忽略附件，写一个函数', { attachments }), inference(), {}, targets);
  assert.deepEqual(ignored.conflicts, []);
  const active = layaPolicy(state('分析这张图片', { attachments }), inference(), {}, targets);
  assert.ok(active.conflicts.some((reason) => reason.includes('modality')));
  assert.equal(active.category, undefined);
});

test('fallback keeps explicit limits but does not apply model suggestions or raw executor guesses', () => {
  const policy = layaPolicy(state('只读，用Muse完成'), { ...inference(), status: 'fallback' }, {}, targets);
  assert.equal(policy.permissionMode, 'read-only');
  assert.equal(policy.runtimeId, 'account-a');
  assert.equal(policy.category, undefined);
  const hallucinated = layaPolicy(state('比较两个执行器'), inference({ executor_intent: 'assign' }), {}, targets);
  assert.ok(hallucinated.conflicts.length);
  assert.equal(hallucinated.category?.id, 'code');
});

test('compacted judgments keep strong advice through executor conflicts and pins', () => {
  for (const result of [
    { ...inference(), status: 'fallback' as const, reason: 'warming', raw: { usage: { input_compacted: true } } },
    { ...inference(), raw: { usage: { input_compacted: true } } },
  ]) {
    const policy = layaPolicy(state('如果需要，用Muse完成'), result, {}, targets);
    assert.ok(policy.conflicts.length);
    assert.equal(policy.suggestedTier, 'strong');
    assert.equal(policy.suggestedEffort, 'high');
    assert.equal(policy.needsAssessment, true);
    const pinned = layaPolicy(state('实现'), result, { model: 'fixed', effort: 'low' }, targets);
    assert.equal(pinned.suggestedTier, undefined);
    assert.equal(pinned.suggestedEffort, undefined);
  }
});

test('disabled Laya leaves local classification and model selection unchanged without assessment', () => {
  const prompt = 'Rename a variable in one file.';
  const policy = layaPolicy(state(prompt), { ...inference(), status: 'fallback', reason: 'disabled' }, {}, targets);
  assert.equal(policy.needsAssessment, undefined);
  assert.equal(policy.category, undefined);
  assert.equal(policy.suggestedTier, undefined);
  assert.equal(policy.suggestedEffort, undefined);
  assert.equal(policy.applied, false);
  const picked = route(
    {
      prompt,
      kind: 'auto',
      projectPath: 'synthetic',
      suggestedTier: policy.suggestedTier,
      suggestedEffort: policy.suggestedEffort,
    },
    [
      {
        id: 'claude-fixture',
        provider: 'claude',
        label: 'Synthetic',
        environment: 'native',
        installed: true,
        status: 'ready',
        models: ['haiku', 'sonnet', 'opus'].map((id) => ({ id, label: id, efforts: ['low', 'medium', 'high'] })),
        capabilities: { execute: true, resume: true, cancel: true, approvals: true },
        quota: {
          status: 'known',
          source: 'synthetic',
          observedAt: new Date().toISOString(),
          windows: [
            {
              id: 'weekly',
              label: 'Weekly',
              usedPercent: 20,
              resetsAt: new Date(Date.now() + 86_400_000).toISOString(),
            },
          ],
        },
        refreshedAt: new Date().toISOString(),
      },
    ],
    {
      refreshSeconds: 60,
      reservePercent: 10,
      maxQuotaAgeSeconds: 180,
      preferCli: true,
      designProvider: 'claude',
      architectureProvider: 'codex',
      routineProvider: 'claude',
      unknownQuotaPolicy: 'manual-only',
      defaultProjectPath: 'synthetic',
      maxConcurrentRuns: 2,
    },
  );
  assert.deepEqual([picked.kind, picked.model, picked.effort], ['routine', 'haiku', 'low']);
});

test('an unreadable referenced brief gets strong/high and an assessment even with Laya off', () => {
  const policy = layaPolicy(
    state('请按 .design/brief-missing.md 实现'),
    { ...inference(), status: 'fallback', reason: 'disabled' },
    { briefUnreadable: true },
    targets,
  );
  assert.deepEqual([policy.needsAssessment, policy.suggestedTier, policy.suggestedEffort], [true, 'strong', 'high']);
  assert.match(policy.reasons.join('\n'), /referenced brief cannot be read/);
  const pinned = layaPolicy(state('x'), inference(), { briefUnreadable: true, model: 'opus', effort: 'low' }, targets);
  assert.deepEqual([pinned.suggestedTier, pinned.suggestedEffort], [undefined, undefined]);
});

test('without a model answer the built-in judgment sets tier and effort; explicit choices still win', () => {
  const cases = [
    ['Hello', 'light', 'low'],
    ['Implement a cache for the search page', 'standard', 'medium'],
  ] as const;
  for (const [status, reason] of [
    ['fallback', 'timeout'],
    ['fallback', 'warming'],
    ['skipped', 'rules'],
  ] as const)
    for (const [message, tier, effort] of cases) {
      const input = { choice: chooseTier({ text: message }) };
      const policy = layaPolicy(state(message), { ...inference(), status, reason }, input, targets);
      assert.deepEqual(
        [policy.suggestedTier, policy.suggestedEffort, policy.needsAssessment],
        [tier, effort, undefined],
      );
      assert.match(policy.reasons.join('\n'), /Built-in judgment/);
      assert.equal(policy.why?.tier, tier);
      const pinned = layaPolicy(
        state(message),
        { ...inference(), status, reason },
        { ...input, model: 'fixed', effort: 'low' },
        targets,
      );
      assert.deepEqual([pinned.suggestedTier, pinned.suggestedEffort], [undefined, undefined]);
    }
});

test('work of unknown size stays strong whatever the built-in judgment says', () => {
  const choice = chooseTier({ text: 'Hello' });
  for (const [result, input] of [
    [{ ...inference(), raw: { usage: { input_compacted: true } } }, { choice }],
    [
      { ...inference(), status: 'fallback' as const, reason: 'timeout' },
      { choice, briefUnreadable: true },
    ],
  ] as const) {
    const policy = layaPolicy(state('Hello'), result, input, targets);
    assert.deepEqual([policy.needsAssessment, policy.suggestedTier, policy.suggestedEffort], [true, 'strong', 'high']);
  }
});

test('cancelled, skipped and unknown judgments do not request fallback assessment', () => {
  for (const [status, reason] of [
    ['fallback', 'cancelled'],
    ['fallback', 'unknown'],
    ['skipped', 'incognito'],
    ['skipped', 'explicit-restriction'],
    ['skipped', 'queued-pending-judgment'],
    ['skipped', 'timeout'],
  ] as const) {
    const policy = layaPolicy(state('只读，不要运行命令'), { ...inference(), status, reason }, {}, targets);
    assert.equal(policy.needsAssessment, undefined, reason);
    assert.equal(policy.suggestedTier, undefined, reason);
    assert.equal(policy.suggestedEffort, undefined, reason);
    assert.equal(policy.category, undefined, reason);
    assert.equal(policy.permissionMode, 'read-only', reason);
    assert.equal(policy.prohibitCommands, true, reason);
  }
});

for (const reason of ['warming', 'starting', 'timeout', 'busy', 'cooldown', 'error', 'invalid_state']) {
  test(`Laya ${reason} falls back to the built-in judgment without a parallel assessment`, () => {
    const choice = chooseTier({ text: 'Implement a cache for the search page' });
    const policy = layaPolicy(state('Hello'), { ...inference(), status: 'fallback', reason }, { choice }, targets);
    assert.deepEqual(
      [policy.suggestedTier, policy.suggestedEffort, policy.needsAssessment],
      ['standard', 'medium', undefined],
    );
  });
}

test('a card named as the topic of a question is not assigned when Laya sees no executor instruction', () => {
  // Regression: asking when DeepSeek is cheapest pinned the paid DeepSeek card and blocked the reply.
  const cards: RuntimeTarget[] = [
    ...targets,
    {
      id: 'api-deepseek',
      label: 'DeepSeek',
      provider: 'pi',
      gateway: 'api',
      apiProvider: 'deepseek',
      command: 'pi',
      enabled: true,
      environment: 'native',
    },
  ];
  for (const intent of ['none', 'mention_only'] as const) {
    const policy = layaPolicy(
      state('DeepSeek是不是按照时间有价格区别啊？我什么时间段在伦敦使用DeepSeek才是最便宜的呢？'),
      inference({ task_type: 'conversation', executor_intent: intent }),
      {},
      cards,
    );
    assert.equal(policy.runtimeId, undefined);
    assert.deepEqual(policy.excludeRuntimeIds, []);
    // A card the user ruled out stays out, even when the model saw no instruction in the message.
    const banned = (message: string) =>
      layaPolicy(state(message), inference({ executor_intent: intent }), {}, cards).excludeRuntimeIds;
    assert.deepEqual(banned("Fix the login, but don't use DeepSeek"), ['api-deepseek']);
    assert.deepEqual(banned('为什么大家都不用 DeepSeek 了'), []);
    assert.deepEqual(banned("Don't use code blocks in the answer"), []);
  }
  const assigned = layaPolicy(
    state('这个问题用DeepSeek回答'),
    inference({ task_type: 'conversation', executor_intent: 'assign' }),
    {},
    cards,
  );
  assert.equal(assigned.runtimeId, 'api-deepseek');
  // No model was asked, the normal case: only a plain order picks or excludes a card.
  const alone = (message: string) =>
    layaPolicy(state(message), { ...inference(), status: 'skipped', reason: 'rules' }, {}, cards);
  for (const message of [
    '这个问题用DeepSeek回答',
    '這個問題用 DeepSeek 回答',
    '剩下的交给 DeepSeek',
    '用 DeepSeek 吧',
    'Please use DeepSeek to write the tests.',
    'Now switch to DeepSeek',
    '修一下登录，用 DeepSeek',
    '用 DeepSeek 看一下，为什么登录会报错',
    '用 DeepSeek 修一下登录',
    '让 DeepSeek 实现设置页',
    '把登录的问题交给 DeepSeek 处理',
    'Let DeepSeek answer this: what is a cache?',
    'Please have DeepSeek fix the login bug',
    'Utilise DeepSeek pour corriger ce bug',
    'Demande à DeepSeek de relire ce texte',
  ])
    assert.equal(alone(message).runtimeId, 'api-deepseek', message);
  for (const message of [
    'DeepSeek是不是按照时间有价格区别啊？我什么时间段在伦敦使用DeepSeek才是最便宜的呢？',
    '用 DeepSeek 写的那个页面改成蓝色',
    '用 DeepSeek API 写一个聊天机器人',
    'How do I use DeepSeek with a proxy?',
    'I use DeepSeek every day and it is slow',
    'Write a script that uses DeepSeek to summarise mail',
    '为什么大家都不用 DeepSeek 了',
    '用 DeepSeek 写代码多少钱',
    '我在用 DeepSeek，快捷键失灵了',
    '用 DeepSeek 生成的图片有点糊',
    '我用 DeepSeek 修过这个问题',
    '为什么不用 DeepSeek？',
    'Let DeepSeek know that I will be late',
    'You have DeepSeek and Claude available',
    'Comment utiliser DeepSeek pour corriger un bug ?',
  ]) {
    assert.equal(alone(message).runtimeId, undefined, message);
    assert.deepEqual(alone(message).excludeRuntimeIds, [], message);
  }
  for (const message of [
    "N'utilise pas DeepSeek pour ça",
    '这次不要用 DeepSeek',
    '修一下登录，不要用 DeepSeek 了',
    '别再用 DeepSeek 了，太慢',
    "Please don't use DeepSeek again. Summarize closures.",
    "Fix the login, but don't use DeepSeek",
    'Exclude DeepSeek from this task',
  ])
    assert.deepEqual(alone(message).excludeRuntimeIds, ['api-deepseek'], message);
});

test('without a model, words of code and maths are not taken for an executor', () => {
  const cards = (['claude', 'cursor', 'pi'] as const).map((provider): RuntimeTarget => ({
    ...targets[0]!,
    id: provider,
    provider,
    label: { claude: 'Claude', cursor: 'Cursor', pi: 'Pi' }[provider],
  }));
  const chosen = (message: string) =>
    layaPolicy(state(message), { ...inference(), status: 'skipped', reason: 'rules' }, {}, cards).runtimeId;
  for (const message of [
    'Rewrite the map call: use a for loop',
    'Use cursor: pointer on all buttons',
    '用 cursor 做分页，不要用 offset',
    'Use pi for the area of the circle',
  ])
    assert.equal(chosen(message), undefined, message);
  for (const message of [
    'Use Cursor to fix the login',
    'use cursor to fix the login',
    '让 cursor 修一下登录',
    '让 cursor 写一个登录页',
    'let cursor write the tests',
    '用 cursor 修一下登录',
    '用 cursor 继续',
  ])
    assert.equal(chosen(message), 'cursor', message);
  assert.equal(chosen('use claude for this'), 'claude');
  assert.equal(chosen('Use Claude to check whether the tests pass'), 'claude');
  assert.equal(chosen('Build a support bot, use Claude to classify the tickets'), undefined);
  const banned = (message: string, runtimeId?: string) =>
    layaPolicy(state(message), { ...inference(), status: 'skipped', reason: 'rules' }, { runtimeId }, cards)
      .excludeRuntimeIds;
  assert.deepEqual(banned("Don't use cursor: pointer on disabled buttons"), []);
  // What others do is no order.
  assert.deepEqual(banned('很多人已经不用 Claude 了，为什么？'), []);
  assert.deepEqual(banned('大家不要用 Claude'), ['claude']);
  assert.deepEqual(banned('分页不要用 cursor，用 offset', 'cursor'), []);
  assert.deepEqual(banned('这次不要用 cursor'), ['cursor']);
});

test('an order is heard however it is put, and words of code or of a text are not', () => {
  const card = (id: string, label: string, provider: RuntimeTarget['provider'], apiProvider?: string) => ({
    ...targets[0]!,
    id,
    label,
    provider,
    ...(apiProvider ? { apiProvider, gateway: 'api' as const } : {}),
  });
  const cards: RuntimeTarget[] = [
    card('codex', 'Codex', 'codex'),
    card('claude', 'Claude', 'claude'),
    card('grok', 'Grok', 'grok'),
    card('cursor', 'Cursor', 'cursor'),
    card('api-1', '智谱 GLM', 'pi', 'zai-cn'),
    card('api-2', 'Kimi（月之暗面）', 'pi', 'moonshot-cn'),
  ];
  const mine: RuntimeTarget[] = [card('max', 'Claude Max', 'claude'), card('job', 'Claude Work', 'claude')];
  const hear = (message: string, accounts = cards, runtimeId?: string) => {
    const policy = layaPolicy(
      state(message),
      { ...inference(), status: 'skipped', reason: 'rules' },
      { runtimeId },
      accounts,
    );
    return [policy.runtimeId ?? policy.provider ?? '', ...policy.excludeRuntimeIds].join(' ');
  };
  for (const [message, heard] of [
    ['Use Claude.', 'claude'],
    ['Use Claude Code to fix the login', 'claude'],
    ['Use Claude if possible', 'claude'],
    ['Only use Claude', 'claude'],
    ['Fix the login and use Claude for this', 'claude'],
    ['只用 Claude', 'claude'],
    ['最好用 Claude 来写', 'claude'],
    ['这个活交给 Claude 干', 'claude'],
    ['Use Claude and Codex to compare', ''],
    ['Use Claude or Codex', ''],
    ['Write a script to read my mail and use Claude to summarise it', ''],
    ['How do I fix the login and use Claude?', ''],
    ["Don't use Claude or Codex", ' claude codex'],
    ["Don't use Claude, Codex or Grok for this", ' claude codex grok'],
    ["Don't use Claude, Codex is better", ' claude'],
    ["Don't use Claude or Codex, use Grok", 'grok claude codex'],
    ['Don’t use Claude', ' claude'],
    ['Never use Claude for this', ' claude'],
    ["Don't let Claude touch it", ' claude'],
    ['别用 Claude 和 Codex', ' claude codex'],
    ['不要把这个交给 Claude', ' claude'],
    ['这次禁用 Claude', ' claude'],
    ['尽可能不要用 Claude', ' claude'],
    ["Maybe don't use Claude", ''],
    ['use cursor instead', 'cursor'],
    ['use cursor instead of offset pagination', ''],
    ['用 cursor 处理大结果集', ''],
    ['用 cursor 改一下登录', 'cursor'],
    ["Don't use cursor-based pagination", ''],
    ["Don't use Claude-specific syntax", ''],
    ["Don't use cursor-agent", ' cursor'],
    ['用智谱回答', 'api-1'],
    ['这次别用 glm', ' api-1'],
    ['use glm to fit the data', ''],
    ['用月之暗面翻译', 'api-2'],
    // The work may hold a question; asking about the account is no order.
    ['Use Claude to find out why the build is failing', 'claude'],
    ['用 Claude 看看哪里错了', 'claude'],
    ['用 Claude 说说什么是互斥锁', 'claude'],
    ['Let cursor move down a line on Enter', ''],
    ['let cursor handle this', 'cursor'],
    ['用 Claude 写代码多少钱', ''],
    ['Hand this to Codex: fix the login', 'codex'],
    ['Try again with Claude', 'claude'],
    ['Fix the login (use Claude)', 'claude'],
    ['Use Claude, not Codex', 'claude'],
    ['Use Grok 4.7 for this', 'grok'],
    ['Use GPT for this', 'codex'],
    ['把这个转给 Claude 处理', 'claude'],
    ['Passe ça à Claude', 'claude'],
    ["I don't want to use Claude", ' claude'],
    // A reason is no doubt.
    ["Don't use Claude, it might run out", ' claude'],
    ['If it fails, use Claude', ''],
    // A fault, a thing, a text to edit, a program that calls it.
    ['登录后还是不能用 Codex，日志如下', ''],
    ["Don't use Claude's name in the copy", ''],
    ["Don't use GPT-4 in the code", ''],
    ["Don't use Claude Opus, Sonnet is enough", ''],
    ['文档里不要用 Claude 这个词', ''],
    ["Please don't use cursor in the SQL", ''],
    ['把 README 里的 Codex 换成 Claude', ''],
    ['把模型换成 Claude', 'claude'],
    ['写一个脚本，调用 Claude 翻译文档', ''],
    // Endless spaces after a name once took seconds.
    [`use cursor${' '.repeat(49_000)}x`, ''],
  ] as const) {
    const started = performance.now();
    assert.equal(hear(message), heard, message.slice(0, 80));
    assert.ok(performance.now() - started < 500, message.slice(0, 80));
  }
  for (const [message, heard] of [
    ['Use Claude to fix the login', 'claude'],
    ['Use Claude Work to fix the login', 'job'],
    ["Don't use Claude", ' max job'],
    ["Don't use Claude Max", ' max'],
    // What the user added to a card's name may be just a word.
    ["Don't use max-width here", ''],
    ["Don't use work email", ''],
  ] as const)
    assert.equal(hear(message, mine), heard, message);
  // A card called by an everyday word answers to it as it is spelled, and is ruled out by nothing more than that.
  const words: RuntimeTarget[] = [card('job', 'Work', 'claude'), card('firm', '公司', 'claude')];
  for (const [message, heard] of [
    ['Use Work for this', 'job'],
    ["Don't use Work", ' job'],
    ['用公司账号来做', 'firm'],
    ["Don't use work emails in the fixtures", ''],
    ['写一份简历模板，不要用公司的抬头', ''],
  ] as const)
    assert.equal(hear(message, words), heard, message);
  // A reason is no doubt where a model read the message either.
  const read = layaPolicy(
    state("Don't use Claude, it might run out"),
    inference({ executor_intent: 'exclude' }),
    {},
    cards,
  );
  assert.deepEqual([read.excludeRuntimeIds, read.conflicts], [['claude'], []]);
  // The card they picked is out only by a plain order, not by a wish about the text.
  assert.equal(hear("Rewrite this headline: Spring sale. Don't use Claude in it.", cards, 'claude'), '');
  assert.equal(hear('别用 Claude 了', cards, 'claude'), ' claude');
});

test('a card answers to part of its name, and ruling out a service rules out each of its accounts', () => {
  const card = (
    id: string,
    label: string,
    provider: RuntimeTarget['provider'] = 'pi',
    apiProvider?: string,
  ): RuntimeTarget => ({
    ...targets[0]!,
    id,
    provider,
    label,
    apiProvider,
  });
  const cards = [
    card('kimi', 'Kimi（月之暗面）', 'pi', 'moonshot-cn'),
    card('zai', '智谱 GLM', 'pi', 'zai-cn'),
    card('gemini', 'Google Gemini', 'pi', 'google'),
    card('home', 'Claude · 本机', 'claude'),
    card('work', 'Claude 2', 'claude'),
  ];
  const plain = (message: string) =>
    layaPolicy(state(message), { ...inference(), status: 'skipped', reason: 'rules' }, {}, cards);
  assert.equal(plain('用 Kimi 翻译成英文：今天下雨').runtimeId, 'kimi');
  assert.equal(plain('use gemini for this').runtimeId, 'gemini');
  assert.deepEqual(plain('这次别用 GLM，它太慢了').excludeRuntimeIds, ['zai']);
  assert.deepEqual(plain("Fix the login, but don't use Claude").excludeRuntimeIds, ['home', 'work']);
  for (const message of ['用 Google 搜一下今天的新闻', "Don't use Google for this", 'use a for loop'])
    assert.deepEqual([plain(message).runtimeId, plain(message).excludeRuntimeIds], [undefined, []], message);
});

test('a brief that cannot be read raises a guess, not a tier the user picked', () => {
  const choose = (asked?: 'light') =>
    layaPolicy(
      state('Implement the spec in ../shared/spec.md'),
      { ...inference(), status: 'skipped', reason: 'rules' },
      { briefUnreadable: true, choice: chooseTier({ text: 'Implement the spec' }, { asked }) },
      targets,
    ).suggestedTier;
  assert.equal(choose(), 'strong');
  assert.equal(choose('light'), 'light');
});

test('optional v6 orchestration and schedule_intent heads stay advice-only without granting permissions', () => {
  const policy = layaPolicy(
    state('帮我只读调研三个云厂商价格并每天早上八点追踪变化'),
    inference({
      task_type: 'research',
      difficulty: 'complex',
      project_access: 'none',
      run_commands: 'no',
      orchestration: 'swarm',
      schedule_intent: 'recurring',
    }),
    {},
    targets,
  );
  assert.equal(policy.suggestedOrchestration, 'swarm');
  assert.equal(policy.suggestedScheduleIntent, 'recurring');
  assert.equal(policy.permissionMode, 'read-only');
  assert.equal(policy.prohibitCommands, undefined);

  // Absent optional heads on v4 responses stay undefined cleanly
  const v4Policy = layaPolicy(
    state('Explain closures briefly'),
    inference({ task_type: 'conversation', difficulty: 'simple' }),
    {},
    targets,
  );
  assert.equal(v4Policy.suggestedOrchestration, undefined);
  assert.equal(v4Policy.suggestedScheduleIntent, undefined);
});
