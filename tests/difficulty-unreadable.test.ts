import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { test } from 'node:test';
import { chooseTier } from '../src/server/tier-choice.ts';

test('a message is still answered when the difficulty model cannot be read, and judged again once it can', (t) => {
  const open = fs.openSync;
  const read = fs.readSync as (...args: unknown[]) => number;
  const logged = t.mock.method(console, 'error', () => {});
  const unreadable = t.mock.method(fs, 'openSync', (...args: Parameters<typeof open>) => {
    if (String(args[0]).endsWith('difficulty-model.bin')) throw new Error('gone');
    return open(...args);
  });
  syncBuiltinESMExports();
  t.after(syncBuiltinESMExports);
  const pick = (options = {}) => chooseTier({ text: '给登录页加一个忘记密码的链接。' }, options);
  assert.equal(pick().why.tier, 'standard');
  assert.equal(pick({ asked: 'strong' }).why.tier, 'strong');
  assert.equal(logged.mock.callCount(), 1);
  unreadable.mock.restore();
  // Whole, but not what was shipped: one byte differs.
  const damaged = t.mock.method(fs, 'readSync', (...args: unknown[]) => {
    const size = read(...args);
    (args[1] as Buffer)[0]! ^= 1;
    return size;
  });
  syncBuiltinESMExports();
  assert.deepEqual([pick().why.tier, pick().judged.notLight], ['standard', 0.5]);
  damaged.mock.restore();
  syncBuiltinESMExports();
  assert.notEqual(pick().judged.notLight, 0.5);
});
