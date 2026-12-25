import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { crc32 } from 'node:zlib';
import { fileSum, taughtSignals } from '../src/server/difficulty-model.ts';
import { judgeDifficulty, signalNames, signalValues } from '../src/server/difficulty.ts';
import type { RouteTier } from '../src/shared/types.ts';

const order: RouteTier[] = ['light', 'standard', 'strong'];
const judge = (text: string) => judgeDifficulty({ text });

test('the model file was taught with the signs this version reads, in the same order', () => {
  assert.equal(new Set(signalNames).size, signalNames.length);
  assert.equal(signalValues({ text: 'hello' }).length, signalNames.length);
  assert.deepEqual(taughtSignals(), signalNames);
  const file = readFileSync(new URL('../src/server/difficulty-model.bin', import.meta.url));
  assert.equal(crc32(file), fileSum);
});

test('every sign is seen in a message that has it', () => {
  const before = { user: '重构支付模块，涉及 src/pay.ts，并补上测试。', end: '要我继续吗？', steps: 9, failed: 3 };
  const shown: Record<string, string> = {
    risk: '把用户表迁移到新库，要能回滚',
    investigate: 'Find out why the app is so slow',
    improve: '把首页做得更清爽',
    recheck: 'Double-check the totals',
    'budget-plan': '预算两万，安排三天行程和酒店',
    material: 'Summarize the attached PDF',
    recurring: '每天早上给我发一份摘要',
    remind: 'Remind me to call Anna',
    'two-outputs': '写一篇介绍，然后翻译成英文',
    structured: 'Give me five bullet points',
    'size-s': '首都是哪里',
    makes: 'Build a landing page',
    'size-m': 'one two three four five six seven eight nine ten '.repeat(4),
    'size-l': 'one two three four five six seven eight nine ten '.repeat(6),
    'steps-2': '修复登录，再总结一下',
    'steps-3': '修复登录，运行测试，再写一份总结',
    folders: 'Update src/ui/a.ts and docs/guides/b.md',
    cross: '前后端一起改',
    deep: 'Write an in-depth report',
    architecture: 'Refactor the billing code',
    second: '再安排另一个人独立核对',
    sources: 'Cite official sources',
    compare: '比较这两种方案',
    analysis: 'Analyze this CSV',
    'code-change': 'Fix the bug in the login page',
    verify: '改完跑一下测试',
    direct: '翻译成英文：早上好',
    'reply-only': 'Just show me the command',
    media: '画一张猫的图',
    quick: 'Hello',
    'many-files': 'Rename it in 12 files',
    steps: '修复登录并运行测试',
    paths: 'Open src/ui/a.ts',
    'folder-count': 'Open src/ui/a.ts',
    list: '- one\n- two\n- three',
    code: '```js\n1\n```',
    question: 'Why?',
    link: 'https://example.com',
    length: 'Hello there',
    'length-2': 'Hello there',
    tiny: 'Thanks',
    short: 'Thanks a lot',
    long: 'one two three four five six seven eight nine ten '.repeat(6),
    huge: 'one two three four five six seven eight nine ten '.repeat(16),
    lines: 'one\ntwo',
    'carries-on': '继续',
    'says-wrong': '还是不行',
    task: '修改 src/a.ts 里的标题',
    capitals: 'PLEASE FIX THIS NOW',
    exclamation: 'Great!',
    chinese: '你好',
    greeting: '你好！帮我看看这个',
    'error-output': "Error: Cannot find module 'x'",
    maths: 'Prove that sqrt(2) is irrational',
  };
  const see = (text: string) => {
    const values = signalValues({ text, follow: true, before, files: true });
    return (id: string) => values[signalNames.indexOf(id)];
  };
  // The rest say something of the turn before or of what is attached, so they show with any text.
  for (const id of signalNames) assert.ok(see(shown[id] ?? 'Go')(id), id);
  for (const text of ['谢谢你', 'Привет, как дела', 'Olá']) assert.ok(see(text)('greeting'), text);
  for (const text of ['History of Rome', 'hidden files']) assert.ok(!see(text)('greeting'), text);
  for (const text of [
    'TypeError: x is not a function\n    at run (a.js:1:2)',
    'warning: unused variable',
    'src/a.ts(3,1): error TS2322: Type',
    'error[E0308]: mismatched types',
    'npm error code ERESOLVE',
  ])
    assert.ok(see(text)('error-output'), text);
  for (const text of ['Look at this (please)', 'Add error handling: retry twice'])
    assert.ok(!see(text)('error-output'), text);
  assert.ok(see('It still doesn’t work')('says-wrong'));
  assert.ok(!see('Look at this (please) and proofread it')('maths'));
});

test('easy, ordinary and hard requests land in their tiers in three languages', () => {
  const cases: Array<[RouteTier, string]> = [
    ['light', '你好'],
    ['light', 'What is 12 multiplied by 3?'],
    ['light', 'Traduis « bonjour » en anglais.'],
    ['light', '解释单词 latency 的意思。'],
    ['standard', '给导出功能加上进度条和取消按钮，并补上测试。'],
    ['standard', 'Implement a small settings form with validation.'],
    ['standard', 'Ajoute un bouton de déconnexion au menu et lance les tests.'],
    // Short, and still hard: what counting words and files cannot see.
    ['strong', '把登录从 session 换成 JWT，不能让任何人掉线'],
    ['strong', 'Our service deadlocks about once a week in production. Find out why and fix it.'],
  ];
  for (const [tier, text] of cases) assert.equal(judge(text).tier, tier, text);
});

test('a greeting in front of a request does not change what it needs', () => {
  const text = 'Implement a small settings form with validation.';
  for (const hello of ['你好！', '您好， ', 'Hi, ', 'Hello there!\n\n', 'Bonjour. '])
    assert.deepEqual(judge(hello + text), judge(text), hello);
  assert.notDeepEqual(judge('Hello world in C'), judge('world in C'));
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
  // Nor does one without spaces or punctuation: a speech transcript, a key.
  for (const run of ['会议记录没有标点', 'c0ffee42', '01234567', '下周二3点在A座12楼讨论Q4的OKR'])
    assert.ok(time(run.repeat(Math.ceil(48_000 / run.length))) < short * 5 + 200, run);
});
