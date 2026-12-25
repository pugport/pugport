import assert from 'node:assert/strict';
import { test } from 'node:test';
import { taughtSignals } from '../src/server/difficulty-model.ts';
import { judgeDifficulty, signalNames, signalValues } from '../src/server/difficulty.ts';
import type { RouteTier } from '../src/shared/types.ts';

const order: RouteTier[] = ['light', 'standard', 'strong'];
const judge = (text: string) => judgeDifficulty({ text });

test('the model file was taught with the signs this version reads, in the same order', () => {
  assert.equal(new Set(signalNames).size, signalNames.length);
  assert.equal(signalValues({ text: 'hello' }).length, signalNames.length);
  assert.deepEqual(taughtSignals(), signalNames);
});

test('easy, ordinary and hard requests land in their tiers in three languages', () => {
  const cases: Array<[RouteTier, string]> = [
    ['light', '你好'],
    ['light', 'What is 12 multiplied by 3?'],
    ['light', 'Traduis « bonjour » en anglais.'],
    ['light', '解释单词 latency 的意思。'],
    ['standard', '写一个函数解析 CSV 中的单行，并处理引号。'],
    ['standard', 'Implement a small settings form with validation.'],
    ['standard', 'Ajoute un bouton de déconnexion au menu et lance les tests.'],
    // Short, and still hard: what counting words and files cannot see.
    ['strong', '把登录从 session 换成 JWT，不能让任何人掉线'],
    ['strong', 'Our service deadlocks about once a week in production. Find out why and fix it.'],
  ];
  for (const [tier, text] of cases) assert.equal(judge(text).tier, tier, text);
});

test('a greeting in front of a request does not change what it needs', () => {
  for (const text of ['写一个函数解析 CSV 中的单行，并处理引号。', 'Implement a small settings form with validation.'])
    assert.equal(judge(`你好！${text}`).tier, judge(text).tier, text);
});

test('saving never picks a stronger model than balanced, and quality never a weaker one', () => {
  for (const text of ['解释一下什么是死锁', '重构支付处理架构，加入幂等性、持久化和故障恢复。', 'Fix the login page']) {
    const [save, balanced, quality] = (['save', 'balanced', 'quality'] as const).map((goal) =>
      order.indexOf(judgeDifficulty({ text }, goal).tier),
    );
    assert.ok(save! <= balanced! && balanced! <= quality!, text);
  }
});

test('a very long message takes no longer than a page of text', () => {
  const page = 'Please review this log and fix the failing step.\n'.repeat(40);
  judge('warm up');
  const time = (text: string) => {
    const start = performance.now();
    judge(text);
    return performance.now() - start;
  };
  const short = time(page);
  assert.ok(time(page.repeat(200)) < short * 5 + 200);
});
