import type { DatabaseSync } from 'node:sqlite';
import type { Express } from 'express';
import type { AppUpdateCheckResult } from '../shared/app-update.ts';
import { APP_VERSION, GITHUB_REPO_URL } from '../shared/identity.ts';
import { fetchMacManifest, macUpdateFeed, MacUpdateFailure, type MacUpdateFeed } from './platform/mac-update.ts';

/** `mac` marks a signed Mac feed entry; its url is the archive, which the page offers when it cannot install. */
export type AppUpdate = { version: string; url: string; mac?: true };
export function usesNativeWindowsUpdater(env = process.env, platform = process.platform) {
  return env.COMBORUNNER_PACKAGED === '1' && platform === 'win32';
}

export const APP_UPDATE_INTERVAL = 6 * 60 * 60_000;
/** A Mac reads one small file from PugPort's own feed per check, so it checks hourly instead. */
export const MAC_APP_UPDATE_INTERVAL = 60 * 60_000;
/** A failed check tries again after 5 minutes, then 10, 20 … never more often, nor later than the normal interval. */
export const APP_UPDATE_RETRY = 5 * 60_000;
const releases = `${GITHUB_REPO_URL}/releases/`;
const failed: AppUpdateCheckResult = { status: 'error' };

function semver(value: string): number[] | undefined {
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(value)) return;
  const numbers = value.split('.').map(Number);
  return numbers.every(Number.isSafeInteger) ? numbers : undefined;
}

export class AppUpdateCheck {
  update?: AppUpdate;
  /** The update came from a check the user started, so it shows even with automatic checks off. */
  foundManually = false;
  private running?: Promise<AppUpdateCheckResult>;
  private manual?: Promise<AppUpdateCheckResult>;
  private abort?: AbortController;
  private closed = false;
  /** A check has succeeded since launch. */
  private checked = false;
  private failures = 0;
  private retryAt = 0;
  constructor(
    private readonly host: { db: DatabaseSync; enabled(): boolean; changed(): void },
    private readonly deps: {
      fetch?: typeof fetch;
      now?: () => number;
      version?: string;
      /** The Mac feed; null forces the GitHub check. Defaults to this machine's feed (none off macOS). */
      mac?: MacUpdateFeed | null;
      publicKey?: string;
    } = {},
  ) {
    host.db.exec(
      'CREATE TABLE IF NOT EXISTS app_update_check (id INTEGER PRIMARY KEY CHECK(id=1), lastCheck INTEGER NOT NULL)',
    );
  }
  checksHourly(): boolean {
    return !!this.feed();
  }
  visible(): AppUpdate | undefined {
    return this.foundManually || this.host.enabled() ? this.update : undefined;
  }
  tick(): Promise<void> | undefined {
    if (usesNativeWindowsUpdater() || !this.host.enabled() || this.running || this.closed) return;
    const now = (this.deps.now ?? Date.now)();
    if (now < this.retryAt) return;
    const previous = this.host.db.prepare('SELECT lastCheck FROM app_update_check WHERE id=1').get() as
      { lastCheck: number } | undefined;
    const mac = this.checksHourly();
    // A found update lives only in memory, so a Mac checks once after each launch whatever the last check was.
    const launch = mac && !this.checked;
    const interval = mac ? MAC_APP_UPDATE_INTERVAL : APP_UPDATE_INTERVAL;
    if (previous && !launch && now - previous.lastCheck < interval) return;
    return this.start(false).then(() => undefined);
  }
  /** Ignores the throttle and the automatic-check setting; a success still resets the automatic schedule. */
  checkNow(): Promise<AppUpdateCheckResult> {
    return (this.manual ??= (async () => {
      await this.running;
      return this.closed ? failed : this.start(true);
    })().finally(() => {
      this.manual = undefined;
    }));
  }
  private feed() {
    return this.deps.mac !== undefined
      ? this.deps.mac
      : macUpdateFeed({ packaged: process.env.COMBORUNNER_PACKAGED === '1', env: process.env });
  }
  private start(manual: boolean) {
    const started = (this.deps.now ?? Date.now)();
    const abort = (this.abort = new AbortController());
    const running = this.check(abort, manual)
      .then((result) => {
        this.settle(result, started);
        return result;
      })
      .finally(() => {
        this.running = undefined;
        this.abort = undefined;
      });
    this.running = running;
    return running;
  }
  /**
   * Only an answer from the server counts as a check: it is recorded so the next one waits the full interval. A failed
   * check (offline, a feed being uploaded) is retried sooner instead of waiting that long.
   */
  private settle(result: AppUpdateCheckResult, started: number) {
    if (this.closed) return;
    if (result.status === 'error') {
      const interval = this.checksHourly() ? MAC_APP_UPDATE_INTERVAL : APP_UPDATE_INTERVAL;
      this.retryAt = started + Math.min(interval, APP_UPDATE_RETRY * 2 ** this.failures++);
      return;
    }
    this.checked = true;
    this.failures = 0;
    this.retryAt = 0;
    this.host.db
      .prepare(
        'INSERT INTO app_update_check(id,lastCheck) VALUES(1,?) ON CONFLICT(id) DO UPDATE SET lastCheck=excluded.lastCheck',
      )
      .run(started);
  }
  private publish(update: AppUpdate | undefined, manual: boolean) {
    if (!update && !this.update) return;
    this.update = update;
    this.foundManually = !!update && manual;
    this.host.changed();
  }
  private async check(abort: AbortController, manual: boolean): Promise<AppUpdateCheckResult> {
    const { signal } = abort;
    const timer = setTimeout(() => abort.abort(), 10_000);
    const current = this.deps.version ?? APP_VERSION;
    // A result arriving after automatic checks were turned off is dropped; one the user asked for is kept.
    const wanted = () => !signal.aborted && (manual || this.host.enabled());
    const mac = this.feed();
    try {
      if (mac) {
        try {
          // Signature, fields, version and address are all checked; any failure shows nothing.
          const manifest = await fetchMacManifest(mac, {
            currentVersion: current,
            fetch: this.deps.fetch,
            signal,
            publicKey: this.deps.publicKey,
          });
          if (!wanted()) return failed;
          this.publish({ version: manifest.version, url: manifest.url, mac: true }, manual);
          return { status: 'available', version: manifest.version };
        } catch (error) {
          if (!(error instanceof MacUpdateFailure) || error.reason !== 'not-newer' || !wanted()) return failed;
          this.publish(undefined, manual);
          return { status: 'latest' };
        }
      }
      const response = await (this.deps.fetch ?? fetch)(
        `https://api.github.com/repos${new URL(GITHUB_REPO_URL).pathname}/releases/latest`,
        {
          headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'PugPort' },
          signal,
          redirect: 'error',
        },
      );
      if (!response.ok) return failed;
      const body: unknown = await response.json();
      if (!body || typeof body !== 'object' || !('tag_name' in body) || !('html_url' in body)) return failed;
      if (typeof body.tag_name !== 'string' || typeof body.html_url !== 'string') return failed;
      const version = body.tag_name.replace(/^v/, '');
      const next = semver(version);
      const installed = semver(current);
      if (!next || !installed) return failed;
      const differing = next.findIndex((part, index) => part !== installed[index]);
      if (differing < 0 || next[differing]! <= installed[differing]!) {
        if (!wanted()) return failed;
        this.publish(undefined, manual);
        return { status: 'latest' };
      }
      const url = new URL(body.html_url);
      if (!url.href.startsWith(releases) || url.username || url.password || url.search || url.hash) return failed;
      if (!wanted()) return failed;
      this.publish({ version, url: url.href }, manual);
      return { status: 'available', version };
    } catch {
      // Private repositories and offline machines wait for the next check too.
      return failed;
    } finally {
      clearTimeout(timer);
    }
  }
  close(): Promise<void> | undefined {
    this.closed = true;
    this.abort?.abort();
    return this.running?.then(() => undefined);
  }
}

/** Mounted after ownerApiGuard, so only the desktop window (the owner) can start a check. */
export function appUpdateRoutes(app: Express, check: Pick<AppUpdateCheck, 'checkNow'>) {
  app.post('/api/app-update/check', async (_req, res) => {
    res.json(await check.checkNow());
  });
}
