import { allowsBareCompletion, allowsSharedUse } from './provider-registry.ts';
import type { RunInput } from './types.ts';

/*
 * Vendor terms that decide which work a provider may take at all, checked by routing, by the relays and again by the
 * adapter itself. Today only Antigravity has such terms (see docs/decisions/2026-12-02-antigravity-executor.md).
 */

/**
 * A helper that wants one answer to one prompt, not a whole agent run: the routing judge, summaries, folder sorting
 * and titles, memory distillation, a routing draft, Mod `model.run`, an image description or a fact check. A
 * `wholeTasksOnly` CLI (Antigravity) must never serve these, or it would be a bare model behind PugPort's own loop.
 */
export const bareCompletionInput = (
  input: Pick<
    RunInput,
    | 'bareCompletion'
    | 'untrustedContent'
    | 'explicitNoTools'
    | 'memoryDistillation'
    | 'visualAssistant'
    | 'factCheck'
    | 'stepId'
  >,
): boolean =>
  !!(
    input.bareCompletion ||
    input.untrustedContent ||
    input.explicitNoTools ||
    input.memoryDistillation ||
    input.visualAssistant ||
    input.factCheck ||
    input.stepId === 'route-assessment'
  );

/**
 * Work that is not the owner's own on this computer: a paired device (which may relay other people's requests) or
 * other people's words (Slack, GitHub, mail), including every sub-task delegated from such work (`shared` is kept by
 * delegation). A `personalOnly` CLI (Antigravity) must never serve it. The owner's own tools calling PugPort here are
 * the owner, as the vendor allows calling the CLI as a sub-agent from another harness.
 */
export const sharedUseInput = (input: Pick<RunInput, 'permissionOrigin' | 'untrustedContent'>): boolean =>
  !!input.untrustedContent ||
  input.permissionOrigin?.shared === true ||
  ['device', 'untrusted'].includes(input.permissionOrigin?.source ?? '');

/** Whether this provider may take this input under its vendor's terms (whole tasks, owner only). */
export const providerTermsAllow = (
  provider: string,
  input: Parameters<typeof bareCompletionInput>[0] & Parameters<typeof sharedUseInput>[0],
): boolean =>
  (allowsBareCompletion(provider) || !bareCompletionInput(input)) &&
  (allowsSharedUse(provider) || !sharedUseInput(input));
