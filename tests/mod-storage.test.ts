import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { MOD_STORAGE_LIST_MAX_BYTES, ModStorage } from '../src/server/mod-storage.ts';
import { modDataMethodSchemas } from '../src/shared/mod-data.ts';
import { isModBridgePayloadBounded } from '../src/ui/mods/mod-host-bridge.ts';

const storage = (quota?: number) => new ModStorage(new DatabaseSync(':memory:'), quota);

test('each Mod has its own namespace and writes are idempotent upserts', () => {
  const s = storage();
  s.put('example.finance', 'ledger', [{ key: 'tx_1', value: '{"amount":12.5}' }], new Date('2026-10-01T00:00:00Z'));
  s.put('example.other', 'ledger', [{ key: 'tx_1', value: 'other' }]);
  // The same write again keeps the first time: nothing changed.
  s.put('example.finance', 'ledger', [{ key: 'tx_1', value: '{"amount":12.5}' }], new Date('2026-10-02T00:00:00Z'));
  assert.deepEqual(s.get('example.finance', 'ledger', ['tx_1', 'missing']), [
    { key: 'tx_1', value: '{"amount":12.5}', updatedAt: '2026-10-01T00:00:00.000Z' },
  ]);
  assert.equal(s.get('example.other', 'ledger', ['tx_1'])[0]!.value, 'other');
  assert.equal(s.usage('example.finance').items, 1);
  assert.deepEqual(s.delete('example.finance', 'ledger', ['tx_1', 'tx_1']), { deleted: 1 });
  assert.equal(s.get('example.other', 'ledger', ['tx_1']).length, 1);
  assert.throws(
    () =>
      s.put('example.finance', 'ledger', [
        { key: 'a', value: '1' },
        { key: 'a', value: '2' },
      ]),
    { code: 'E_INVALID' },
  );
});

test('lists page by cursor and prefix without skipping or repeating', () => {
  const s = storage();
  const items = Array.from({ length: 25 }, (_, i) => ({
    key: `2026-10-${String(i + 1).padStart(2, '0')}`,
    value: `${i}`,
  }));
  s.put('example.finance', 'tx', items);
  s.put('example.finance', 'tx', [{ key: '2025-12-31', value: 'old' }]);
  const seen: string[] = [];
  let cursor: string | undefined;
  do {
    const page = s.list('example.finance', {
      collection: 'tx',
      prefix: '2026-',
      limit: 10,
      ...(cursor ? { cursor } : {}),
    });
    seen.push(...page.items.map((item) => item.key));
    cursor = page.cursor;
  } while (cursor);
  assert.deepEqual(
    seen,
    items.map((item) => item.key),
  );
  // A cursor belongs to its collection.
  const first = s.list('example.finance', { collection: 'tx', limit: 1 });
  assert.throws(() => s.list('example.finance', { collection: 'other', cursor: first.cursor! }), { code: 'E_INVALID' });
  assert.throws(() => s.list('example.finance', { collection: 'tx', cursor: 'not-a-cursor' }), { code: 'E_INVALID' });
});

test('a batch over the quota writes nothing', () => {
  const s = storage(100);
  s.put('example.finance', 'a', [{ key: 'k', value: 'x'.repeat(50) }]);
  assert.throws(
    () =>
      s.put('example.finance', 'a', [
        { key: 'k2', value: 'y'.repeat(30) },
        { key: 'k3', value: 'z'.repeat(30) },
      ]),
    { code: 'E_LIMIT' },
  );
  assert.deepEqual(s.get('example.finance', 'a', ['k2', 'k3']), []);
  // Replacing a value counts only the difference.
  s.put('example.finance', 'a', [{ key: 'k', value: 'w'.repeat(90) }]);
});

test('backup restores into the same Mod only, and delete needs the Mod ID repeated', () => {
  const s = storage();
  s.put('example.finance', 'ledger', [
    { key: 'a', value: '1' },
    { key: 'b', value: '2' },
  ]);
  s.put('example.finance', 'settings', [{ key: 'currency', value: 'CAD' }]);
  const backup = s.backup('example.finance');
  assert.equal(backup.items.length, 3);
  assert.throws(() => s.restore('example.other', backup), { code: 'E_INVALID' });
  assert.throws(() => s.clear('example.finance', 'yes'), { code: 'E_INVALID' });
  assert.deepEqual(s.clear('example.finance', 'example.finance'), { deleted: 3 });
  assert.deepEqual(s.restore('example.finance', JSON.parse(JSON.stringify(backup))), { restored: 3 });
  assert.deepEqual(s.backup('example.finance').items, backup.items);
  assert.deepEqual(s.owners(), [{ modId: 'example.finance', items: 3, bytes: s.usage('example.finance').bytes }]);
  assert.throws(() => s.restore('example.finance', { ...backup, format: 'other' }), { code: 'E_INVALID' });
});

test('list caps pages by JSON-escaped UTF-8 bytes so large quote-heavy items pass the real bridge bound', () => {
  const s = storage();
  const quoteHeavy = JSON.stringify({ text: '"\\'.repeat(16_000) }).slice(0, 64 * 1024);
  const largeKeys = Array.from({ length: 10 }, (_, i) => `big-${String(i).padStart(2, '0')}`);
  s.put(
    'example.coach',
    'days',
    largeKeys.map((key) => ({ key, value: quoteHeavy })),
  );
  const seen: string[] = [];
  let pages = 0;
  let cursor: string | undefined;
  do {
    const page = s.list('example.coach', { collection: 'days', limit: 500, ...(cursor ? { cursor } : {}) });
    assert.ok(page.items.length > 0 && page.items.length < 10, 'split into multiple bounded pages');
    assert.equal(isModBridgePayloadBounded(page), true, 'every page fits the real 600 KiB bridge ceiling');
    seen.push(...page.items.map((item) => item.key));
    cursor = page.cursor;
    pages++;
  } while (cursor);
  assert.ok(pages >= 2);
  assert.deepEqual(seen, largeKeys);

  // 500 small items still fit in a single page with no trailing cursor.
  const smallItems = Array.from({ length: 500 }, (_, i) => ({
    key: `card:${String(i).padStart(4, '0')}`,
    value: JSON.stringify({ term: `word-${i}`, note: 'short' }),
  }));
  s.put('example.coach', 'cards', smallItems);
  const onePage = s.list('example.coach', { collection: 'cards', prefix: 'card:', limit: 500 });
  assert.equal(onePage.items.length, 500);
  assert.equal(onePage.cursor, undefined);
  assert.equal(isModBridgePayloadBounded(onePage), true);
});

// 200 CJK characters, the longest legal key: 600 UTF-8 bytes before base64.
const cjkKey = (last: string) => `${'字'.repeat(199)}${last}`;

test('a cursor after a 200-character CJK key passes the frame schema and continues the list', () => {
  const s = storage();
  const keys = ['一', '二', '三'].map(cjkKey).sort();
  s.put(
    'example.coach',
    'words',
    keys.map((key) => ({ key, value: 'x' })),
  );
  const schema = modDataMethodSchemas['storage.list'];
  const seen: string[] = [];
  let cursor: string | undefined;
  do {
    const args = schema.parse({ collection: 'words', limit: 1, ...(cursor ? { cursor } : {}) });
    const page = s.list('example.coach', args);
    seen.push(...page.items.map((item) => item.key));
    cursor = page.cursor;
    if (cursor) assert.ok(cursor.length > 600, `cursor is ${cursor.length} characters`);
  } while (cursor);
  assert.deepEqual(seen, keys);
});

test('the next-page cursor counts toward the 512 KiB page budget', () => {
  const s = storage();
  // Eight items whose estimated size fills the budget exactly: only a page without its cursor would fit.
  const value = 'v'.repeat(64_838);
  const keys = Array.from({ length: 10 }, (_, i) => cjkKey(String.fromCharCode(0x4e00 + i)));
  s.put(
    'example.coach',
    'big',
    keys.map((key) => ({ key, value })),
  );
  const seen: string[] = [];
  let cursor: string | undefined;
  do {
    const page = s.list('example.coach', { collection: 'big', limit: 500, ...(cursor ? { cursor } : {}) });
    assert.ok(page.items.length > 0, 'every page returns at least one item');
    assert.ok(
      Buffer.byteLength(JSON.stringify(page)) <= MOD_STORAGE_LIST_MAX_BYTES,
      `page with cursor is ${Buffer.byteLength(JSON.stringify(page))} bytes`,
    );
    assert.equal(isModBridgePayloadBounded(page), true);
    seen.push(...page.items.map((item) => item.key));
    cursor = page.cursor;
  } while (cursor);
  assert.deepEqual(seen, keys);
});
