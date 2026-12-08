import { createHash, createPublicKey, verify } from 'node:crypto';
import * as childProcess from './test-process.ts';
import { currentHost, type Host } from './host.ts';
import {
  isNewerVersion,
  MAC_UPDATE_APP_NAME,
  MAC_UPDATE_PUBLIC_KEY,
  MAC_UPDATE_REQUIREMENT,
  MAC_UPDATE_ROOT,
  type MacUpdateError,
  type MacUpdateManifest,
} from '../../shared/app-update.ts';

/** Larger archives are refused whatever the manifest says. */
export const MAC_UPDATE_MAX_BYTES = 1024 * 1024 * 1024;
/** The archive plus the app unpacked from it (about 2.6 times the archive) must fit before a download starts. */
export const MAC_UPDATE_SPACE_FACTOR = 4;
/** Room beyond the new app's file sizes that the swap needs on the Applications volume (blocks, metadata). */
export const MAC_INSTALL_SPACE_MARGIN = 100 * 1024 * 1024;
const MANIFEST_MAX_BYTES = 64 * 1024;
const SIGNATURE_MAX_BYTES = 1024;

export class MacUpdateFailure extends Error {
  constructor(
    readonly reason: MacUpdateError,
    detail: string = reason,
  ) {
    super(`Mac update refused: ${detail}`);
  }
}

export type MacUpdateFeed = { root: string; arch: 'arm64' | 'x64' };

/**
 * Where this Mac reads updates, or undefined on other systems. `PUGPORT_UPDATE_ROOT` may point a source checkout at a
 * loopback test server; the packaged app always reads the release feed.
 */
export function macUpdateFeed(
  options: { packaged: boolean; env?: NodeJS.ProcessEnv; arch?: string },
  host: Host = currentHost(),
): MacUpdateFeed | undefined {
  if (host.platform !== 'darwin') return;
  const arch = options.arch ?? process.arch;
  if (arch !== 'arm64' && arch !== 'x64') return;
  const override = options.env?.PUGPORT_UPDATE_ROOT;
  const local = !options.packaged && !!override && /^http:\/\/127\.0\.0\.1:\d{1,5}$/.test(override);
  return { root: local ? override! : MAC_UPDATE_ROOT, arch };
}

async function readLimited(response: Response, max: number, reason: MacUpdateError): Promise<Buffer> {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > max) throw new MacUpdateFailure(reason, 'too large');
  if (!response.body) throw new MacUpdateFailure(reason, 'empty');
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of response.body) {
    total += chunk.byteLength;
    if (total > max) throw new MacUpdateFailure(reason, 'too large');
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks);
}

/** Checks the signature over the exact bytes first, then every field. Anything unexpected is refused. */
export function verifyMacManifest(
  body: Uint8Array,
  signature: string,
  options: { feed: MacUpdateFeed; currentVersion: string; publicKey?: string },
): MacUpdateManifest {
  const encoded = signature.trim();
  if (!/^[A-Za-z0-9+/]{86}==$/.test(encoded)) throw new MacUpdateFailure('manifest', 'signature format');
  let signed = false;
  try {
    signed = verify(
      null,
      body,
      createPublicKey(options.publicKey ?? MAC_UPDATE_PUBLIC_KEY),
      Buffer.from(encoded, 'base64'),
    );
  } catch {
    signed = false;
  }
  if (!signed) throw new MacUpdateFailure('manifest', 'signature');
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(body).toString('utf8'));
  } catch {
    throw new MacUpdateFailure('manifest', 'JSON');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new MacUpdateFailure('manifest', 'shape');
  const { version, url, sha256, size, releasedAt } = value as Record<string, unknown>;
  if (
    typeof version !== 'string' ||
    typeof url !== 'string' ||
    typeof sha256 !== 'string' ||
    typeof releasedAt !== 'string' ||
    typeof size !== 'number'
  )
    throw new MacUpdateFailure('manifest', 'fields');
  if (!/^[0-9a-f]{64}$/.test(sha256)) throw new MacUpdateFailure('manifest', 'sha256');
  if (!Number.isSafeInteger(size) || size <= 0 || size > MAC_UPDATE_MAX_BYTES)
    throw new MacUpdateFailure('manifest', 'size');
  if (!Number.isFinite(Date.parse(releasedAt))) throw new MacUpdateFailure('manifest', 'releasedAt');
  const prefix = `${options.feed.root}/mac/${options.feed.arch}/`;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new MacUpdateFailure('manifest', 'url');
  }
  // An exact round trip rules out dot segments, escapes and credentials that would move the file elsewhere.
  if (
    parsed.href !== url ||
    !url.startsWith(prefix) ||
    !/^[A-Za-z0-9._-]+\.zip$/.test(url.slice(prefix.length)) ||
    parsed.username ||
    parsed.password ||
    parsed.search ||
    parsed.hash
  )
    throw new MacUpdateFailure('manifest', 'url');
  if (!isNewerVersion(version, options.currentVersion)) throw new MacUpdateFailure('not-newer');
  return { version, url, sha256, size, releasedAt };
}

type ManifestOptions = { currentVersion: string; fetch?: typeof fetch; signal?: AbortSignal; publicKey?: string };

/** Reads and verifies `latest.json` and its signature for this Mac's architecture. */
export async function fetchMacManifest(feed: MacUpdateFeed, options: ManifestOptions): Promise<MacUpdateManifest> {
  return (await fetchSignedMacManifest(feed, options)).manifest;
}

/** The verified manifest with the exact bytes and signature it was verified from, so they can be checked again. */
export async function fetchSignedMacManifest(
  feed: MacUpdateFeed,
  options: ManifestOptions,
): Promise<{ manifest: MacUpdateManifest; body: Buffer; signature: string }> {
  const base = `${feed.root}/mac/${feed.arch}/`;
  const get = async (name: string, max: number, optional = false): Promise<Buffer | undefined> => {
    let response: Response;
    try {
      response = await (options.fetch ?? fetch)(base + name, {
        headers: { 'User-Agent': 'PugPort' },
        cache: 'no-store',
        redirect: 'error',
        signal: options.signal,
      });
    } catch {
      throw new MacUpdateFailure('network');
    }
    if (response.status === 404 && optional) return;
    if (!response.ok)
      throw new MacUpdateFailure(response.status >= 500 ? 'network' : 'manifest', `HTTP ${response.status}`);
    try {
      return await readLimited(response, max, 'manifest');
    } catch (error) {
      throw error instanceof MacUpdateFailure ? error : new MacUpdateFailure('network');
    }
  };
  // The signature is read only once a manifest exists, so an empty feed costs one request. The copy named after the
  // manifest's hash goes up before the manifest does, so the two always match, even while a release is uploading;
  // `latest.json.sig` serves a manifest published before those copies existed.
  const body = (await get('latest.json', MANIFEST_MAX_BYTES))!;
  const hash = createHash('sha256').update(body).digest('hex');
  const signature = (
    (await get(`signatures/${hash}.sig`, SIGNATURE_MAX_BYTES, true)) ??
    (await get('latest.json.sig', SIGNATURE_MAX_BYTES))!
  ).toString('utf8');
  const manifest = verifyMacManifest(body, signature, {
    feed,
    currentVersion: options.currentVersion,
    publicKey: options.publicKey,
  });
  return { manifest, body, signature };
}

/** A write refused for lack of room says so; any other disk error is an unfinished download. */
function diskFailure(error: unknown) {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return new MacUpdateFailure(code === 'ENOSPC' || code === 'EDQUOT' ? 'space' : 'download', code ?? 'write');
}

/**
 * macOS's "available for important usage" figure for the volume holding `argv[0]`: the free space plus what the
 * system frees on demand (purgeable caches, local snapshots), as Finder shows it. Prints nothing when it cannot tell.
 */
const IMPORTANT_USAGE_SCRIPT = `function run(argv) {
  ObjC.import('Foundation');
  const value = Ref();
  const url = $.NSURL.fileURLWithPath(argv[0]);
  return url.getResourceValueForKeyError(value, $.NSURLVolumeAvailableCapacityForImportantUsageKey, null)
    ? String(value[0].js)
    : '';
}`;

/**
 * Bytes this user can write on the volume holding `path`, or undefined when the system cannot tell. The plain free
 * count leaves out purgeable space, which macOS releases for a write like an update, so the larger figure counts.
 */
export async function freeBytes(path: string, host: Host = currentHost()): Promise<number | undefined> {
  let free: number | undefined;
  try {
    const stats = host.fs.statfsSync(path);
    free = Number(stats.bavail) * Number(stats.bsize);
  } catch {
    /* Not a path the system can measure. */
  }
  try {
    const { stdout } = await host.run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', IMPORTANT_USAGE_SCRIPT, path], {
      timeout: 10_000,
    });
    const important = stdout.trim() ? Number(stdout.trim()) : NaN;
    if (Number.isSafeInteger(important) && important >= 0) return Math.max(important, free ?? 0);
  } catch {
    /* Without the figure, the plain free count decides. */
  }
  return free;
}

/** SHA-256 of a file, read as a stream. */
export async function fileSha256(path: string, host: Host = currentHost()): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of host.fs.createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

/**
 * The sizes of every file in a bundle (links count as themselves), for the room the swap needs. Asynchronous: a
 * packaged app has thousands of files, and this runs in the desktop's main process.
 */
export async function bundleBytes(path: string, host: Host = currentHost()): Promise<number> {
  let total = 0;
  for (const entry of await host.fs.promises.readdir(path, { withFileTypes: true })) {
    const child = host.path.join(path, entry.name);
    total += entry.isDirectory() ? await bundleBytes(child, host) : (await host.fs.promises.lstat(child)).size;
  }
  return total;
}

/** Streams the archive to `file` (which must not exist), refusing more bytes than declared or a different hash. */
export async function downloadMacUpdate(
  manifest: MacUpdateManifest,
  file: string,
  options: {
    fetch?: typeof fetch;
    signal?: AbortSignal;
    onProgress?: (received: number, total: number) => void;
    host?: Host;
  } = {},
): Promise<void> {
  const host = options.host ?? currentHost();
  if (manifest.size > MAC_UPDATE_MAX_BYTES) throw new MacUpdateFailure('download', 'too large');
  let response: Response;
  try {
    response = await (options.fetch ?? fetch)(manifest.url, {
      headers: { 'User-Agent': 'PugPort' },
      redirect: 'error',
      signal: options.signal,
    });
  } catch {
    throw new MacUpdateFailure('network');
  }
  if (!response.ok || !response.body) throw new MacUpdateFailure('download', `HTTP ${response.status}`);
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > manifest.size) throw new MacUpdateFailure('download', 'too large');
  const hash = createHash('sha256');
  const output = await host.fs.promises.open(file, 'wx', 0o600).catch((error: unknown) => {
    throw diskFailure(error);
  });
  let received = 0;
  try {
    for await (const chunk of response.body) {
      received += chunk.byteLength;
      if (received > manifest.size) throw new MacUpdateFailure('download', 'larger than declared');
      hash.update(chunk);
      try {
        await output.write(chunk);
      } catch (error) {
        throw diskFailure(error);
      }
      options.onProgress?.(received, manifest.size);
    }
  } catch (error) {
    throw error instanceof MacUpdateFailure ? error : new MacUpdateFailure('network');
  } finally {
    await output.close();
  }
  if (received !== manifest.size) throw new MacUpdateFailure('download', 'incomplete');
  if (hash.digest('hex') !== manifest.sha256) throw new MacUpdateFailure('checksum');
}

/**
 * Unpacks with `ditto -x -k` into an empty `directory`, then requires exactly `PugPort.app`, the manifest's version
 * in its Info.plist, and a passing `codesign --verify --deep --strict` against PugPort's Developer ID requirement.
 * Returns the app's path.
 */
export async function unpackMacUpdate(
  zip: string,
  directory: string,
  version: string,
  host: Host = currentHost(),
  requirement: string | false = MAC_UPDATE_REQUIREMENT,
): Promise<string> {
  const timeout = 5 * 60_000;
  try {
    await host.run('/usr/bin/ditto', ['-x', '-k', zip, directory], { timeout });
  } catch {
    throw new MacUpdateFailure('package', 'unpack');
  }
  const entries = host.fs.readdirSync(directory);
  if (entries.length !== 1 || entries[0] !== MAC_UPDATE_APP_NAME) throw new MacUpdateFailure('package', 'name');
  const app = host.path.join(directory, MAC_UPDATE_APP_NAME);
  await verifyMacBundle(app, version, host, requirement);
  return app;
}

/**
 * The bundle checks: a real bundle, the expected version in its Info.plist, and a passing
 * `codesign --verify --deep --strict` that also tests `requirement` (PugPort's identifier, Developer ID and team), so a
 * validly signed app from anyone else is refused. Only tests of unsigned fixtures pass `false`.
 */
export async function verifyMacBundle(
  app: string,
  version: string,
  host: Host = currentHost(),
  requirement: string | false = MAC_UPDATE_REQUIREMENT,
): Promise<void> {
  const timeout = 5 * 60_000;
  if (!host.fs.lstatSync(app, { throwIfNoEntry: false })?.isDirectory())
    throw new MacUpdateFailure('package', 'not a bundle');
  let bundleVersion = '';
  try {
    bundleVersion = (
      await host.run('/usr/bin/plutil', [
        '-extract',
        'CFBundleShortVersionString',
        'raw',
        '-o',
        '-',
        host.path.join(app, 'Contents', 'Info.plist'),
      ])
    ).stdout.trim();
  } catch {
    throw new MacUpdateFailure('package', 'Info.plist');
  }
  if (bundleVersion !== version) throw new MacUpdateFailure('package', 'version');
  try {
    const test = requirement ? ['-R', `=${requirement}`] : [];
    await host.run('/usr/bin/codesign', ['--verify', '--deep', '--strict', ...test, app], { timeout });
  } catch {
    throw new MacUpdateFailure('package', 'codesign');
  }
}

/**
 * The running .app when one-click install may replace it: the packaged app (not `electron .`), with both the bundle
 * and the folder holding it writable by this user. Otherwise undefined, and the page offers the download link.
 */
export function macInstallTarget(
  options: { packaged: boolean; execPath: string },
  host: Host = currentHost(),
): string | undefined {
  if (host.platform !== 'darwin' || !options.packaged) return;
  const { dirname, basename } = host.path;
  const macos = dirname(options.execPath);
  const contents = dirname(macos);
  const bundle = dirname(contents);
  if (basename(macos) !== 'MacOS' || basename(contents) !== 'Contents' || !bundle.endsWith('.app')) return;
  try {
    host.fs.accessSync(dirname(bundle), host.fs.constants.W_OK);
    host.fs.accessSync(bundle, host.fs.constants.W_OK);
  } catch {
    return;
  }
  return bundle;
}

/**
 * Detached installer: waits for the app to exit, copies the new bundle beside the old one, swaps them by rename,
 * restores the old bundle on any failure, then opens whichever bundle is in place. All values arrive as arguments.
 * A failure writes the version to `failed`, so the next launch shows the error and the download link instead of
 * offering the same install again. The installer starts only once the app's quit can no longer be cancelled, so a
 * slow quit still ends in the install; the 10-minute limit only stops a shell waiting forever on a hung app.
 */
export const MAC_INSTALL_SCRIPT = `pid=$1 target=$2 staged=$3 work=$4 log=$5 opener=$6 failed=$7 version=$8 limit=$9
shift 9
exec >>"$log" 2>&1
echo "$(date '+%Y-%m-%dT%H:%M:%S') update: waiting for $pid"
give_up() {
  echo "update: $1"
  printf '%s\\n' "$version" >"$failed"
}
n=0
while kill -0 "$pid" 2>/dev/null; do
  n=$((n + 1))
  if [ "$n" -ge $((limit * 5)) ]; then
    give_up "the app did not exit; nothing changed"
    "$opener" "$@" "$target"
    exit 1
  fi
  sleep 0.2
done
dir=$(dirname "$target")
incoming="$dir/.pugport-update-$$.app"
backup="$dir/.pugport-backup-$$.app"
if ! /usr/bin/ditto "$staged" "$incoming"; then
  give_up "copy failed; keeping the current app"
  /bin/rm -rf "$incoming"
  "$opener" "$@" "$target"
  exit 1
fi
if ! /bin/mv "$target" "$backup"; then
  give_up "could not move the current app aside; keeping it"
  /bin/rm -rf "$incoming"
  "$opener" "$@" "$target"
  exit 1
fi
if ! /bin/mv "$incoming" "$target"; then
  give_up "could not move the new app in; restoring the current app"
  /bin/mv "$backup" "$target"
  /bin/rm -rf "$incoming"
  "$opener" "$@" "$target"
  exit 1
fi
/bin/rm -rf "$backup" "$work" "$failed"
echo "update: installed"
"$opener" "$@" "$target"
`;

/** Variables that choose PugPort's data; `open` would otherwise relaunch with the login session's environment. */
const FORWARDED_ENV = ['COMBORUNNER_DATA_DIR', 'AGENT_STUDIO_DATA_DIR', 'COMBORUNNER_DESKTOP_USER_DATA_DIR'];

export type MacInstallJob = {
  pid: number;
  target: string;
  staged: string;
  work: string;
  log: string;
  /** Written with `version` when the install fails; removed when it succeeds. */
  failed: string;
  version: string;
  /** Seconds to wait for the app to exit; 10 minutes unless a test says otherwise. */
  wait?: number;
  env?: NodeJS.ProcessEnv;
  opener?: string;
};

export function macInstallArgs(job: MacInstallJob): string[] {
  const env = job.env ?? {};
  const forwarded = FORWARDED_ENV.flatMap((name) => (env[name] ? ['--env', `${name}=${env[name]}`] : []));
  return [
    '-c',
    MAC_INSTALL_SCRIPT,
    'pugport-update',
    String(job.pid),
    job.target,
    job.staged,
    job.work,
    job.log,
    job.opener ?? '/usr/bin/open',
    job.failed,
    job.version,
    String(job.wait ?? 600),
    ...forwarded,
  ];
}

/** Starts the installer outside this process tree so it outlives the app. */
export function startMacInstall(job: MacInstallJob, spawn: typeof childProcess.spawn = childProcess.spawn): void {
  const child = spawn('/bin/sh', macInstallArgs(job), { detached: true, stdio: 'ignore' });
  child.unref();
}
