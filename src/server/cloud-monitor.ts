import { z } from 'zod';
import type { LimaMachine, RemoteServerBudget, RemoteServerGcp } from '../shared/remote-servers.ts';
import { currentHost, type Host } from './platform/host.ts';
import { cliEnvironment } from './platform/executables.ts';
import { findGcloud, findLimactl, pickedGcloudConfig, pickedGcloudProgram } from './platform/cloud-tools.ts';

/*
 * Read-only views of cloud machines: a Compute Engine VM's power state, budget and spend through this computer's
 * own gcloud, and Lima VMs on a Mac. Nothing here starts, stops, resizes, creates or deletes anything.
 */

/**
 * Every value becomes one `--flag=value` argument (or the instance name, which starts with a letter), and each
 * pattern is Google's own naming rule, so a synced list can name a VM but never pass an option or a path.
 */
export const gcpSchema = z
  .object({
    project: z.string().regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/),
    zone: z.string().regex(/^[a-z]+-[a-z]+[0-9]{1,2}-[a-z]$/),
    instance: z.string().regex(/^[a-z](?:[-a-z0-9]{0,61}[a-z0-9])?$/),
    billingAccount: z
      .string()
      .regex(/^[0-9A-F]{6}-[0-9A-F]{6}-[0-9A-F]{6}$/)
      .optional(),
    budgetLogService: z
      .string()
      .regex(/^[a-z](?:[-a-z0-9]{0,47}[a-z0-9])?$/)
      .optional(),
  })
  .strict();

const json = '--format=json';
export const describeArgs = (gcp: RemoteServerGcp) => [
  'compute',
  'instances',
  'describe',
  gcp.instance,
  `--project=${gcp.project}`,
  `--zone=${gcp.zone}`,
  `${json}(status,machineType,networkInterfaces[0].accessConfigs[0].natIP)`,
  '--quiet',
];
export const budgetsArgs = (billingAccount: string) => [
  'billing',
  'budgets',
  'list',
  `--billing-account=${billingAccount}`,
  `${json}(displayName,amount,thresholdRules)`,
  '--quiet',
];
const alertText = 'Budget alert received';
export const spendArgs = (gcp: RemoteServerGcp & { budgetLogService: string }) => [
  'logging',
  'read',
  `resource.type="cloud_run_revision" AND resource.labels.service_name="${gcp.budgetLogService}" AND ` +
    `(textPayload:"${alertText}" OR jsonPayload.message:"${alertText}")`,
  `--project=${gcp.project}`,
  '--limit=5',
  '--order=desc',
  '--freshness=30d',
  `${json}(timestamp,textPayload,jsonPayload.message)`,
  '--quiet',
];

const ipv4 = (value: unknown) =>
  typeof value === 'string' &&
  /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.test(value) &&
  value.split('.').every((part) => Number(part) <= 255)
    ? value
    : undefined;

/** `compute instances describe`: the status word, the machine type's own name, and the external address if any. */
export function parseInstance(stdout: string): { status: string; machineType?: string; ip?: string } {
  const data = JSON.parse(stdout) as {
    status?: unknown;
    machineType?: unknown;
    networkInterfaces?: { accessConfigs?: { natIP?: unknown }[] }[];
  };
  const status = typeof data?.status === 'string' && /^[A-Z_]{2,20}$/.test(data.status) ? data.status : undefined;
  if (!status) throw Object.assign(new Error('unexpected describe output'), { code: 'GCLOUD_OUTPUT' });
  const type = typeof data.machineType === 'string' ? data.machineType.split('/').pop() : undefined;
  const ip = ipv4(data.networkInterfaces?.[0]?.accessConfigs?.[0]?.natIP);
  return { status, ...(type && /^[a-z0-9-]{1,63}$/.test(type) ? { machineType: type } : {}), ...(ip ? { ip } : {}) };
}

const money = (amount: { units?: unknown; nanos?: unknown } | undefined) => {
  const units = Number(amount?.units ?? 0);
  const nanos = Number(amount?.nanos ?? 0);
  const value = units + nanos / 1e9;
  return Number.isFinite(value) && value >= 0 && amount?.units !== undefined
    ? Math.round(value * 100) / 100
    : undefined;
};

/** `billing budgets list`: each budget's name, fixed amount (a "last period" amount has none) and alert levels. */
export function parseBudgets(stdout: string): NonNullable<RemoteServerBudget['budgets']> {
  const rows = JSON.parse(stdout) as unknown;
  if (!Array.isArray(rows)) throw Object.assign(new Error('unexpected budgets output'), { code: 'GCLOUD_OUTPUT' });
  return rows.slice(0, 5).map((row) => {
    const amount = row?.amount?.specifiedAmount as { units?: unknown; nanos?: unknown; currencyCode?: unknown };
    const currency =
      typeof amount?.currencyCode === 'string' && /^[A-Z]{3}$/.test(amount.currencyCode)
        ? amount.currencyCode
        : undefined;
    const thresholds = (Array.isArray(row?.thresholdRules) ? row.thresholdRules : [])
      .map((rule: { thresholdPercent?: unknown }) => Number(rule?.thresholdPercent) * 100)
      .filter((value: number) => Number.isFinite(value) && value > 0 && value <= 1000)
      .map((value: number) => Math.round(value * 10) / 10);
    const value = money(amount);
    return {
      name: typeof row?.displayName === 'string' ? row.displayName.slice(0, 100) : '',
      ...(value !== undefined ? { amount: value } : {}),
      ...(currency ? { currency } : {}),
      thresholds: [...new Set<number>(thresholds)].sort((a, b) => a - b).slice(0, 10),
    };
  });
}

const alertPattern =
  /Budget alert received: name=(.{0,100}?) cost=(\d{1,12}(?:\.\d{1,6})?) ([A-Z]{3}) budget=(\d{1,12}(?:\.\d{1,6})?) ([A-Z]{3})\b/;

/**
 * The newest budget notification in `logging read` (newest first): gross spend so far and the budget it counts
 * against, from the first row that reads as one. `rows` says whether the log had any line at all, so a line in an
 * unexpected format does not read as "no notification yet".
 */
export function parseSpend(stdout: string): { rows: number; spend?: NonNullable<RemoteServerBudget['spend']> } {
  const rows = JSON.parse(stdout) as unknown;
  if (!Array.isArray(rows)) throw Object.assign(new Error('unexpected log output'), { code: 'GCLOUD_OUTPUT' });
  for (const value of rows) {
    const row = value as { timestamp?: unknown; textPayload?: unknown; jsonPayload?: { message?: unknown } } | null;
    const text = typeof row?.textPayload === 'string' ? row.textPayload : row?.jsonPayload?.message;
    const match = typeof text === 'string' ? alertPattern.exec(text) : null;
    const at = typeof row?.timestamp === 'string' ? Date.parse(row.timestamp) : NaN;
    // Spend and budget in different currencies would make the share meaningless.
    if (!match || !Number.isFinite(at) || match[3] !== match[5]) continue;
    const name = match[1]!.trim();
    return {
      rows: rows.length,
      spend: {
        ...(name ? { name } : {}),
        cost: Number(match[2]),
        currency: match[3]!,
        budget: Number(match[4]),
        at: new Date(at).toISOString(),
      },
    };
  }
  return { rows: rows.length };
}

/** `limactl list --json` prints one object per line (some versions print an array). */
export function parseLima(stdout: string): LimaMachine[] {
  const trimmed = stdout.trim();
  const rows: unknown[] = trimmed.startsWith('[')
    ? (JSON.parse(trimmed) as unknown[])
    : trimmed
        .split(/\r?\n/)
        .filter((line) => line.trim().startsWith('{'))
        .map((line) => JSON.parse(line) as unknown);
  const size = (value: unknown) =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
  return rows
    .map((row) => row as Record<string, unknown>)
    .filter((row) => typeof row?.name === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/.test(row.name))
    .slice(0, 20)
    .map((row) => {
      const cpus = size(row.cpus);
      const memory = size(row.memory);
      const disk = size(row.disk);
      return {
        name: row.name as string,
        status: typeof row.status === 'string' && /^[A-Za-z]{1,20}$/.test(row.status) ? row.status : 'Unknown',
        ...(cpus !== undefined ? { cpus } : {}),
        ...(memory !== undefined ? { memory } : {}),
        ...(disk !== undefined ? { disk } : {}),
        ...(typeof row.arch === 'string' && /^[A-Za-z0-9_-]{1,20}$/.test(row.arch) ? { arch: row.arch } : {}),
      };
    });
}

/**
 * This computer's gcloud settings after a pick in the desktop app's own file dialog (sent by the desktop process,
 * never by a web request): the real path of a directly runnable program, or of a folder; anything else is refused.
 */
export function pickedGcloudLocation(
  current: GcloudLocation | undefined,
  field: unknown,
  path: unknown,
  host: Host = currentHost(),
): GcloudLocation {
  const next: GcloudLocation = {
    ...(current?.path ? { path: current.path } : {}),
    ...(current?.configDir ? { configDir: current.configDir } : {}),
  };
  if (field === 'program') {
    const real = pickedGcloudProgram(path, host);
    if (!real) throw new Error('这个位置不是可以直接运行的 gcloud。');
    return { ...next, path: real };
  }
  if (field === 'config') {
    const real = pickedGcloudConfig(path, host);
    if (!real) throw new Error('找不到这个配置目录。');
    return { ...next, configDir: real };
  }
  throw new Error('Unknown gcloud setting.');
}

/** Runs this computer's gcloud with the given arguments and returns its output; no gcloud rejects with ENOENT. */
export type GcloudRun = (args: string[]) => Promise<string>;
export type GcloudLocation = { path?: string; configDir?: string };

export type CloudTools = {
  gcloud: GcloudRun;
  /** `limactl list --json` on this Mac; undefined where there is no Lima section. */
  lima?: () => Promise<string> | undefined;
};

/**
 * gcloud and limactl as this computer has them. Where gcloud is and which credentials folder it reads come only from
 * this computer's Settings (`location`), never from the synced server list.
 */
export function cloudTools(location: () => GcloudLocation | undefined, host: Host = currentHost()): CloudTools {
  const run = (file: string, args: string[], env: NodeJS.ProcessEnv) =>
    host.run(file, args, { env, timeout: 20_000, maxBuffer: 1024 * 1024, windowsHide: true }).then((r) => r.stdout);
  return {
    gcloud: async (args) => {
      const { path, configDir } = location() ?? {};
      const file = findGcloud(path, configDir, host);
      if (!file) throw Object.assign(new Error('gcloud not found'), { code: 'ENOENT' });
      return run(file, args, {
        ...cliEnvironment(file, host.env, host),
        // Never wait for an answer nobody can give, and never offer to update itself.
        CLOUDSDK_CORE_DISABLE_PROMPTS: '1',
        CLOUDSDK_COMPONENT_MANAGER_DISABLE_UPDATE_CHECK: '1',
        ...(configDir ? { CLOUDSDK_CONFIG: configDir } : {}),
      });
    },
    lima: () => {
      const file = findLimactl(host);
      return file ? run(file, ['list', '--json'], cliEnvironment(file, host.env, host)) : undefined;
    },
  };
}
