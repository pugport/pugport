import { currentHost, type Host } from './host.ts';

/**
 * The owner limited Hybrid mode (a cloud model that thinks, a local model that touches files, a privacy gate
 * between them) to macOS. Everywhere else the mode is not offered and a chat marked Hybrid does not run.
 */
export function hybridModeAvailable(host: Host = currentHost()): boolean {
  return host.platform === 'darwin';
}
