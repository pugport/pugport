import { currentHost, type Host } from './host.ts';

/** The platform and architecture whose optional runtimes this app downloads (scripts/optional-runtimes.mjs). */
export function runtimeTarget(host: Pick<Host, 'platform'> = currentHost(), arch: string = process.arch) {
  return { platform: host.platform, arch };
}
