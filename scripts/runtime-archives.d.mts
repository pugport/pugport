import type { RuntimePin, RuntimePinTable, RuntimeTarget } from './optional-runtimes.mjs';
export const PINS_FILE: string;
export function parseTarget(name: string): RuntimeTarget;
export function runtimeFiles(
  root: string,
  id: string,
  target: RuntimeTarget,
  packageDirectory: (name: string) => string | undefined,
): Array<{ path: string; bytes: Buffer }>;
export function buildRuntimeArchive(
  root: string,
  id: string,
  target: RuntimeTarget,
  packageDirectory: (name: string) => string | undefined,
): { tar: Buffer; sha256: string; bytes: number; gzip: () => Buffer };
export function verifyRuntimeArchive(compressed: Buffer, pin: RuntimePin): Buffer;
export function pinRuntimes(
  root?: string,
  options?: { fetchImpl?: typeof fetch; log?: (line: string) => void },
): Promise<RuntimePinTable>;
export function stalePins(root: string, target: RuntimeTarget, table?: RuntimePinTable): string[];
export function checkRuntimePins(root: string, target: RuntimeTarget): void;
export type RuntimeArchive = { pin: RuntimePin; file: string; key: string; url: string; size: number };
export function buildRuntimeArchives(root: string, target: RuntimeTarget, directory?: string): RuntimeArchive[];
export class RuntimePublishError extends Error {}
export function uploadRuntimeArchives(input: {
  archives: RuntimeArchive[];
  exists: (archive: RuntimeArchive) => Promise<boolean>;
  put: (archive: RuntimeArchive) => Promise<unknown>;
  download: (url: string) => Promise<Buffer | undefined>;
  log?: (line: string) => void;
  readBackMs?: number;
  retryMs?: number;
  wait?: (ms: number) => Promise<unknown>;
  now?: () => number;
}): Promise<void>;
export function wranglerObjectExists(
  bucket: string,
  key: string,
  run: (command: string, args: string[]) => Promise<{ status: number; output: string }>,
  wrangler: string[],
): Promise<boolean>;
export const runtimeUploadMetadata: { contentType: string; cacheControl: string };
export function downloadPublic(url: string, fetchImpl?: typeof fetch): Promise<Buffer | undefined>;
