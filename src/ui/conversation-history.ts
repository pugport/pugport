type Entry = { id: string };

/**
 * State broadcasts carry only the newest messages and tasks of all chats. What the open chat showed and the next
 * broadcast no longer carries is returned here, so it can join the loaded history instead of disappearing.
 */
export function leftBroadcast<T extends Entry>(shown: readonly T[], now: readonly T[], history: readonly T[]): T[] {
  if (!shown.length) return [];
  const known = new Set([...now, ...history].map((item) => item.id));
  return shown.filter((item) => !known.has(item.id));
}
