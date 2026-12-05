import type { Dirent } from 'node:fs';
import type { VerificationSandbox } from '../../shared/run-evidence.ts';
import { currentHost, type Host } from './host.ts';

export const sandboxExec = '/usr/bin/sandbox-exec';

/** A host-validated managed child checkout: disposable, so verification may write inside it. */
export type ManagedCheckout = { directory: string; repositoryCommonDirectory: string };
export type VerificationLaunch = { file: string; args: string[]; env?: Record<string, string> };
export type PreparedVerification = VerificationLaunch & {
  tempDir?: string;
  dispose(): void;
  /** A live-checkout path the sandbox refused to write, read from the command's output. */
  refusedWrite(output: string): string | undefined;
};
type Scope = { cwd: string; projectPath: string; network: boolean; native: boolean; managedCheckout?: ManagedCheckout };

/** The sandbox host verification commands run in on this machine; undefined where they run unsandboxed. */
export function verificationSandbox(
  scope: Pick<Scope, 'cwd' | 'network' | 'managedCheckout'>,
  host: Host = currentHost(),
): VerificationSandbox | undefined {
  if (host.platform !== 'darwin') return undefined;
  return {
    kind: 'macos-seatbelt',
    network: scope.network ? 'all' : 'loopback',
    checkout: writableCheckout(scope, host) ? 'writable' : 'read-only',
  };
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

function seatbeltProfile(reads: number, writes: number, network: boolean) {
  const subpaths = (paths: string[]) => paths.map((path) => `(subpath "${path}")`).join(' ');
  const params = (name: string, count: number) =>
    Array.from({ length: count }, (_, index) => `(subpath (param "${name}${index}"))`).join(' ');
  return [
    '(version 1)',
    '(deny default)',
    '(allow process-exec process-fork)',
    '(allow signal process-info* (target same-sandbox))',
    '(allow sysctl-read)',
    '(allow mach-lookup (global-name "com.apple.system.opendirectoryd.libinfo"))',
    '(allow file-read-metadata)',
    `(allow file-read* (literal "/") ${subpaths(systemReads)} ${params('READ', reads)})`,
    '(allow file-read* file-write* (subpath (param "TEMP")))',
    ...(writes ? [`(allow file-read* file-write* ${params('WRITE', writes)})`] : []),
    '(allow file-write-data file-ioctl (literal "/dev/null") (literal "/dev/zero") (literal "/dev/tty") (literal "/dev/dtracehelper") (literal "/dev/stdout") (literal "/dev/stderr") (subpath "/dev/fd"))',
    '(allow network-bind network-inbound (local ip "localhost:*"))',
    '(allow network-outbound (remote ip "localhost:*"))',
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

const inside = (parent: string, child: string, host: Host) => {
  const local = host.path.relative(parent, child);
  return !local.startsWith('..') && !host.path.isAbsolute(local);
};

/** A linked worktree's own Git folder, read from its `.git` file. */
function worktreeGitDir(checkout: string, host: Host): string | undefined {
  try {
    const gitdir = /^gitdir: (.+)$/m.exec(host.fs.readFileSync(host.path.join(checkout, '.git'), 'utf8'))?.[1]?.trim();
    return gitdir ? realPath(host.path.resolve(checkout, gitdir), host) : undefined;
  } catch {
    return undefined;
  }
}

/** The verification folder when it is the managed child checkout itself; any other folder stays read-only. */
function writableCheckout(scope: Pick<Scope, 'cwd' | 'managedCheckout'>, host: Host): string | undefined {
  if (!scope.managedCheckout) return undefined;
  const cwd = realPath(scope.cwd, host);
  return cwd && cwd === realPath(scope.managedCheckout.directory, host) ? cwd : undefined;
}

/**
 * The managed checkout's own Git folder (index, HEAD), only when it is registered under the source repository's
 * worktrees and points back at this checkout, like managed-worktrees.ts checks: the checkout's `.git` file is
 * writable by the executor, so it alone cannot choose a writable folder. The shared objects and refs stay read-only.
 */
function managedGitDir(checkout: string, common: string, host: Host): string | undefined {
  const gitdir = worktreeGitDir(checkout, host);
  const worktrees = realPath(host.path.join(common, 'worktrees'), host);
  if (!gitdir || !worktrees || gitdir === worktrees || !inside(worktrees, gitdir, host)) return undefined;
  try {
    const back = host.fs.readFileSync(host.path.join(gitdir, 'gitdir'), 'utf8').trim();
    return host.path.basename(back) === '.git' && realPath(host.path.dirname(back), host) === checkout
      ? gitdir
      : undefined;
  } catch {
    return undefined;
  }
}

/** Where the project's links lead: a linked worktree's Git data and dependencies installed outside it. */
function linkedReads(root: string, host: Host): string[] {
  const { fs, path } = host;
  const found: (string | undefined)[] = [];
  const git = worktreeGitDir(root, host);
  if (git) {
    found.push(git);
    try {
      found.push(realPath(path.resolve(git, fs.readFileSync(path.join(git, 'commondir'), 'utf8').trim()), host));
    } catch {
      // Not a linked worktree after all.
    }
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
  return found.filter((file): file is string => !!file && !inside(root, file, host));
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
  const checkout = writableCheckout(scope, host);
  const gitdir = checkout && managedGitDir(checkout, scope.managedCheckout!.repositoryCommonDirectory, host);
  const writes = [checkout, gitdir].filter((file): file is string => !!file);
  return [
    '-p',
    seatbeltProfile(reads.length, writes.length, scope.network),
    '-D',
    `TEMP=${realPath(scope.tempDir, host) ?? scope.tempDir}`,
    ...reads.flatMap((file, index) => ['-D', `READ${index}=${file}`]),
    ...writes.flatMap((file, index) => ['-D', `WRITE${index}=${file}`]),
  ];
}

/** Per-tool caches and logs that default to the home folder, moved into the private temporary folder. */
function cacheEnvironment(tempDir: string, host: Host): Record<string, string> {
  const at = (...parts: string[]) => host.path.join(tempDir, ...parts);
  return {
    npm_config_cache: at('.npm'),
    npm_config_logs_dir: at('.npm', '_logs'),
    XDG_CACHE_HOME: at('.cache'),
    COREPACK_HOME: at('.cache', 'node', 'corepack'),
    YARN_CACHE_FOLDER: at('.cache', 'yarn'),
    PIP_CACHE_DIR: at('.cache', 'pip'),
  };
}

/** `source` with `overrides` set, replacing any spelling of the same names (npm reads NPM_CONFIG_* too). */
export function withVerificationEnvironment(source: NodeJS.ProcessEnv, overrides: Record<string, string> = {}) {
  const names = new Set(Object.keys(overrides).map((name) => name.toLowerCase()));
  const env = Object.fromEntries(Object.entries(source).filter(([name]) => !names.has(name.toLowerCase())));
  return { ...env, ...overrides };
}

export const refusedWriteNote = (path: string) =>
  `macOS 沙箱拒绝写入实时检出中的 ${path}：这不是测试失败。验收命令在实时检出里只能读取；请在托管子工作区中运行这项任务，或让命令把输出写到 $TMPDIR。`;

/**
 * Seatbelt reports nothing back to PugPort, so a refused write is read from the command's own error text: a line
 * with "Operation not permitted" or EPERM, and a path on it (quoted, or the `tool: path: Operation not permitted`
 * form, or npm's `path` line) that lies inside the read-only checkout. Reads there are allowed, so such an error
 * is the sandbox refusing a write.
 */
export function refusedCheckoutWrite(output: string, checkout: string, host: Host = currentHost()) {
  const root = realPath(checkout, host) ?? checkout;
  const located = (candidate: string) => {
    const text = candidate.trim().replace(/[.,;]+$/, '');
    if (!text || /[\0\n]/.test(text)) return undefined;
    let file = host.path.resolve(root, text);
    // Tools print /var or /tmp; the sandbox and realpath use /private/var.
    const missing: string[] = [];
    for (let ancestor = file; ; ancestor = host.path.dirname(ancestor)) {
      const real = realPath(ancestor, host);
      if (real) {
        file = host.path.join(real, ...missing);
        break;
      }
      if (ancestor === host.path.dirname(ancestor)) break;
      missing.unshift(host.path.basename(ancestor));
    }
    return inside(root, file, host) ? file : undefined;
  };
  const denied = /operation not permitted|\bEPERM\b/i;
  const candidates: string[] = [];
  for (const line of output.split(/\r?\n/)) {
    if (!denied.test(line)) continue;
    for (const match of line.matchAll(/'([^'\n]+)'|"([^"\n]+)"|‘([^’\n]+)’|`([^`\n]+)`/g))
      candidates.push(match[1] ?? match[2] ?? match[3] ?? match[4]!);
    const parts = line.split(': ');
    const at = parts.findIndex((part) => /^operation not permitted/i.test(part));
    if (at > 0) candidates.push(parts[at - 1]!);
  }
  if (/\bEPERM\b/.test(output))
    for (const match of output.matchAll(/^npm (?:error|ERR!) path (.+)$/gm)) candidates.push(match[1]!);
  for (const candidate of candidates) {
    const file = located(candidate);
    if (file) return file;
  }
  return undefined;
}

/**
 * How to start a host verification command. macOS wraps it in a deny-by-default Seatbelt profile where `tempDir`
 * is writable, and the checkout only when it is a disposable managed child: elsewhere verification runs in the
 * live checkout (the receipt snapshot is a fingerprint, not a copy), which stays read-only.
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
    env: cacheEnvironment(scope.tempDir, host),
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
  if (host.platform !== 'darwin')
    return { ...verificationLaunch(command, scope, host), dispose: () => {}, refusedWrite: () => undefined };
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
    const readOnly = !writableCheckout(scope, host);
    return {
      ...launch,
      tempDir,
      dispose,
      refusedWrite: (output) => (readOnly ? refusedCheckoutWrite(output, scope.cwd, host) : undefined),
    };
  } catch (error) {
    dispose();
    const { stderr, message } = error as Error & { stderr?: string };
    throw refusal(command, (stderr?.trim() || message).split('\n')[0]!.slice(0, 300));
  }
}
