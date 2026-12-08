import { isNewerVersion, type MacUpdateManifest, type MacUpdateStatus } from '../shared/app-update.ts';
import { currentHost, type Host } from '../server/platform/host.ts';
import {
  bundleBytes,
  downloadMacUpdate,
  fetchMacManifest,
  fetchSignedMacManifest,
  fileSha256,
  freeBytes,
  MAC_INSTALL_SPACE_MARGIN,
  MAC_UPDATE_SPACE_FACTOR,
  MacUpdateFailure,
  unpackMacUpdate,
  verifyMacManifest,
  type MacInstallJob,
  type MacUpdateFeed,
} from '../server/platform/mac-update.ts';

type Staged = { app: string; version: string; bytes: number };
/**
 * The staging folder keeps a finished download for the next launch: the archive, the exact signed manifest it was
 * verified against (written last, so a half-finished download is never kept), and the app unpacked from it.
 */
const ZIP_FILE = 'update.zip';
const MANIFEST_FILE = 'latest.json';
const SIGNATURE_FILE = 'latest.json.sig';
/** In the updates folder: the version the installer could not put in place (it writes this file itself). */
const FAILED_FILE = 'install-failed';
/** How long a launch waits for the feed before keeping a download it cannot compare. */
const FEED_TIMEOUT = 15_000;

/**
 * One update at a time: download → verify → ready → (the user agrees) normal quit → detached installer.
 * The manifest is fetched and verified again here; nothing the page sends chooses a file or an address.
 * A verified download is kept for the next launch, which offers it again only after the same checks as a fresh one
 * and only while it is still the published release. A version whose install failed is reported at the next launch;
 * the user may retry it, and nothing retries on its own.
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
    this.failed = this.newerVersionIn(this.host.path.join(deps.updatesDir, FAILED_FILE));
    const kept = this.failed ? undefined : this.keptManifest();
    if (this.failed) this.status = { phase: 'error', version: this.failed, error: 'install' };
    if (kept && deps.target()) {
      this.status = { phase: 'verifying', version: kept.version };
      this.running = this.restore(kept).finally(() => {
        this.running = undefined;
      });
    } else this.discard();
  }
  /** The signed manifest a kept download was verified against, if it still verifies and is newer than this app. */
  private keptManifest(): MacUpdateManifest | undefined {
    const { fs, path } = this.host;
    try {
      return verifyMacManifest(
        fs.readFileSync(path.join(this.work, MANIFEST_FILE)),
        fs.readFileSync(path.join(this.work, SIGNATURE_FILE), 'utf8'),
        { feed: this.deps.feed, currentVersion: this.deps.currentVersion, publicKey: this.deps.publicKey },
      );
    } catch {
      return;
    }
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
  /**
   * A download kept from the last run. A newer (or withdrawn) release on the feed replaces it; when the feed cannot be
   * read it stays. Its archive must still match the signed manifest, and the app is unpacked from it again and passes
   * the bundle checks (version, codesign, PugPort's Developer ID team) before it is offered.
   */
  private async restore(kept: MacUpdateManifest) {
    const { fs, path } = this.host;
    const drop = () => {
      this.discard();
      this.set({ phase: 'idle' });
    };
    let published: string | undefined;
    try {
      published = (
        await fetchMacManifest(this.deps.feed, {
          currentVersion: this.deps.currentVersion,
          fetch: this.deps.fetch,
          signal: AbortSignal.timeout(FEED_TIMEOUT),
          publicKey: this.deps.publicKey,
        })
      ).version;
    } catch (error) {
      // The feed answered that nothing is newer than this app: the kept release was withdrawn.
      if (error instanceof MacUpdateFailure && error.reason === 'not-newer') published = '';
    }
    if (published !== undefined && published !== kept.version) return drop();
    try {
      const zip = path.join(this.work, ZIP_FILE);
      if (fs.statSync(zip).size !== kept.size || (await fileSha256(zip, this.host)) !== kept.sha256)
        throw new MacUpdateFailure('checksum');
      const unpacked = path.join(this.work, 'app');
      fs.rmSync(unpacked, { recursive: true, force: true });
      fs.mkdirSync(unpacked);
      const app = await unpackMacUpdate(zip, unpacked, kept.version, this.host);
      this.staged = { app, version: kept.version, bytes: await bundleBytes(app, this.host) };
      this.set({ phase: 'ready', version: kept.version });
    } catch {
      drop();
    }
  }
  /** Asking again after a failed install is the user's retry: the record of that failure goes. */
  private forgetFailure() {
    if (!this.failed) return;
    this.failed = undefined;
    try {
      this.host.fs.rmSync(this.host.path.join(this.deps.updatesDir, FAILED_FILE), { force: true });
    } catch {
      /* Gone at the next successful install at the latest. */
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
    this.forgetFailure();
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
      const { manifest, body, signature } = await fetchSignedMacManifest(this.deps.feed, {
        currentVersion: this.deps.currentVersion,
        fetch: this.deps.fetch,
        signal,
        publicKey: this.deps.publicKey,
      });
      version = manifest.version;
      const free = await freeBytes(work, this.host);
      if (free !== undefined && free < manifest.size * MAC_UPDATE_SPACE_FACTOR)
        throw new MacUpdateFailure('space', `${free} bytes free`);
      this.set({ phase: 'downloading', version: manifest.version, received: 0, total: manifest.size });
      const zip = path.join(work, ZIP_FILE);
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
      if (signal.aborted) throw new MacUpdateFailure('network', 'cancelled');
      this.staged = { app, version: manifest.version, bytes: await bundleBytes(app, this.host) };
      fs.writeFileSync(path.join(work, SIGNATURE_FILE), signature, { mode: 0o600 });
      fs.writeFileSync(path.join(work, MANIFEST_FILE), body, { mode: 0o600 });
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
    const free = await freeBytes(this.host.path.dirname(target), this.host);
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
