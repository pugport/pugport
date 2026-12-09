import { currentHost, type Host } from './host.ts';
import { isDirectExecutable } from './executables.ts';

/**
 * Read-only cloud CLIs the remote server list uses. Discovery runs on a page refresh, so it only looks in fixed
 * folders and PATH: it never starts a login shell or npm to find them. No path here comes from a web request: the
 * usual places are searched, and anything else was picked in the desktop app's own file dialog.
 */

const pathDirs = (host: Host) =>
  (host.env.PATH ?? host.env.Path ?? '').split(host.path.delimiter).map((dir) => dir.replace(/^"|"$/g, ''));

/**
 * gcloud programs in the usual places, first is the one used automatically: PATH, the home folder's SDK, Homebrew,
 * and an SDK next to the chosen config folder (an SDK unpacked beside its own credentials). Windows installs only
 * a .cmd wrapper, which PugPort never starts through a command interpreter, so there none is found.
 */
export function gcloudPrograms(configDir: string | undefined, host: Host = currentHost()): string[] {
  if (host.platform === 'win32') return [];
  const { home, path } = host;
  const sdk = (root: string) => path.join(root, 'google-cloud-sdk', 'bin');
  const dirs = [
    ...pathDirs(host),
    path.join(home, '.local', 'bin'),
    path.join(home, 'bin'),
    sdk(home),
    ...(host.platform === 'darwin'
      ? [
          '/opt/homebrew/bin',
          '/usr/local/bin',
          '/opt/homebrew/share/google-cloud-sdk/bin',
          '/usr/local/share/google-cloud-sdk/bin',
          '/opt/homebrew/Caskroom/gcloud-cli/latest/google-cloud-sdk/bin',
          '/opt/homebrew/Caskroom/google-cloud-sdk/latest/google-cloud-sdk/bin',
        ]
      : ['/usr/bin', '/usr/local/bin', '/snap/bin', '/usr/lib/google-cloud-sdk/bin']),
    ...(configDir && path.isAbsolute(configDir) ? [sdk(path.dirname(configDir))] : []),
  ];
  const found: string[] = [];
  for (const dir of dirs.filter((dir) => dir && path.isAbsolute(dir))) {
    const file = path.join(dir, 'gcloud');
    if (!found.includes(file) && isDirectExecutable(file, host)) found.push(file);
  }
  return found;
}

/** This computer's gcloud: the one chosen in Settings when there is one (and nothing else then), else the first found. */
export function findGcloud(
  configured: string | undefined,
  configDir: string | undefined,
  host: Host = currentHost(),
): string | undefined {
  if (configured) return isDirectExecutable(configured, host) ? configured : undefined;
  return gcloudPrograms(configDir, host)[0];
}

const isDirectory = (path: string, host: Host) => {
  try {
    return host.fs.statSync(path).isDirectory();
  } catch {
    return false;
  }
};

/** gcloud's own default config folders that exist here. */
export function gcloudConfigs(host: Host = currentHost()): string[] {
  const folders =
    host.platform === 'win32'
      ? host.env.APPDATA
        ? [host.path.join(host.env.APPDATA, 'gcloud')]
        : []
      : [host.path.join(host.home, '.config', 'gcloud')];
  return folders.filter((folder) => isDirectory(folder, host));
}

/** The real path behind a location from the file dialog, when it is absolute, exists and is of the given kind. */
function picked(path: unknown, kind: 'file' | 'directory', host: Host): string | undefined {
  if (typeof path !== 'string' || path.length > 4096 || /[\0\r\n]/.test(path) || !host.path.isAbsolute(path))
    return undefined;
  try {
    const real = host.fs.realpathSync(path);
    const stat = host.fs.lstatSync(real);
    return (kind === 'file' ? stat.isFile() : stat.isDirectory()) ? real : undefined;
  } catch {
    return undefined;
  }
}

/** A program picked in the desktop app's file dialog: a regular file that runs directly (never a .cmd/.ps1). */
export function pickedGcloudProgram(path: unknown, host: Host = currentHost()): string | undefined {
  const real = picked(path, 'file', host);
  return real && isDirectExecutable(real, host) ? real : undefined;
}

/** A config folder picked in the desktop app's file dialog. */
export function pickedGcloudConfig(path: unknown, host: Host = currentHost()): string | undefined {
  return picked(path, 'directory', host);
}

/** Lima runs Linux VMs on a Mac; elsewhere there is no Lima section at all. */
export function findLimactl(host: Host = currentHost()): string | undefined {
  if (host.platform !== 'darwin') return undefined;
  const dirs = [...pathDirs(host), '/opt/homebrew/bin', '/usr/local/bin', host.path.join(host.home, '.local', 'bin')];
  for (const dir of dirs.filter((dir) => dir && host.path.isAbsolute(dir))) {
    const file = host.path.join(dir, 'limactl');
    if (isDirectExecutable(file, host)) return file;
  }
  return undefined;
}
