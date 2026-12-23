import type { ComposerDraft, ComposerSession } from './composer-session';

const key = 'pugport-drafts';
const limits = { drafts: 50, characters: 20_000 };
type DraftStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export function readDrafts(storage: DraftStorage): Record<string, string> {
  try {
    const value: unknown = JSON.parse(storage.getItem(key) ?? '{}');
    if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
    return Object.fromEntries(
      Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string' && !!entry[1]),
    );
  } catch {
    return {};
  }
}

/**
 * Keeps the text of unsent messages on this computer, so quitting or a crash does not lose it. Attachments and
 * quotes live only in memory. `privacy` says whether a scope is a private chat; `undefined` (chats not loaded yet)
 * leaves what is stored alone.
 */
export function keepDrafts(
  session: ComposerSession,
  storage: DraftStorage,
  privacy: (scope: string, draft: ComposerDraft) => boolean | undefined,
  delay = 400,
) {
  for (const [scope, content] of Object.entries(readDrafts(storage)))
    if (!session.getSnapshot().drafts[scope]) session.changeDraft(scope, (draft) => ({ ...draft, content }));
  const seen = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const save = () => {
    if (timer) clearTimeout(timer);
    timer = undefined;
    const before = readDrafts(storage);
    const next = { ...before };
    const { drafts } = session.getSnapshot();
    // A draft that moved to its new chat no longer belongs under the old name.
    for (const scope of seen) if (!drafts[scope]) delete next[scope];
    for (const [scope, draft] of Object.entries(drafts)) {
      seen.add(scope);
      const isPrivate = privacy(scope, draft);
      if (isPrivate === undefined) continue;
      delete next[scope];
      if (!isPrivate && draft.content.trim()) next[scope] = draft.content.slice(0, limits.characters);
    }
    const kept = Object.entries(next).slice(-limits.drafts);
    try {
      if (kept.length) storage.setItem(key, JSON.stringify(Object.fromEntries(kept)));
      else storage.removeItem(key);
    } catch {
      // Storage can be full or unavailable; the draft itself stays in the window.
    }
  };
  const stop = session.subscribe(() => {
    timer ??= setTimeout(save, delay);
  });
  return {
    save,
    stop() {
      stop();
      if (timer) save();
    },
  };
}
