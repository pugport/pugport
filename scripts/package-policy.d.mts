export type PackageTarget = { platform: string; arch: string };
export function packageTarget(argv?: string[], host?: { platform: string; arch: string }): PackageTarget;
export function packageLayout(directory: string): {
  platform: 'darwin' | 'win32';
  bundle: string | undefined;
  resources: string;
  app: string;
  executable: string;
  electronLicense: string;
  chromiumLicense: string;
};
export type PackagedUiFiles = { releases: Set<string>; legacy: Set<string> };
export const UI_BUNDLED_PACKAGES: string[];
export const LICENSE_TEXT: RegExp;
export function packagedUiFiles(root: string): PackagedUiFiles | undefined;
export function missingMacLinks(
  app: string,
  inspect?: (file: string) => { links: string[]; rpaths: string[] },
): string[];
export const MAC_CHROMIUM_LOCALES: string[];
export function linkMacChromiumLocales(bundle: string, keep?: string[]): { linked: number; bytes: number };
export function packageIgnore(
  path: string,
  target?: PackageTarget,
  options?: { ui?: PackagedUiFiles; runtimes?: 'bundle' | 'download' },
): boolean;
export function runtimeOfPath(path: string): 'onnxruntime' | 'sherpa-onnx' | 'opencv' | undefined;
export function removeEmptyRuntimeFolders(app: string): string[];
export const WINDOWS_CHROMIUM_LOCALES: string[];
export function trimWindowsChromiumLocales(output: string, keep?: string[]): { removed: number; bytes: number };
export function localComponentsRequested(argv?: string[]): boolean;
export function copyLocalComponents(root: string, output: string, options?: { includeComponents?: boolean }): string[];
