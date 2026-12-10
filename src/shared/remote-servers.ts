/*
 * Cloud machines the user rents (trial credits, VPSes), listed by hand in remote-servers.json in the data folder
 * so a trial running out does not shut a box down unnoticed. The list holds no addresses or keys: a box with an
 * `ssh` alias from the user's own SSH config is read over SSH (load, memory, disk, services), nothing is installed
 * or written there.
 */

export type RemoteServer = {
  name: string;
  enrollmentDisabled?: boolean;
  provider?: string;
  region?: string;
  spec?: string;
  purpose?: string;
  /** The local calendar day it stops or is reclaimed, YYYY-MM-DD. */
  expiresOn?: string;
  /** Trial credit or balance left, as the owner last read it. */
  credit?: string;
  /** What to do before then. */
  note?: string;
  /** A Host alias in the owner's SSH config; without one there is no live status. */
  ssh?: string;
  /** systemd service names or patterns (actions.runner.*) whose state is shown. */
  services?: string[];
  /** A short read-only command on the box; the first `statusLines` lines of its output are shown. */
  statusCommand?: string;
  /** How many lines of the status command's output to show; absent means 1. */
  statusLines?: number;
  /** A Google Cloud VM: its power state is read with this computer's gcloud, and SSH only while it runs. */
  gcp?: RemoteServerGcp;
};

/**
 * Where a Compute Engine VM lives. These are arguments to this computer's own gcloud, never a program or a path:
 * which gcloud runs is set on each computer (Settings), because this list is synced with the account.
 */
export type RemoteServerGcp = {
  project: string;
  zone: string;
  instance: string;
  /** For the budget amount and alert thresholds, and the console's credits and cost report pages. */
  billingAccount?: string;
  /** A Cloud Run service in the same project that logs each budget notification ("Budget alert received: …"). */
  budgetLogService?: string;
};

/** What gcloud last said about a VM; every value stays from the last answer when a read fails. */
export type RemoteServerCloud = {
  /** When gcloud was last asked. */
  checkedAt: string;
  /** When gcloud last answered. */
  readAt?: string;
  /** Compute Engine's status: RUNNING, STOPPING, TERMINATED, SUSPENDED and so on. */
  status?: string;
  machineType?: string;
  /** The current external address; it changes after each stop. */
  ip?: string;
  /** Why the last read failed, in plain words. */
  reason?: string;
  budget?: RemoteServerBudget;
};

export type RemoteServerBudget = {
  checkedAt: string;
  /** When both reads last succeeded; what is shown stays from then while a read fails. */
  readAt?: string;
  reason?: string;
  /** The account's budgets as `gcloud billing budgets list` last read them. */
  budgets?: { name: string; amount?: number; currency?: string; thresholds: number[] }[];
  /** The newest budget notification the log service received: gross spend so far against the budget. */
  spend?: { name?: string; cost: number; budget: number; currency: string; at: string };
  /** The log was read and has no notification yet. */
  noSpend?: boolean;
};

/** A Lima VM on this Mac, as `limactl list --json` reports it. */
export type LimaMachine = {
  name: string;
  status: string;
  cpus?: number;
  memory?: number;
  disk?: number;
  arch?: string;
};

export type LimaView = { machines: LimaMachine[]; checkedAt: string; error?: string };

/** What the last SSH check read; the readings stay from the last success when a check fails. */
export type RemoteServerLive = {
  online: boolean;
  checkedAt: string;
  lastSeenAt?: string;
  /** Why the last check failed, in plain words. */
  reason?: string;
  cpuPercent?: number;
  cores?: number;
  arch?: string;
  memoryTotal?: number;
  memoryAvailable?: number;
  diskTotal?: number;
  diskFree?: number;
  services?: { name: string; state: string }[];
  status?: string;
};

export type RemoteServerView = RemoteServer & {
  live?: RemoteServerLive;
  missingSsh?: string;
  cloud?: RemoteServerCloud;
};

export type InstaboxMachineView = {
  source: 'instabox';
  ssh?: string;
  live?: RemoteServerLive;
  cooldownUntil?: string | null;
  machineId: string;
  name: string;
  state: string;
  checkedAt: string;
  stale?: boolean;
  spec?: { vcpus?: number; memMiB?: number; persistentDiskGiB?: number };
  template?: string;
  free?: boolean;
  autoSuspendAfterSeconds?: number;
  runStartedAt?: string;
  maxRunMinutes?: number;
  pendingAction?: 'pause' | 'resume';
};

export type InstaboxView = {
  machines: InstaboxMachineView[];
  error?: string;
  sshManaged?: boolean;
};

export type RemoteServersView = {
  servers: RemoteServerView[];
  instabox?: InstaboxView;
  /** Where the list is read from, so the owner knows what to edit. */
  file: string;
  /** Why the file could not be read; the list is then empty. */
  error?: string;
  /** Where in the file the first problem is, such as servers.1.expiresOn. */
  errorAt?: string;
  /** Lima VMs on this Mac; absent on other systems and where limactl is not installed. */
  lima?: LimaView;
};

/** This computer's gcloud, for Settings: never synced, changed only from the desktop window. */
export type GcloudSetup = {
  /** The chosen program; absent means the first one found. */
  path?: string;
  /** The chosen config folder (CLOUDSDK_CONFIG); absent means gcloud's own default. */
  configDir?: string;
  /** The program that runs, chosen or found; absent when there is none. */
  found?: string;
  /** Programs and config folders found in the usual places (and the current choice), picked by id. */
  programs: { id: string; path: string }[];
  configs: { id: string; path: string }[];
  /** Some listed server has a `gcp` block. */
  needed: boolean;
};

/** The Cloud Console pages for a VM, built from the listed ids only. */
export function gcpConsoleLinks(gcp: RemoteServerGcp): { instance: string; credits?: string; reports?: string } {
  const id = encodeURIComponent;
  const billing = gcp.billingAccount ? `https://console.cloud.google.com/billing/${id(gcp.billingAccount)}` : undefined;
  return {
    instance: `https://console.cloud.google.com/compute/instancesDetail/zones/${id(gcp.zone)}/instances/${id(gcp.instance)}?project=${id(gcp.project)}`,
    ...(billing ? { credits: `${billing}/credits`, reports: `${billing}/reports` } : {}),
  };
}

/** A status line `idle_min : <idle> / <limit>`: minutes idle so far and the idle limit before it powers off. */
export function idleCountdown(status: string | undefined): { idle: number; limit: number } | undefined {
  for (const line of status?.split('\n') ?? []) {
    const match = /^idle_min\s*:\s*(\d{1,5})\s*\/\s*(\d{1,5})\b/.exec(line.trim());
    if (match && Number(match[2]) > 0) return { idle: Number(match[1]), limit: Number(match[2]) };
  }
  return undefined;
}

/** Expiries this close are highlighted. */
export const remoteServerSoonDays = 14;

export type RemoteServerExpiry =
  { state: 'unknown' } | { state: 'expired' | 'soon' | 'later'; days: number; date: string };

const dayPattern = /^(\d{4})-(\d{2})-(\d{2})$/;

/** A real calendar day as UTC midnight, or undefined (2026-02-30 is not a day). */
export function calendarDay(value: string | undefined): number | undefined {
  const match = dayPattern.exec(value ?? '');
  if (!match) return undefined;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const at = Date.UTC(year, month - 1, day);
  const date = new Date(at);
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
    ? at
    : undefined;
}

/** Whole days from today on this computer's calendar to the expiry day: 0 on the day itself, negative after. */
export function remoteServerExpiry(expiresOn: string | undefined, now: number): RemoteServerExpiry {
  const end = calendarDay(expiresOn);
  if (end === undefined) return { state: 'unknown' };
  const today = new Date(now);
  const days = Math.round((end - Date.UTC(today.getFullYear(), today.getMonth(), today.getDate())) / 86_400_000);
  return {
    state: days < 0 ? 'expired' : days <= remoteServerSoonDays ? 'soon' : 'later',
    days,
    date: expiresOn!,
  };
}

/** A server added from the app: editable metadata only (never remote command execution fields). */
export type RemoteServerEntryInput = {
  name: string;
  ssh?: string;
  provider?: string;
  region?: string;
  spec?: string;
  purpose?: string;
  expiresOn?: string;
  credit?: string;
  note?: string;
  enrollmentDisabled?: boolean;
};

/** An edit from the app: absent keeps a field, null (or an empty text) removes an optional one. */
export type RemoteServerEntryPatch = { name?: string } & {
  [K in Exclude<keyof RemoteServerEntryInput, 'name'>]?: RemoteServerEntryInput[K] | null;
};
