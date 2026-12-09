import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import {
  localRemoteServerKeys,
  madeAfter,
  stableJson,
  watchedRemoteServerKeys,
  type SyncValue,
} from '../shared/account-sync.ts';
import type { RemoteServer } from '../shared/remote-servers.ts';
import { DeviceStore, deviceSchema, type StoredDevice } from './devices/store.ts';
import { readRemoteServers, serverSchema } from './remote-servers.ts';
import { writePrivateConfig } from './private-config.ts';
import type { SyncStore } from './account-sync-store.ts';
import type { AccountSyncApi } from './account-sync-api.ts';

type Entry = { kind: 'server-node' | 'remote-server' | 'api-provider'; id: string; value: SyncValue };
type Manifest = { account: string; entries: Record<string, string>; serverNames?: string[] };
const entryKey = (entry: Pick<Entry, 'kind' | 'id'>) => JSON.stringify([entry.kind, entry.id]);
const hash = (value: unknown) => createHash('sha256').update(stableJson(value)).digest('hex');
/** The fields of an entry that stay on this computer (see localRemoteServerKeys and watchedRemoteServerKeys). */
const ownKeys = (server: Pick<RemoteServer, 'gcp'>): readonly string[] =>
  server.gcp ? [...localRemoteServerKeys, ...watchedRemoteServerKeys] : localRemoteServerKeys;
/** A list entry as it syncs: without the fields that stay on this computer. */
const syncedServer = (server: RemoteServer, keys = ownKeys(server)): SyncValue => {
  const value: SyncValue = { ...server };
  for (const key of keys) delete value[key];
  return value;
};
const localServerPart = (server: RemoteServer): { keys: readonly string[]; part: SyncValue } => {
  const keys = ownKeys(server);
  const values = server as Record<string, unknown>;
  return {
    keys,
    part: Object.fromEntries(keys.filter((key) => values[key] !== undefined).map((key) => [key, values[key]])),
  };
};
const deviceEntry = (value: StoredDevice): Entry => {
  const id = value.nodeId ?? value.id;
  return { kind: 'server-node', id, value: { ...value, id } };
};

/** Files remain the runtime source of truth. Only explicitly enrolled server nodes enter the sealed DB mirror. */
export class AccountSyncFiles {
  private observed = new Map<string, Entry>();
  constructor(
    private readonly devices: DeviceStore,
    private readonly serversFile: string,
    private readonly changed: () => void | Promise<void> = () => {},
    private readonly api?: AccountSyncApi,
  ) {}
  private async read(local: SyncStore): Promise<Entry[]> {
    const servers = await readRemoteServers(this.serversFile);
    if (servers.error) throw Error('SYNC_SERVER_FILE_INVALID');
    const devices = await this.devices.reload();
    return [
      ...devices.devices.filter((device) => device.enrolledServer).map(deviceEntry),
      ...servers.servers.map((value): Entry => ({
        kind: 'remote-server',
        id: local.opaqueId('remote-server', value.name),
        value: syncedServer(value),
      })),
      ...((await this.api?.read()) ?? []).map((entry): Entry => ({ ...entry, kind: 'api-provider' })),
    ];
  }
  /** Whether this computer holds a server or API card that a first sync would upload. Needs no account. */
  async hasLocalEntries(): Promise<boolean> {
    const servers = await readRemoteServers(this.serversFile);
    // An unreadable list is unknown, not empty.
    if (servers.error || servers.servers.length) return true;
    if ((await this.devices.reload()).devices.some((device) => device.enrolledServer)) return true;
    return !!(await this.api?.count());
  }
  private manifest(local: SyncStore) {
    return local.workspace.get<Manifest>('account-sync-files', 'manifest');
  }
  private remember(local: SyncStore, account: string, entries: Entry[]) {
    local.workspace.save('account-sync-files', 'manifest', '', {
      account,
      serverNames: entries.filter((entry) => entry.kind === 'remote-server').map((entry) => String(entry.value.name)),
      entries: Object.fromEntries(entries.map((entry) => [entryKey(entry), hash(entry.value)])),
    });
  }
  /** Entries the last synced account brought to this computer: they stay with that account. */
  private foreign(manifest: Manifest, entries: Entry[]) {
    const known = new Set(Object.keys(manifest.entries));
    return new Set(
      entries.filter(
        (entry) =>
          known.has(entryKey(entry)) ||
          (entry.kind === 'remote-server' &&
            (manifest.serverNames?.includes(String(entry.value.name)) ||
              known.has(JSON.stringify(['remote-server', entry.value.name])) ||
              Object.entries(manifest.entries).some(
                ([key, value]) => JSON.parse(key)[0] === 'remote-server' && value === hash(entry.value),
              ))),
      ),
    );
  }
  /** What a merge into another account takes off this computer; read before that account is activated. */
  async accountItems(local: SyncStore): Promise<{ apiCards: number; servers: number; nodes: number }> {
    const manifest = this.manifest(local);
    const items = manifest ? [...this.foreign(manifest, await this.read(local))] : [];
    const count = (kind: Entry['kind']) => items.filter((entry) => entry.kind === kind).length;
    return { apiCards: count('api-provider'), servers: count('remote-server'), nodes: count('server-node') };
  }
  /** The owner chose to keep them: they become this computer's own and go to the next account. */
  keepAccountItems(local: SyncStore) {
    local.workspace.deleteRecord('account-sync-files', 'manifest');
  }
  /**
   * Sign-out with "also clear", after the account is forgotten: API cards that carry a key leave with their keys, and
   * enrolled server nodes with their tokens and access keys; Slack or GitHub hosting that pointed at a removed node is
   * cleared. Keyless cards (local model servers), personal pairs and remote server names stay. Needs no sync state.
   */
  /**
   * How many API cards (with a key or not) and enrolled server nodes this computer syncs, for the online check before
   * clearing. Reads no API key, so it never opens the system keychain.
   */
  async syncedCounts(): Promise<{ apiCards: number; nodes: number }> {
    const devices = await this.devices.reload();
    return {
      apiCards: (await this.api?.count()) ?? 0,
      nodes: devices.devices.filter((device) => device.enrolledServer).length,
    };
  }
  /**
   * What removeAccountItems takes now: API cards that carry a key, and enrolled server nodes. Needs no account. With a
   * time, a node paired after it is left out. API cards record no time they were added, so every card with a key is
   * listed either way.
   */
  async accountTargets(pairedBefore?: string): Promise<{ apiCards: string[]; nodes: string[] }> {
    const cards = (await this.api?.read()) ?? [];
    const devices = await this.devices.reload();
    return {
      apiCards: cards.filter((card) => typeof card.value.key === 'string' && !!card.value.key).map((card) => card.id),
      nodes: devices.devices
        .filter((device) => device.enrolledServer && !madeAfter(device.pairedAt, pairedBefore))
        .map((device) => device.id),
    };
  }
  async removeAccountItems(targets?: {
    apiCards: string[];
    nodes: string[];
  }): Promise<{ apiCards: number; nodes: number }> {
    const cards = (await this.api?.read()) ?? [];
    // With targets (recorded when the account was forgotten), only those: a key added here since stays.
    const leaving = cards.filter(
      (card) =>
        typeof card.value.key === 'string' && !!card.value.key && (!targets || targets.apiCards.includes(card.id)),
    );
    if (leaving.length)
      await this.api!.write(
        cards.filter((card) => !leaving.includes(card)),
        cards,
      );
    let nodes = 0;
    await this.devices.update((data) => {
      const going = (device: StoredDevice) =>
        !!device.enrolledServer && (!targets || targets.nodes.includes(device.id));
      nodes = data.devices.filter(going).length;
      data.devices = data.devices.filter((device) => !going(device));
      if (data.slackHost && !data.devices.some((d) => d.id === data.slackHost)) delete data.slackHost;
      if (data.githubHost && data.githubHost !== 'self' && !data.devices.some((d) => d.id === data.githubHost))
        delete data.githubHost;
    });
    return { apiCards: leaving.length, nodes };
  }
  async capture(local: SyncStore, account: string) {
    let entries = await this.read(local);
    const manifest = this.manifest(local);
    if (manifest && manifest.account !== account) {
      // Account-owned entries must not be silently uploaded to the next account.
      const foreign = this.foreign(manifest, entries);
      await this.write(
        local,
        entries.filter((entry) => !foreign.has(entry)),
        entries,
      );
      entries = await this.read(local);
    }
    this.observed = new Map(entries.map((entry) => [entryKey(entry), entry]));
    const prior = manifest?.account === account ? manifest.entries : {};
    local.suppress(() => {
      for (const entry of entries) {
        const current = local.current(entry.kind, entry.id);
        if (prior[entryKey(entry)] === hash(entry.value) && (current || local.base(entry.kind, entry.id))) continue;
        if (current && stableJson(current.value) === stableJson(entry.value)) continue;
        const payload = { owner: '', value: entry.value, deleted: false };
        local.apply(entry.kind, entry.id, payload);
        local.enqueue(entry.kind, entry.id, payload);
      }
      for (const key of Object.keys(prior)) {
        if (this.observed.has(key)) continue;
        const [kind, id] = JSON.parse(key) as [Entry['kind'], string];
        if (!local.current(kind, id)) continue;
        const payload = { owner: '', value: {}, deleted: true };
        local.apply(kind, id, payload);
        local.enqueue(kind, id, payload);
      }
      this.remember(local, account, entries);
    });
  }
  async flush(local: SyncStore, account: string) {
    const desired = (
      local.db
        .prepare("SELECT kind,id FROM workspace_records WHERE kind IN ('server-node','remote-server','api-provider')")
        .all() as {
        kind: Entry['kind'];
        id: string;
      }[]
    ).map(({ kind, id }): Entry => ({ kind, id, value: local.current(kind, id)!.value }));
    await this.write(local, desired, [...this.observed.values()]);
    if (this.api) local.rebindApiRouting();
    // Remember only successful writes. Concurrent local edits are captured next cycle.
    const actual = await this.read(local);
    const old = this.manifest(local)?.entries ?? {};
    const intended = new Map(desired.map((entry) => [entryKey(entry), hash(entry.value)]));
    const hashes: Record<string, string> = {};
    for (const entry of actual) {
      const key = entryKey(entry);
      if (intended.get(key) === hash(entry.value)) hashes[key] = hash(entry.value);
      else if (old[key]) hashes[key] = old[key];
    }
    for (const [key, value] of Object.entries(old))
      if (intended.has(key) && !actual.some((entry) => entryKey(entry) === key)) hashes[key] = value;
    local.workspace.save('account-sync-files', 'manifest', '', {
      account,
      entries: hashes,
      serverNames: actual.filter((entry) => entry.kind === 'remote-server').map((entry) => String(entry.value.name)),
    });
    await this.changed();
  }
  private async write(local: SyncStore, desired: Entry[], expected: Entry[]) {
    await this.api?.write(
      desired.filter((entry) => entry.kind === 'api-provider'),
      expected.filter((entry) => entry.kind === 'api-provider'),
    );
    const before = new Map(expected.map((entry) => [entryKey(entry), hash(entry.value)]));
    const merge = (kind: Entry['kind'], current: Entry[]) => {
      const target = new Map(desired.filter((entry) => entry.kind === kind).map((entry) => [entry.id, entry]));
      for (const entry of current) {
        const key = entryKey(entry);
        if (before.get(key) !== hash(entry.value)) target.set(entry.id, entry);
      }
      for (const entry of expected.filter((entry) => entry.kind === kind)) {
        if (!current.some((item) => item.id === entry.id)) target.delete(entry.id);
      }
      return [...target.values()];
    };
    await this.devices.update((data) => {
      const personal = data.devices.filter((device) => !device.enrolledServer);
      const current = data.devices.filter((device) => device.enrolledServer).map(deviceEntry);
      const localIds = new Map(data.devices.map((device) => [device.nodeId ?? device.id, device.id]));
      data.devices = [
        ...personal,
        ...merge('server-node', current)
          .filter(
            (entry) =>
              !personal.some((device) => device.id === entry.id || (device.nodeId && device.nodeId === entry.id)),
          )
          .map((entry) => deviceSchema.parse({ ...entry.value, id: localIds.get(entry.id) ?? entry.id })),
      ];
      // Two computers can finish pairing before either sees the other's sync result.
      const newest = new Map<string, StoredDevice>();
      for (const device of data.devices) {
        if (!device.enrolledServer) continue;
        const previous = newest.get(device.enrolledServer);
        if (!previous || `${device.pairedAt}:${device.id}` > `${previous.pairedAt}:${previous.id}`)
          newest.set(device.enrolledServer, device);
      }
      data.devices = data.devices.filter(
        (device) => !device.enrolledServer || newest.get(device.enrolledServer) === device,
      );
      if (data.slackHost && !data.devices.some((d) => d.id === data.slackHost)) delete data.slackHost;
      if (data.githubHost !== 'self' && !data.devices.some((d) => d.id === data.githubHost)) delete data.githubHost;
    });
    let text = '';
    try {
      text = await readFile(this.serversFile, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw Error('SYNC_SERVER_FILE_INVALID');
    }
    let current: Entry[];
    // This computer's own fields per entry, put back on whatever version of the entry the merge keeps.
    const own = new Map<string, ReturnType<typeof localServerPart>>();
    const written: RemoteServer[] = [];
    try {
      current = (text ? JSON.parse(text.replace(/^\uFEFF/, '')).servers : []).map((value: unknown): Entry => {
        const parsed = serverSchema.parse(value);
        const id = local.opaqueId('remote-server', parsed.name);
        own.set(id, localServerPart(parsed));
        written.push(parsed);
        return { kind: 'remote-server', id, value: syncedServer(parsed) };
      });
    } catch {
      throw Error('SYNC_SERVER_FILE_INVALID');
    }
    const servers = merge('remote-server', current).map((entry) => {
      const value = serverSchema.parse(entry.value);
      const mine = own.get(entry.id);
      // A watched VM here keeps its own way in even if another computer still sends one.
      const shared = syncedServer(value, [...new Set([...(mine?.keys ?? []), ...ownKeys(value)])]);
      return serverSchema.parse({ ...shared, ...mine?.part });
    });
    if (stableJson(written) !== stableJson(servers))
      await writePrivateConfig(this.serversFile, JSON.stringify({ servers }, null, 2) + '\n', text);
  }
}
