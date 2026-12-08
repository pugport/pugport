import type { LocalModelChoice, Settings } from './types.ts';

/** A composer choice that picks one local model: its card and the model together. */
export const localModelPrefix = 'local-model:';
export const localModelValue = ({ runtimeId, model }: LocalModelChoice) =>
  `${localModelPrefix}${encodeURIComponent(runtimeId)}/${encodeURIComponent(model)}`;
export function readLocalModelValue(value: string): LocalModelChoice | undefined {
  if (!value.startsWith(localModelPrefix)) return;
  const [runtimeId, model] = value.slice(localModelPrefix.length).split('/');
  try {
    return runtimeId && model
      ? { runtimeId: decodeURIComponent(runtimeId), model: decodeURIComponent(model) }
      : undefined;
  } catch {
    return;
  }
}
export const sameLocalModel = (a?: LocalModelChoice, b?: LocalModelChoice) =>
  !!a && !!b && a.runtimeId === b.runtimeId && a.model === b.model;

/** The local models the owner turned on, the default first, on cards that are still local and offered. */
export function shownLocalModels(
  settings: Pick<Settings, 'localModelsShown' | 'defaultLocalModel'> | undefined,
  localCards: ReadonlySet<string>,
): LocalModelChoice[] {
  const shown = settings?.localModelsShown ?? [];
  const first = shown.find((choice) => sameLocalModel(choice, settings?.defaultLocalModel));
  return [...(first ? [first] : []), ...shown.filter((choice) => choice !== first)].filter((choice) =>
    localCards.has(choice.runtimeId),
  );
}
