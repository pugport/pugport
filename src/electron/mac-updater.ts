import { isNewerVersion, MAC_UPDATE_APP_NAME, type MacUpdateStatus } from '../shared/app-update.ts';
import { currentHost, type Host } from '../server/platform/host.ts';
import {
  bundleBytes,
  downloadMacUpdate,
  fetchMacManifest,
  freeBytes,
  MAC_INSTALL_SPACE_MARGIN,
  MAC_UPDATE_SPACE_FACTOR,
  MacUpdateFailure,
  unpackMacUpdate,
  verifyMacBundle,
  type MacInstallJob,
  type MacUpdateFeed,
} from '../server/platform/mac-update.ts';

type Staged = { app: string; version: string; bytes: number };
/** In the staging folder: the version of a verified download, so it survives a restart. */
const READY_FILE = 'ready';
/** In the updates folder: the version the installer could not put in place (it writes this file itself). */
const FAILED_FILE = 'install-failed';

/**
 * One update at a time: download → verify → ready → (the user agrees) normal quit → detached installer.
 * The manifest is fetched and verified again here; nothing the page sends chooses a file or an address.
 * A verified download is kept for the next launch and checked again there. A version whose install failed is
 * reported at the next launch and offered only as a download link until a newer one is published.
 */
export class MacUpdater {
  private status: Omit<MacUpdateStatus, 'installable'> = { phase: 'idle' };
  private staged?: Staged;
  private abort?: AbortController;
  private running?: Promise<void>;
  private lastProgress = 0;
  private failed?: string;
  constructor(
    private readonly deps: {
      feed: MacUpdateFeed;
      currentVersion: string;
      /** `<data>/updates`, owned by the updater. */
      updatesDir: string;
      /** The bundle to replace, or undefined when one-click install is not allowed. */
      target: () => string | undefined;
      /** The app's normal quit; false when the user cancels it. */
      quit: () => Promise<boolean>;
      launch: (job: MacInstallJob) => void;
      changed: (status: MacUpdateStatus) => void;
      fetch?: typeof fetch;
      host?: Host;
      publicKey?: string;
      pid?: number;
      env?: NodeJS.ProcessEnv;
      now?: () => number;
    },
  ) {
    const { path } = this.host;
    this.failed = this.newerVersionIn(path.join(deps.updatesDir, FAILED_FILE));
    const kept = this.failed ? undefined : this.newerVersionIn(path.join(this.work, READY_FILE));
    if (this.failed) this.status = { phase: 'error', version: this.failed, error: 'install' };
    if (kept && deps.target()) {
      this.status = { phase: 'verifying', version: kept };
      this.running = this.restore(kept).finally(() => {
        this.running = undefined;
      });
    } else this.discard();
  }
  /** The version in `file` when it is newer than this app; otherwise the file is stale and goes. */
  private newerVersionIn(file: string): string | undefined {
    let version: string;
    try {
      version = this.host.fs.readFileSync(file, 'utf8').trim();
    } catch {
      return;
    }
    if (isNewerVersion(version, this.deps.currentVersion)) return version;
    try {
      this.host.fs.rmSync(file, { force: true });
    } catch {
      /* Read again, and removed again, at the next launch. */
    }
  }
  private discard() {
    try {
      this.host.fs.rmSync(this.work, { recursive: true, force: true });
    } catch {
      /* The next download clears it again. */
    }
  }
  /** A download kept from the last run passes the bundle checks again before it is offered. */
  private async restore(version: string) {
    const app = this.host.path.join(this.work, 'app', MAC_UPDATE_APP_NAME);
    try {
      await verifyMacBundle(app, version, this.host);
      this.staged = { app, version, bytes: await bundleBytes(app, this.host) };
      this.set({ phase: 'ready', version });
    } catch {
      this.discard();
      this.set({ phase: 'idle' });
    }
  }
  get state(): MacUpdateStatus {
    return { installable: !!this.deps.target(), ...this.status };
  }
  private set(status: Omit<MacUpdateStatus, 'installable'>) {
    this.status = status;
    this.deps.changed(this.state);
  }
  private get host() {
    return this.deps.host ?? currentHost();
  }
  private get work() {
    return this.host.path.join(this.deps.updatesDir, 'staging');
  }
  /** Starts (or joins) a download. Resolves when it is ready or has failed; the status says which. */
  download(): Promise<void> {
    if (this.running) return this.running;
    if (this.status.phase === 'ready' || this.status.phase === 'installing') return Promise.resolve();
    if (!this.deps.target()) {
      this.set({ phase: 'error', error: 'install' });
      return Promise.resolve();
    }
    // The verified download is still here (an install stopped for lack of room): offer it again, no new download.
    if (this.staged && this.host.fs.existsSync(this.staged.app)) {
      this.set({ phase: 'ready', version: this.staged.version });
      return Promise.resolve();
    }
    this.abort = new AbortController();
    this.running = this.run(this.abort.signal).finally(() => {
      this.running = undefined;
      this.abort = undefined;
    });
    return this.running;
  }
  private async run(signal: AbortSignal) {
    const { fs, path } = this.host;
    const work = this.work;
    let version: string | undefined;
    try {
      this.staged = undefined;
      this.set({ phase: 'downloading', received: 0 });
      fs.rmSync(work, { recursive: true, force: true });
      fs.mkdirSync(work, { recursive: true, mode: 0o700 });
      const manifest = await fetchMacManifest(this.deps.feed, {
        currentVersion: this.deps.currentVersion,
        fetch: this.deps.fetch,
        signal,
        publicKey: this.deps.publicKey,
      });
      version = manifest.version;
      if (version === this.failed) throw new MacUpdateFailure('install', 'failed before');
      const free = freeBytes(work, this.host);
      if (free !== undefined && free < manifest.size * MAC_UPDATE_SPACE_FACTOR)
        throw new MacUpdateFailure('space', `${free} bytes free`);
      this.set({ phase: 'downloading', version: manifest.version, received: 0, total: manifest.size });
      const zip = path.join(work, 'update.zip');
      await downloadMacUpdate(manifest, zip, {
        fetch: this.deps.fetch,
        signal,
        host: this.host,
        onProgress: (received, total) => {
          const now = (this.deps.now ?? Date.now)();
          if (received < total && now - this.lastProgress < 200) return;
          this.lastProgress = now;
          this.set({ phase: 'downloading', version: manifest.version, received, total });
        },
      });
      this.set({ phase: 'verifying', version: manifest.version });
      const unpacked = path.join(work, 'app');
      fs.mkdirSync(unpacked);
      const app = await unpackMacUpdate(zip, unpacked, manifest.version, this.host);
      fs.rmSync(zip, { force: true });
      if (signal.aborted) throw new MacUpdateFailure('network', 'cancelled');
      this.staged = { app, version: manifest.version, bytes: await bundleBytes(app, this.host) };
      fs.writeFileSync(path.join(work, READY_FILE), `${manifest.version}\n`, { mode: 0o600 });
      this.set({ phase: 'ready', version: manifest.version });
    } catch (error) {
      this.staged = undefined;
      fs.rmSync(work, { recursive: true, force: true });
      this.set({
        phase: 'error',
        version: version ?? this.status.version,
        error: error instanceof MacUpdateFailure ? error.reason : 'download',
      });
    }
  }
  /**
   * Runs the app's normal quit (running work asks first). Only once that quit is under way does the detached
   * installer start; a cancelled quit leaves the downloaded update ready.
   */
  async install(): Promise<boolean> {
    const staged = this.staged;
    if (this.status.phase !== 'ready' || !staged) return false;
    const target = this.deps.target();
    if (!target || !this.host.fs.existsSync(staged.app)) {
      this.staged = undefined;
      this.set({ phase: 'error', version: staged.version, error: 'install' });
      return false;
    }
    // The swap first copies the new app beside the old one; without room for that the app does not quit at all.
    const free = freeBytes(this.host.path.dirname(target), this.host);
    if (free !== undefined && free < staged.bytes + MAC_INSTALL_SPACE_MARGIN) {
      this.set({ phase: 'error', version: staged.version, error: 'space' });
      return false;
    }
    this.set({ phase: 'installing', version: staged.version });
    let quitting = false;
    try {
      quitting = await this.deps.quit();
    } catch {
      quitting = false;
    }
    if (!quitting) {
      this.set({ phase: 'ready', version: staged.version });
      return false;
    }
    this.deps.launch({
      pid: this.deps.pid ?? process.pid,
      target,
      staged: staged.app,
      work: this.work,
      log: this.host.path.join(this.deps.updatesDir, 'install.log'),
      failed: this.host.path.join(this.deps.updatesDir, FAILED_FILE),
      version: staged.version,
      env: this.deps.env ?? process.env,
    });
    return true;
  }
  close() {
    this.abort?.abort();
  }
}
