/** `pugport budget`: list the API cards' local budgets, or sync one card's balance and renewal time from the terminal. */
import type { ApiBudgetInput, ApiProviderView } from '../shared/api-providers.ts';
import type { PugPortClient } from './client.ts';

export type BudgetCommand = {
  kind: 'budget';
  /** A card's exact ID or its name (any letter case); without it every API card is listed. */
  card?: string;
  limitUsd?: number;
  monthlyUsd?: number;
  /** `--expires`, already converted to an ISO time in UTC. */
  expiresAt?: string;
  perRunUsd?: number;
  reset?: true;
  /** `--sync`: read the platform's real balance and renewal time instead of typing them in. */
  sync?: true;
  json?: boolean;
};

const money: Record<string, 'limitUsd' | 'monthlyUsd' | 'perRunUsd'> = {
  '--limit': 'limitUsd',
  '--monthly': 'monthlyUsd',
  '--per-run': 'perRunUsd',
};

const pad = (value: number) => String(value).padStart(2, '0');

/**
 * `--expires` as an ISO time in UTC: an ISO time with its offset (2026-12-12T21:24:52Z), a local time on this computer
 * (2026-12-12 16:24 or 2026-12-12T16:24, seconds optional) or a date alone (the start of that local day).
 */
export function parseExpiry(text: string): string | undefined {
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(\.\d{1,9})?)?)?(Z|[+-]\d{2}:?\d{2})?$/i.exec(
    text.trim(),
  );
  if (!match) return;
  const [, year, month, day, hour = '00', minute = '00', second = '00', fraction = '', zone] = match;
  const [y, mo, d, h, mi, s] = [year!, month!, day!, hour, minute, second].map(Number) as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  // An offset needs a time to belong to; 24:00 and 2026-02-30 are refused rather than rolled over.
  if (zone && match[4] === undefined) return;
  if (mo < 1 || mo > 12 || d < 1 || d > new Date(Date.UTC(y, mo, 0)).getUTCDate() || h > 23 || mi > 59 || s > 59)
    return;
  const ms = Math.floor(Number(`0${fraction || '.0'}`) * 1000);
  let time: number;
  if (zone) {
    let offset = 0;
    if (zone.toUpperCase() !== 'Z') {
      const offsetHours = Number(zone.slice(1, 3));
      const offsetMinutes = Number(zone.slice(-2));
      if (offsetHours > 14 || offsetMinutes > 59 || (offsetHours === 14 && offsetMinutes > 0)) return;
      offset = (zone[0] === '-' ? -1 : 1) * (offsetHours * 60 + offsetMinutes);
    }
    time = Date.UTC(y, mo - 1, d, h, mi, s, ms) - offset * 60_000;
  } else {
    const local = new Date(y, mo - 1, d, h, mi, s, ms);
    const hasTime = match[4] !== undefined;
    // A local time skipped by a daylight-saving change does not exist on this computer; a date alone still resolves
    // to the first instant of that calendar day (even where spring-forward begins at 00:00).
    if (
      local.getFullYear() !== y ||
      local.getMonth() !== mo - 1 ||
      local.getDate() !== d ||
      (hasTime && (local.getHours() !== h || local.getMinutes() !== mi))
    )
      return;
    time = local.getTime();
  }
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined;
}

/** The arguments after `pugport budget`. */
export function parseBudgetArgs(
  argv: readonly string[],
): BudgetCommand | { kind: 'help' } | { kind: 'error'; message: string } {
  const command: BudgetCommand = { kind: 'budget' };
  const words: string[] = [];
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (arg === '--') {
      words.push(...argv.slice(index + 1));
      break;
    }
    const [flag, inline] =
      arg.startsWith('--') && arg.includes('=')
        ? [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)]
        : [arg, undefined];
    const value = () => inline ?? argv[++index];
    if (flag === '-h' || flag === '--help') return { kind: 'help' };
    if (flag === '--json' && inline === undefined) command.json = true;
    else if (flag === '--reset' && inline === undefined) command.reset = true;
    else if (flag === '--sync' && inline === undefined) command.sync = true;
    else if (Object.hasOwn(money, flag)) {
      const raw = value();
      const amount = Number(raw);
      if (!raw || !/^\d+(?:\.\d+)?$/.test(raw.trim()) || !(amount > 0) || amount > 1_000_000)
        return { kind: 'error', message: `${flag} 后面要写大于 0 的美元金额，例如 ${flag} 84.5。` };
      command[money[flag]!] = amount;
    } else if (flag === '--expires') {
      const raw = value();
      const expiresAt = raw ? parseExpiry(raw) : undefined;
      if (!expiresAt)
        return {
          kind: 'error',
          message: '--expires 的格式是 2026-12-12T21:24:52Z、2026-12-12 16:24（本机时间）或 2026-12-12。',
        };
      command.expiresAt = expiresAt;
    } else if (arg.startsWith('-') && arg.length > 1)
      return { kind: 'error', message: `pugport budget 不认识：${arg}。运行 pugport --help 查看用法。` };
    else words.push(arg);
  }
  const card = words.join(' ').trim();
  if (card) command.card = card;
  if (!card && budgetChanges(command))
    return {
      kind: 'error',
      message: command.sync
        ? '请写要同步的 API 卡的名字或 ID，例如 pugport budget OpenAI --sync。'
        : '请写要修改的 API 卡的名字或 ID，例如 pugport budget OpenAI --limit 84.5。',
    };
  if (command.sync && (changes(command) || command.reset))
    return {
      kind: 'error',
      message: '--sync 直接读取平台余额，不能和 --limit、--monthly、--expires、--per-run、--reset 一起用。',
    };
  return command;
}

/** Whether the command saves anything, rather than only showing budgets. */
export const budgetChanges = (command: BudgetCommand) => !!(changes(command) || command.reset || command.sync);

/** The fields the command changes, as the budget route takes them. */
function changes(command: BudgetCommand): ApiBudgetInput | undefined {
  const fields: ApiBudgetInput = {
    ...(command.limitUsd !== undefined ? { limitUsd: command.limitUsd } : {}),
    ...(command.monthlyUsd !== undefined ? { monthlyUsd: command.monthlyUsd } : {}),
    ...(command.expiresAt !== undefined ? { expiresAt: command.expiresAt } : {}),
    ...(command.perRunUsd !== undefined ? { perRunUsd: command.perRunUsd } : {}),
  };
  return Object.keys(fields).length ? fields : undefined;
}

/** API cards that can carry a budget: free sources cannot. */
const budgetCards = (providers: readonly ApiProviderView[] = []) => providers.filter((card) => card.tier !== 'free');

/** The one card a name or ID means: an exact ID first, then a name in any letter case. */
export function findBudgetCard(providers: readonly ApiProviderView[], name: string): ApiProviderView {
  const cards = budgetCards(providers);
  const byId = cards.find((card) => card.targetId === name);
  if (byId) return byId;
  const wanted = name.trim().toLowerCase();
  const named = cards.filter((card) => card.label.trim().toLowerCase() === wanted);
  if (named.length === 1) return named[0]!;
  if (named.length > 1)
    throw new Error(
      `有 ${named.length} 张 API 卡都叫「${name}」，请改用 ID：${named.map((card) => card.targetId).join('、')}`,
    );
  throw new Error(
    cards.length
      ? `找不到名字或 ID 是「${name}」的 API 卡。现有：${cards.map((card) => `${card.label}（${card.targetId}）`).join('、')}`
      : '还没有可设预算的 API 卡。在 PugPort 的「执行器」页面添加 API 后再试。',
  );
}

/**
 * The body for the budget route: the card's saved settings with the given changes on top, so a field the command does
 * not name (concurrency, linked account, the expiry…) stays as it is. The period start is the server's to keep.
 */
export function budgetUpdate(card: ApiProviderView, command: BudgetCommand): ApiBudgetInput {
  const { startedAt: _startedAt, ...saved } = card.budget?.policy ?? {};
  return { ...saved, ...changes(command), ...(command.reset ? { reset: true } : {}) };
}

/** What `--json` prints for one card; a card without a budget has nulls. */
export function budgetJson(card: ApiProviderView) {
  const budget = card.budget;
  return {
    id: card.targetId,
    label: card.label,
    preset: card.preset,
    limitUsd: budget?.policy.limitUsd ?? null,
    monthlyUsd: budget?.policy.monthlyUsd ?? null,
    remainingUsd: budget?.remainingUsd ?? null,
    spentUsd: budget?.spentUsd ?? null,
    reservedUsd: budget?.reservedUsd ?? null,
    perRunUsd: budget?.policy.perRunUsd ?? null,
    expiresAt: budget?.policy.expiresAt ?? null,
    startedAt: budget?.policy.startedAt ?? null,
    phase: budget?.phase ?? null,
  };
}

/** 2026-12-12 16:24:52 (UTC-05:00): the exact time in this computer's timezone. */
export function localTime(iso: string) {
  const date = new Date(iso);
  if (!Number.isFinite(date.getTime())) return iso;
  const offset = -date.getTimezoneOffset();
  const zone = `UTC${offset < 0 ? '-' : '+'}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())} (${zone})`;
}

const usd = (value: number | undefined) =>
  value === undefined || !Number.isFinite(value) ? '—' : `$${value.toFixed(2)}`;
const phases: Record<string, string> = {
  normal: '正常',
  priority: '优先使用',
  accelerated: '加速使用',
  sprint: '最后冲刺',
  expired: '已到期',
  exhausted: '已用完',
};

/** One card's budget for the terminal. */
export function budgetText(card: ApiProviderView) {
  const head = `${card.label}（${card.targetId}）`;
  const budget = card.budget;
  if (!budget) return `${head}\n  没有设预算`;
  const { policy } = budget;
  const lines = [
    `剩余 ${usd(budget.remainingUsd)} / ${usd(policy.limitUsd)} · 已用 ${usd(budget.spentUsd)}${budget.reservedUsd > 0 ? ` · 已预留 ${usd(budget.reservedUsd)}` : ''} · ${phases[budget.phase] ?? budget.phase}`,
    ...(policy.monthlyUsd !== undefined ? [`每月续期 ${usd(policy.monthlyUsd)}`] : []),
    policy.expiresAt
      ? `${policy.monthlyUsd !== undefined ? '下次续期' : '到期'} ${localTime(policy.expiresAt)} · ${policy.expiresAt}`
      : '没有到期时间',
  ];
  return [head, ...lines.map((line) => `  ${line}`)].join('\n');
}

/** The last platform sync of a card, for the terminal; empty when it has never been synced. */
export function budgetSyncText(card: ApiProviderView) {
  const sync = card.budgetSync;
  if (!sync) return '';
  if (sync.status === 'login-required')
    return `  ${sync.error ?? '网页登录已过期，请重新登录同步。'}在 PugPort 的「执行器」页面点「连接并同步 OpenAI 余额」。`;
  if (sync.status === 'error' || (sync.status === 'idle' && sync.error))
    return `  同步失败：${sync.error ?? '未知原因'}`;
  if (sync.status !== 'synced') return '';
  const observed = [
    `平台余额 ${usd(sync.observedRemainingUsd)}`,
    ...(sync.observedMonthlyUsd !== undefined ? [`每月 ${usd(sync.observedMonthlyUsd)}`] : []),
    ...(sync.observedExpiresAt ? [`续期 ${localTime(sync.observedExpiresAt)}`] : []),
  ];
  return `  已同步 ${sync.lastCheckedAt ? localTime(sync.lastCheckedAt) : ''} · ${observed.join(' · ')}`;
}

type Out = (text: string) => void;

/** Lists the API cards' budgets, shows one, or saves one card's changes and shows the result. */
export async function runBudget(
  client: Pick<PugPortClient, 'get' | 'put'> & Partial<Pick<PugPortClient, 'post'>>,
  command: BudgetCommand,
  out: Out,
) {
  const state = await client.get<{ apiProviders?: ApiProviderView[] }>('/api/state');
  const cards = budgetCards(state.apiProviders);
  if (!command.card) {
    if (command.json) out(`${JSON.stringify({ cards: cards.map(budgetJson) })}\n`);
    else
      out(
        `${cards.length ? cards.map(budgetText).join('\n\n') : '还没有可设预算的 API 卡。在 PugPort 的「执行器」页面添加 API 后再看。'}\n`,
      );
    return 0;
  }
  let card = findBudgetCard(cards, command.card);
  if (command.sync) {
    if (!client.post) throw new Error('这个客户端不能发起同步。');
    const updated = await client.post<ApiProviderView[]>(
      `/api/api-providers/${encodeURIComponent(card.targetId)}/budget/sync`,
      {},
    );
    card = (Array.isArray(updated) ? updated : []).find((item) => item.targetId === card.targetId) ?? card;
    const failed = card.budgetSync?.status === 'error' || card.budgetSync?.status === 'login-required';
    if (command.json) out(`${JSON.stringify({ ...budgetJson(card), sync: card.budgetSync ?? null })}\n`);
    else out(`${[budgetText(card), budgetSyncText(card)].filter(Boolean).join('\n')}\n`);
    return failed ? 1 : 0;
  }
  if (budgetChanges(command)) {
    const updated = await client.put<ApiProviderView[]>(
      `/api/api-providers/${encodeURIComponent(card.targetId)}/budget`,
      budgetUpdate(card, command),
    );
    card = (Array.isArray(updated) ? updated : []).find((item) => item.targetId === card.targetId) ?? card;
  }
  out(`${command.json ? JSON.stringify(budgetJson(card)) : budgetText(card)}\n`);
  return 0;
}
