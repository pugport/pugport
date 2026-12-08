import { currentHost, type Host } from './host.ts';
import { isDirectExecutable } from './executables.ts';

/**
 * Read-only cloud CLIs the remote server list uses. Discovery runs on a page refresh, so it only looks in fixed
 * folders and PATH: it never starts a login shell or npm to find them.
 */

const pathDirs = (host: Host) =>
  (host.env.PATH ?? host.env.Path ?? '').split(host.path.delimiter).map((dir) => dir.replace(/^"|"$/g, ''));

/**
 * This computer's gcloud: the one set in Settings when given (and nothing else then), otherwise the first on PATH
 * or in the usual install folders. Windows installs only a .cmd wrapper, which PugPort never starts through a
 * command interpreter, so there it is found only when Settings points at a program that runs directly.
 */
export function findGcloud(configured: string | undefined, host: Host = currentHost()): string | undefined {
  if (configured) return isDirectExecutable(configured, host) ? configured : undefined;
  if (host.platform === 'win32') return undefined;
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
  ];
  for (const dir of dirs.filter((dir) => dir && path.isAbsolute(dir))) {
    const file = path.join(dir, 'gcloud');
    if (isDirectExecutable(file, host)) return file;
  }
  return undefined;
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
