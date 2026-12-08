import { GITHUB_REPO_URL } from './identity.ts';

/**
 * Mac one-click update: the release feed and the key its manifests are signed with. The release scripts write the
 * same layout: `<root>/mac/<arch>/latest.json` plus its base64 Ed25519 signature over the exact bytes, both as
 * `signatures/<sha256 of latest.json>.sig` (uploaded first, so a manifest never goes live without it) and as
 * `latest.json.sig` for earlier versions of the app.
 */
export const MAC_UPDATE_ROOT = 'https://download.pugport.com';
export const MAC_UPDATE_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEA53vN/yibIS0yQmsymAP97Hwc+l8LVIupeCTAZx0eP9g=
-----END PUBLIC KEY-----
`;
/** The bundle name inside every update archive. */
export const MAC_UPDATE_APP_NAME = 'PugPort.app';
/** The Apple Developer ID team that signs PugPort releases. */
export const MAC_UPDATE_TEAM_ID = '5WYA8DGB7J';
/**
 * What `codesign` must find on a one-click update, in its own requirement language: PugPort's bundle identifier,
 * signed with a Developer ID certificate from Apple (the two OIDs mark the Developer ID intermediate and leaf), issued
 * to PugPort's team. It is the designated requirement of a released PugPort.app.
 */
export const MAC_UPDATE_REQUIREMENT =
  'identifier "com.pugport.desktop" and anchor apple generic' +
  ' and certificate 1[field.1.2.840.113635.100.6.2.6] and certificate leaf[field.1.2.840.113635.100.6.1.13]' +
  ` and certificate leaf[subject.OU] = "${MAC_UPDATE_TEAM_ID}"`;

export type MacUpdateManifest = { version: string; url: string; sha256: string; size: number; releasedAt: string };

/**
 * Short reasons the update notice can show; the page owns the wording. `install` also stands for an installer that
 * failed after the app quit: that version is then offered only as a download link.
 */
export type MacUpdateError =
  'network' | 'manifest' | 'download' | 'checksum' | 'package' | 'install' | 'space' | 'not-newer';

export type MacUpdateStatus = {
  /** False when one-click install is not possible here (not the packaged app, or its folder is read-only). */
  installable: boolean;
  phase: 'idle' | 'downloading' | 'verifying' | 'ready' | 'installing' | 'error';
  version?: string;
  received?: number;
  total?: number;
  error?: MacUpdateError;
};

function semver(value: string): number[] | undefined {
  if (!/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(value)) return;
  const numbers = value.split('.').map(Number);
  return numbers.every(Number.isSafeInteger) ? numbers : undefined;
}

/** True only for two plain x.y.z versions where `next` is strictly newer. */
export function isNewerVersion(next: string, current: string): boolean {
  const a = semver(next);
  const b = semver(current);
  if (!a || !b) return false;
  const differing = a.findIndex((part, index) => part !== b[index]);
  return differing >= 0 && a[differing]! > b[differing]!;
}

export type AppUpdateCheckResult =
  { status: 'available'; version: string } | { status: 'latest' } | { status: 'error' };

export const releaseNotesUrl = (version: string) => `${GITHUB_REPO_URL}/releases/tag/v${version}`;
