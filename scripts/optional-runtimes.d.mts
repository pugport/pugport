export type RuntimeTarget = { platform: string; arch: string };
export type RuntimeDefinition = {
  id: 'onnxruntime' | 'sherpa-onnx' | 'opencv';
  name: string;
  entry: string;
  packages: (target: RuntimeTarget) => string[];
};
export type RuntimePin = {
  id: string;
  target: string;
  version: string;
  packages: Record<string, string>;
  sha256: string;
  bytes: number;
  downloadBytes: number;
};
export type RuntimePinTable = Record<
  string,
  {
    packages: Record<string, string>;
    targets: Record<string, { sha256: string; bytes: number; downloadBytes: number }>;
  }
>;
export const RUNTIME_DOWNLOAD_ROOT: string;
export const RUNTIME_TARGETS: string[];
export const OPTIONAL_RUNTIMES: RuntimeDefinition[];
export const RUNTIME_PACKAGE: RegExp;
export function runtimeTargetName(target: RuntimeTarget): string;
export function runtimeDefinition(id: string): RuntimeDefinition;
export function runtimePin(id: string, target: RuntimeTarget, table?: RuntimePinTable): RuntimePin | undefined;
export function runtimePinTable(): RuntimePinTable;
export function runtimeObjectKey(pin: RuntimePin): string;
export function runtimeUrl(pin: RuntimePin, root?: string): string;
export function runtimeFolderName(pin: RuntimePin): string;
export function runtimeFileMode(path: string): number;
export function checkRuntimePath(path: string): string;
export function tarArchive(files: Array<{ path: string; bytes: Uint8Array }>): Buffer;
export function tarEntries(archive: Buffer): Array<{ path: string; mode: number; bytes: Buffer }>;
export function sha256(bytes: Uint8Array): string;
