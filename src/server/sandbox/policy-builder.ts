import { win32 as path } from 'node:path';
import type { ContainerRequest } from '@microsoft/mxc-sdk/v1';
import { environmentValue, providerProfiles, type LearningProvider } from './provider-profiles.ts';
import { executionEnvironment } from './run-temp.ts';

export type SandboxRequest = Omit<ContainerRequest, 'command'> & {
  provider: LearningProvider;
  runTemp: string;
  reportDirectory: string;
  fallback: { allowDaclMutation: false };
};
export type SandboxPolicyInput = {
  provider: LearningProvider;
  taskKind: 'write' | 'read-only' | 'tool-less';
  projectPath: string;
  runTemp: string;
  /** Host-only folder for the denial report, strictly inside reportRoot. */
  reportDirectory: string;
  /** Fixed parent of every run's report folder (createRunTemp's reportRoot). It must not overlap runTemp and is
   * denied as a whole, so a concurrent learning run cannot reach this run's report folder either. */
  reportRoot: string;
  accountHome?: string;
  bridgeToken?: string;
  /** Host-decided Git folders a linked worktree needs to commit; only used for write tasks. */
  gitWritePaths?: string[];
};
export type SandboxHost = {
  home: string;
  dataDir: string;
  secrets: string;
  environment: NodeJS.ProcessEnv;
  /** Host locations before an isolated account redirects APPDATA/config variables. */
  hostEnvironment?: NodeJS.ProcessEnv;
  readExecutePaths: string[];
  /** Immediate data children, recursively split only along an allowed account/session path. */
  protectedDataPaths: string[];
  /** Metadata-only canonicalisation supplied by the host; the builder performs no IO. */
  realpath: (value: string) => string;
};
export function containsPath(parent: string, child: string) {
  const relative = path.relative(parent, child).toLowerCase();
  return relative === '' || (!relative.startsWith('..\\') && relative !== '..' && !path.isAbsolute(relative));
}
export function buildSandboxRequest(input: SandboxPolicyInput, host: SandboxHost): SandboxRequest {
  const canonical = (p: string) => path.normalize(host.realpath(p));
  const unique = (paths: string[]) => [
    ...new Map(paths.filter(Boolean).map((p) => [canonical(p).toLowerCase(), canonical(p)])).values(),
  ];
  const runTemp = canonical(input.runTemp);
  const reportDirectory = canonical(input.reportDirectory);
  const reportRoot = canonical(input.reportRoot);
  // The report folders must stay out of every sandbox's reach: a shared or nested folder would let the agent plant
  // report files the host trusts after the run.
  for (const folder of [reportDirectory, reportRoot])
    if (containsPath(folder, runTemp) || containsPath(runTemp, folder))
      throw new Error('sandbox-report-directory-overlaps-run-temp');
  if (!containsPath(reportRoot, reportDirectory) || reportRoot.toLowerCase() === reportDirectory.toLowerCase())
    throw new Error('sandbox-report-directory-outside-report-root');
  const env = host.environment;
  const appData = environmentValue(env, 'APPDATA') || path.join(host.home, 'AppData', 'Roaming');
  const local = environmentValue(env, 'LOCALAPPDATA') || path.join(host.home, 'AppData', 'Local');
  const hostEnv = host.hostEnvironment ?? env;
  const roamingPaths = unique([
    appData,
    environmentValue(hostEnv, 'APPDATA') || path.join(host.home, 'AppData', 'Roaming'),
  ]);
  const localPaths = unique([
    local,
    environmentValue(hostEnv, 'LOCALAPPDATA') || path.join(host.home, 'AppData', 'Local'),
  ]);
  const profiles = providerProfiles(host.home, host.dataDir, env);
  const defaults = providerProfiles(host.home, host.dataDir, {});
  const own = unique([...profiles[input.provider], ...(input.accountHome ? [input.accountHome] : [])]);
  const denied = unique([
    ...['.ssh', '.gnupg', '.aws', '.azure', '.kube', '.codex', '.gemini'].map((p) => path.join(host.home, p)),
    ...['CODEX_HOME', 'GEMINI_CLI_HOME'].map((name) => environmentValue(hostEnv, name) ?? '').filter(Boolean),
    ...[...roamingPaths, ...localPaths].flatMap((p) =>
      ['Credentials', 'Vault', 'Protect'].map((v) => path.join(p, 'Microsoft', v)),
    ),
    ...localPaths.flatMap((p) =>
      [
        'Google\\Chrome\\User Data',
        'Microsoft\\Edge\\User Data',
        'BraveSoftware\\Brave-Browser\\User Data',
        'Chromium\\User Data',
      ].map((v) => path.join(p, v)),
    ),
    ...roamingPaths.flatMap((p) => ['Mozilla\\Firefox', 'Opera Software'].map((v) => path.join(p, v))),
    host.secrets,
    // Denied even when a granted folder (a project, an account home) contains them; also drops any grant inside them.
    // The whole root, because in learning mode only denied paths are enforced and another run's report lives there.
    reportRoot,
    reportDirectory,
    ...host.protectedDataPaths,
    ...Object.entries(defaults)
      .filter(([p]) => p !== input.provider)
      .flatMap(([, paths]) => paths),
    ...Object.entries(profiles)
      .filter(([p]) => p !== input.provider)
      .flatMap(([, paths]) => paths),
    ...Object.entries(providerProfiles(host.home, host.dataDir, hostEnv))
      .filter(([p]) => p !== input.provider)
      .flatMap(([, paths]) => paths),
  ]);
  const permitted = (p: string) => !denied.some((d) => containsPath(d, canonical(p)));
  const rw = unique([
    input.runTemp,
    ...own,
    ...(input.taskKind === 'write' ? [input.projectPath, ...(input.gitWritePaths ?? [])] : []),
  ]).filter(permitted);
  const ro = unique([...host.readExecutePaths, ...(input.taskKind === 'read-only' ? [input.projectPath] : [])])
    .filter(permitted)
    .filter((p) => !rw.includes(p));
  return {
    provider: input.provider,
    runTemp,
    reportDirectory,
    workingDirectory: input.taskKind === 'tool-less' ? runTemp : canonical(input.projectPath),
    environment: executionEnvironment(env, runTemp, input.bridgeToken),
    inheritDefaultEnvironment: false,
    filesystem: { readwritePaths: rw, readonlyPaths: ro, deniedPaths: denied },
    containment: {
      type: 'processcontainer',
      config: {
        capabilities: ['registryRead'],
        ui: { isolation: 'desktop', desktopSystemControl: false, systemSettings: 'none', ime: false },
        captureDenials: {
          mode: 'allow',
          outputPath: path.join(reportDirectory, 'denials.json'),
          retainEtl: false,
        },
      },
    },
    fallback: { allowDaclMutation: false },
    ui: { disable: false, clipboard: 'none', allowInputInjection: false },
    network: {
      egress: { default: 'allow' },
      ingress: { default: input.bridgeToken ? 'allow' : 'deny', hostLoopback: input.bridgeToken ? 'allow' : 'deny' },
    },
    timeoutMs: 0,
  };
}
