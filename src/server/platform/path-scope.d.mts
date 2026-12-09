export function containsCanonicalPath(root: string, target: string): boolean;
export function canonicalDestination(targetPath: string): Promise<string>;
export function canonicalDestinationSync(targetPath: string): string;
export function expandToolPath(input: unknown, cwd: string): string;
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
): Promise<boolean>;
export function isProtectedPathSync(
  destination: string,
  mode?: 'read' | 'write',
  extraRoots?: readonly string[],
  env?: NodeJS.ProcessEnv,
): boolean;
export function isPathWithinAllowedRoots(
  rawPath: string,
  cwd: string,
  extraRoots?: readonly string[],
  protectedExtraRoots?: readonly string[],
): Promise<boolean>;
