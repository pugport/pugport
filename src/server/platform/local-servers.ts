import { apiPreset } from '../../shared/api-providers.ts';
import type { RuntimeTarget } from '../../shared/types.ts';
import { currentHost, type Host } from './host.ts';
import { localModelCard } from './local-models.ts';

export type LocalServerName = 'omlx' | 'ollama' | 'lmstudio';

/** A program that asks a local model server to start and then returns. PugPort only runs what is installed. */
export type LocalServerLauncher = {
  /** What the user knows it by, the same in every language: Homebrew, the app, its own command. */
  label: string;
  command: string[];
  /** How a server PugPort started is stopped again; absent when only the user can stop it (an app it opened). */
  stop?: string[];
  /** Homebrew's status of the service, read before stopping it. */
  info?: string[];
};

export const localServerInstall: Record<LocalServerName, { label: string; command?: string; url: string }> = {
  omlx: {
    label: 'oMLX',
    command: 'brew tap jundot/omlx https://github.com/jundot/omlx && brew install jundot/omlx/omlx',
    url: 'https://github.com/jundot/omlx/releases',
  },
  ollama: { label: 'Ollama', url: 'https://ollama.com/download' },
  lmstudio: { label: 'LM Studio', url: 'https://lmstudio.ai/download' },
};

type Card = Pick<RuntimeTarget, 'apiProvider' | 'apiBaseUrl'>;

/** A custom address has none: PugPort cannot tell which program serves it. */
export function localServerName(card: Card, host: Host = currentHost()): LocalServerName | undefined {
  if (!localModelCard(card, host)) return undefined;
  const id = apiPreset(card.apiProvider)?.id;
  return id === 'omlx' || id === 'ollama' || id === 'lmstudio' ? id : undefined;
}

const executable = (file: string, host: Host) => {
  try {
    host.fs.accessSync(file, host.fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
};

function brewFormula(formula: string, host: Host): LocalServerLauncher | undefined {
  const prefixes = [...new Set([host.env.HOMEBREW_PREFIX, '/opt/homebrew', '/usr/local'])];
  for (const prefix of prefixes) {
    if (!prefix || !host.path.isAbsolute(prefix)) continue;
    const brew = host.path.join(prefix, 'bin', 'brew');
    if (!executable(brew, host) || !host.fs.existsSync(host.path.join(prefix, 'opt', formula))) continue;
    // `run` starts the service now without registering it to start at login, which `start` would do.
    return {
      label: 'Homebrew',
      command: [brew, 'services', 'run', formula],
      stop: [brew, 'services', 'stop', formula],
      info: [brew, 'services', 'info', formula, '--json'],
    };
  }
}

const app = (name: string, host: Host) =>
  [host.path.join('/Applications', name), host.path.join(host.home, 'Applications', name)].find((path) =>
    host.fs.existsSync(path),
  );

const openApp = (label: string, path: string): LocalServerLauncher => ({
  label,
  command: ['/usr/bin/open', '-g', '-j', path],
});

export function localServerLauncher(
  name: LocalServerName,
  host: Host = currentHost(),
): LocalServerLauncher | undefined {
  if (host.platform !== 'darwin') return undefined;
  if (name === 'omlx') {
    const brew = brewFormula('omlx', host);
    if (brew) return brew;
    // The app's own command opens the app if needed and starts its server; ~/.omlx/bin/omlx is the copy it installs.
    const bundled = app('oMLX.app', host);
    const cli = [
      ...(bundled ? [host.path.join(bundled, 'Contents', 'MacOS', 'omlx-cli')] : []),
      host.path.join(host.home, '.omlx', 'bin', 'omlx'),
    ].find((file) => executable(file, host));
    if (cli) return { label: bundled ? 'oMLX.app' : 'omlx', command: [cli, 'start'], stop: [cli, 'stop'] };
    return undefined;
  }
  if (name === 'ollama') {
    const bundled = app('Ollama.app', host);
    return bundled ? openApp('Ollama.app', bundled) : brewFormula('ollama', host);
  }
  const lms = host.path.join(host.home, '.lmstudio', 'bin', 'lms');
  if (executable(lms, host)) return { label: 'lms', command: [lms, 'server', 'start'], stop: [lms, 'server', 'stop'] };
  const bundled = app('LM Studio.app', host);
  return bundled ? openApp('LM Studio.app', bundled) : undefined;
}

/** The local model server installed on this Mac that PugPort can start, oMLX first. */
export function installedLocalServer(host: Host = currentHost()): LocalServerName | undefined {
  return (['omlx', 'ollama', 'lmstudio'] as const).find((name) => localServerLauncher(name, host));
}

/**
 * Whether the server is still loading the model it loads at startup. oMLX opens its port and lists its models first,
 * then loads a pinned model in the background (tens of GB, 10–60 s); its /health answers 503 "loading" until then.
 * A task started meanwhile shares the Mac with that load. Ollama and LM Studio load a model on its first request,
 * and an oMLX without this /health keeps its port closed until loaded: neither reports loading here.
 * 'busy': its /health did not answer within seconds, which a server loading its model and one busy answering
 * requests look the same as; the caller decides which it is.
 */
export async function localServerLoading(
  card: Card,
  host: Host = currentHost(),
  fetchImpl: typeof fetch = fetch,
): Promise<boolean | 'busy'> {
  if (localServerName(card, host) !== 'omlx') return false;
  const base = card.apiBaseUrl ?? apiPreset(card.apiProvider)?.endpoint?.baseUrl;
  if (!base) return false;
  try {
    const response = await fetchImpl(`${base.replace(/\/v1\/?$/, '')}/health`, {
      signal: AbortSignal.timeout(5000),
      redirect: 'error',
    });
    if (response.status !== 503) return false;
    const body = (await response.json().catch(() => undefined)) as { status?: unknown } | undefined;
    return body?.status === 'loading';
  } catch (error) {
    return (error as Error)?.name === 'TimeoutError' ? 'busy' : false;
  }
}

/**
 * Only `brew services start` registers a service to start at login; PugPort uses `run`. A registered service is the
 * user's, even one PugPort once started, and is never stopped by PugPort.
 */
export async function registeredAtLogin(launcher: LocalServerLauncher, host: Host, timeout: number): Promise<boolean> {
  if (!launcher.info) return false;
  const [file, ...args] = launcher.info;
  try {
    const { stdout } = await host.run(file!, args, { timeout, env: { ...host.env, HOMEBREW_NO_AUTO_UPDATE: '1' } });
    const services: unknown = JSON.parse(stdout);
    return Array.isArray(services) && (services[0] as { registered?: unknown })?.registered === true;
  } catch {
    return false;
  }
}
