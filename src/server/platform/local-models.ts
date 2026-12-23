import {
  apiLimitDefaults,
  apiLimitRange,
  apiPreset,
  freePresets,
  isLoopbackUrl,
  type ApiPreset,
} from '../../shared/api-providers.ts';
import { sourceMayLog } from '../../shared/free-privacy.ts';
import type { RuntimeTarget } from '../../shared/types.ts';
import { currentHost, type Host } from './host.ts';

/**
 * The owner limited local model servers as first-class sources to macOS: the oMLX preset, loopback custom addresses
 * counted as local, limits read from the server and thinking shown apart from the answer. Every other system keeps
 * the earlier behaviour.
 */
export function localModelSources(host: Host = currentHost()): boolean {
  return host.platform === 'darwin';
}

/** The free presets this computer offers when adding a source and detects at startup. */
export function offeredFreePresets(host: Host = currentHost()): ApiPreset[] {
  return freePresets.filter((preset) => !preset.macOnly || localModelSources(host));
}

type FreeCard = Pick<RuntimeTarget, 'apiProvider' | 'apiBaseUrl'>;

/** A free card served by this computer: a local preset, or on macOS a custom address on a loopback host. */
export function freeSourceLocal(target: FreeCard, host: Host = currentHost()): boolean {
  const preset = apiPreset(target.apiProvider);
  if (preset?.tier !== 'free') return false;
  return (
    preset.local === true || (preset.id === 'custom' && localModelSources(host) && isLoopbackUrl(target.apiBaseUrl))
  );
}

/**
 * Whether what is sent to this target may be logged by its operator. A local card never is; its stored apiMayLog
 * stays untouched, so the same card synced to another system keeps its own setting there.
 */
export function targetMayLog(target: FreeCard & Pick<RuntimeTarget, 'apiMayLog'>, host: Host = currentHost()): boolean {
  return !freeSourceLocal(target, host) && sourceMayLog(target);
}

/** A local card that gets the macOS treatment: limits read from its server and its thinking kept apart. */
export function localModelCard(target: FreeCard, host: Host = currentHost()): boolean {
  return localModelSources(host) && freeSourceLocal(target, host);
}

/** What `pugport --local` runs on: the card, the model pinned to it, and what the flag added, turned on or started. */
export type LocalModelPick = {
  runtimeId: string;
  label: string;
  model: string;
  added?: true;
  enabled?: true;
  /** PugPort started the card's server for this request. */
  started?: { server: string; launcher: string; seconds: number };
};

const localRank = (target: FreeCard) =>
  target.apiProvider === 'omlx' ? 0 : apiPreset(target.apiProvider)?.local ? 1 : 2;

/** `--local`'s card on macOS: oMLX, then the other local presets, then a loopback address; a card that is on first. */
export function preferredLocalCard<T extends FreeCard & Pick<RuntimeTarget, 'enabled'>>(
  targets: readonly T[],
  host: Host = currentHost(),
): T | undefined {
  return targets
    .filter((target) => localModelCard(target, host))
    .sort((a, b) => localRank(a) - localRank(b) || Number(b.enabled) - Number(a.enabled))[0];
}

export type ReportedLimits = { contextWindow?: number; maxTokens?: number };

const limit = (value: number | undefined) =>
  value === undefined ? undefined : Math.min(apiLimitRange.max, Math.max(apiLimitRange.min, value));

// oMLX 0.8.5 and the vLLM, llama.cpp and SGLang servers usually behind a loopback address switch thinking with
// chat_template_kwargs.enable_thinking; templates without a thinking mode ignore it. Ollama and LM Studio do not read
// it, so their models keep reasoning off and the server's own default.
const chatTemplateThinking = new Set(['omlx', 'custom']);

/**
 * The models.json fields of one model on a local card on macOS; undefined keeps the fixed defaults. A model takes
 * images only when its server said it reads them; Pi then sends them as image_url parts.
 */
export function localModelEntry(
  target: FreeCard,
  reported: ReportedLimits & { imageInput?: boolean; effort?: boolean },
  host: Host = currentHost(),
) {
  if (!localModelCard(target, host)) return undefined;
  const contextWindow = limit(reported.contextWindow) ?? apiLimitDefaults.contextWindow;
  const output = limit(reported.maxTokens);
  const thinking = chatTemplateThinking.has(apiPreset(target.apiProvider)!.id);
  const compat = {
    // A template with an effort and no off switch thinks at its highest unless told: medium keeps a turn usable.
    ...(thinking && reported.effort
      ? {
          thinkingFormat: 'chat-template',
          chatTemplateKwargs: { reasoning_effort: 'medium' },
          supportsReasoningEffort: false,
        }
      : thinking
        ? { thinkingFormat: 'qwen-chat-template', supportsReasoningEffort: false }
        : {}),
    // Pi sends max_completion_tokens by default, which oMLX 0.8.5 ignores; a limit the server reported goes in the
    // max_tokens field local servers read. Without one, requests stay as they were.
    ...(output !== undefined ? { maxTokensField: 'max_tokens' } : {}),
  };
  return {
    reasoning: thinking,
    ...(reported.imageInput === true ? { input: ['text', 'image'] } : {}),
    contextWindow,
    maxTokens: Math.min(output ?? apiLimitDefaults.maxTokens, contextWindow),
    ...(Object.keys(compat).length ? { compat } : {}),
  };
}
