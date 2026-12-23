import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rendererRecovery } from '../src/electron/renderer-recovery.ts';
import { ComposerSession } from '../src/ui/composer-session.ts';
import { leftBroadcast } from '../src/ui/conversation-history.ts';
import { keepDrafts, readDrafts } from '../src/ui/draft-store.ts';

function storage(initial?: string) {
  const values = new Map(initial ? [['pugport-drafts', initial]] : []);
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => void values.set(key, value),
    removeItem: (key: string) => void values.delete(key),
  };
}

test('unsent text survives a restart; private chats, sent and moved drafts are not kept', () => {
  const store = storage();
  const session = new ComposerSession();
  const privacy = (scope: string) =>
    scope === 'conversation:private' ? true : scope === 'conversation:late' ? undefined : false;
  const kept = keepDrafts(session, store, privacy);
  const type = (scope: string, content: string) => session.changeDraft(scope, (draft) => ({ ...draft, content }));
  type('new:chat', 'half a thought');
  type('conversation:a', 'to send');
  type('conversation:private', 'secret');
  kept.save();
  assert.deepEqual(readDrafts(store), { 'new:chat': 'half a thought', 'conversation:a': 'to send' });
  type('conversation:a', '');
  session.moveScope('new:chat', 'conversation:b');
  kept.stop();
  assert.deepEqual(readDrafts(store), { 'conversation:b': 'half a thought' });

  // Before the chats are loaded nothing is known about a scope, so what is stored stays.
  const again = storage(JSON.stringify({ 'conversation:late': 'kept', 'conversation:b': 'half a thought' }));
  const next = new ComposerSession();
  const restored = keepDrafts(next, again, privacy);
  assert.equal(next.getSnapshot().drafts['conversation:late']?.content, 'kept');
  restored.save();
  assert.equal(readDrafts(again)['conversation:late'], 'kept');
  restored.stop();
  assert.deepEqual(readDrafts(storage('not json')), {});
});

test('what an open chat showed is kept when newer traffic pushes it out of the broadcasts', () => {
  const [a, b, c] = ['a', 'b', 'c'].map((id) => ({ id }));
  assert.deepEqual(leftBroadcast([a!, b!], [b!, c!], []), [a]);
  assert.deepEqual(leftBroadcast([a!, b!], [b!, c!], [a!]), [], 'already in the loaded history');
  assert.deepEqual(leftBroadcast([], [c!], []), []);
});

test('a crashed page loads again, but not after a normal exit or in a crash loop', () => {
  let at = 0;
  const recover = rendererRecovery(() => at);
  assert.equal(recover('clean-exit'), false);
  assert.deepEqual(
    [recover('crashed'), recover('oom'), recover('crashed'), recover('crashed')],
    [true, true, true, false],
  );
  at = 61_000;
  assert.equal(recover('crashed'), true);
});
