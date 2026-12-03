import type { Dirent } from 'node:fs';
import type { VerificationSandbox } from '../../shared/run-evidence.ts';
import { currentHost, type Host } from './host.ts';

export const sandboxExec = '/usr/bin/sandbox-exec';

export type VerificationLaunch = { file: string; args: string[] };
export type PreparedVerification = VerificationLaunch & { tempDir?: string; dispose(): void };
type Scope = { cwd: string; projectPath: string; network: boolean; native: boolean };

/** The sandbox host verification commands run in on this machine; undefined where they run unsandboxed. */
export function verificationSandbox(network: boolean, host: Host = currentHost()): VerificationSandbox | undefined {
  return host.platform === 'darwin' ? { kind: 'macos-seatbelt', network } : undefined;
}

// Each entry is documented in docs/PLATFORMS.md ("Sandboxed verification on macOS").
const systemReads = [
  '/bin',
  '/usr',
  '/System',
  '/opt/homebrew',
  '/Library/Developer/CommandLineTools',
  '/private/etc',
  '/private/var/select',
  '/private/var/db/timezone',
  '/private/var/db/xcode_select_link',
  '/dev',
];
const homeReads = [
  '.nvm',
  '.volta',
  '.fnm',
  '.local/share/fnm',
  '.asdf',
  '.local/share/mise',
  '.bun',
  '.npm-global',
  'Library/pnpm',
  '.cargo',
  '.rustup',
  '.pyenv',
  '.gitconfig',
  '.config/git',
];
const networkServices = [
  'com.apple.dnssd.service',
  'com.apple.SystemConfiguration.DNSConfiguration',
  'com.apple.SystemConfiguration.configd',
  'com.apple.trustd.agent',
  'com.apple.networkd',
];

function seatbeltProfile(reads: number, network: boolean) {
  const subpaths = (paths: string[]) => paths.map((path) => `(subpath "${path}")`).join(' ');
  const params = Array.from({ length: reads }, (_, index) => `(subpath (param "READ${index}"))`).join(' ');
  return [
    '(version 1)',
    '(deny default)',
    '(allow process-exec process-fork)',
    '(allow signal process-info* (target same-sandbox))',
    '(allow sysctl-read)',
    '(allow mach-lookup (global-name "com.apple.system.opendirectoryd.libinfo"))',
    '(allow file-read-metadata)',
    `(allow file-read* (literal "/") ${subpaths(systemReads)} ${params})`,
    '(allow file-read* file-write* (subpath (param "TEMP")))',
    '(allow file-write-data file-ioctl (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (literal "/dev/dtracehelper") (literal "/dev/stdout") (literal "/dev/stderr") (subpath "/dev/fd"))',
    ...(network
      ? [
          '(allow network* system-socket)',
          `(allow mach-lookup ${networkServices.map((name) => `(global-name "${name}")`).join(' ')})`,
          '(allow file-read* (literal "/private/var/run/resolv.conf"))',
        ]
      : []),
  ].join('\n');
}

function realPath(file: string, host: Host) {
  try {
    return host.fs.realpathSync(file);
  } catch {
    return undefined;
  }
}

/** Where the project's links lead: a linked worktree's Git data and dependencies installed outside it. */
function linkedReads(root: string, host: Host): string[] {
  const { fs, path } = host;
  const found: (string | undefined)[] = [];
  try {
    const gitdir = /^gitdir: (.+)$/m.exec(fs.readFileSync(path.join(root, '.git'), 'utf8'))?.[1]?.trim();
    const git = gitdir && realPath(path.resolve(root, gitdir), host);
    if (git) {
      found.push(git);
      found.push(realPath(path.resolve(git, fs.readFileSync(path.join(git, 'commondir'), 'utf8').trim()), host));
    }
  } catch {
    // An ordinary checkout keeps .git inside the project.
  }
  // A managed child links each package into the source checkout's node_modules; one rule covers that folder.
  const dependency = (target: string) => {
    let parent = path.dirname(target);
    if (path.basename(parent).startsWith('@')) parent = path.dirname(parent);
    return path.basename(parent) === 'node_modules' ? parent : target;
  };
  const scan = (directory: string, scopes: boolean) => {
    let entries: Dirent[];
    try {
      entries = fs.readdirSync(directory, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const file = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        const target = realPath(file, host);
        if (target) found.push(dependency(target));
      } else if (scopes && entry.isDirectory() && entry.name.startsWith('@')) scan(file, false);
    }
  };
  for (const name of ['node_modules', '.runtime']) {
    const file = path.join(root, name);
    try {
      if (fs.lstatSync(file).isSymbolicLink()) found.push(realPath(file, host));
      else if (name === 'node_modules') scan(file, true);
    } catch {
      // Not installed.
    }
  }
  return found.filter((file): file is string => {
    const local = file && path.relative(root, file);
    return !!local && (local.startsWith('..') || path.isAbsolute(local));
  });
}

function seatbeltArgs(scope: Omit<Scope, 'native'> & { tempDir: string }, host: Host) {
  const roots = [scope.cwd, scope.projectPath].map((file) => realPath(file, host) ?? host.path.resolve(file));
  const reads = [
    ...new Set(
      [
        ...roots,
        ...roots.flatMap((root) => linkedReads(root, host)),
        realPath('/private/var/db/xcode_select_link', host),
        ...homeReads.map((file) => realPath(host.path.join(host.home, file), host)),
      ].filter((file): file is string => !!file),
    ),
  ];
  return [
    '-p',
    seatbeltProfile(reads.length, scope.network),
    '-D',
    `TEMP=${realPath(scope.tempDir, host) ?? scope.tempDir}`,
    ...reads.flatMap((file, index) => ['-D', `READ${index}=${file}`]),
  ];
}

/**
 * How to start a host verification command. macOS wraps it in a deny-by-default Seatbelt profile where only
 * `tempDir` is writable: verification runs in the live checkout (the receipt snapshot is a fingerprint, not a copy).
 */
export function verificationLaunch(
  command: string,
  scope: Scope & { tempDir?: string },
  host: Host = currentHost(),
): VerificationLaunch {
  if (host.platform === 'win32' && scope.native)
    return { file: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-Command', command] };
  if (host.platform !== 'darwin') return { file: '/bin/sh', args: ['-c', command] };
  if (!scope.tempDir) throw new Error('A sandboxed verification needs a temporary folder.');
  return {
    file: sandboxExec,
    args: [...seatbeltArgs({ ...scope, tempDir: scope.tempDir }, host), '/bin/sh', '-c', command],
  };
}

const refusal = (command: string, reason: string) =>
  new Error(`macOS 沙箱无法启动（${reason}），没有运行验收命令：${command}。PugPort 不会在沙箱外运行它。`);

/**
 * The launch and its private temporary folder. macOS fails closed: if sandbox-exec is missing or the profile cannot
 * start a shell, this throws and nothing runs.
 */
export async function prepareVerificationLaunch(
  command: string,
  scope: Scope,
  host: Host = currentHost(),
): Promise<PreparedVerification> {
  if (host.platform !== 'darwin') return { ...verificationLaunch(command, scope, host), dispose: () => {} };
  const { fs, path } = host;
  try {
    fs.accessSync(sandboxExec, fs.constants.X_OK);
  } catch {
    throw refusal(command, `找不到 ${sandboxExec}`);
  }
  let tempDir: string;
  try {
    tempDir = fs.mkdtempSync(path.join(fs.realpathSync(host.tmpdir), 'pugport-verify-'));
  } catch (error) {
    throw refusal(command, `无法创建临时文件夹：${(error as Error).message}`);
  }
  const dispose = () => {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // The system clears its temporary folder later.
    }
  };
  try {
    const launch = verificationLaunch(command, { ...scope, tempDir }, host);
    await host.run(launch.file, [...launch.args.slice(0, -3), '/bin/sh', '-c', 'exit 0'], { timeout: 10_000 });
    return { ...launch, tempDir, dispose };
  } catch (error) {
    dispose();
    const { stderr, message } = error as Error & { stderr?: string };
    throw refusal(command, (stderr?.trim() || message).split('\n')[0]!.slice(0, 300));
  }
}
