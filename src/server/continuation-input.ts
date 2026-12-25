import type { RunInput, RunRecord } from '../shared/types.ts';

/** A run that ended before any reply or tool call (a timeout, an early stop) may name a session its CLI never saved. */
export const answered = (run: RunRecord) => run.status === 'completed' || !!run.output.trim() || !!run.hadToolActivity;

/** Keep every native-session prompt in sync; no suffix clears all continuation candidates. */
export function withContinuationSuffix(input: RunInput, suffix?: string | ((prompt: string) => string)): RunInput {
  if (suffix === undefined)
    return { ...input, continuationRunId: undefined, continuationPrompt: undefined, continuationAlternates: undefined };
  const append = typeof suffix === 'function' ? suffix : (prompt: string) => prompt + suffix;
  return {
    ...input,
    prompt: append(input.prompt),
    ...(input.continuationPrompt ? { continuationPrompt: append(input.continuationPrompt) } : {}),
    ...(input.continuationAlternates
      ? {
          continuationAlternates: input.continuationAlternates.map((candidate) => ({
            ...candidate,
            prompt: append(candidate.prompt),
          })),
        }
      : {}),
  };
}
