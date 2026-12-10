import { uncheckedSpawn as spawn } from './platform/test-process.ts';
import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { readFileSync, statSync } from 'node:fs';
import type { Express, Request, Response } from 'express';
import type { InstaboxMonitor } from './instabox.ts';
import { instaboxActionSchema } from './instabox.ts';
import type { InstaboxSsh } from './instabox-ssh.ts';
import { z } from 'zod';
import { refuseUnknownCaller, type CallerKind } from './caller-identity.ts';
import { writePrivateConfig } from './private-config.ts';
import { servicePatternSchema, serviceUnitPattern, type PeerServerStatus } from './node/peer-protocol.ts';
import { PeerRefused, PeerUnreachable } from './devices/peer-client.ts';
import {
  calendarDay,
  type GcloudSetup,
  type LimaView,
  type RemoteServer,
  type RemoteServerBudget,
  type RemoteServerCloud,
  type RemoteServerEntryInput,
  type RemoteServerEntryPatch,
  type RemoteServerGcp,
  type RemoteServerLive,
  type RemoteServersView,
} from '../shared/remote-servers.ts';
import {
  budgetsArgs,
  describeArgs,
  gcpSchema,
  parseBudgets,
  parseInstance,
  parseLima,
  parseSpend,
  spendArgs,
  type CloudTools,
  type GcloudLocation,
} from './cloud-monitor.ts';
import { findGcloud, gcloudConfigs, gcloudPrograms } from './platform/cloud-tools.ts';
import { currentHost, type Host } from './platform/host.ts';

const choiceId = (path: string) => createHash('sha256').update(path).digest('hex').slice(0, 16);

/**
 * This computer's gcloud for Settings: the choice, the program that runs, and the programs and config folders found
 * in the usual places, each with an id. Settings picks by id; a location elsewhere comes only from the desktop app's
 * own file dialog, so no web request ever names a path.
 */
export function gcloudChoices(location: GcloudLocation | undefined, needed: boolean, host: Host = currentHost()) {
  const configDir = location?.configDir;
  const programs = gcloudPrograms(configDir, host);
  if (location?.path && !programs.includes(location.path)) programs.unshift(location.path);
  const configs = gcloudConfigs(host);
  if (configDir && !configs.includes(configDir)) configs.unshift(configDir);
  const found = findGcloud(location?.path, configDir, host);
  return {
    ...(location?.path ? { path: location.path } : {}),
    ...(configDir ? { configDir } : {}),
    ...(found ? { found } : {}),
    programs: programs.map((path) => ({ id: choiceId(path), path })),
    configs: configs.map((path) => ({ id: choiceId(path), path })),
    needed,
  } satisfies GcloudSetup;
}

const text = (max: number) => z.string().trim().min(1).max(max);
export const serverSchema = z
  .object({
    name: text(60),
    enrollmentDisabled: z.boolean().optional(),
    provider: text(60).optional(),
    region: text(60).optional(),
    spec: text(120).optional(),
    purpose: text(200).optional(),
    expiresOn: z
      .string()
      .refine((value) => calendarDay(value) !== undefined)
      .optional(),
    credit: text(60).optional(),
    note: text(300).optional(),
    // Never an option (-oProxyCommand=…): a plain Host alias.
    ssh: z
      .string()
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,62}$/)
      .optional(),
    services: z.array(servicePatternSchema).max(8).optional(),
    statusCommand: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .regex(/^[^\0\r\n]+$/)
      .optional(),
    statusLines: z.number().int().min(1).max(20).optional(),
    gcp: gcpSchema.optional(),
  })
  // A misspelt field (expiresAt) fails loudly instead of showing a box as having no expiry.
  .strict();
const fileSchema = z.object({ servers: z.array(serverSchema).max(50) }).strict();

/** A refused change to the list, with the HTTP status the routes answer with. */
export class RemoteServerEntryError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly errorAt?: string,
  ) {
    super(message);
  }
}

const maxServers = 50;
const invalidList = '远程服务器列表格式无效。';
const notFound = '找不到这台服务器。';
const duplicate = '列表中已有同名服务器。';
const ambiguous = '列表中有多台同名服务器，请先手动整理配置文件。';
const knownKeys = new Set(Object.keys(serverSchema.shape));
type RawObject = Record<string, unknown>;
const isPlainObject = (value: unknown): value is RawObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

// '.' and '..' normalize away in URL paths (/entries/..), making an entry impossible to address by name.
const entryNameSchema = text(60).refine((value) => value !== '.' && value !== '..');
// HTTP create/edit accepts metadata only — never remote execution or cloud-probe fields (statusCommand, gcp, services).
const entryMetadataShape = {
  name: entryNameSchema,
  enrollmentDisabled: serverSchema.shape.enrollmentDisabled,
  provider: serverSchema.shape.provider,
  region: serverSchema.shape.region,
  spec: serverSchema.shape.spec,
  purpose: serverSchema.shape.purpose,
  expiresOn: serverSchema.shape.expiresOn,
  credit: serverSchema.shape.credit,
  note: serverSchema.shape.note,
  ssh: serverSchema.shape.ssh,
};
const entryMetadataSchema = z.object(entryMetadataShape).strict();

/** A new entry: allowlisted metadata only, and an empty optional text is left out. */
export const entryCreateSchema = z.preprocess(
  (value) =>
    isPlainObject(value)
      ? Object.fromEntries(
          Object.entries(value).filter(([key, item]) => key === 'name' || !(typeof item === 'string' && !item.trim())),
        )
      : value,
  entryMetadataSchema,
) as unknown as z.ZodType<RemoteServerEntryInput>;

// null, or a text that is empty once trimmed, removes the field.
const cleared = z.union([z.null(), z.string().trim().max(0)]);
/** An edit: each allowlisted metadata field optional, and every field but the name may be cleared. */
export const entryPatchSchema = z
  .object(
    Object.fromEntries(
      Object.entries(entryMetadataShape).map(([key, schema]) => [
        key,
        key === 'name'
          ? schema.optional()
          : z.union([cleared, (schema as z.ZodOptional<z.ZodType>).unwrap()]).optional(),
      ]),
    ),
  )
  .strict() as unknown as z.ZodType<RemoteServerEntryPatch>;

function parseRequest<T>(schema: z.ZodType<T>, body: unknown): T {
  const parsed = schema.safeParse(body);
  if (parsed.success) return parsed.data;
  const at = parsed.error.issues[0]?.path.join('.');
  throw new RemoteServerEntryError(400, '服务器信息无效。', at || undefined);
}

/** The known fields of an entry must be valid as a whole; unknown fields on disk are left as they are. */
function checkKnown(entry: RawObject, index: number) {
  const known = Object.fromEntries(Object.entries(entry).filter(([key]) => knownKeys.has(key)));
  const parsed = serverSchema.safeParse(known);
  if (parsed.success) return;
  const at = parsed.error.issues[0]?.path.join('.');
  throw new RemoteServerEntryError(422, invalidList, `servers.${index}${at ? `.${at}` : ''}`);
}

const entryName = (entry: unknown) =>
  isPlainObject(entry) && typeof entry.name === 'string' ? entry.name.trim() : undefined;

/** One change to the list file at a time in this process, whatever its caller. */
const fileLocks = new Map<string, Promise<unknown>>();
function serialized<T>(file: string, work: () => Promise<T>): Promise<T> {
  const key = resolve(file);
  const next = (fileLocks.get(key) ?? Promise.resolve()).catch(() => {}).then(work);
  const tail = next.catch(() => {});
  fileLocks.set(key, tail);
  void tail.then(() => {
    if (fileLocks.get(key) === tail) fileLocks.delete(key);
  });
  return next;
}

/** The file as written, unknown keys and all; a missing file is undefined, a broken one is never overwritten. */
async function readRawList(
  file: string,
): Promise<{ raw: RawObject & { servers: unknown[] }; text: string } | undefined> {
  let content: string;
  try {
    content = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new RemoteServerEntryError(500, '无法读取远程服务器列表。');
  }
  let raw: unknown;
  try {
    raw = JSON.parse(content.replace(/^\uFEFF/, ''));
  } catch {
    throw new RemoteServerEntryError(422, invalidList);
  }
  if (!isPlainObject(raw) || !Array.isArray(raw.servers)) throw new RemoteServerEntryError(422, invalidList);
  return { raw: raw as RawObject & { servers: unknown[] }, text: content };
}

/** Private atomic replace (owner-only ACL on Windows, 0600 + fsync, optimistic concurrency guard). */
async function writeRawList(file: string, raw: RawObject, expectedText: string) {
  try {
    await writePrivateConfig(file, `${JSON.stringify(raw, null, 2)}\n`, expectedText);
  } catch (error) {
    if (error instanceof Error && error.message === '配置同时发生变化，请重试；原文件未覆盖。')
      throw new RemoteServerEntryError(409, error.message);
    throw error;
  }
}

/** The hand-written list; a missing file is an empty list, a broken one says where instead of throwing. */
export async function readRemoteServers(file: string): Promise<RemoteServersView> {
  let content: string;
  try {
    content = await readFile(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { servers: [], file };
    return { servers: [], file, error: '无法读取远程服务器列表。' };
  }
  let data: unknown;
  try {
    // Windows PowerShell and old Notepad save UTF-8 with a byte-order mark.
    data = JSON.parse(content.replace(/^﻿/, ''));
  } catch {
    return { servers: [], file, error: '远程服务器列表格式无效。' };
  }
  const parsed = fileSchema.safeParse(data);
  if (parsed.success) return { servers: parsed.data.servers, file };
  const at = parsed.error.issues[0]?.path.join('.');
  return { servers: [], file, error: '远程服务器列表格式无效。', ...(at ? { errorAt: at } : {}) };
}

/**
 * Whether an SSH alias belongs to a listed Google Cloud VM, which PugPort only watches: for Devices, which must never
 * open a tunnel to it. Read synchronously and again only when the file changes; while the file is broken (half
 * saved), the last good list stays.
 *
 * With no good read since startup the answer is "not watched". That is safe because nothing automatic reaches a
 * server then: the SSH probe and automatic enrollment read the same file and stop on an error, and Devices opens a
 * tunnel to an already paired node only for an explicit action (重新检查, a task sent to it) or a tunnel left open.
 * Refusing every alias instead would cut every paired server off while the list is being edited.
 */
export function monitorOnlyAliases(file: string): (alias: string) => boolean {
  let stamp: string | undefined;
  let aliases = new Set<string>();
  return (alias) => {
    try {
      const info = statSync(file);
      const next = `${info.mtimeMs}:${info.size}`;
      if (next !== stamp) {
        stamp = next;
        const parsed = fileSchema.safeParse(JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')));
        if (parsed.success)
          aliases = new Set(parsed.data.servers.flatMap((server) => (server.gcp && server.ssh ? [server.ssh] : [])));
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') [stamp, aliases] = [undefined, new Set()];
    }
    return aliases.has(alias);
  };
}

const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

/** One read-only pass on the box: two CPU samples a second apart, memory, root disk, services, the status lines. */
export function probeScript(server: Pick<RemoteServer, 'services' | 'statusCommand' | 'statusLines'>): string {
  const lines = server.statusLines ?? 1;
  return [
    'export LC_ALL=C',
    'head -n1 /proc/stat',
    'sleep 1',
    'head -n1 /proc/stat',
    `awk '/^MemTotal:/{print "memory-total", $2} /^MemAvailable:/{print "memory-available", $2}' /proc/meminfo`,
    `df -Pk / | awk 'NR==2{print "disk", $2, $4}'`,
    'echo "cores $(nproc)"',
    'echo "arch $(uname -m)"',
    ...(server.services ?? []).map(
      (pattern) =>
        `systemctl list-units --type=service --all --no-legend --plain ${quote(serviceUnitPattern(pattern))} | awk '{print "service", $1, $3}'`,
    ),
    // Its own stdin, or a command that reads it would swallow the rest of this script.
    ...(server.statusCommand
      ? [
          lines === 1
            ? `echo "status $(timeout 5 sh -c ${quote(server.statusCommand)} </dev/null 2>/dev/null | head -n1)"`
            : `timeout 5 sh -c ${quote(server.statusCommand)} </dev/null 2>/dev/null | head -n${lines} | awk '{print "status " $0}'`,
        ]
      : []),
    'exit 0',
    '',
  ].join('\n');
}

/** A runner's unit name is long (actions.runner.<owner>-<repo>.<runner>.service): show the runner. */
const serviceName = (unit: string) => {
  const name = unit.replace(/\.service$/, '');
  return name.startsWith('actions.runner.') ? name.slice(name.lastIndexOf('.') + 1) : name;
};

export function parseProbe(output: string): Omit<RemoteServerLive, 'online' | 'checkedAt' | 'lastSeenAt' | 'reason'> {
  const reading: ReturnType<typeof parseProbe> = {};
  const cpu: number[][] = [];
  const services: { name: string; state: string }[] = [];
  const status: string[] = [];
  const number = (value: string | undefined) => {
    const parsed = Number(value);
    return value && Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
  };
  const bytes = (kib: string | undefined) => {
    const value = number(kib);
    return value === undefined ? undefined : value * 1024;
  };
  for (const line of output.split(/\r?\n/)) {
    const [key = '', ...words] = line.trim().split(/\s+/);
    const rest = line.trim().slice(key.length).trim();
    if (key === 'cpu') cpu.push(words.slice(0, 8).map(Number));
    else if (key === 'memory-total') reading.memoryTotal = bytes(words[0]);
    else if (key === 'memory-available') reading.memoryAvailable = bytes(words[0]);
    else if (key === 'disk') [reading.diskTotal, reading.diskFree] = [bytes(words[0]), bytes(words[1])];
    else if (key === 'cores') reading.cores = number(words[0]);
    else if (key === 'arch' && rest) reading.arch = rest.slice(0, 40);
    else if (key === 'service' && words[0] && words[1]) services.push({ name: serviceName(words[0]), state: words[1] });
    else if (key === 'status' && rest && status.length < 20) status.push(rest.slice(0, 200));
  }
  if (status.length) reading.status = status.join('\n');
  // Busy share between the two samples: everything but idle and iowait.
  const [first, second] = cpu;
  if (first?.length === 8 && second?.length === 8 && [...first, ...second].every(Number.isFinite)) {
    const total = second.reduce((sum, value) => sum + value, 0) - first.reduce((sum, value) => sum + value, 0);
    const idle = second[3] + second[4] - first[3] - first[4];
    if (total > 0) reading.cpuPercent = Math.max(0, Math.min(100, (1 - idle / total) * 100));
  }
  if (services.length) reading.services = services.slice(0, 16);
  return reading;
}

/** The same reading from the server's node (GET /peer/v1/status), with service names shortened alike. */
export function nodeReading(status: PeerServerStatus): ReturnType<typeof parseProbe> {
  const { observedAt: _observedAt, services, ...reading } = status;
  const defined = Object.fromEntries(Object.entries(reading).filter(([, value]) => value !== undefined));
  return {
    ...defined,
    ...(services?.length
      ? { services: services.map((service) => ({ name: serviceName(service.name), state: service.state })) }
      : {}),
  };
}

/** A VM without a fixed address is reached at the address gcloud just read. */
export type SshTarget = { hostName?: string };
export type SshRun = (alias: string, script: string, target?: SshTarget) => Promise<string>;

/**
 * The owner's own ssh client and config: key login only (no prompts), short timeouts. With a host name the alias
 * still gives the user, key and HostKeyAlias, but its ProxyCommand (which may start a stopped VM) is never run,
 * no connection is shared or kept open, and a key not already known for that alias is refused.
 */
export function sshArgs(alias: string, target: SshTarget = {}): string[] {
  const direct = target.hostName
    ? [
        'ProxyCommand=none',
        'ProxyJump=none',
        `HostName=${target.hostName}`,
        'StrictHostKeyChecking=yes',
        'UpdateHostKeys=no',
        'ControlMaster=no',
        'ControlPath=none',
        'ControlPersist=no',
        'ClearAllForwardings=yes',
      ].flatMap((option) => ['-o', option])
    : [];
  return ['-T', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', ...direct, '--', alias, 'sh', '-s'];
}

/** The owner's own ssh client and config, with no window. */
export const sshRun: SshRun = (alias, script, target) =>
  new Promise((resolve, reject) => {
    const child = spawn('ssh', sshArgs(alias, target), {
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'ignore'],
    });
    let output = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }));
    }, 20_000);
    child.stdout.on('data', (chunk: Buffer) => {
      if (output.length < 64_000) output += chunk.toString('utf8');
    });
    child.stdin.on('error', () => {});
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(output);
      else reject(Object.assign(new Error(`ssh exited ${code}`), { code }));
    });
    child.stdin.end(script);
  });

const failure = (error: unknown) => {
  const code = (error as { code?: unknown }).code;
  // The node's answer (offline, refused, not upgraded yet) and tunnel failures are already in plain words.
  if (error instanceof PeerUnreachable || error instanceof PeerRefused || Object.hasOwn(Object(error), 'sshOutput'))
    return (error as Error).message.slice(0, 200);
  return code === 'ETIMEDOUT'
    ? '检查超时'
    : code === 'ENOENT'
      ? '找不到 ssh 命令。'
      : code === 255
        ? '连不上：SSH 登录失败或主机没响应。'
        : '检查失败';
};

/** For the web console's server_status.detail: a fixed code, never ssh output, host names or addresses. */
function failureCode(error: unknown): string {
  const code = (error as { code?: unknown }).code;
  if (error instanceof PeerUnreachable) return 'node-unreachable';
  if (error instanceof PeerRefused) return 'node-refused';
  if (Object.hasOwn(Object(error), 'sshOutput')) return 'tunnel-failed';
  return code === 'ETIMEDOUT'
    ? 'timeout'
    : code === 'ENOENT'
      ? 'ssh-missing'
      : code === 255
        ? 'ssh-failed'
        : 'check-failed';
}

/** Each box is checked at most this often, and only while the page asks. */
export const remoteCheckIntervalMs = 3 * 60_000;
/** A Google Cloud VM's power state (one light describe call) and the Lima list are read at most this often. */
export const cloudCheckIntervalMs = 25_000;
/** Budgets and the newest budget notification are read at most this often. */
export const budgetCheckIntervalMs = 10 * 60_000;

/** gcloud's failure in plain words; never its output, which can name accounts and projects. */
function gcloudFailure(error: unknown): string {
  const detail = error as { code?: unknown; killed?: boolean; stderr?: unknown };
  const stderr = typeof detail.stderr === 'string' ? detail.stderr : '';
  if (detail.code === 'ENOENT') return '这台电脑找不到 gcloud。';
  if (detail.code === 'ETIMEDOUT' || detail.killed) return 'gcloud 读取超时';
  if (/reauth|not (?:logged|signed) in|no credentialed accounts|login|invalid_grant/i.test(stderr))
    return 'gcloud 没有登录或登录已过期。';
  if (/PERMISSION_DENIED|permission|forbidden|\b403\b/i.test(stderr)) return 'gcloud 的账号没有读取权限。';
  if (/was not found|NOT_FOUND|\b404\b/i.test(stderr)) return '找不到这台云主机，请检查 project、zone 和 instance。';
  return 'gcloud 读取失败';
}

/** For the web console's server_status: a fixed code per power state, never an address or gcloud output. */
function powerReport(status: string): { state: 'offline' | 'unknown'; detail: string } {
  const codes: Record<string, [state: 'offline' | 'unknown', detail: string]> = {
    TERMINATED: ['offline', 'gcp-terminated'],
    STOPPED: ['offline', 'gcp-stopped'],
    STOPPING: ['offline', 'gcp-stopping'],
    SUSPENDED: ['offline', 'gcp-suspended'],
    SUSPENDING: ['offline', 'gcp-suspending'],
    PROVISIONING: ['unknown', 'gcp-starting'],
    STAGING: ['unknown', 'gcp-starting'],
    REPAIRING: ['unknown', 'gcp-repairing'],
  };
  const [state, detail] = codes[status] ?? ['unknown', 'gcp-other'];
  return { state, detail };
}

/** How this computer reaches a box: its own SSH alias, and/or the paired node over the account's access key. */
export type RemoteServerAccess = {
  isSelfServer?: (alias: string) => boolean;
  sshAvailable?: (alias: string) => boolean;
  /** The node can be reached without this computer's own SSH (account-bound access). */
  accountRoute?: (alias: string) => boolean;
  nodeReading?: (alias: string, services: string[]) => Promise<PeerServerStatus>;
  /** Each check's outcome, for the account's server_status row. */
  onStatus?: (
    server: RemoteServer,
    status: { state: 'online' | 'offline' | 'unreachable' | 'unknown'; detail?: string; checkedAt: string },
  ) => void;
};

type GcpServer = RemoteServer & { gcp: RemoteServerGcp };

export class RemoteServerMonitor {
  private readonly live = new Map<string, RemoteServerLive>();
  private readonly liveEpoch = new Map<string, number>();
  private readonly running = new Map<string, Promise<void>>();
  private readonly cloud = new Map<string, RemoteServerCloud>();
  private readonly cloudEpoch = new Map<string, number>();
  private readonly reads = new Map<string, Promise<void>>();
  private readonly started = new Map<string, number>();
  private lima?: LimaView;
  constructor(
    private readonly file: string,
    private readonly run: SshRun = sshRun,
    private readonly clock = () => Date.now(),
    readonly instabox?: InstaboxMonitor,
    readonly instaboxSsh?: InstaboxSsh,
    private readonly access?: RemoteServerAccess,
    private readonly tools?: CloudTools,
  ) {}
  private ownSsh(alias: string) {
    return this.access?.sshAvailable?.(alias) !== false;
  }
  private viaNode(server: RemoteServer) {
    // A Google Cloud VM is read over SSH only, after gcloud says it runs: a node route could not tell.
    return !server.gcp && !!this.access?.nodeReading && !!this.access.accountRoute?.(server.ssh!);
  }
  private now() {
    return new Date(this.clock()).toISOString();
  }
  /** At most one read per key and interval; a caller during a read waits for the same one. */
  private once(key: string, interval: number, work: () => Promise<void>): Promise<void> {
    const pending = this.reads.get(key);
    if (pending) return pending;
    const last = this.started.get(key);
    if (last !== undefined && this.clock() - last < interval) return Promise.resolve();
    this.started.set(key, this.clock());
    const next = work().finally(() => {
      if (this.reads.get(key) === next) this.reads.delete(key);
    });
    this.reads.set(key, next);
    return next;
  }
  private gcloud(args: string[]): Promise<string> {
    return this.tools
      ? this.tools.gcloud(args)
      : Promise.reject(Object.assign(new Error('gcloud not found'), { code: 'ENOENT' }));
  }

  /** The list with the last readings; with refresh, boxes not checked for a while are checked first. */
  async view(refresh: boolean | 'instabox'): Promise<RemoteServersView> {
    const view = await readRemoteServers(this.file);
    view.servers = view.servers.filter((server) => !server.ssh || !this.access?.isSelfServer?.(server.ssh));
    const boxes = await this.instabox?.view(refresh !== false, refresh === true);
    const instabox = this.instaboxSsh ? await this.instaboxSsh.decorate(boxes) : boxes;
    const key = readingKey;
    if (refresh === true)
      await Promise.all([
        ...view.servers
          .filter(
            (server) =>
              !server.gcp &&
              server.ssh &&
              (this.ownSsh(server.ssh) || this.viaNode(server)) &&
              !server.ssh.startsWith('pugport-instabox-'),
          )
          .map((server) => this.check(server, key(server))),
        ...view.servers
          .filter((server): server is GcpServer => !!server.gcp)
          .map((server) => this.checkCloud(server, key(server))),
        this.checkLima(),
      ]);
    return {
      ...view,
      ...(this.instabox ? { instabox } : {}),
      ...(this.lima ? { lima: this.lima } : {}),
      servers: view.servers.map((server) => {
        const live = server.ssh ? this.live.get(key(server)) : undefined;
        const cloud = server.gcp ? this.cloud.get(cloudKey(server.gcp)) : undefined;
        const shown = cloud ? { ...server, cloud } : server;
        if (server.ssh && !this.ownSsh(server.ssh) && !this.viaNode(server))
          return { ...shown, missingSsh: server.ssh };
        return live ? { ...shown, live } : shown;
      }),
    };
  }

  /** Adds a server to the list file. */
  addEntry(input: unknown): Promise<void> {
    const entry = parseRequest(entryCreateSchema, input);
    return serialized(this.file, async () => {
      const existing = await readRawList(this.file);
      const raw = existing?.raw ?? { servers: [] };
      if (raw.servers.some((server) => entryName(server) === entry.name))
        throw new RemoteServerEntryError(409, duplicate);
      if (raw.servers.length >= maxServers)
        throw new RemoteServerEntryError(400, `最多只能列出 ${maxServers} 台服务器。`);
      raw.servers.push(entry);
      await writeRawList(this.file, raw, existing?.text ?? '');
    });
  }

  /** Changes the named server's allowlisted metadata; hand-written probe/cloud fields and unknown keys stay as written. */
  updateEntry(name: string, input: unknown): Promise<void> {
    const patch = parseRequest(entryPatchSchema, input) as Record<string, unknown>;
    return serialized(this.file, async () => {
      const existing = await readRawList(this.file);
      const target = name.trim();
      const matches = existing
        ? existing.raw.servers.reduce<number[]>((acc, server, idx) => {
            if (entryName(server) === target) acc.push(idx);
            return acc;
          }, [])
        : [];
      if (!existing || matches.length === 0) throw new RemoteServerEntryError(404, notFound);
      if (matches.length > 1) throw new RemoteServerEntryError(409, ambiguous);
      const index = matches[0]!;
      const before = existing.raw.servers[index] as RawObject;
      if (
        typeof patch.name === 'string' &&
        existing.raw.servers.some((server, other) => other !== index && entryName(server) === patch.name)
      )
        throw new RemoteServerEntryError(409, duplicate);
      const after: RawObject = { ...before };
      for (const [key, value] of Object.entries(patch)) {
        if (value === undefined) continue;
        if (value === null || value === '') delete after[key];
        else after[key] = value;
      }
      checkKnown(after, index);
      existing.raw.servers[index] = after;
      await writeRawList(this.file, existing.raw, existing.text);
      this.forget(
        before,
        existing.raw.servers,
        entryName(after) !== entryName(before) || readingKey(before) !== readingKey(after),
      );
    });
  }

  /** Removes the named server from the list file. */
  deleteEntry(name: string): Promise<void> {
    return serialized(this.file, async () => {
      const existing = await readRawList(this.file);
      const target = name.trim();
      const matches = existing
        ? existing.raw.servers.reduce<number[]>((acc, server, idx) => {
            if (entryName(server) === target) acc.push(idx);
            return acc;
          }, [])
        : [];
      if (!existing || matches.length === 0) throw new RemoteServerEntryError(404, notFound);
      if (matches.length > 1) throw new RemoteServerEntryError(409, ambiguous);
      const [before] = existing.raw.servers.splice(matches[0]!, 1);
      await writeRawList(this.file, existing.raw, existing.text);
      this.forget(before as RawObject, existing.raw.servers, true);
    });
  }

  /** Drops a removed, renamed or re-pointed entry's last readings and invalidates in-flight probes for it. */
  private forget(entry: RawObject, servers: unknown[], changed: boolean) {
    if (!changed) return;
    const others = servers.filter((server) => server !== entry && isPlainObject(server)) as RawObject[];
    const live = readingKey(entry);
    if (!others.some((server) => readingKey(server) === live)) {
      this.liveEpoch.set(live, (this.liveEpoch.get(live) ?? 0) + 1);
      this.live.delete(live);
      this.running.delete(live);
    }
    const gcp = gcpOf(entry);
    if (gcp) {
      const id = cloudKey(gcp);
      if (
        !others.some((server) => {
          const other = gcpOf(server);
          return other && cloudKey(other) === id;
        })
      ) {
        this.cloudEpoch.set(id, (this.cloudEpoch.get(id) ?? 0) + 1);
        this.cloud.delete(id);
        this.started.delete(`power:${id}`);
        this.started.delete(`budget:${id}`);
        this.reads.delete(`power:${id}`);
        this.reads.delete(`budget:${id}`);
      }
    }
  }

  /** This computer's gcloud, for Settings. */
  async gcloudSetup(location: GcloudLocation | undefined): Promise<GcloudSetup> {
    const view = await readRemoteServers(this.file);
    return gcloudChoices(
      location,
      view.servers.some((server) => server.gcp),
    );
  }

  private report(server: RemoteServer, status: Parameters<NonNullable<RemoteServerAccess['onStatus']>>[1]) {
    try {
      this.access?.onStatus?.(server, status);
    } catch {
      // Reporting never changes what the card shows.
    }
  }

  /**
   * gcloud first, then SSH only to a VM it just saw running, at the address it read. A stopped VM is never
   * contacted: its alias's ProxyCommand could start it, and any session would keep it from powering off.
   */
  private async checkCloud(server: GcpServer, key: string) {
    const id = cloudKey(server.gcp);
    await Promise.all([
      this.readPower(server.gcp, id).then(() => {
        const cloud = this.cloud.get(id);
        // Only an answer from this pass or the one before counts: the VM may have stopped since.
        if (!cloud?.readAt || cloud.readAt !== cloud.checkedAt) return;
        if (this.clock() - Date.parse(cloud.readAt) > 2 * cloudCheckIntervalMs) return;
        if (cloud.status !== 'RUNNING')
          return this.report(server, { ...powerReport(cloud.status!), checkedAt: cloud.readAt });
        if (!cloud.ip)
          return this.report(server, { state: 'unreachable', detail: 'gcp-no-address', checkedAt: cloud.readAt });
        if (!server.ssh || !this.ownSsh(server.ssh))
          return this.report(server, { state: 'online', detail: 'gcp-running', checkedAt: cloud.readAt });
        return this.check(server, key, { hostName: cloud.ip });
      }),
      this.readBudget(server.gcp, id),
    ]);
  }

  private readPower(gcp: RemoteServerGcp, id: string): Promise<void> {
    return this.once(`power:${id}`, cloudCheckIntervalMs, async () => {
      const epoch = this.cloudEpoch.get(id) ?? 0;
      const at = this.now();
      try {
        const reading = parseInstance(await this.gcloud(describeArgs(gcp)));
        if ((this.cloudEpoch.get(id) ?? 0) !== epoch) return;
        const previous = this.cloud.get(id);
        this.cloud.set(id, {
          checkedAt: at,
          readAt: at,
          status: reading.status,
          ...((reading.machineType ?? previous?.machineType)
            ? { machineType: reading.machineType ?? previous?.machineType }
            : {}),
          ...(reading.ip ? { ip: reading.ip } : {}),
          ...(previous?.budget ? { budget: previous.budget } : {}),
        });
      } catch (error) {
        if ((this.cloudEpoch.get(id) ?? 0) !== epoch) return;
        this.cloud.set(id, { ...this.cloud.get(id), checkedAt: at, reason: gcloudFailure(error) });
      }
    });
  }

  /** The budget amount and alert levels, and the newest notification's gross spend; neither touches the VM. */
  private readBudget(gcp: RemoteServerGcp, id: string): Promise<void> {
    if (!gcp.billingAccount && !gcp.budgetLogService) return Promise.resolve();
    return this.once(`budget:${id}`, budgetCheckIntervalMs, async () => {
      const epoch = this.cloudEpoch.get(id) ?? 0;
      const at = this.now();
      const [budgets, spend] = await Promise.allSettled([
        gcp.billingAccount ? this.gcloud(budgetsArgs(gcp.billingAccount)).then(parseBudgets) : undefined,
        gcp.budgetLogService
          ? this.gcloud(spendArgs({ ...gcp, budgetLogService: gcp.budgetLogService })).then(parseSpend)
          : undefined,
      ]);
      if ((this.cloudEpoch.get(id) ?? 0) !== epoch) return;
      const previous = this.cloud.get(id)?.budget;
      const failed = [budgets, spend].find((result) => result.status === 'rejected');
      const budget: RemoteServerBudget = {
        checkedAt: at,
        ...(failed ? { reason: gcloudFailure(failed.reason) } : {}),
        ...((failed ? previous?.readAt : at) ? { readAt: failed ? previous!.readAt : at } : {}),
      };
      const shownBudgets = budgets.status === 'fulfilled' ? budgets.value : previous?.budgets;
      if (shownBudgets) budget.budgets = shownBudgets;
      const read = spend.status === 'fulfilled' ? spend.value : undefined;
      if (read?.spend) budget.spend = read.spend;
      // An empty log means no notification yet; lines that do not read as one, or a failed read, keep the last figure.
      else if (read?.rows === 0) budget.noSpend = true;
      else if (previous?.spend) budget.spend = previous.spend;
      else if (previous?.noSpend) budget.noSpend = true;
      // Before the first power read the entry has no answer yet, only this attempt's time.
      this.cloud.set(id, { ...(this.cloud.get(id) ?? { checkedAt: at }), budget });
    });
  }

  /** Lima VMs on this Mac: `limactl list` reads local state files only and starts nothing. */
  private checkLima(): Promise<void> {
    if (!this.tools?.lima) return Promise.resolve();
    return this.once('lima', cloudCheckIntervalMs, async () => {
      const at = this.now();
      const listing = this.tools!.lima!();
      if (!listing) {
        this.lima = undefined;
        return;
      }
      try {
        this.lima = { machines: parseLima(await listing), checkedAt: at };
      } catch {
        this.lima = { machines: this.lima?.machines ?? [], checkedAt: at, error: '无法读取 Lima 虚拟机。' };
      }
    });
  }

  private check(server: RemoteServer, key: string, target?: SshTarget): Promise<void> {
    const last = this.live.get(key);
    if (last && this.clock() - Date.parse(last.checkedAt) < remoteCheckIntervalMs) return Promise.resolve();
    const alias = server.ssh!;
    const ssh = () => this.run(alias, probeScript(server), ...(target ? [target] : [])).then(parseProbe);
    // The node needs no shell here; a status command does, so it keeps the owner's own SSH where that exists.
    const read =
      !target && this.viaNode(server) && !(server.statusCommand && this.ownSsh(alias))
        ? () =>
            this.access!.nodeReading!(alias, server.services ?? [])
              .then(nodeReading)
              .catch((error) => (this.ownSsh(alias) ? ssh() : Promise.reject(error)))
        : ssh;
    const epoch = this.liveEpoch.get(key) ?? 0;
    const existing = this.running.get(key);
    if (existing) return existing;
    const pending = read()
      .then((reading) => {
        if ((this.liveEpoch.get(key) ?? 0) !== epoch) return;
        const at = this.now();
        this.live.set(key, { ...reading, online: true, checkedAt: at, lastSeenAt: at });
        this.report(server, { state: 'online', checkedAt: at });
      })
      .catch((error) => {
        if ((this.liveEpoch.get(key) ?? 0) !== epoch) return;
        const at = this.now();
        this.live.set(key, { ...this.live.get(key), online: false, checkedAt: at, reason: failure(error) });
        this.report(server, { state: 'unreachable', detail: failureCode(error), checkedAt: at });
      })
      .finally(() => {
        if (this.running.get(key) === pending) this.running.delete(key);
      });
    this.running.set(key, pending);
    return pending;
  }
}

/** Where a box's SSH readings are kept: what is read, not the name it is listed under. */
const readingKey = (
  server: Pick<RemoteServer, 'ssh' | 'services' | 'statusCommand' | 'statusLines' | 'gcp'> | RawObject,
) => {
  const gcp = gcpOf(server as RawObject);
  return JSON.stringify([
    server.ssh,
    server.services,
    server.statusCommand,
    server.statusLines,
    gcp ? cloudKey(gcp) : undefined,
  ]);
};
const gcpOf = (entry: RawObject) => {
  const parsed = gcpSchema.safeParse(entry.gcp);
  return parsed.success ? parsed.data : undefined;
};

const cloudKey = (gcp: RemoteServerGcp) =>
  JSON.stringify([gcp.project, gcp.zone, gcp.instance, gcp.billingAccount, gcp.budgetLogService]);

/** Mounted behind main's localhost and origin guards; reads go without the session token, like /api/devices. */
export function remoteServerRoutes(
  app: Express,
  monitor: RemoteServerMonitor,
  callerKind: (req: Request) => Promise<CallerKind> = async () => 'executor',
  gcloud?: { get: () => GcloudLocation | undefined; save: (location: GcloudLocation) => void },
) {
  const fromDesktop = async (req: Request, res: Response) => {
    // The owner value comes first; a holder that is an executor, or cannot be told apart from one, is still refused.
    const caller = res.locals.owner ? await callerKind(req).catch((): CallerKind => 'unknown') : 'executor';
    if (caller === 'other') return true;
    if (caller === 'unknown') refuseUnknownCaller(res);
    else res.status(403).json({ error: 'Only the PugPort desktop window can do this.' });
    return false;
  };
  app.get('/api/remote-servers', async (req, res) => {
    const { refresh } = z.object({ refresh: z.enum(['0', '1', 'instabox']).optional() }).parse(req.query);
    res.json(await monitor.view(refresh === 'instabox' ? 'instabox' : refresh === '1'));
  });
  app.get('/api/remote-servers/gcloud', async (_req, res) => {
    res.json(await monitor.gcloudSetup(gcloud?.get()));
  });
  // Which program PugPort runs as gcloud: this computer's own setting, set from the desktop window only.
  app.put('/api/remote-servers/gcloud', async (req, res) => {
    if (!(await fromDesktop(req, res))) return;
    if (!gcloud) {
      res.status(404).json({ error: 'Not available here.' });
      return;
    }
    // An id of something found here, or automatic / gcloud's default; never a path.
    const choice = z.string().regex(/^(?:auto|default|[0-9a-f]{16})$/);
    const input = z.object({ program: choice.optional(), config: choice.optional() }).strict().parse(req.body);
    const current = gcloud.get();
    const next: GcloudLocation = {
      ...(current?.path ? { path: current.path } : {}),
      ...(current?.configDir ? { configDir: current.configDir } : {}),
    };
    const gone = () => res.status(400).json({ error: '这个选项已经不在了，请刷新后再选。' });
    if (input.config === 'default') delete next.configDir;
    else if (input.config) {
      const match = (await monitor.gcloudSetup(next)).configs.find((item) => item.id === input.config);
      if (!match) return void gone();
      next.configDir = match.path;
    }
    if (input.program === 'auto') delete next.path;
    else if (input.program) {
      // Programs next to the config folder depend on it, so they are looked up with the folder just chosen.
      const match = (await monitor.gcloudSetup(next)).programs.find((item) => item.id === input.program);
      if (!match) return void gone();
      next.path = match.path;
    }
    gcloud.save(next);
    res.json(await monitor.gcloudSetup(next));
  });
  // The list itself, from the desktop window only; each answers with the refreshed list.
  const entryRoute =
    (status: number, change: (req: Request<{ name: string }>) => Promise<void>) =>
    async (req: Request<{ name: string }>, res: Response) => {
      if (!(await fromDesktop(req, res))) return;
      try {
        await change(req);
      } catch (error) {
        if (error instanceof RemoteServerEntryError) {
          res.status(error.status).json({ error: error.message, ...(error.errorAt ? { errorAt: error.errorAt } : {}) });
          return;
        }
        const message =
          error instanceof Error && error.message === '无法限制凭据文件访问权限，原文件未修改。'
            ? error.message
            : '无法保存远程服务器列表。';
        res.status(500).json({ error: message });
        return;
      }
      res.status(status).json(await monitor.view(false));
    };
  app.post(
    '/api/remote-servers/entries',
    entryRoute(201, (req) => monitor.addEntry(req.body)),
  );
  app.patch(
    '/api/remote-servers/entries/:name',
    entryRoute(200, (req) => monitor.updateEntry(req.params.name, req.body)),
  );
  app.delete(
    '/api/remote-servers/entries/:name',
    entryRoute(200, (req) => monitor.deleteEntry(req.params.name)),
  );
  app.post('/api/remote-servers/instabox/action', async (req, res) => {
    if (!(await fromDesktop(req, res))) return;
    if (!monitor.instabox) {
      res.status(404).json({ error: '找不到 instabox 机器' });
      return;
    }
    try {
      const input = instaboxActionSchema.parse(req.body);
      if (input.action === 'wake')
        await monitor.instabox.wake(
          input.machineId,
          monitor.instaboxSsh ? (remaining) => monitor.instaboxSsh!.afterWake(input.machineId, remaining) : undefined,
        );
      else await monitor.instabox.action(input);
      res.json(await monitor.view(false));
    } catch (error) {
      const status = (error as { status?: number }).status ?? 400;
      res.status(status).json({ error: status === 400 ? 'instabox 操作参数无效' : (error as Error).message });
    }
  });
  const owner = async (req: Request, res: Response) => {
    if (!(await fromDesktop(req, res))) return false;
    if (!monitor.instaboxSsh) {
      res.status(404).json({ error: '找不到 instabox 机器' });
      return false;
    }
    return true;
  };
  app.post('/api/remote-servers/instabox/ssh', async (req, res) => {
    if (!(await owner(req, res))) return;
    const { machineId } = z
      .object({ machineId: z.string().regex(/^m_[a-z0-9]+$/) })
      .strict()
      .parse(req.body);
    await monitor.instaboxSsh!.prepare(machineId);
    res.json(await monitor.view(false));
  });
  app.delete('/api/remote-servers/instabox/ssh', async (req, res) => {
    if (!(await owner(req, res))) return;
    await monitor.instaboxSsh!.remove();
    res.json(await monitor.view(false));
  });
}
