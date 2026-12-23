import { currentHost, type Host } from './host.ts';

/** Shortcuts use Command here, so the interface writes ⌘ where other systems have Ctrl. */
export function commandKey(host: Host = currentHost()): boolean {
  return host.platform === 'darwin';
}
