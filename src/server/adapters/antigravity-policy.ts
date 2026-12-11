import type { RuntimeTarget } from '../../shared/types.ts';
import { isAntigravityCommand } from '../platform/executables.ts';

/*
 * The one launch shape Antigravity's terms allow PugPort (https://antigravity.google/docs/faq/): the official `agy`
 * binary, unmodified, in headless print mode or a metadata command, run by the owner's own login on this machine.
 * spawnTarget checks every process against this, so no code path can start agy any other way.
 */

/** Print-mode flags PugPort passes, and whether each takes a value. Everything else is refused. */
const printFlags: Readonly<Record<string, boolean>> = {
  '-p': true,
  '--output-format': true,
  '--model': true,
  '--effort': true,
  '--mode': true,
  '--conversation': true,
  '--add-dir': true,
  '--disable-slash-commands': false,
};
/**
 * Metadata commands that start no model turn, and the vendor's own self-update. `usage --json` is agy's own report of
 * the signed-in account's remaining quota (exists since agy 1.5.22, reliable from 1.5.28; discovery asks only 1.5.28+):
 * zero turns, zero tokens, read inside agy.
 */
const metadataCommands = [['--version'], ['models'], ['usage', '--json'], ['update']];

/**
 * Why this launch would break Antigravity's terms, or undefined when it is the plain official CLI. Checked again by
 * spawnTarget for every process, so no other code path can start agy differently.
 */
export function antigravityLaunchProblem(target: RuntimeTarget, args: readonly string[]): string | undefined {
  if (target.provider !== 'antigravity') return undefined;
  if (!isAntigravityCommand(target.command) || target.args?.length) return 'antigravity-runtime-modified';
  if (target.environment !== 'native' || target.gateway || target.accountId || target.accountHome)
    return 'antigravity-personal-only';
  if (metadataCommands.some((command) => command.length === args.length && command.every((v, i) => v === args[i])))
    return undefined;
  let prompt = false;
  for (let index = 0; index < args.length; index++) {
    const flag = args[index]!;
    if (!Object.hasOwn(printFlags, flag)) return 'antigravity-runtime-modified';
    if (flag === '-p') prompt = true;
    if (printFlags[flag]) {
      if (index + 1 >= args.length) return 'antigravity-runtime-modified';
      index++;
    }
  }
  return prompt ? undefined : 'antigravity-runtime-modified';
}

/** agy's own sign-in, run by the owner in a visible Terminal window: exactly `agy login`, nothing added. */
const terminalLoginArgs = ['login'];

/**
 * Why opening this sign-in in the owner's Terminal would break Antigravity's terms, or undefined for the unmodified
 * `agy login` of the owner's own local agy. The owner signs in inside agy; PugPort reads no credential. This is never a
 * spawnTarget launch: antigravityLaunchProblem keeps refusing `login` for every headless process.
 */
export function antigravityTerminalLoginProblem(target: RuntimeTarget, args: readonly string[]): string | undefined {
  if (target.provider !== 'antigravity') return 'antigravity-runtime-modified';
  if (!isAntigravityCommand(target.command) || target.args?.length) return 'antigravity-runtime-modified';
  if (
    target.environment !== 'native' ||
    target.gateway ||
    target.accountId ||
    target.accountHome ||
    target.id !== 'antigravity-native'
  )
    return 'antigravity-personal-only';
  return args.length === terminalLoginArgs.length && args.every((value, index) => value === terminalLoginArgs[index])
    ? undefined
    : 'antigravity-runtime-modified';
}
