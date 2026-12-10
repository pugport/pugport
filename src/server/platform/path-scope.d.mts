export type ProtectedPathEntry = { path: string; kind: 'dir' | 'file' };
export function containsCanonicalPath(root: string, target: string, caseFold?: boolean): boolean;
export function canonicalDestination(targetPath: string, depth?: number): Promise<string>;
export function canonicalDestinationSync(targetPath: string, depth?: number): string;
export function expandToolPath(input: unknown, cwd: string): string;
export function envProtectedReadEntries(extraRoots?: readonly string[], env?: NodeJS.ProcessEnv): ProtectedPathEntry[];
export function envProtectedReadPaths(extraRoots?: readonly string[], env?: NodeJS.ProcessEnv): string[];
export function protectedPaths(
  mode?: 'read' | 'write',
  extraRoots?: readonly string[],
  env?: NodeJS.ProcessEnv,
): string[];
export function isSafeSearchPattern(value: unknown): boolean;
export function isProtectedPath(
  destination: string,
  mode?: 'read' | 'write',
  extraRoots?: readonly string[],
  env?: NodeJS.ProcessEnv,
  includeDescendants?: boolean,
): Promise<boolean>;
export function isProtectedPathSync(
  destination: string,
  mode?: 'read' | 'write',
  extraRoots?: readonly string[],
  env?: NodeJS.ProcessEnv,
  includeDescendants?: boolean,
): boolean;
export function isExactAllowedFile(destination: string, allowedFiles?: readonly string[]): Promise<boolean>;
export function isPathWithinAllowedRoots(
  rawPath: string,
  cwd: string,
  extraRoots?: readonly string[],
  protectedExtraRoots?: readonly string[],
  options?: {
    allowedFiles?: readonly string[];
    includeDescendants?: boolean;
    env?: NodeJS.ProcessEnv;
  },
): Promise<boolean>;
