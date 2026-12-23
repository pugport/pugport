/** Whether a window whose page process ended should load again: not on a normal exit, and not in a crash loop. */
export function rendererRecovery(now: () => number = Date.now, limit = 3, windowMs = 60_000) {
  let recent: number[] = [];
  return (reason: string) => {
    if (reason === 'clean-exit') return false;
    recent = recent.filter((at) => now() - at < windowMs);
    if (recent.length >= limit) return false;
    recent.push(now());
    return true;
  };
}
