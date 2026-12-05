import assert from 'node:assert/strict';
import { test } from 'node:test';
import { scanOutbound } from '../src/server/github-gate.ts';
import { sanitizeLayaReviewValue } from '../src/server/laya-review-store.ts';
import { credentialSpans, findEmails, redactCredentials } from '../src/server/sensitive-patterns.ts';

// Outputs recorded from redact() and scanOutbound before their patterns moved to sensitive-patterns.ts.
const redactCorpus = [
  '-----BEGIN RSA PRIVATE KEY-----\nMIIEfakeFAKEfake\n-----END RSA PRIVATE KEY-----\nafter',
  '-----BEGIN OPENSSH PRIVATE KEY-----\nunterminated FAKE',
  'Authorization: Bearer abc.def\ncookie: a=b\n  X-Api-Key : FAKEKEY\nnext line',
  'key sk-test_FAKE123 and pk-live-x and xai-abc-def and SK-UPPER',
  'ghp_' +
    'a'.repeat(36) +
    ' github_pat_' +
    'A1'.repeat(20) +
    ' xoxb-123-abc AKIA' +
    'A'.repeat(16) +
    ' AIza' +
    'b'.repeat(35),
  'jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ4In0.c2ln and eyJonly',
  'Bearer abcdef; basic dXNlcjpwYXNz, bearer "quoted"',
  'api_key="abc def" password=hunter2 token: x "secret":"s3" client-access-key: \'q w\' credentials=a,b cookie=c&d',
  'https://user:pw@example.com/a?token=abc&x=1#access_token=zz',
  'https://example.com/docs/api?q=1&code=XYZ&sig=1&key=2&apiKey=3 http://example.com/p#frag',
  'see http://[bad and https://ok.example/',
  'data:image/png;base64,AAAA=" next data:text/plain;base64,QUJD',
  'plain text with nothing 4111 1111 1111 1111 /Users/someone/x',
  '中文 token：值 password：中文 密码=abc',
];
const scanCorpus: Array<[string, Parameters<typeof scanOutbound>[1]?]> = [
  ['C:\\Users\\x\\notes.md and /home/runner/work and /home/y/a and /Users/z/b/c.txt)'],
  ['mail k@example.test, noreply@github.com, 1+u@users.noreply.github.com a@b@c.org x@y.co.uk.'],
  ['allowed a@example.test and b@example.test', { allowEmails: ['A@example.test'] }],
  ['path /Users/kevin/proj secret ghp_' + 'a'.repeat(36), { allow: ['kevin'] }],
  ['-----BEGIN RSA PRIVATE KEY----- Bearer ' + 'x'.repeat(24) + ' sk-' + 'b'.repeat(24)],
  ['claude-data side-session-notes coordinator-handover-1 x-handover.md claude_abcdefghijk'],
  ['> user: hello\n“主人：做这个” and 「用户：那个」 [项目规则更新] [调用方 A 的消息]'],
  ['blocked words here', { block: ['WORDS'] }],
  ['email at line\nsecond k@x.io\nthird /Users/a/b'],
];

const redacted = [
  '[redacted private key]\nafter',
  '[redacted private key]',
  'Authorization: [redacted]\ncookie: [redacted]\n  X-Api-Key : [redacted]\nnext line',
  'key [redacted] and [redacted] and [redacted] and [redacted]',
  '[redacted] [redacted] [redacted] [redacted] [redacted]',
  'jwt [redacted] and [redacted]',
  'Bearer [redacted]; basic [redacted], bearer "quoted"',
  'api_key=[redacted] password=[redacted] token: [redacted] "secret":[redacted] client-access-key: [redacted] credentials=[redacted],b cookie=[redacted]&d',
  'https://[redacted]@example.com/a?token=[redacted]&x=1#[redacted]',
  'https://example.com/docs/api?q=1&code=[redacted]&sig=[redacted]&key=[redacted]&apiKey=[redacted] http://example.com/p#frag',
  'see [redacted invalid URL] and https://ok.example/',
  '[redacted attachment content]" next [redacted attachment content]',
  'plain text with nothing 4111 1111 1111 1111 /Users/someone/x',
  '中文 token：值 password：中文 密码=abc',
];
const scanned = [
  [
    { rule: 'local-path', field: 'f', line: 1, shown: 'C:\\***\\notes.md' },
    { rule: 'local-path', field: 'f', line: 1, shown: '/home/***/a' },
    { rule: 'local-path', field: 'f', line: 1, shown: '/Users/***/c.txt' },
  ],
  [
    { rule: 'email', field: 'f', line: 1, shown: 'k***@example.test' },
    { rule: 'email', field: 'f', line: 1, shown: 'b***@c.org' },
    { rule: 'email', field: 'f', line: 1, shown: 'x***@y.co.uk' },
  ],
  [{ rule: 'email', field: 'f', line: 1, shown: 'b***@example.test' }],
  [{ rule: 'secret', field: 'f', line: 1, shown: '密钥样式' }],
  [
    { rule: 'secret', field: 'f', line: 1, shown: '密钥样式' },
    { rule: 'secret', field: 'f', line: 1, shown: '密钥样式' },
    { rule: 'secret', field: 'f', line: 1, shown: '密钥样式' },
  ],
  [
    { rule: 'record-file', field: 'f', line: 1, shown: 'claude-data' },
    { rule: 'record-file', field: 'f', line: 1, shown: 'side-session-notes' },
    { rule: 'record-file', field: 'f', line: 1, shown: 'coordinator-handover-1' },
    { rule: 'record-file', field: 'f', line: 1, shown: 'x-handover.md' },
    { rule: 'record-file', field: 'f', line: 1, shown: 'claude_abcdefghijk' },
  ],
  [
    { rule: 'chat-quote', field: 'f', line: 1, shown: '聊天引用' },
    { rule: 'chat-quote', field: 'f', line: 2, shown: '聊天引用' },
    { rule: 'chat-quote', field: 'f', line: 2, shown: '聊天引用' },
    { rule: 'chat-quote', field: 'f', line: 2, shown: '聊天引用' },
    { rule: 'chat-quote', field: 'f', line: 2, shown: '聊天引用' },
  ],
  [{ rule: 'chat-quote', field: 'f', line: 1, shown: '聊天引用' }],
  [
    { rule: 'email', field: 'f', line: 2, shown: 'k***@x.io' },
    { rule: 'local-path', field: 'f', line: 3, shown: '/Users/***/b' },
  ],
];

test('shared credential patterns keep review redaction byte-identical', () => {
  redactCorpus.forEach((text, index) => {
    assert.equal(redactCredentials(text), redacted[index], text);
    assert.equal(sanitizeLayaReviewValue(text).value, redacted[index], text);
  });
});

test('shared email and path patterns keep outbound scan results identical', () => {
  scanCorpus.forEach(([text, options], index) =>
    assert.deepEqual(scanOutbound([{ field: 'f', value: text }], options), scanned[index], text),
  );
});

test('credential spans cover exactly what redaction replaces', () => {
  const text = 'Authorization: Bearer FAKE.TOKEN\nsee https://u:p@example.test/a?x=1&token=FAKE#ok then sk-FAKE_1';
  const values = credentialSpans(text).map(({ start, end }) => text.slice(start, end));
  assert.ok(values.includes('Bearer FAKE.TOKEN'));
  assert.ok(values.includes('FAKE.TOKEN'));
  assert.ok(values.includes('u:p'));
  assert.ok(values.includes('FAKE'));
  assert.ok(values.includes('sk-FAKE_1'));
  assert.ok(!values.some((value) => value.includes('example.test') || value.includes('x=1')));
  assert.deepEqual(credentialSpans('see http://[bad here'), [{ start: 4, end: 15 }]);
  assert.deepEqual(credentialSpans('data:image/png;base64,AAAA'), []);
});

test('email offsets point at the address inside its word', () => {
  const text = '邮箱 a@b@c.org, x@y.co.uk.';
  assert.deepEqual(
    findEmails(text).map(({ start, end, text: match }) => [text.slice(start, end), match]),
    [
      ['b@c.org', 'b@c.org'],
      ['x@y.co.uk', 'x@y.co.uk'],
    ],
  );
});
