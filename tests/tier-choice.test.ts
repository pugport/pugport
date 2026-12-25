import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chooseTier, sentAgain, tierEffort, type LastTurn, type TierOptions } from '../src/server/tier-choice.ts';
import { tierBasis } from '../src/shared/route-why.ts';

const small = '把“谢谢你”翻译成英文。';
const pick = (text: string, options: TierOptions = {}) => {
  const { last } = options;
  const { why, effort } = chooseTier({ text, follow: !!last, before: last }, options);
  return { ...why, effort };
};
const after = (last: LastTurn, text: string) => pick(text, { last });

test('a greeting is answered at once in every mode', () => {
  for (const goal of ['save', 'balanced', 'quality'] as const) {
    const { tier, effort } = pick('你好', { goal });
    assert.deepEqual([tier, effort], [goal === 'quality' ? 'strong' : 'light', 'low'], goal);
  }
});

test('quality takes difficulty as thinking time, one step up; a tier the user names is taken as it is', () => {
  assert.equal(pick(small).effort, 'low');
  const best = pick(small, { goal: 'quality' });
  assert.deepEqual([best.tier, best.effort], ['strong', 'medium']);
  assert.deepEqual(pick(small, { goal: 'quality', asked: 'standard' }), {
    tier: 'standard',
    cause: 'asked',
    effort: 'medium',
  });
  // Going on takes as long as the work did, not the longest because the model was the strongest.
  const goOn = (user: string) => pick('continue', { goal: 'quality', last: { user, tier: 'strong' } }).effort;
  assert.deepEqual([goOn(small), goOn('设计跨服务的消息协议')], ['high', 'xhigh']);
  // Asked for more, it never thinks less than for an ordinary message, and names the model that runs.
  const last: LastTurn = { user: small, tier: 'light', now: 'repeats' };
  for (const options of [{ last }, { strongerThan: 'light' }] as const) {
    const { tier, effort, cause, from } = pick(small, { goal: 'quality', ...options });
    assert.deepEqual([tier, effort, cause, from], ['strong', 'high', 'again', 'light']);
  }
});

test('work that was nearly Advanced thinks longer, and says so', () => {
  const near = { tier: 'standard', cause: 'judged', near: true } as const;
  assert.equal(tierEffort(near), 'high');
  assert.equal(tierEffort({ tier: 'standard', cause: 'judged' }), 'medium');
  assert.equal(tierBasis(near), '内置判断：常规档，接近高能力档');
  assert.equal(tierBasis({ ...near, signals: ['贴了代码'] }), '内置判断：常规档，接近高能力档（贴了代码）');
  // Saving usage means just that.
  for (const text of ['Compare two caches and pick one for our search page', '设计跨服务的消息协议', small])
    assert.equal(pick(text, { goal: 'save' }).near, undefined, text);
});

test('a stronger answer is one tier up, and longer thinking at the top', () => {
  const up = (from: 'light' | 'standard' | 'strong') => {
    const { tier, effort, cause } = pick(small, { strongerThan: from, asked: 'light' });
    return [tier, effort, cause];
  };
  assert.deepEqual(up('light'), ['standard', 'medium', 'again']);
  assert.deepEqual(up('standard'), ['strong', 'high', 'again']);
  assert.deepEqual(up('strong'), ['strong', 'xhigh', 'again']);
});

test('carrying on never drops to a smaller model than the work already had', () => {
  for (const text of [
    '继续',
    '繼續',
    '接著做',
    'continue',
    '接着做',
    '把上一条的任务重新做一遍',
    'Redo the last task',
  ]) {
    assert.equal(after({ user: small, tier: 'strong' }, text).tier, 'strong', text);
    assert.notEqual(after({ user: small, tier: 'standard' }, text).tier, 'light', text);
    // A model the user picked names no tier: then the work itself does.
    assert.equal(after({ user: '给设置页加一个深色模式开关' }, text).tier, 'standard', text);
  }
  // Something new is judged afresh.
  assert.equal(after({ user: '设计跨服务的消息协议', tier: 'strong' }, small).tier, 'light');
});

test('the same message sent again gets the next tier, whatever else it says', () => {
  const again = after({ user: small, tier: 'light', now: 'repeats' }, small);
  assert.deepEqual([again.tier, again.cause, again.from], ['standard', 'again', 'light']);
  // At the top there is no other tier, only more thought.
  const top = after({ user: small, tier: 'strong', now: 'repeats' }, small);
  assert.deepEqual([top.tier, top.effort], ['strong', 'xhigh']);
});

test('work that failed moves up; an account, a network or a stop that failed does not', () => {
  const failed = after({ user: small, tier: 'light', fault: 'work' }, '继续');
  assert.deepEqual([failed.tier, failed.cause, failed.from], ['standard', 'struggled', 'light']);
  assert.notEqual(after({ user: small, tier: 'standard', fault: 'other' }, '继续').tier, 'strong');
  // The user picked that model, so its result says nothing about the tiers.
  assert.equal(after({ user: small, fault: 'work' }, small).cause, 'judged');
  // The Continue button goes on with a task without a word.
  assert.equal(after({ user: small, tier: 'light', fault: 'work', now: 'resumes' }, small).tier, 'standard');
});

test('only a request of some length sent twice is a complaint; "next" and "yes" are not', () => {
  const request = 'Write a short summary of these notes for the team';
  assert.ok(sentAgain(`${request}. `, request));
  assert.ok(sentAgain('帮我把这份会议记录整理成要点', '帮我把这份会议记录整理成要点。'));
  assert.ok(!sentAgain(request, `${request} in French`));
  for (const text of [
    '继续',
    '下一题',
    'yes',
    'Next question',
    'Tell me another joke about cats and dogs',
    'Tell me one more joke about cats and dogs',
    'Can you give me another example of a palindrome?',
    'Give me 5 more examples of polite email openings',
    'Peux-tu me donner un autre exemple de phrase ?',
    '再讲一个关于小猫和小狗的笑话',
    '麻烦你帮我再讲一个关于小猫的笑话',
    '根据上面的材料再出一道选择题',
  ])
    assert.ok(!sentAgain(text, text), text);
  for (const text of [
    'Make the header more compact on small phones',
    'The login button does nothing again on Safari',
    'The next button does nothing when I click it',
    'When I open another tab the page crashes',
    '登录页面还是打不开，麻烦再检查一遍',
    '把首页的标题再放大一点，现在太小了',
  ])
    assert.ok(sentAgain(text, text), text);
});

test('a chosen model is asked only about a new request that could go either way', () => {
  const close = (text: string, options: TierOptions = {}) =>
    chooseTier({ text, follow: !!options.last }, options).close;
  const texts = [
    '你好',
    small,
    '把标题改成蓝色',
    '给登录页加一个忘记密码的链接。',
    '比较这两种方案，给出建议',
    '重构支付模块',
  ];
  for (const text of texts) {
    assert.equal(close(text), chooseTier({ text }).judged.close, text);
    assert.ok(!close(text, { asked: 'light' }) && !close(text, { goal: 'quality' }), text);
  }
  for (const text of ['继续', '继续把它做完']) assert.ok(!close(text, { last: { user: small, tier: 'light' } }), text);
});

test('a complaint moves up only when the last model was probably too weak, and always the second time', () => {
  const easy = { user: small, tier: 'light' } as const;
  assert.equal(after(easy, '不对，语气再正式一点').tier, 'light');
  const hard = 'Our service deadlocks about once a week in production. Find out why and fix it.';
  const moved = after({ user: hard, tier: 'standard' }, 'Still broken.');
  assert.deepEqual([moved.tier, moved.cause, moved.from], ['strong', 'again', 'standard']);
  assert.equal(after({ user: '还是不对', follow: true, tier: 'standard' }, '还是不行').tier, 'strong');
});

test('the trace says why in one line', () => {
  assert.equal(tierBasis({ tier: 'light', cause: 'asked' }), '按你的要求：轻量档');
  assert.equal(tierBasis({ tier: 'strong', cause: 'again', from: 'standard' }), '再做一次，从常规档升到高能力档');
  assert.equal(tierBasis({ tier: 'standard', cause: 'struggled', from: 'light' }), '上次没做成，从轻量档升到常规档');
  assert.equal(
    tierBasis({ tier: 'standard', cause: 'judged', signals: ['要动手做，不只是回答'] }),
    '内置判断：常规档（要动手做，不只是回答）',
  );
});

test('a stronger or cheaper model is counted from the last answer, or from what new work needs', () => {
  const hard = 'Our service deadlocks about once a week in production. Find out why and fix it.';
  const tier = (user: string, last: LastTurn['tier'], text: string) => {
    const { tier, cause, from, effort } = after({ user, tier: last }, text);
    return [tier, cause, from, effort];
  };
  // The order alone, or with a complaint, is about the last request.
  assert.deepEqual(tier(small, 'light', '换个更强的模型再试一次'), ['standard', 'again', 'light', 'medium']);
  assert.deepEqual(tier(small, 'light', 'Still wrong. Use a stronger model.'), [
    'standard',
    'again',
    'light',
    'medium',
  ]);
  assert.deepEqual(tier(hard, 'strong', 'Use a stronger model'), ['strong', 'again', 'strong', 'xhigh']);
  assert.deepEqual(tier(hard, 'strong', 'use a cheaper model'), ['standard', 'asked', undefined, 'medium']);
  // With new work it never gets less than that work would get without the order, nor a dearer model when asked for a cheaper.
  assert.deepEqual(tier('Hi', 'light', `Use a stronger model. ${hard}`).slice(0, 2), ['strong', 'asked']);
  assert.deepEqual(tier(hard, 'strong', `Use a cheaper model. ${small}`).slice(0, 2), ['light', 'asked']);
  // A name leaves the thinking to the work: of this message, or of the request it is to answer again.
  assert.equal(tier(hard, 'strong', '用 Opus 再试一次')[3], 'high');
  assert.equal(tier(hard, 'strong', `用 Opus ${small}`)[3], 'low');
});

test('only the words of the user order a model, not those of a brief they point to', () => {
  const brief = 'Add a progress bar to the export and cover it with a test.\n\nUse Haiku.';
  const words = 'Implement docs/task.md according to the spec.';
  const text = `${words}\n\n${brief}`;
  assert.equal(chooseTier({ text }, { words }).why.cause, 'judged');
  assert.equal(chooseTier({ text: `${words} Use Opus.\n\n${brief}` }, { words: `${words} Use Opus.` }).model, 'opus');
});
