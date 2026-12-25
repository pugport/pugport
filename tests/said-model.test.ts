import assert from 'node:assert/strict';
import { test } from 'node:test';
import { namedModel, saidModel } from '../src/server/said-model.ts';
import type { RuntimeSnapshot } from '../src/shared/types.ts';

test('an order about the model is heard in three languages, alone or with the work', () => {
  const heard: Array<[string, ReturnType<typeof saidModel>]> = [
    ['换个更强的模型再试一次', { step: 1 }],
    ['還是不對，換個更強的模型', { step: 1 }],
    ['能不能换个更聪明的模型？', { step: 1 }],
    ['用更强的模型重构这个模块', { step: 1 }],
    ['用最强的模型帮我分析这份报表', { tier: 'strong' }],
    ['这次用便宜点的模型', { step: -1 }],
    ['用高能力档', { tier: 'strong' }],
    ['用 Opus 审一下这段代码', { tier: 'strong', model: 'opus' }],
    ['换成 Sonnet 重做', { tier: 'standard', model: 'sonnet' }],
    ['交给 Claude Fable 5.2', { tier: 'strong', model: 'fable 5.2' }],
    ['Try again with a stronger model', { step: 1 }],
    ['Can you use a better model?', { step: 1 }],
    ['Fix the login. Use the best model you have.', { tier: 'strong' }],
    ['use a cheaper model', { step: -1 }],
    ['ok, use GPT-6.3 Astra for this', { tier: 'strong', model: 'astra 6.3' }],
    ['ask Opus 5.6 to review this change', { tier: 'strong', model: 'opus 5.6' }],
    ['Réessaie avec un modèle plus puissant', { step: 1 }],
    ['Utilise Opus pour relire ce fichier', { tier: 'strong', model: 'opus' }],
  ];
  for (const [text, order] of heard) assert.deepEqual(saidModel(text), order, text);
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
    '用 Luna 写一个童话',
    '翻译：“用更强的模型”',
    'How do I use a stronger model?',
    'Use a better model for the churn prediction',
    'Use a sonnet to explain gravity',
    'Use Opus codec for the audio',
    "Don't use a stronger model",
    'Translate "use Opus"',
    `${'A line of a long log.\n'.repeat(40)}use Opus\n${'Another line.\n'.repeat(40)}`,
    'Le modèle Opus est-il meilleur ?',
  ])
    assert.equal(saidModel(text), undefined, text);
  const start = performance.now();
  for (const run of ['use ', '用', '"', 'a "b ', '更强的']) saidModel(run.repeat(48_000 / run.length));
  assert.ok(performance.now() - start < 500);
});

test('a name means the newest such model of a subscription, or exactly the version that was said', () => {
  const card = (provider: string, ...ids: string[]) =>
    ({ provider, models: ids.map((id) => ({ id, label: id, efforts: [] })) }) as unknown as RuntimeSnapshot;
  const cards = [
    card('pi', 'anthropic/claude-opus-6'),
    card('cursor', 'claude-opus-5-7'),
    card('claude', 'opus', 'claude-opus-4-1', 'claude-opus-5-6', 'claude-opus-5-5', 'claude-sonnet-5-6'),
    card('codex', 'gpt-6.2-astra', 'gpt-6.3-astra', 'gpt-6.2-sol'),
  ];
  assert.equal(namedModel('opus', cards), 'claude-opus-5-6');
  assert.equal(namedModel('opus 5.5', cards), 'claude-opus-5-5');
  assert.equal(namedModel('opus 5', cards), 'claude-opus-5-6');
  assert.equal(namedModel('opus 5.7', cards), 'claude-opus-5-7');
  assert.equal(namedModel('astra', cards), 'gpt-6.3-astra');
  assert.equal(namedModel('fable', cards), undefined);
  // An API card is paid by use: only the user's own pick goes there.
  assert.equal(namedModel('opus', cards.slice(0, 1)), undefined);
});
