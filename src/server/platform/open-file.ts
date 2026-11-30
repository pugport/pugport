import { currentHost, type Host } from './host.ts';

/** How to show a file in its default app. macOS only for now: elsewhere the terminal prints the path alone. */
export function openFileCommand(path: string, host: Pick<Host, 'platform'> = currentHost()) {
  return host.platform === 'darwin' ? { command: 'open', args: [path] } : undefined;
}
