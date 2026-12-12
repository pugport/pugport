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
/**
 * A balance the platform reported: an overdrawn (negative) balance means nothing is left, so it counts as 0 rather
 * than as unreadable. Non-finite or absurd amounts are still rejected.
 */
const balanceUsd = (value: unknown): number | undefined => {
  const amount = typeof value === 'string' && /^\s*-?\d+(?:\.\d+)?\s*$/.test(value) ? Number(value) : value;
  if (typeof amount !== 'number' || !Number.isFinite(amount) || Math.abs(amount) > maxUsd) return;
  return Math.max(0, amount);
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
  const total = balanceUsd(root.total_available);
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
        const left = first(item, remainingKeys, balanceUsd) as number | undefined;
        if (left !== undefined && found.remainingUsd === undefined) found.remainingUsd = left;
      }
    }
    if (depth < 4)
      for (const child of Object.values(item).slice(0, 50))
        if (child && typeof child === 'object') queue.push({ value: child, depth: depth + 1 });
  }
  return found;
}

/** One amount as shown, sign included: "US$192.11", "$1,234.50", "-$12.50", "-US$ 12.50", "$-3". */
const amount = String.raw`([-−]?\s?(?:US)?\$\s?[-−]?\s?\d{1,7}(?:,\d{3})*(?:\.\d{1,6})?)`;
/** A shown amount in USD; a negative (overdrawn) balance is none left. */
const money = (text: string) => {
  const value = usd(text.replace(/^[^\d]*/, '').replace(/,/g, ''));
  return value === undefined ? undefined : /[-−]/.test(text) ? 0 : value;
};
const months = String.raw`(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)[a-z]*\.?`;
/** Labels that name what is left of the credit itself. */
const balanceLabel = String.raw`\b(?:(?:api\s+)?credits?\s+(?:remaining|left|balance)|available\s+credits?|remaining\s+credits?)\b`;
/** Words that make an amount spending or a cap, never the balance ("Monthly spend $15.00 / $120.00"). */
const spendWords = /\b(?:spend|spent|spending|used|usage|limit|limits|budget|cost|costs|invoice)\b/i;

/** The billing page as the user sees it: "Credit remaining US$192.11 / US$200.00 · Renews Jan 12, 2027". */
function readText(text: string, now: number): Partial<BillingReading> {
  const page = text.replace(/\s+/g, ' ').slice(0, 20_000);
  const found: Partial<BillingReading> = {};
  let match: { left: string; of?: string } | undefined;
  // A balance label followed by its amount, with no spending words in between.
  for (const hit of page.matchAll(
    new RegExp(String.raw`${balanceLabel}([^$\d\-−]{0,40})${amount}(?:\s*/\s*${amount})?`, 'gi'),
  )) {
    if (spendWords.test(hit[1]!)) continue;
    match = { left: hit[2]!, ...(hit[3] ? { of: hit[3] } : {}) };
    break;
  }
  // An amount (or amount / total) followed by "remaining" in a credit or grant context, never after spending words.
  if (!match)
    for (const hit of page.matchAll(
      new RegExp(String.raw`${amount}(?:\s*/\s*${amount})?\s+(?:(?:in\s+)?credits?\s+)?(?:remaining|left)\b`, 'gi'),
    )) {
      const before = page.slice(Math.max(0, hit.index - 80), hit.index);
      if (!/\b(?:credits?|grants?)\b/i.test(before + hit[0]) || spendWords.test(before)) continue;
      match = { left: hit[1]!, ...(hit[2] ? { of: hit[2] } : {}) };
      break;
    }
  if (!match) return found;
  const left = money(match.left);
  const of = match.of ? money(match.of) : undefined;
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
  const future = (value: string | undefined) => (value && Date.parse(value) > now ? value : undefined);
  const observedExpiry = future(reading.expiresAt);
  const expiryMoved =
    !!observedExpiry &&
    (!policy?.expiresAt || Math.abs(Date.parse(observedExpiry) - Date.parse(policy.expiresAt)) >= 60_000);
  const base = policy ?? { ...apiBudgetStored.parse({}), startedAt: at };
  // A saved expiry already past, with no new one observed, is dropped: kept, it would mark the synced balance expired
  // at once (or let the monthly renewal overwrite it). A monthly credit needs a renewal time, and only a monthly
  // credit carries a linked account, so both go with it.
  const staleExpiry = !observedExpiry && !!base.expiresAt && !future(base.expiresAt);
  const expiresAt = observedExpiry ?? future(base.expiresAt);
  const monthlyUsd =
    reading.monthlyUsd !== undefined && expiresAt && reading.monthlyUsd >= base.perRunUsd
      ? reading.monthlyUsd
      : undefined;
  const needed =
    force ||
    policy?.limitUsd === undefined ||
    Math.abs(driftUsd) >= driftThresholdUsd ||
    (monthlyUsd !== undefined && monthlyUsd !== policy?.monthlyUsd) ||
    expiryMoved ||
    staleExpiry;
  if (!needed) return { action: 'unchanged', driftUsd };
  const {
    expiresAt: _expiresAt,
    monthlyUsd: savedMonthly,
    linkedAccountId: savedLink,
    ...kept
  } = base as ApiBudgetPolicy;
  const keepMonthly = expiresAt ? (monthlyUsd ?? savedMonthly) : undefined;
  const next: ApiBudgetPolicy = {
    ...kept,
    limitUsd: reading.remainingUsd,
    ...(expiresAt ? { expiresAt } : {}),
    ...(keepMonthly !== undefined ? { monthlyUsd: keepMonthly } : {}),
    ...(keepMonthly !== undefined && savedLink ? { linkedAccountId: savedLink } : {}),
    // The platform's balance already counts everything spent so far, so the local count starts again here.
    startedAt: at,
  };
  return { action: 'updated', policy: next, driftUsd };
}
