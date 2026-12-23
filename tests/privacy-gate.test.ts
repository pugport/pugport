import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  defaultPrivacyPolicy,
  normalizePrivacyPolicy,
  privacyCategories,
  privacyCategoryLabels,
  privacyPolicySchema,
  type PrivacyCategory,
} from '../src/shared/privacy-gate.ts';
import {
  applyAskDecisions,
  detectSensitive,
  gateText,
  localClassifier,
  parseClassifierItems,
  PrivacyClassifierError,
  PrivacyVault,
  type PrivacyClassifier,
} from '../src/server/privacy-gate.ts';

// All fixtures are synthetic: published test card numbers, documentation IBANs, IDs built here with a
// 1900-01-01 birth date, reserved 555-01xx and example.* contact details.
const detected = (text: string, category?: PrivacyCategory) =>
  detectSensitive(text)
    .filter((detection) => !category || detection.category === category)
    .map(({ start, end }) => text.slice(start, end));
const gate = (text: string, options: Partial<Parameters<typeof gateText>[1]> = {}) =>
  gateText(text, { vault: new PrivacyVault(), ...options });
const prcId = (base17: string) => {
  const weights = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
  return base17 + '10X98765432'[[...base17].reduce((sum, digit, i) => sum + weights[i]! * Number(digit), 0) % 11];
};
const classifierFor =
  (items: Array<[PrivacyCategory, string]>): PrivacyClassifier =>
  async (text) =>
    items.flatMap(([category, value]) => {
      const start = text.indexOf(value);
      return start < 0 ? [] : [{ category, start, end: start + value.length }];
    });
const reply = (content: string) => Response.json({ choices: [{ message: { role: 'assistant', content } }] });

test('payment cards need a known issuer shape and a Luhn pass', () => {
  for (const card of ['4111 1111 1111 1111', '5555-5555-5555-4444', '3782 822463 10005', '6011111111111117'])
    assert.deepEqual(detected(`card ${card}.`, 'payment-card'), [card], card);
  for (const number of [
    '4111 1111 1111 1112',
    '1796434952000',
    '9234567812345673',
    '20241204103000',
    '12345678901234',
    '550e8400-e29b-41d4-a716-446655440000',
    'x4111111111111111',
    '0.4111111111111111',
  ])
    assert.deepEqual(detected(number, 'payment-card'), [], number);
  assert.deepEqual(detected('Card 4111 1111 1111 1111 12/28 123', 'payment-card'), ['4111 1111 1111 1111']);
  assert.deepEqual(detected('4111111111111111 5555555555554444', 'payment-card'), [
    '4111111111111111',
    '5555555555554444',
  ]);
});

test('government IDs: SSN ranges and the PRC resident ID checksum', () => {
  assert.deepEqual(detected('SSN 123-45-6789', 'government-id'), ['123-45-6789']);
  for (const invalid of ['000-12-3456', '666-12-3456', '900-12-3456', '999-12-3456', '123-00-4567', '123-45-0000'])
    assert.deepEqual(detected(`id ${invalid}`, 'government-id'), [], invalid);
  assert.deepEqual(detected('SSN: 123456789 and social security number is 123 45 6789', 'government-id'), [
    '123456789',
    '123 45 6789',
  ]);
  assert.deepEqual(detected('order 123456789', 'government-id'), []);

  const id = prcId('11010119000101001');
  const idWithX = prcId('11010119000101009');
  assert.ok(idWithX.endsWith('X'));
  assert.deepEqual(detected(`身份证号${id}，备用 ${idWithX.toLowerCase()}`, 'government-id'), [
    id,
    idWithX.toLowerCase(),
  ]);
  assert.deepEqual(detected(`${id.slice(0, 6)} ${id.slice(6, 14)} ${id.slice(14)}`, 'government-id'), [
    `${id.slice(0, 6)} ${id.slice(6, 14)} ${id.slice(14)}`,
  ]);
  const wrongCheck = id.slice(0, 17) + (id[17] === '0' ? '1' : '0');
  assert.deepEqual(detected(wrongCheck, 'government-id'), []);
  assert.deepEqual(detected(prcId('11010119001301001'), 'government-id'), [], 'month 13');
  assert.deepEqual(detected(prcId('01010119000101001'), 'government-id'), [], 'leading zero');
});

test('bank accounts: IBAN mod-97 anywhere, other numbers only next to an account word', () => {
  assert.deepEqual(detected('IBAN GB82 WEST 1234 5698 7654 32 OK', 'bank-account'), ['GB82 WEST 1234 5698 7654 32']);
  assert.deepEqual(detected('pay DE89370400440532013000 today', 'bank-account'), ['DE89370400440532013000']);
  assert.deepEqual(detected('GB82 WEST 1234 5698 7654 33', 'bank-account'), []);
  assert.deepEqual(detected('account number 12345678, acct #998877665, 账号：6222 0000 1234 5678 9', 'bank-account'), [
    '12345678',
    '998877665',
    '6222 0000 1234 5678 9',
  ]);
  assert.deepEqual(detected('ticket 12345678 and accountant 1234567', 'bank-account'), []);
});

test('phone numbers in international, US and PRC mobile formats without arbitrary digit runs', () => {
  for (const phone of [
    '+1 (415) 555-0132',
    '+44 20 7946 0958',
    '+86 138 0013 8000',
    '(415) 555-0132',
    '415-555-0132',
    '415.555.0132',
    '1-800-555-0199',
    '13800138000',
    '138-0013-8000',
  ])
    assert.deepEqual(detected(`call ${phone} now`, 'phone'), [phone], phone);
  for (const text of [
    'version 1.2.3.4',
    '2024-12-04 10:30:00',
    'host 192.168.1.10',
    'ts 1796434952 and 1796434952000',
    'order 12345678901234',
    'x = 4155550132',
    'price 1,234,567.89',
    'pi 3.14159265358979',
    '123-45-6789',
    '555-0132',
    'a 3 +12 = 15 sum',
    'uuid 550e8400-e29b-41d4-a716-446655440000',
    'sha 1a2b3c4d5e6f7a8b9c0d',
  ])
    assert.deepEqual(detected(text, 'phone'), [], text);
});

test('email, home paths and credentials reuse the shared patterns', () => {
  assert.deepEqual(detected('mail zhang.wei@example.com.', 'email'), ['zhang.wei@example.com']);
  assert.deepEqual(
    detected('see /Users/zhangwei/Documents/report.pdf, C:\\Users\\Wei\\x.txt and cd /Users/zhangwei。', 'local-path'),
    [
      '/Users/zhangwei/Documents/report.pdf',
      'C:\\Users\\Wei\\x.txt',
      '/Users/zhangwei',
      'C:\\Users\\Wei',
      '/Users/zhangwei',
    ],
  );
  assert.deepEqual(detected('/home/runner/work/x and ~/notes and https://example.com/Users/a/b', 'local-path'), []);
  assert.deepEqual(detected('key sk-FAKE_TEST_ONLY and password: hunter2', 'credential'), [
    'sk-FAKE_TEST_ONLY',
    'hunter2',
  ]);
  assert.deepEqual(detected("token = undefined; password: ''; api_key=$API_KEY", 'credential'), []);
});

test('overlapping detections merge into one placeholder labelled by the strictest member', async () => {
  const address = await gate('Ship to Zhang Wei, 12 Example Road today', {
    classify: classifierFor([
      ['person-name', 'Zhang Wei'],
      ['postal-address', 'Wei, 12 Example Road'],
    ]),
  });
  assert.equal(address.text, 'Ship to [[ADDRESS_1]] today');
  assert.deepEqual(address.findings, [{ category: 'postal-address', action: 'mask', count: 1 }]);

  const card = await gate('卡号 4111 1111 1111 1111');
  assert.equal(card.text, '卡号 [[CARD_1]]');

  const path = '/Users/zhangwei/inbox/zhang.wei@example.com';
  assert.equal((await gate(path)).text, '[[EMAIL_1]]');
  // A masked member beats an allowed one even when its category ranks lower.
  assert.equal((await gate(path, { policy: { email: 'allow' } })).text, '[[PATH_1]]');
  assert.equal((await gate(path, { policy: { email: 'allow', 'local-path': 'allow' } })).text, path);
});

test('the vault keeps placeholders stable, avoids literal collisions and round-trips through JSON', async () => {
  const vault = new PrivacyVault();
  const first = await gateText('Pay 4111 1111 1111 1111 then 4111 1111 1111 1111 and 5555 5555 5555 4444.', {
    vault,
  });
  assert.equal(first.text, 'Pay [[CARD_1]] then [[CARD_1]] and [[CARD_2]].');
  assert.equal(vault.unmask(first.text), 'Pay 4111 1111 1111 1111 then 4111 1111 1111 1111 and 5555 5555 5555 4444.');

  const literal = await gateText('Template [[CARD_3]] stays; mail a@example.com; card 6011111111111117', { vault });
  assert.equal(literal.text, 'Template [[CARD_3]] stays; mail [[EMAIL_1]]; card [[CARD_4]]');
  assert.equal(vault.unmask(literal.text), 'Template [[CARD_3]] stays; mail a@example.com; card 6011111111111117');

  const restored = PrivacyVault.fromJSON(JSON.parse(JSON.stringify(vault)));
  assert.equal(restored.size, vault.size);
  assert.equal(
    restored.unmask('[[CARD_2]] / [[CARD_3]] / [[EMAIL_1]] / [[PERSON_9]]'),
    '5555 5555 5555 4444 / [[CARD_3]] / a@example.com / [[PERSON_9]]',
  );
  assert.equal(
    (await gateText('again 5555 5555 5555 4444 and 3782 822463 10005', { vault: restored })).text,
    'again [[CARD_2]] and [[CARD_5]]',
  );

  assert.throws(() =>
    PrivacyVault.fromJSON({
      version: 1,
      entries: [{ placeholder: '[[CARD_1]]', category: 'email', value: 'x' }],
      reserved: [],
    }),
  );
  assert.throws(() =>
    PrivacyVault.fromJSON({
      version: 1,
      entries: [
        { placeholder: '[[CARD_1]]', category: 'payment-card', value: 'x' },
        { placeholder: '[[CARD_2]]', category: 'payment-card', value: 'x' },
      ],
      reserved: [],
    }),
  );
});

test('every occurrence of a value gets the treatment of its strictest occurrence', async () => {
  const result = await gate('call 13800138000, or account 13800138000', {
    policy: { phone: 'allow', 'bank-account': 'mask' },
  });
  assert.equal(result.text, 'call [[ACCOUNT_1]], or account [[ACCOUNT_1]]');
  assert.deepEqual(result.findings, [{ category: 'bank-account', action: 'mask', count: 2 }]);
});

test('a value masked once stays masked later in the conversation, even without the classifier', async () => {
  const vault = new PrivacyVault();
  const first = await gateText('Ask 张伟 and Zhang Wei', {
    vault,
    classify: classifierFor([
      ['person-name', '张伟'],
      ['person-name', 'Zhang Wei'],
    ]),
  });
  assert.equal(first.text, 'Ask [[PERSON_1]] and [[PERSON_2]]');
  const later = await gateText('张伟 met Zhang Wei; Zhang Weiss is someone else', {
    vault,
    policy: { 'person-name': 'allow' },
  });
  assert.equal(later.text, '[[PERSON_1]] met [[PERSON_2]]; Zhang Weiss is someone else');
  assert.equal(later.classifier, 'skipped');
});

test('a long remembered name is masked in its other capitals; a short one and an everyday word are not', async () => {
  const vault = new PrivacyVault();
  const names = ['Min', 'Bin', 'Ran', 'Song', 'Max', 'Will', 'Park', 'Ping', 'Margaret', 'Li', 'Amy Brown', 'Grace'];
  const first = await gateText(`Ask ${names.join(', ')}.`, {
    vault,
    classify: classifierFor(names.map((name) => ['person-name', name])),
  });
  assert.equal(first.text, `Ask ${names.map((_, index) => `[[PERSON_${index + 1}]]`).join(', ')}.`);
  // Text the local model does not read (project notes, tool output): only the rules and the vault apply.
  const notes =
    'ls /usr/bin; Math.min(a, b); SELECT MAX(x), MIN(y); it ran; a song; I WILL; park the car; ping host. ' +
    'Will met Min. margaret, MARGARET, Margaret_x; amy brown, AMY BROWN; brown fox; grace period, GRACE.';
  const later = await gateText(notes, { vault });
  assert.equal(
    later.text,
    'ls /usr/bin; Math.min(a, b); SELECT MAX(x), MIN(y); it ran; a song; I WILL; park the car; ping host. ' +
      '[[PERSON_6]] met [[PERSON_1]]. [[PERSON_13]], [[PERSON_14]], Margaret_x; [[PERSON_15]], [[PERSON_16]]; ' +
      'brown fox; grace period, GRACE.',
  );
  assert.equal(vault.unmask(later.text), notes, 'each form comes back exactly as written');
  // Other scripts are matched as written.
  await gateText('Ask 张伟.', { vault, classify: classifierFor([['person-name', '张伟']]) });
  assert.equal((await gateText('张伟 and 张伟伟', { vault })).text, '[[PERSON_17]] and [[PERSON_17]]伟');
});

test('strict categories cannot be stored or passed as anything but mask', async () => {
  assert.deepEqual(normalizePrivacyPolicy(undefined), defaultPrivacyPolicy);
  for (const category of ['credential', 'payment-card', 'government-id'])
    for (const action of ['allow', 'ask'])
      assert.equal(privacyPolicySchema.safeParse({ [category]: action }).success, false, `${category}:${action}`);
  assert.equal(privacyPolicySchema.safeParse({ email: 'allow', credential: 'mask' }).success, true);
  assert.equal(privacyPolicySchema.safeParse({ unknown: 'mask' }).success, false);
  assert.deepEqual(
    normalizePrivacyPolicy({ credential: 'allow', 'payment-card': 'ask', email: 'allow', phone: 'bogus' }),
    { ...defaultPrivacyPolicy, email: 'allow' },
  );
  for (const category of privacyCategories) assert.ok(privacyCategoryLabels[category]);

  const loose = { credential: 'allow', 'payment-card': 'allow', 'government-id': 'allow' } as never;
  const result = await gate(`sk-FAKE_TEST_ONLY 4111 1111 1111 1111 ${prcId('11010119000101001')}`, { policy: loose });
  assert.equal(result.text, '[[SECRET_1]] [[CARD_1]] [[ID_1]]');
});

test('ask leaves values in place with stable ids until the user decides', async () => {
  const vault = new PrivacyVault();
  const text = 'Mail a@example.com or b@example.com, call 415-555-0132, again a@example.com, card 4111111111111111';
  const result = await gateText(text, { vault, policy: { email: 'ask', phone: 'ask' } });
  assert.equal(
    result.text,
    'Mail a@example.com or b@example.com, call 415-555-0132, again a@example.com, card [[CARD_1]]',
  );
  assert.deepEqual(
    result.asks.map(({ id, category, text: value, ranges }) => [id, category, value, ranges.length]),
    [
      ['ask-1', 'email', 'a@example.com', 2],
      ['ask-2', 'email', 'b@example.com', 1],
      ['ask-3', 'phone', '415-555-0132', 1],
    ],
  );
  for (const ask of result.asks)
    for (const range of ask.ranges) assert.equal(result.text.slice(range.start, range.end), ask.text);
  assert.deepEqual(result.findings, [
    { category: 'payment-card', action: 'mask', count: 1 },
    { category: 'email', action: 'ask', count: 3 },
    { category: 'phone', action: 'ask', count: 1 },
  ]);

  const picked = applyAskDecisions(result, { 'ask-1': 'mask', 'ask-2': 'allow' }, vault);
  assert.equal(picked.text, 'Mail [[EMAIL_1]] or b@example.com, call [[PHONE_1]], again [[EMAIL_1]], card [[CARD_1]]');
  assert.deepEqual(picked.asks, []);
  assert.deepEqual(picked.findings, [
    { category: 'payment-card', action: 'mask', count: 1 },
    { category: 'email', action: 'mask', count: 2 },
    { category: 'email', action: 'allow', count: 1 },
    { category: 'phone', action: 'mask', count: 1 },
  ]);
  assert.equal(vault.unmask(picked.text), text);

  assert.equal(applyAskDecisions(result, 'allow', new PrivacyVault()).text, result.text);
  assert.equal(
    applyAskDecisions(result, 'mask', new PrivacyVault()).text,
    'Mail [[EMAIL_1]] or [[EMAIL_2]], call [[PHONE_1]], again [[EMAIL_1]], card [[CARD_1]]',
  );
  assert.throws(() => applyAskDecisions({ ...result, text: result.text.replace('a@', 'z@') }, 'allow', vault));
});

test('the local classifier refuses any endpoint that is not loopback', () => {
  let called = false;
  const fetch = (async () => {
    called = true;
    return reply('{"items":[]}');
  }) as typeof globalThis.fetch;
  for (const baseUrl of [
    'https://api.example.com/v1',
    'http://192.168.1.2:8000/v1',
    'http://10.0.0.5/v1',
    'http://0.0.0.0:8000/v1',
    'http://localhost@evil.example/v1',
    'http://127.0.0.1.nip.io/v1',
    'http://localhost.evil.example/v1',
    'file:///tmp/socket',
    'not a url',
  ])
    assert.throws(() => localClassifier({ baseUrl, model: 'm', fetch }), PrivacyClassifierError, baseUrl);
  assert.equal(called, false);
  for (const baseUrl of ['http://127.0.0.1:8000/v1', 'http://localhost:8000/v1/', 'http://[::1]:8000/v1'])
    assert.doesNotThrow(() => localClassifier({ baseUrl, model: 'm', fetch }), baseUrl);
});

test('the local classifier sends the model, disables thinking, forbids redirects and drops invented items', async () => {
  const requests: Array<{ url: string; init: RequestInit; body: Record<string, any> }> = [];
  const fetch = (async (url: string, init: RequestInit) => {
    requests.push({ url, init, body: JSON.parse(String(init.body)) });
    return reply(
      '<think>names</think>Here you go:\n```json\n' +
        JSON.stringify({
          items: [
            { category: 'person-name', text: 'Zhang Wei' },
            { category: 'person', text: 'Li Na' },
            { category: 'postal-address', text: '1 Invented Street' },
            { category: 'nickname', text: 'Wei' },
            { category: 'constructor', text: 'Zhang' },
            { category: 'person-name', text: 'L' },
          ],
        }) +
        '\n```',
    );
  }) as typeof globalThis.fetch;
  const classify = localClassifier({
    baseUrl: 'http://127.0.0.1:8000/v1/',
    model: 'local-model',
    apiKey: 'FAKE',
    fetch,
  });
  const result = await gateText('Zhang Wei and Li Na use Linux; Li Nan is another name', {
    vault: new PrivacyVault(),
    classify,
  });
  assert.equal(result.classifier, 'ok');
  assert.equal(result.text, '[[PERSON_1]] and [[PERSON_2]] use Linux; Li Nan is another name');
  assert.equal(requests.length, 1);
  const [{ url, init, body }] = requests;
  assert.equal(url, 'http://127.0.0.1:8000/v1/chat/completions');
  assert.equal(init.redirect, 'error');
  assert.equal((init.headers as Record<string, string>).authorization, 'Bearer FAKE');
  assert.equal(body.model, 'local-model');
  assert.deepEqual(body.chat_template_kwargs, { enable_thinking: false, reasoning_effort: 'low' });
  assert.equal(body.messages.at(-1).content, 'Zhang Wei and Li Na use Linux; Li Nan is another name');
});

test('classifier answers are parsed leniently but never guessed', () => {
  const item = { category: 'email', text: 'a@example.com' };
  for (const content of [
    JSON.stringify({ items: [item] }),
    JSON.stringify([item]),
    `Sure!\n${JSON.stringify({ findings: [item] })}\nDone.`,
    `<think>{"items":[{"category":"x","text":"y"}]}</think>\n${JSON.stringify({ items: [item] })}`,
    '```\n' + JSON.stringify([item, { category: 1, text: 'bad' }, null]) + '\n```',
  ])
    assert.deepEqual(parseClassifierItems(content), [item], content);
  assert.deepEqual(parseClassifierItems('{"items":[]}'), []);
  for (const content of ['', 'no personal details found', '{"items": [}', '<think>{"items":[]}'])
    assert.throws(() => parseClassifierItems(content), PrivacyClassifierError, content);
});

test('long text is chunked under the cap; too much text fails instead of being partly checked', async () => {
  const sizes: number[] = [];
  const fetch = (async (_url: string, init: RequestInit) => {
    const chunk: string = JSON.parse(String(init.body)).messages.at(-1).content;
    sizes.push(chunk.length);
    return reply(
      JSON.stringify({
        items: chunk.includes('Sam Example') ? [{ category: 'person-name', text: 'Sam Example' }] : [],
      }),
    );
  }) as typeof globalThis.fetch;
  const text =
    'Filler sentence that says nothing at all. '.repeat(60) + 'Ask Sam Example.\n' + 'More filler here. '.repeat(80);
  const classify = localClassifier({ baseUrl: 'http://localhost:8000/v1', model: 'm', fetch, chunkChars: 1000 });
  const result = await gateText(text, { vault: new PrivacyVault(), classify });
  assert.equal(result.classifier, 'ok');
  assert.ok(sizes.length >= 4 && sizes.every((size) => size <= 1000), String(sizes));
  assert.ok(result.text.includes('Ask [[PERSON_1]].') && !result.text.includes('Sam Example'));

  const capped = localClassifier({
    baseUrl: 'http://localhost:8000/v1',
    model: 'm',
    fetch,
    chunkChars: 1000,
    maxChunks: 2,
  });
  const tooLong = await gateText(`${text} key sk-FAKE_TEST_ONLY`, { vault: new PrivacyVault(), classify: capped });
  assert.equal(tooLong.classifier, 'failed');
  assert.ok(tooLong.text.endsWith('key [[SECRET_1]]') && tooLong.text.includes('Sam Example'));
});

test('classifier failure or timeout keeps the deterministic masks and says so', { timeout: 5000 }, async () => {
  const text = 'Zhang Wei, card 4111 1111 1111 1111, mail a@example.com';
  const expected = 'Zhang Wei, card [[CARD_1]], mail [[EMAIL_1]]';

  const httpError = localClassifier({
    baseUrl: 'http://127.0.0.1:8000/v1',
    model: 'm',
    fetch: (async () => new Response('down', { status: 503 })) as typeof fetch,
  });
  const failed = await gate(text, { classify: httpError });
  assert.deepEqual([failed.classifier, failed.text], ['failed', expected]);

  const thrown = await gate(text, {
    classify: () => {
      throw new Error('boom');
    },
  });
  assert.deepEqual([thrown.classifier, thrown.text], ['failed', expected]);

  const started = Date.now();
  const stuck = await gate(text, { classify: () => new Promise(() => {}), deadlineMs: 50 });
  assert.deepEqual([stuck.classifier, stuck.text], ['timeout', expected]);
  assert.ok(Date.now() - started < 2000);

  let aborted = false;
  const hanging = localClassifier({
    baseUrl: 'http://127.0.0.1:8000/v1',
    model: 'm',
    fetch: ((_url: string, init: RequestInit) =>
      new Promise((_resolve, reject) =>
        init.signal!.addEventListener('abort', () => {
          aborted = true;
          reject(init.signal!.reason);
        }),
      )) as typeof fetch,
  });
  assert.equal((await gate(text, { classify: hanging, deadlineMs: 50 })).classifier, 'timeout');
  assert.equal(aborted, true);

  const junk: PrivacyClassifier = async () => [
    { category: 'person-name', start: -1, end: 4 },
    { category: 'person-name', start: 0, end: 999 },
    { category: 'bogus' as PrivacyCategory, start: 0, end: 4 },
    { category: 'person-name', start: 0, end: 9 },
  ];
  assert.equal((await gate(text, { classify: junk })).text, `[[PERSON_1]]${expected.slice(9)}`);
  assert.equal((await gate('   ', { classify: junk })).classifier, 'ok');
  assert.equal((await gate(text)).classifier, 'skipped');
});

test('cancelling the caller stops the gate instead of returning unchecked text', { timeout: 5000 }, async () => {
  const controller = new AbortController();
  const pending = gate('Zhang Wei', { classify: () => new Promise(() => {}), signal: controller.signal });
  controller.abort(new Error('cancelled'));
  await assert.rejects(pending, /cancelled/);
  await assert.rejects(gate('x', { signal: AbortSignal.abort(new Error('early')) }), /early/);
});
