import type { ApiBillingRequest, ApiBillingResult } from '../shared/api-billing.ts';

/*
 * The backend's side of reading an API card's billing page: the desktop app owns the browser windows
 * (src/electron/api-billing.ts) and answers over the IPC channel it forked this process with. Without the desktop app
 * (a plain dev server, tests) there is no browser, and the sync says so.
 */

export type ApiBillingBridge = {
  available(): boolean;
  request(request: ApiBillingRequest, timeoutMs: number): Promise<ApiBillingResult>;
};

const pending = new Map<number, { resolve: (result: ApiBillingResult) => void; timer: NodeJS.Timeout }>();
let sequence = 0;

/** Called by main.ts for every message from the desktop app; true when it was a billing result. */
export function handleApiBillingReply(message: unknown): boolean {
  const reply = message as { type?: string; requestId?: number; result?: ApiBillingResult };
  if (reply?.type !== 'api-billing-result' || typeof reply.requestId !== 'number') return false;
  const waiting = pending.get(reply.requestId);
  if (!waiting) return true;
  pending.delete(reply.requestId);
  clearTimeout(waiting.timer);
  waiting.resolve(
    reply.result && typeof reply.result.ok === 'boolean'
      ? reply.result
      : { ok: false, code: 'error', message: '桌面版没有给出结果。' },
  );
  return true;
}

export const desktopApiBilling: ApiBillingBridge = {
  // The desktop app says so when it forks the backend with its billing reader attached.
  available: () => process.env.PUGPORT_API_BILLING === '1' && typeof process.send === 'function' && process.connected,
  request(request, timeoutMs) {
    if (!desktopApiBilling.available())
      return Promise.resolve({ ok: false, code: 'unavailable', message: '同步 OpenAI 余额需要 PugPort 桌面版。' });
    const requestId = ++sequence;
    return new Promise<ApiBillingResult>((resolve) => {
      const timer = setTimeout(() => {
        pending.delete(requestId);
        resolve({ ok: false, code: 'timeout', message: '桌面版没有及时回应，请稍后重试。' });
      }, timeoutMs);
      pending.set(requestId, { resolve, timer });
      try {
        process.send!({ type: 'api-billing', requestId, request });
      } catch {
        pending.delete(requestId);
        clearTimeout(timer);
        resolve({ ok: false, code: 'unavailable', message: '无法联系桌面版，请重启 PugPort 后再试。' });
      }
    });
  },
};
