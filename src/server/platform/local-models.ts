import { apiPreset, freePresets, isLoopbackUrl, type ApiPreset } from '../../shared/api-providers.ts';
import { sourceMayLog } from '../../shared/free-privacy.ts';
import type { RuntimeTarget } from '../../shared/types.ts';
import { currentHost, type Host } from './host.ts';

/**
 * The owner limited local model servers as first-class sources to macOS: the oMLX preset and loopback custom
 * addresses counted as local. Every other system keeps the earlier behaviour.
 */
export function localModelSources(host: Host = currentHost()): boolean {
  return host.platform === 'darwin';
}

/** The free presets this computer offers when adding a source and detects at startup. */
export function offeredFreePresets(host: Host = currentHost()): ApiPreset[] {
  return freePresets.filter((preset) => !preset.macOnly || localModelSources(host));
}

type FreeCard = Pick<RuntimeTarget, 'apiProvider' | 'apiBaseUrl'>;

/** A free card served by this computer: a local preset, or on macOS a custom address on a loopback host. */
export function freeSourceLocal(target: FreeCard, host: Host = currentHost()): boolean {
  const preset = apiPreset(target.apiProvider);
  if (preset?.tier !== 'free') return false;
  return (
    preset.local === true || (preset.id === 'custom' && localModelSources(host) && isLoopbackUrl(target.apiBaseUrl))
  );
}

/**
 * Whether what is sent to this target may be logged by its operator. A local card never is; its stored apiMayLog
 * stays untouched, so the same card synced to another system keeps its own setting there.
 */
export function targetMayLog(target: FreeCard & Pick<RuntimeTarget, 'apiMayLog'>, host: Host = currentHost()): boolean {
  return !freeSourceLocal(target, host) && sourceMayLog(target);
}
