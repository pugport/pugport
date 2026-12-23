/*
 * The request/response channel between the backend and the desktop app for reading an OpenAI API card's real balance
 * from platform.openai.com in the card's own isolated sign-in (see src/electron/api-billing.ts): `login` shows a
 * window where the user signs in once, `read` loads the billing page hidden. Only the parsed balance comes back;
 * cookies and headers never leave the desktop app.
 */
export type ApiBillingRequest = { action: 'openai-billing-login' | 'openai-billing-read'; targetId: string };
export const apiBillingActions = ['openai-billing-login', 'openai-billing-read'] as const;
/** A card ID as used in a session partition name: `api-…`. */
export const apiBillingTargetPattern = /^api-[a-z0-9-]{1,40}$/;
export const apiBillingPartition = (targetId: string) => `persist:pugport-api-billing-${targetId}`;
export const openAiBillingOrigin = 'https://platform.openai.com';
export const openAiBillingLoginPage = `${openAiBillingOrigin}/settings/organization/billing/overview`;
export const openAiBillingReadPage = `${openAiBillingOrigin}/settings/organization/billing/credit-grants`;

export type ApiBillingResult = {
  ok: boolean;
  code?: 'login-required' | 'timeout' | 'load-failed' | 'closed' | 'unavailable' | 'error';
  /** The balance the billing page showed. */
  billing?: { remainingUsd: number; monthlyUsd?: number; expiresAt?: string };
  /** Plain-language explanation for the user. */
  message?: string;
};
