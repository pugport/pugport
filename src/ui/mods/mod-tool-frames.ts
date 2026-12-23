import type { ModToolSettle } from '../../shared/mod-tools';

/** App.tsx forwards the backend's `mod-tool` events to ModToolHost under this name. */
export const MOD_TOOL_OFFER_EVENT = 'pugport-mod-tool';

/** A connected frame of this window that can answer its Mod's tool calls. */
export type ModToolFrame = {
  /** Mounted only for tool calls; a frame the user can open is preferred, so they see the change happen. */
  background: boolean;
  call(tool: string, args: Record<string, unknown>, timeoutMs: number): Promise<ModToolSettle>;
};

const frames = new Map<string, Set<ModToolFrame>>();
const waiting = new Set<() => void>();

export function registerModToolFrame(instanceId: string, frame: ModToolFrame): () => void {
  const set = frames.get(instanceId) ?? new Set();
  frames.set(instanceId, set.add(frame));
  for (const check of [...waiting]) check();
  return () => {
    set.delete(frame);
    if (!set.size && frames.get(instanceId) === set) frames.delete(instanceId);
  };
}

export function modToolFrame(instanceId: string): ModToolFrame | undefined {
  const set = [...(frames.get(instanceId) ?? [])];
  return set.find((frame) => !frame.background) ?? set[0];
}

export function waitForModToolFrame(instanceId: string, timeoutMs: number): Promise<ModToolFrame | undefined> {
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      waiting.delete(check);
      resolve(modToolFrame(instanceId));
    };
    const check = () => {
      if (modToolFrame(instanceId)) finish();
    };
    const timer = setTimeout(finish, timeoutMs);
    waiting.add(check);
    check();
  });
}
