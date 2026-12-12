import type { ApiBalance, ApiBudgetPolicy, ApiBudgetView } from '../shared/api-providers.ts';
import { apiBudgetStored } from './api-budget.ts';

/*
 * Reconciles a card's local budget with what the platform itself reports, so usage in other tools does not make
 * PugPort's countdown drift. Everything here is pure: the controller reads the platform (a balance endpoint, or the
 * OpenAI billing page in the desktop app) and applies the result.
 */

/** What the platform reported: the USD balance left, and for a monthly grant its amount and next renewal. */
export type BillingReading = { remainingUsd: number; monthlyUsd?: number; expiresAt?: string };

const maxUsd = 1_000_000;
const usd = (value: unknown): number | undefined => {
  const amount = typeof value === 'string' && /^\s*\d+(?:\.\d+)?\s*$/.test(value) ? Number(value) : value;
  return typeof amount === 'number' && Number.isFinite(amount) && amount >= 0 && amount <= maxUsd ? amount : undefined;
};
/** Unix seconds, milliseconds or an ISO string, as an ISO time between 2000 and 2100. */
function time(value: unknown): string | undefined {
  if (typeof value === 'string' && /^\s*\d+(?:\.\d+)?\s*$/.test(value)) return time(Number(value));
  const ms =
    typeof value === 'number'
      ? value < 1e12
        ? value * 1000
        : value
      : typeof value === 'string'
        ? Date.parse(value)
        : NaN;
  return Number.isFinite(ms) && ms >= 946_684_800_000 && ms < 4_102_444_800_000
    ? new Date(ms).toISOString()
    : undefined;
}
const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
const first = (item: Record<string, unknown>, keys: readonly string[], read: (value: unknown) => unknown) => {
  for (const key of keys) {
    const value = read(item[key]);
    if (value !== undefined) return value;
  }
};

const remainingKeys = [
  'remaining_credit_amount_usd',
  'remaining_amount_usd',
  'remaining_usd',
  'credit_remaining_usd',
  'available_usd',
] as const;
const expiryKeys = ['expires_at', 'period_end', 'current_period_end', 'renews_at'] as const;

/** One parsed JSON response: the legacy credit summary, a grant list, or a subscription benefit (searched shallowly). */
function readJson(payload: unknown, now: number): Partial<BillingReading> {
  const found: Partial<BillingReading> = {};
  const root = record(payload);
  if (!root) return found;
  const total = usd(root.total_available);
  if (total !== undefined) found.remainingUsd = total;
  const grants = record(root.grants)?.data ?? (root.object === 'list' ? root.data : undefined);
  if (Array.isArray(grants)) {
    let left = 0;
    let counted = false;
    let earliest: string | undefined;
    for (const grant of grants.slice(0, 200).map(record)) {
      const amount = grant && usd(grant.grant_amount);
      if (!grant || amount === undefined) continue;
      const expires = time(grant.expires_at);
      if (expires && Date.parse(expires) <= now) continue;
      const used = usd(grant.used_amount) ?? 0;
      left += Math.max(0, amount - used);
      counted = true;
      if (expires && (!earliest || expires < earliest)) earliest = expires;
    }
    if (counted && found.remainingUsd === undefined) found.remainingUsd = Math.round(left * 1e6) / 1e6;
    if (earliest) found.expiresAt = earliest;
  }
  // A subscription benefit sits a level or two down (e.g. { benefits: [{ period_credit_amount_usd, … }] }).
  const queue: { value: unknown; depth: number }[] = [{ value: payload, depth: 0 }];
  let seen = 0;
  while (queue.length && seen++ < 500) {
    const { value, depth } = queue.shift()!;
    if (Array.isArray(value)) {
      if (depth < 4) queue.push(...value.slice(0, 50).map((item) => ({ value: item, depth: depth + 1 })));
      continue;
    }
    const item = record(value);
    if (!item) continue;
    const period = usd(item.period_credit_amount_usd);
    const cadence = typeof item.cadence === 'string' ? item.cadence.toLowerCase() : undefined;
    if (period !== undefined && period > 0 && (!cadence || cadence === 'monthly')) {
      const expires = first(item, expiryKeys, time) as string | undefined;
      if (!expires || Date.parse(expires) > now) {
        if (found.monthlyUsd === undefined && cadence === 'monthly') found.monthlyUsd = period;
        if (expires && !found.expiresAt) found.expiresAt = expires;
        const left = first(item, remainingKeys, usd) as number | undefined;
        if (left !== undefined && found.remainingUsd === undefined) found.remainingUsd = left;
      }
    }
    if (depth < 4)
      for (const child of Object.values(item).slice(0, 50))
        if (child && typeof child === 'object') queue.push({ value: child, depth: depth + 1 });
  }
  return found;
}

const amount = String.raw`(?:US)?\$\s?(\d{1,7}(?:,\d{3})*(?:\.\d{1,6})?)`;
const money = (text: string) => usd(text.replace(/,/g, ''));
const months = String.raw`(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.?`;

/** The billing page as the user sees it: "Credit remaining US$192.11 / US$200.00 · Renews Jan 12, 2027". */
function readText(text: string, now: number): Partial<BillingReading> {
  const page = text.replace(/\s+/g, ' ').slice(0, 20_000);
  const found: Partial<BillingReading> = {};
  const labelled = new RegExp(
    String.raw`(?:credit|credits|balance)\s+(?:remaining|left|available)[^$\d]{0,40}${amount}(?:\s*/\s*${amount})?`,
    'i',
  ).exec(page);
  const pair = labelled ?? new RegExp(String.raw`${amount}\s*/\s*${amount}`, 'i').exec(page);
  if (!pair) return found;
  const left = money(pair[1]!);
  const of = pair[2] ? money(pair[2]) : undefined;
  if (left === undefined || (of !== undefined && left > of + 1e-9)) return found;
  found.remainingUsd = left;
  const date = new RegExp(
    String.raw`(?:renews?|resets?|expires?|refreshes)(?:\s+(?:on|at))?\s*:?\s*(${months}\s+\d{1,2},?\s+\d{4}(?:,?\s+\d{1,2}:\d{2}(?::\d{2})?\s*(?:AM|PM)?)?|\d{4}-\d{2}-\d{2}(?:T[\d:.]+(?:Z|[+-]\d{2}:?\d{2})?)?)`,
    'i',
  ).exec(page);
  const expires = date ? time(date[1]!.replace(/,(?=\s+\d{1,2}:)/, '')) : undefined;
  if (expires && Date.parse(expires) > now) found.expiresAt = expires;
  // The "of" amount is the monthly grant only when the page says the credit renews.
  if (of !== undefined && of > 0 && /\b(?:monthly|per month|renews?|resets? (?:on|every))\b/i.test(page))
    found.monthlyUsd = of;
  return found;
}

/**
 * The balance in what the OpenAI billing page loaded: a parsed JSON response, the page's visible text, or a list of
 * both (JSON first). Nothing is guessed: without a readable USD balance the result is undefined.
 */
export function parseOpenAiBillingReading(payload: unknown, now = Date.now()): BillingReading | undefined {
  const parts = Array.isArray(payload) ? payload.slice(0, 40) : [payload];
  const found: Partial<BillingReading> = {};
  for (const part of parts) {
    const next =
      typeof part === 'string'
        ? (() => {
            const trimmed = part.trim();
            if (/^[{[]/.test(trimmed))
              try {
                return readJson(JSON.parse(trimmed), now);
              } catch {
                /* Not JSON after all: read it as page text. */
              }
            return readText(part, now);
          })()
        : readJson(part, now);
    found.remainingUsd ??= next.remainingUsd;
    found.monthlyUsd ??= next.monthlyUsd;
    found.expiresAt ??= next.expiresAt;
  }
  return validBillingReading(found);
}

/** A reading that crossed a process boundary, checked again: finite, non-negative USD and a real time. */
export function validBillingReading(value: unknown): BillingReading | undefined {
  const item = record(value);
  if (!item) return;
  const remainingUsd = usd(item.remainingUsd);
  if (remainingUsd === undefined || typeof item.remainingUsd !== 'number') return;
  const monthlyUsd = typeof item.monthlyUsd === 'number' ? usd(item.monthlyUsd) : undefined;
  const expiresAt =
    typeof item.expiresAt === 'string' && !Number.isNaN(Date.parse(item.expiresAt)) ? time(item.expiresAt) : undefined;
  if (item.monthlyUsd !== undefined && (monthlyUsd === undefined || monthlyUsd <= 0)) return;
  if (item.expiresAt !== undefined && !expiresAt) return;
  return {
    remainingUsd,
    ...(monthlyUsd !== undefined ? { monthlyUsd } : {}),
    ...(expiresAt ? { expiresAt } : {}),
  };
}

/** A billing page that is asking the user to sign in rather than showing billing. */
export function openAiBillingLoginRequired(page: { url: string; text?: string }): boolean {
  let url: URL;
  try {
    url = new URL(page.url);
  } catch {
    return true;
  }
  if (url.hostname !== 'platform.openai.com') return true;
  if (/(?:^|\/)(?:login|log-in|signin|sign-in|signup|auth)(?:\/|$)/i.test(url.pathname)) return true;
  const text = (page.text ?? '').replace(/\s+/g, ' ');
  return (
    /\b(?:log in|sign in)\b/i.test(text) &&
    /\b(?:sign up|create (?:an )?account|continue with google)\b/i.test(text) &&
    !/\b(?:credit (?:remaining|grants?)|billing)\b/i.test(text.slice(0, 4000))
  );
}

/** The platform's USD balance from a balance endpoint's answer; a negative balance (overdrawn) counts as none left. */
export function usdBalanceReading(balance: ApiBalance): BillingReading | undefined {
  const entry = balance.amounts?.find((item) => item.currency.toUpperCase() === 'USD');
  if (!entry || !Number.isFinite(entry.total)) return;
  return { remainingUsd: Math.min(maxUsd, Math.max(0, Math.round(entry.total * 1e6) / 1e6)) };
}

export type BudgetReconcile =
  | { action: 'deferred'; reason: 'in-flight' }
  | { action: 'unchanged'; driftUsd: number }
  | { action: 'updated'; policy: ApiBudgetPolicy; driftUsd: number };

/**
 * Whether and how the platform's reading replaces the local budget. A card with a run holding a reservation is never
 * touched (the run's spend is not in the platform's balance yet). Automatic checks change nothing for drift below the
 * threshold; a requested sync (`force`) always starts a new period at the platform's balance. Every other setting
 * (reservation, concurrency, preference, linked account, schedule) is kept.
 */
export function reconcileBudgetReading({
  policy,
  view,
  reading,
  force = false,
  driftThresholdUsd = 0.5,
  at = new Date().toISOString(),
}: {
  policy: ApiBudgetPolicy | undefined;
  view: ApiBudgetView | undefined;
  reading: BillingReading;
  force?: boolean;
  driftThresholdUsd?: number;
  at?: string;
}): BudgetReconcile {
  if (view && view.reservedUsd > 0) return { action: 'deferred', reason: 'in-flight' };
  const now = Date.parse(at);
  const local = view?.remainingUsd ?? policy?.limitUsd ?? 0;
  const driftUsd = Math.round((reading.remainingUsd - local) * 1e6) / 1e6;
  // A past renewal time would make the monthly renewal roll the balance back to the full grant at once.
  const expiresAt = reading.expiresAt && Date.parse(reading.expiresAt) > now ? reading.expiresAt : undefined;
  const expiryMoved =
    !!expiresAt && (!policy?.expiresAt || Math.abs(Date.parse(expiresAt) - Date.parse(policy.expiresAt)) >= 60_000);
  const base = policy ?? { ...apiBudgetStored.parse({}), startedAt: at };
  const monthlyUsd =
    reading.monthlyUsd !== undefined && (expiresAt ?? base.expiresAt) && reading.monthlyUsd >= base.perRunUsd
      ? reading.monthlyUsd
      : undefined;
  const needed =
    force ||
    policy?.limitUsd === undefined ||
    Math.abs(driftUsd) >= driftThresholdUsd ||
    (monthlyUsd !== undefined && monthlyUsd !== policy?.monthlyUsd) ||
    expiryMoved;
  if (!needed) return { action: 'unchanged', driftUsd };
  const next: ApiBudgetPolicy = {
    ...base,
    limitUsd: reading.remainingUsd,
    ...(monthlyUsd !== undefined ? { monthlyUsd } : {}),
    ...(expiresAt ? { expiresAt } : {}),
    // The platform's balance already counts everything spent so far, so the local count starts again here.
    startedAt: at,
  };
  return { action: 'updated', policy: next, driftUsd };
}
