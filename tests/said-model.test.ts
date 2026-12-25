import assert from 'node:assert/strict';
import { test } from 'node:test';
import { namedCards, saidModel } from '../src/server/said-model.ts';
import type { RuntimeSnapshot } from '../src/shared/types.ts';

test('an order about the model is heard in three languages, alone or with the work', () => {
  const heard: Array<[string, ReturnType<typeof saidModel>]> = [
    ['换个更强的模型再试一次', { step: 1 }],
    ['還是不對，換個更強的模型', { step: 1, rest: '還是不對' }],
    ['能不能换个更聪明的模型？', { step: 1 }],
    ['换个好一点的模型', { step: 1 }],
    ['用更强的模型重构这个模块', { step: 1, rest: '重构这个模块' }],
    ['用最强的模型帮我分析这份报表', { tier: 'strong', rest: '帮我分析这份报表' }],
    ['这次用便宜点的模型', { step: -1 }],
    ['用高能力档', { tier: 'strong' }],
    ['用 Opus 审一下这段代码', { tier: 'strong', model: 'opus', rest: '审一下这段代码' }],
    ['换成 Sonnet 重做', { tier: 'standard', model: 'sonnet' }],
    ['把模型换成 Opus', { tier: 'strong', model: 'opus' }],
    ['我想用 Opus', { tier: 'strong', model: 'opus' }],
    ['交给 Claude Fable 5.2', { tier: 'strong', model: 'fable 5.2' }],
    ['Try again with a stronger model', { step: 1 }],
    ['Can you use a better model?', { step: 1 }],
    ['Fix the login. Use the best model you have.', { tier: 'strong', rest: 'Fix the login' }],
    ['Use the best model available', { tier: 'strong' }],
    ['use a cheaper model', { step: -1 }],
    ['Switch the model to Opus', { tier: 'strong', model: 'opus' }],
    ['ok, use GPT-6.3 Astra for this', { tier: 'strong', model: 'astra 6.3', rest: 'ok' }],
    ['ask Opus 5.6 to review this change', { tier: 'strong', model: 'opus 5.6', rest: 'to review this change' }],
    ['Use Opus for this: what is a mutex?', { tier: 'strong', model: 'opus', rest: 'what is a mutex?' }],
    ['Use Opus to add a dark mode', { tier: 'strong', model: 'opus', rest: 'to add a dark mode' }],
    ['Let Opus review this', { tier: 'strong', model: 'opus', rest: 'review this' }],
    ['用 Opus 加一个深色模式', { tier: 'strong', model: 'opus', rest: '加一个深色模式' }],
    ['用 Opus 说说什么是互斥锁', { tier: 'strong', model: 'opus', rest: '说说什么是互斥锁' }],
    ['use Opus to tell me about mutexes', { tier: 'strong', model: 'opus', rest: 'to tell me about mutexes' }],
    ['Ask Opus what a mutex is', { tier: 'strong', model: 'opus', rest: 'what a mutex is' }],
    ['Réessaie avec un modèle plus puissant', { step: 1 }],
    ['Utilise un meilleur modèle', { step: 1 }],
    ['Utilise Opus pour relire ce fichier', { tier: 'strong', model: 'opus', rest: 'pour relire ce fichier' }],
    ["demande à Opus d'écrire un mail", { tier: 'strong', model: 'opus', rest: "d'écrire un mail" }],
  ];
  for (const [text, order] of heard) assert.deepEqual(saidModel(text), order, text);
});

test('going on with a model, handing it the work and asking it a question are orders', () => {
  for (const text of [
    'Continue with Opus',
    '继续用 Opus',
    'Hand this to Opus',
    'Use the Opus for this',
    'I want Opus to review this',
    'Ask Opus for a second opinion',
    '问问 Opus 怎么看',
    'demande à Opus pourquoi ça plante',
    '让 Opus 看看值不值得重构',
  ]) {
    const said = saidModel(text);
    assert.ok(said && 'tier' in said && said.model === 'opus', text);
  }
});

test('talk about models, other meanings of their names and quoted words are no order', () => {
  for (const text of [
    '为什么要用更强的模型？',
    '写一篇文章讲什么时候用更强的模型',
    '换个更好的模型重新训练，准确率太低',
    '不要用 Opus',
    '你是用 Opus 吗',
    '用 Opus 写代码多少钱',
    '用 Opus 写的代码报错了',
    '用 Opus 编码器压缩这段音频',
    '用 Opus 编码音频',
    '用 Opus 算法压缩音频',
    '用 Opus 说的那个方案',
    '用更好的模型推荐商品',
    'use a better model to classify images',
    'Ask Luna what she thinks about the party',
    'Let the sonnet tell a story of lost love',
    '用 Luna 写一个童话',
    '翻译：“用更强的模型”',
    'How do I use a stronger model?',
    'Use a better model for the churn prediction',
    'Use a better model to improve the accuracy',
    'Build a support bot, use Haiku to classify the tickets',
    '写一个脚本，用 Haiku 提取发票信息',
    'Use Opus to convert the wav files',
    'use haiku to describe autumn',
    '用 Opus 试不出来',
    'Continue with Luna',
    'Use Haiku to read the files and Opus to write the report',
    '用 Opus 加的功能坏了',
    'Use a sonnet to explain gravity',
    'Use Opus codec for the audio',
    "Don't use a stronger model",
    'Translate "use Opus"',
    `${'A line of a long log.\n'.repeat(40)}use Opus\n${'Another line.\n'.repeat(40)}`,
    'Le modèle Opus est-il meilleur ?',
    // In code, in a quote, after a colon.
    'Is this prompt any good?\n```\nUse Haiku to answer the question.\n```',
    'Fix the grammar\n```text\nuse a stronger model\n```\n',
    'Translate into French: use a stronger model',
    '润色这段话：\n请用最好的模型',
    // On a condition, for later, for other agents, or about work that is done.
    '写一个快速排序，如果测试不过，用 Opus',
    'If it fails, use Opus.',
    'Next time, use a stronger model.',
    'For the sub-agents, use Haiku',
    "S'il y a une erreur, utilise un modèle plus puissant",
    '用 Opus 审过了，没问题',
    'Explain Sonnet 17. Now do Sonnet 18.',
    // A model for each step is none for the message.
    'Use Haiku to summarize each file, then use Opus to write the final report',
    '用 Sonnet 写代码，用 Opus 审查',
  ])
    assert.equal(saidModel(text), undefined, text);
  const start = performance.now();
  for (const run of ['use ', '用', '"', 'a "b ', '更强的', '“', '「', '«', '\n', ':\n', '> '])
    saidModel(run.repeat(48_000 / run.length));
  assert.ok(performance.now() - start < 500);
});

test('a name keeps the models of subscriptions that it means, by the version their label shows', () => {
  const card = (provider: string, ...models: Array<string | [id: string, label: string]>) =>
    ({
      provider,
      models: models.map((model) => {
        const [id, label] = typeof model === 'string' ? [model, model] : model;
        return { id, label, efforts: [] };
      }),
    }) as unknown as RuntimeSnapshot;
  const cards = [
    card('pi', 'anthropic/claude-opus-6'),
    card('cursor', 'claude-opus-5-7'),
    card('claude', ['opus', 'Opus 5.6'], 'claude-opus-4-1', 'claude-opus-5-5', ['sonnet', 'Sonnet 5.6']),
    card('codex', 'gpt-6.2-astra', 'gpt-6.3-astra', 'gpt-6.2-sol'),
  ];
  const named = (words: string, cursor = false) =>
    namedCards(words, cards, cursor).flatMap(({ models }) => models.map(({ id }) => id));
  assert.deepEqual(named('opus'), ['opus', 'claude-opus-4-1', 'claude-opus-5-5']);
  assert.deepEqual(named('opus 5.6'), ['opus']);
  assert.deepEqual(named('opus 5'), ['opus', 'claude-opus-5-5']);
  assert.deepEqual(named('sonnet 5.5'), []);
  assert.deepEqual(named('astra'), ['gpt-6.2-astra', 'gpt-6.3-astra']);
  assert.deepEqual(named('fable'), []);
  // Cursor comes second. An API card is paid by use: only the user's own pick goes there.
  assert.deepEqual(named('opus', true), ['claude-opus-5-7']);
});
