import type { RuntimeTarget } from './types.ts';

/** The CLIs whose own login on this Mac PugPort can open in Terminal for the default (本机) card. */
export const terminalSignInProviders: readonly string[] = ['cursor', 'antigravity'];

/**
 * Whether signing in to this card runs the CLI's own `login` in a macOS Terminal window, in the CLI's own default
 * profile. Only the default local Cursor and Antigravity cards on macOS: Cursor keeps its Mac login in the Keychain,
 * so a second PugPort-made account is Windows-only, and Antigravity is personal-only, so its own login is the only one.
 * Windows and Linux keep their existing sign-in paths.
 */
export function terminalCliSignIn(
  target: Pick<RuntimeTarget, 'id' | 'provider' | 'environment' | 'gateway' | 'accountId' | 'accountHome'>,
  /** This computer opens a CLI's sign-in in Terminal: the server's `terminalSignInAvailable` (state.app.terminalSignIn). */
  available: boolean,
): boolean {
  return (
    available &&
    terminalSignInProviders.includes(target.provider) &&
    target.id === `${target.provider}-native` &&
    target.environment === 'native' &&
    !target.gateway &&
    !target.accountId &&
    !target.accountHome
  );
}
