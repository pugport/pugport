import type { MessageInput, RouteTier, Workflow } from '../shared/types';
import { tierOrder } from '../shared/route-why';
import { currentLocale } from './i18n';

/** Explicit choices belong to one conversation on this device. */
export type ComposerSelection = {
  runtimeId: string;
  model: string;
  effort: string;
  /** While the model is picked automatically: the tier every message of this chat gets; empty judges each one. */
  tier: RouteTier | '';
  mode: MessageInput['mode'];
  permission: MessageInput['permissionMode'];
  policy: MessageInput['executionPolicy'];
  /** Review mode: another executor checks each result. */
  review: boolean;
};

const key = 'comborunner.composer-selection.v1';
const conversationKey = (id: string) => `comborunner.composer-selection.v2:${id}`;
const openedAt = Date.now();
export const defaultComposerSelection: ComposerSelection = {
  runtimeId: '',
  model: '',
  effort: '',
  tier: '',
  mode: 'auto',
  permission: 'workspace-write',
  policy: 'cli-first',
  review: false,
};

/** Restores saved choices; a pinned executor that no longer exists falls back to automatic scheduling. */
export function loadComposerSelection(
  conversationId: string | undefined,
  knownRuntime: (runtimeId: string) => boolean,
  createdAt?: string,
): ComposerSelection {
  if (!conversationId) return { ...defaultComposerSelection };
  let saved: Partial<ComposerSelection> = {};
  try {
    let raw = localStorage.getItem(conversationKey(conversationId));
    // Only the open existing conversation claims the legacy device choice; keep the old snapshot.
    if (!raw && (!createdAt || Date.parse(createdAt) < openedAt) && !localStorage.getItem(`${key}.owner`)) {
      raw = localStorage.getItem(key);
      if (raw) {
        JSON.parse(raw);
        localStorage.setItem(conversationKey(conversationId), raw);
        localStorage.setItem(`${key}.owner`, conversationId);
      }
    }
    saved = JSON.parse(raw ?? '{}') ?? {};
  } catch {
    /* Storage can be unavailable or hold something else; use defaults. */
  }
  const value = { ...defaultComposerSelection };
  // The task type starts as automatic every time: a "create or modify" left over from an earlier task
  // would otherwise turn a later question into an execution task.
  if (['read-only', 'workspace-write'].includes(saved.permission as string)) value.permission = saved.permission!;
  if (['cli-first', 'cli-only', 'api-only'].includes(saved.policy as string)) value.policy = saved.policy!;
  if (typeof saved.review === 'boolean') value.review = saved.review;
  if (tierOrder.includes(saved.tier as RouteTier)) value.tier = saved.tier!;
  if (typeof saved.runtimeId === 'string' && saved.runtimeId && knownRuntime(saved.runtimeId)) {
    value.runtimeId = saved.runtimeId;
    if (typeof saved.model === 'string') value.model = saved.model;
    if (typeof saved.effort === 'string') value.effort = saved.effort;
  }
  return value;
}

/** The executor, model, effort and tier this conversation's composer holds now; undefined when it never chose any. */
export function composerRoute(
  conversationId: string,
): (Pick<ComposerSelection, 'runtimeId' | 'model' | 'effort'> & { tier?: RouteTier }) | undefined {
  try {
    const raw = localStorage.getItem(conversationKey(conversationId));
    if (!raw) return undefined;
    const saved = JSON.parse(raw) as Partial<ComposerSelection>;
    const text = (value: unknown) => (typeof value === 'string' ? value : '');
    return {
      runtimeId: text(saved.runtimeId),
      model: text(saved.model),
      effort: text(saved.effort),
      ...(saved.tier && !saved.model ? { tier: saved.tier } : {}),
    };
  } catch {
    return undefined;
  }
}

/** Continue goes on with the model the task had, unless the chat has been given a tier; a team's lead takes none. */
export function continueBody({
  conversationId,
  delegation,
  input,
}: Pick<Workflow, 'conversationId' | 'delegation' | 'input'>) {
  const team = delegation || input.swarm || input.workMode === 'navigator' || input.workMode === 'group';
  const { tier, runtimeId } = (team ? undefined : composerRoute(conversationId)) ?? defaultComposerSelection;
  return { uiLocale: currentLocale(), ...(tier ? { tier, ...(runtimeId ? { runtimeId } : {}) } : {}) };
}

export function saveComposerSelection(conversationId: string | undefined, selection: ComposerSelection) {
  if (!conversationId) return;
  try {
    localStorage.setItem(conversationKey(conversationId), JSON.stringify(selection));
  } catch {
    /* Private windows may refuse storage; the choice then lasts for this session only. */
  }
}
