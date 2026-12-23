import './platform/under-test.ts';
import { mediaModelKind } from '../shared/model-groups.ts';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { apiPreset, metaModelIds, validateFreeBaseUrl } from '../shared/api-providers.ts';
import type { RuntimeTarget } from '../shared/types.ts';
import { currentHost, type Host } from './platform/host.ts';
import { installedLocalModels } from './platform/local-model-files.ts';
import { localModelCard, localModelEntry, type ReportedLimits } from './platform/local-models.ts';

/**
 * A local card on macOS also keeps the token limits its server reported for the model, and whether the server said
 * the model reads images.
 */
export type FreeModel = { id: string; name: string; imageInput?: true } & ReportedLimits;
export type FreeProbe = {
  models: FreeModel[];
  retiredIds?: string[];
  /** oMLX's MarkItDown model, listed once the user exposes it: it turns PDF, Word and PowerPoint into text. */
  converter?: string;
  /** Image and video models, listed in the picker's own groups; never part of the chat catalog. */
  imageModelIds?: string[];
  videoModelIds?: string[];
  /** OpenAI's GPT Live voice models: they answer only their WebSocket session, never chat. */
  voiceModelIds?: string[];
  /** Other names xAI accepts for a listed model (`aliases` in /v1/language-models). */
  aliasIds?: string[];
  error?: 'authentication-required' | 'quota-or-rate-limit' | 'runtime-network-error' | 'runtime-request-failed';
  retryAfterSeconds?: number;
};

/** Extract timing before diagnostics are redacted; never retain the provider's text. */
export function retryAfterSeconds(value: unknown, now = Date.now()): number | undefined {
  if (value instanceof Error) value = value.message;
  if (typeof value !== 'string') return;
  const raw = value.trim();
  const numericHeader = raw.match(/retry[-_ ]after["']?\s*[:=]\s*["']?(\d+(?:\.\d+)?)(?=$|[\s,"'}])/i);
  if (numericHeader && Number.isFinite(Number(numericHeader[1]))) return Number(numericHeader[1]);
  const match = raw.match(/retry[-_ ]after["']?\s*[:=]\s*["']?([^\r\n"'}]+)/i);
  const text = match?.[1]?.trim() ?? raw;
  const seconds = /^\d+(?:\.\d+)?(?:\s*s(?:econds?)?)?$/i.test(text) ? Number.parseFloat(text) : undefined;
  if (seconds !== undefined && Number.isFinite(seconds)) return seconds;
  if (/^[A-Za-z]{3},\s+\d/.test(text)) {
    const date = Date.parse(text);
    if (Number.isFinite(date)) return Math.max(0, (date - now) / 1000);
  }
}

/** Model families that never chat, by id: for list APIs that give no chat capability field. */
const nonChatFamily = /(?:embed|tts|whisper|transcrib|audio|realtime|image|dall-e|moderation|sora)/i;

/**
 * OpenAI models in /v1/models that a chat or coding run cannot use: GPT Live voice models answer only their own
 * WebSocket session (kept apart for Mod voice), and the search models (gpt-5-search-api, gpt-4o-search-preview)
 * answer only Chat Completions web search, not the Responses API Pi calls.
 */
export function openAiNonChatModel(id: string): 'voice' | 'search' | undefined {
  if (/^gpt-live-/i.test(id)) return 'voice';
  if (/-search-(?:api|preview)(?:-|$)/i.test(id)) return 'search';
}

export async function probeFreeSource(
  target: RuntimeTarget,
  key?: string,
  fetchImpl: typeof fetch = fetch,
  host: Host = currentHost(),
): Promise<FreeProbe> {
  const preset = apiPreset(target.apiProvider);
  if (!preset?.endpoint) throw new Error('未知模型来源。');
  if (!preset.keyless && !key) return { models: [], error: 'authentication-required' };
  const paid = preset.tier !== 'free';
  const base = validateFreeBaseUrl(paid ? preset.endpoint.baseUrl : (target.apiBaseUrl ?? preset.endpoint.baseUrl));
  const discovery = preset.endpoint.discovery;
  const serverLimits = discovery === 'openai-models' && localModelCard(target, host);
  const url =
    discovery === 'ollama-tags'
      ? `${base.replace(/\/v1$/, '')}/api/tags`
      : discovery === 'gemini'
        ? 'https://generativelanguage.googleapis.com/v1beta/models?pageSize=1000'
        : discovery === 'github'
          ? 'https://models.github.ai/catalog/models'
          : `${base}/${discovery === 'xai' ? 'language-models' : 'models'}${discovery === 'anthropic' ? '?limit=1000' : ''}`;
  const headers: Record<string, string> = { Accept: 'application/json' };
  // Gemini supports this header, avoiding credentials in URLs and thrown fetch diagnostics.
  if (key)
    headers[discovery === 'gemini' ? 'x-goog-api-key' : 'Authorization'] =
      discovery === 'gemini' ? key : `Bearer ${key}`;
  if (discovery === 'anthropic') {
    delete headers.Authorization;
    if (key) headers['x-api-key'] = key;
    headers['anthropic-version'] = '2023-06-01';
    if (target.apiWorkspaceId) headers['anthropic-workspace-id'] = target.apiWorkspaceId;
  }
  try {
    const signal = AbortSignal.timeout(preset.local ? 1500 : 8000);
    const models: FreeModel[] = [];
    const retiredIds: string[] = [];
    const seen = new Set<string>();
    const response = await fetchImpl(url, {
      headers,
      signal,
      redirect: 'error',
    });
    if (!response.ok)
      return {
        models: [],
        error:
          response.status === 401 || response.status === 403
            ? 'authentication-required'
            : response.status === 429
              ? 'quota-or-rate-limit'
              : 'runtime-request-failed',
        ...(response.status === 429
          ? { retryAfterSeconds: retryAfterSeconds(response.headers.get('retry-after')) }
          : {}),
      };
    const body = await response.json();
    const rows =
      discovery === 'ollama-tags' || discovery === 'gemini' || discovery === 'xai'
        ? body?.models
        : discovery === 'github'
          ? body
          : body?.data;
    if (!Array.isArray(rows)) return { models: [], error: 'runtime-request-failed' };
    const imageModelIds: string[] = [];
    const videoModelIds: string[] = [];
    const voiceModelIds: string[] = [];
    const aliasIds: string[] = [];
    let converter: string | undefined;
    for (const item of rows) {
      if (!item || typeof item !== 'object') continue;
      // Gemini's image and video models generate with predict, not generateContent; a paid card lists them.
      if (
        discovery === 'gemini' &&
        (!Array.isArray(item.supportedGenerationMethods) ||
          !item.supportedGenerationMethods.includes('generateContent')) &&
        !(paid && typeof item.name === 'string' && mediaModelKind(item.name, item))
      )
        continue;
      if (
        discovery === 'openrouter-free' &&
        (typeof item.id !== 'string' ||
          !item.id.endsWith(':free') ||
          !item.pricing ||
          !['prompt', 'completion'].every(
            (field) =>
              ['number', 'string'].includes(typeof item.pricing[field]) &&
              String(item.pricing[field]).trim() !== '' &&
              Number(item.pricing[field]) === 0,
          ) ||
          Object.values(item.pricing).some((price) => price != null && price !== '' && Number(price) !== 0))
      )
        continue;
      const raw = discovery === 'ollama-tags' || discovery === 'gemini' ? item.name : item.id;
      const id = typeof raw === 'string' ? (discovery === 'gemini' ? raw.replace(/^models\//, '') : raw) : '';
      // Catalog text is untrusted; never copy a reflected key or interpolation into config.
      if (
        !id ||
        id.length > 256 ||
        !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/.test(id) ||
        (key && id.includes(key)) ||
        seen.has(id)
      )
        continue;
      seen.add(id);
      if (paid) {
        if (preset.id === 'meta-model-api' && !metaModelIds.includes(id)) continue;
        if (
          typeof (item.shutdown_date ?? item.expiration_date) === 'string' &&
          Date.parse(item.shutdown_date ?? item.expiration_date) <= Date.now()
        ) {
          retiredIds.push(id);
          continue;
        }
        // Image and video models are listed in their own picker groups, never in the chat catalog below.
        const media = mediaModelKind(id, item);
        if (media) {
          const list = media === 'image' ? imageModelIds : videoModelIds;
          if (list.length < 64) list.push(id);
          continue;
        }
        // List APIs without capability fields need a conservative family allowlist.
        // shortcut: new model families need a filter update when providers omit chat capabilities.
        if (nonChatFamily.test(id)) continue;
        if (preset.id === 'openai' && /instruct/i.test(id)) continue;
        const special = preset.id === 'openai' ? openAiNonChatModel(id) : undefined;
        if (special) {
          if (special === 'voice' && voiceModelIds.length < 64) voiceModelIds.push(id);
          continue;
        }
        if (Array.isArray(item.output_modalities) && !item.output_modalities.includes('text')) continue;
        if (preset.id === 'openai' && !/^(?:gpt-|chatgpt-|chat-|o\d)/.test(id)) continue;
        if (preset.id === 'deepseek' && !id.startsWith('deepseek-')) continue;
        if (preset.id.startsWith('moonshot') && !/^(?:moonshot-|kimi-)/.test(id)) continue;
        if (discovery === 'anthropic' && !id.startsWith('claude-')) continue;
        if (discovery === 'openrouter' && !item.architecture?.output_modalities?.includes('text')) continue;
        if (discovery === 'xai' && !item.output_modalities?.includes('text')) continue;
        if (discovery === 'xai' && Array.isArray(item.aliases))
          for (const alias of item.aliases)
            if (
              typeof alias === 'string' &&
              alias.length <= 256 &&
              /^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/.test(alias) &&
              !(key && alias.includes(key)) &&
              !aliasIds.includes(alias) &&
              aliasIds.length < 256
            )
              aliasIds.push(alias);
      }
      // The free Gemini card: its speech and image models answer generateContent too, and none of them chats.
      else if (discovery === 'gemini' && nonChatFamily.test(id)) continue;
      // oMLX also lists its embedding, reranker, speech and document-conversion models by kind; none of them chats.
      if (serverLimits && typeof item.model_type === 'string' && nonChatModelTypes.has(item.model_type)) {
        if (item.model_type === 'markitdown') converter = id;
        continue;
      }
      const contextWindow = serverLimits ? tokenCount(item.max_model_len) : undefined;
      // oMLX lists each model's kind; "vlm" is a model it serves with image input.
      const vision = serverLimits && item.model_type === 'vlm';
      models.push({
        id,
        name: id,
        ...(contextWindow ? { contextWindow } : {}),
        ...(vision ? { imageInput: true } : {}),
      });
      if (models.length === (paid ? 4000 : 200)) break;
    }
    if (serverLimits && models.length) {
      const status = await statusLimits(base, headers, signal, fetchImpl);
      for (const model of models) Object.assign(model, status.limits.get(model.id));
      // The first model is the one used when nobody picked another: the one the server keeps ready, not the first name.
      models.sort((a, b) => Number(status.ready.has(b.id)) - Number(status.ready.has(a.id)));
    }
    if (localModelCard(target, host) && models.length)
      for (const id of await serverVision(preset.id, base, models, headers, fetchImpl)) {
        const model = models.find((item) => item.id === id);
        if (model) model.imageInput = true;
      }
    return {
      models,
      ...(converter ? { converter } : {}),
      ...(paid ? { retiredIds } : {}),
      ...(paid ? { imageModelIds, videoModelIds } : {}),
      ...(paid && preset.id === 'openai' ? { voiceModelIds } : {}),
      ...(aliasIds.length ? { aliasIds } : {}),
    };
  } catch {
    return { models: [], error: 'runtime-network-error' };
  }
}

// oMLX 0.8.5 ModelType (omlx/model_discovery.py) plus its built-in MarkItDown converter.
const nonChatModelTypes = new Set([
  'embedding',
  'reranker',
  'audio_stt',
  'audio_tts',
  'audio_sts',
  'decision',
  'markitdown',
]);

const tokenCount = (value: unknown) =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;

/** oMLX reports each model's limits and which it pins or has loaded; other servers refuse it and keep /models. */
async function statusLimits(
  base: string,
  headers: Record<string, string>,
  signal: AbortSignal,
  fetchImpl: typeof fetch,
): Promise<{ limits: Map<string, ReportedLimits>; ready: Set<string> }> {
  const limits = new Map<string, ReportedLimits>();
  const ready = new Set<string>();
  const pinned = new Set<string>();
  try {
    const response = await fetchImpl(`${base}/models/status`, { headers, signal, redirect: 'error' });
    if (!response.ok) return { limits, ready };
    const body = await response.json();
    for (const item of Array.isArray(body?.models) ? body.models : []) {
      if (typeof item?.id !== 'string') continue;
      const contextWindow = tokenCount(item.max_context_window),
        maxTokens = tokenCount(item.max_tokens);
      limits.set(item.id, { ...(contextWindow ? { contextWindow } : {}), ...(maxTokens ? { maxTokens } : {}) });
      if (item.pinned === true) pinned.add(item.id);
      if (item.loaded === true || item.is_loading === true) ready.add(item.id);
    }
  } catch {
    /* The listing stands without limits; the fixed defaults apply. */
  }
  return { limits, ready: pinned.size ? pinned : ready };
}

/**
 * The models Ollama or LM Studio say read images. Their model lists carry no such field, so each has its own call;
 * a model the server says nothing about, or a call that fails, stays text-only.
 */
const visionBudget = { callMs: 1500, totalMs: 6000, concurrent: 8 };

async function serverVision(
  preset: string,
  base: string,
  models: readonly FreeModel[],
  headers: Record<string, string>,
  fetchImpl: typeof fetch,
): Promise<string[]> {
  const root = base.replace(/\/v1$/, '');
  // Each call has its own short budget, so one slow answer costs only itself.
  const read = async (path: string, init: RequestInit = {}) => {
    const response = await fetchImpl(`${root}${path}`, {
      headers,
      signal: AbortSignal.timeout(visionBudget.callMs),
      redirect: 'error',
      ...init,
    });
    return response.ok ? response.json() : undefined;
  };
  try {
    if (preset === 'ollama') {
      // https://github.com/ollama/ollama/blob/main/docs/api.md#show-model-information, a few at a time; a model not
      // asked before the deadline stays text-only until the next probe.
      const queue = models.slice(0, 64).map(({ id }) => id);
      const deadline = Date.now() + visionBudget.totalMs;
      const found: string[] = [];
      const ask = async () => {
        for (let id = queue.shift(); id !== undefined && Date.now() < deadline; id = queue.shift()) {
          const body = await read('/api/show', {
            method: 'POST',
            headers: { ...headers, 'Content-Type': 'application/json' },
            body: JSON.stringify({ model: id }),
          }).catch(() => undefined);
          if (Array.isArray(body?.capabilities) && body.capabilities.includes('vision')) found.push(id);
        }
      };
      await Promise.all(Array.from({ length: visionBudget.concurrent }, ask));
      return found;
    }
    if (preset === 'lmstudio') {
      // https://lmstudio.ai/docs/developer/rest/list, then the older https://lmstudio.ai/docs/developer/rest/endpoints
      const listed = await read('/api/v1/models').catch(() => undefined);
      if (Array.isArray(listed?.models))
        return listed.models.flatMap((item: Record<string, any>) =>
          item?.capabilities?.vision === true
            ? [
                item.key,
                ...(Array.isArray(item.loaded_instances) ? item.loaded_instances.map((one: any) => one?.id) : []),
              ]
            : [],
        );
      const older = await read('/api/v0/models');
      return Array.isArray(older?.data)
        ? older.data.flatMap((item: Record<string, any>) => (item?.type === 'vlm' ? [item.id] : []))
        : [];
    }
  } catch {
    /* No answer means no images. */
  }
  return [];
}

export function freeModelsJson(target: RuntimeTarget, models: FreeModel[], host: Host = currentHost()) {
  const preset = apiPreset(target.apiProvider);
  if (preset?.tier !== 'free' || !preset.endpoint) throw new Error('未知免费来源。');
  const effort = new Set(
    preset.id === 'omlx' ? installedLocalModels(host).flatMap((model) => (model.effort ? [model.id] : [])) : [],
  );
  return {
    providers: {
      [preset.runtimeProvider]: {
        baseUrl: validateFreeBaseUrl(target.apiBaseUrl ?? preset.endpoint.baseUrl),
        api: preset.endpoint.api,
        apiKey: preset.local ? 'local' : '$PUGPORT_SOURCE_KEY',
        models: models.map(({ id, name, contextWindow, maxTokens, imageInput }) => ({
          id,
          name,
          reasoning: false,
          input: ['text'],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 32768,
          maxTokens: 4096,
          ...localModelEntry(target, { contextWindow, maxTokens, imageInput, effort: effort.has(id) }, host),
        })),
      },
    },
  };
}

export function syncFreeSourceConfig(target: RuntimeTarget, models: FreeModel[], host: Host = currentHost()) {
  if (!target.agentDir) throw new Error('免费来源缺少独立配置目录。');
  mkdirSync(target.agentDir, { recursive: true });
  writeFileSync(
    join(target.agentDir, 'models.json'),
    `${JSON.stringify(freeModelsJson(target, models, host), null, 2)}\n`,
  );
  // Verified against pi-coding-agent/docs/configuration.md and settings.md.
  if (!apiPreset(target.apiProvider)?.local)
    writeFileSync(
      join(target.agentDir, 'settings.json'),
      JSON.stringify({ retry: { enabled: false, provider: { maxRetries: 0 } } }, null, 2),
    );
}
