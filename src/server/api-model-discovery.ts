import './platform/under-test.ts';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { getBuiltinModels, type BuiltinProvider } from '@earendil-works/pi-ai/providers/all';
import { apiPreset, metaModelIds, validateApiConnection } from '../shared/api-providers.ts';
import type { ModelInfo, RuntimeTarget } from '../shared/types.ts';
import { bestOpenAiImageModel, supportedOpenAiImageModel } from '../shared/image-generation.ts';
import { readModelAge, type MediaModelInfo } from '../shared/model-groups.ts';
import { openAiNonChatModel, probeFreeSource } from './free-sources.ts';
import { customApiLimits } from './platform/api-limits.ts';
import { currentHost, type Host } from './platform/host.ts';
import { testPath, underTest } from './platform/under-test.ts';

const day = 86_400_000;
const flights = new Map<string, Promise<void>>();
const attempts = new Map<string, number>();
/** images, videos: the platform's media models, kept apart from ids so they never enter the chat catalog. */
type ModelList = {
  preset: string;
  checkedAt: number;
  ids: string[];
  retired: string[];
  images?: string[];
  videos?: string[];
  /**
   * OpenAI's GPT Live voice models, kept out of ids so no chat picker offers them. Absent on lists written before
   * voice models were kept apart, and on lists synced from another computer: unknown, not "none".
   */
  voices?: string[];
  /** Other names the platform lists for its models (xAI), so a catalog id that is an alias still counts as listed. */
  aliases?: string[];
  /** Lists written before media models were kept lack this, so they refresh once instead of waiting a day. */
  media?: true;
};
const cacheFile = (target: RuntimeTarget) => join(target.agentDir!, 'model-list.json');
const validIds = (ids: unknown): ids is string[] =>
  Array.isArray(ids) &&
  ids.length <= 4000 &&
  ids.every((id) => typeof id === 'string' && id.length <= 256 && /^[a-zA-Z0-9][a-zA-Z0-9._:/-]*$/.test(id));

export function readApiModelList(target: RuntimeTarget): ModelList | undefined {
  if (!target.agentDir || (underTest() && !testPath(target.agentDir))) return;
  try {
    const list = JSON.parse(readFileSync(cacheFile(target), 'utf8'));
    if (
      list.preset === target.apiProvider &&
      Number.isFinite(list.checkedAt) &&
      validIds(list.ids) &&
      validIds(list.retired) &&
      (list.images === undefined || validIds(list.images)) &&
      (list.videos === undefined || validIds(list.videos)) &&
      (list.voices === undefined || validIds(list.voices)) &&
      (list.aliases === undefined || validIds(list.aliases))
    )
      return target.apiProvider === 'meta-model-api'
        ? { ...list, ids: list.ids.filter((id: string) => metaModelIds.includes(id)) }
        : target.apiProvider === 'openai'
          ? openAiChatList(list)
          : list;
  } catch {
    /* A missing or damaged cache is a catalog-only read. */
  }
}

/** A list written before voice and search models were kept apart still had them in ids: move them out on read. */
function openAiChatList(list: ModelList): ModelList {
  const ids = list.ids.filter((id) => !openAiNonChatModel(id));
  if (ids.length === list.ids.length) return list;
  const voices = new Set([...(list.voices ?? []), ...list.ids.filter((id) => openAiNonChatModel(id) === 'voice')]);
  return { ...list, ids, voices: [...voices] };
}

/**
 * The GPT Live voice models the card's key lists; undefined while the card has no list, or has one that never recorded
 * voice models, since neither proves the key cannot use them.
 */
export function apiVoiceModels(target: RuntimeTarget): string[] | undefined {
  const list = target.gateway === 'api' ? readApiModelList(target) : undefined;
  return list?.ids.length ? list.voices : undefined;
}

/**
 * Whether a catalog model is one the platform's own list names: exactly, as an alias the platform lists (xAI), or as
 * the undated alias of a dated snapshot it lists (claude-haiku-4-5 for claude-haiku-4-5-20251001).
 */
function listedBy(list: ModelList) {
  const names = new Set([...list.ids, ...(list.aliases ?? [])]);
  // An aggregator's vendor prefix (anthropic/) stays part of the name; readModelAge reads only what follows it.
  const undated = (id: string) => {
    const age = readModelAge(id);
    return { stamp: age.stamp, name: `${id.slice(0, id.lastIndexOf('/') + 1).toLowerCase()}${age.base}` };
  };
  const snapshots = new Set(
    list.ids.flatMap((id) => {
      const age = undated(id);
      return age.stamp ? [age.name] : [];
    }),
  );
  return (id: string) => {
    if (names.has(id)) return true;
    const age = undated(id);
    return !age.stamp && snapshots.has(age.name);
  };
}

/** Image models the card's platform listed for its key; only image generation reads these. */
export function apiImageModels(target: RuntimeTarget): string[] {
  return apiPreset(target.apiProvider)?.images ? (readApiModelList(target)?.images ?? []) : [];
}

/**
 * The card's image and video models for the picker's Image and Video groups. Image models run only where the platform
 * has an image API in PugPort (ApiPreset.images); video models have no endpoint in PugPort yet, so they are listed but
 * not selectable.
 */
export function apiMediaModels(target: RuntimeTarget): MediaModelInfo[] {
  const preset = apiPreset(target.apiProvider);
  if (target.gateway !== 'api' || !preset?.endpoint || preset.tier === 'free' || preset.id === 'custom-api') return [];
  const list = readApiModelList(target);
  const entry = (id: string, modality: MediaModelInfo['modality'], supported: boolean): MediaModelInfo => ({
    id: `${preset.runtimeProvider}/${id}`,
    label: id,
    modality,
    ...(supported ? {} : { unsupported: true as const }),
  });
  const images = [...(list?.images ?? [])].sort((a, b) => a.localeCompare(b));
  const best = bestOpenAiImageModel(images);
  return [
    // The model PugPort would pick first leads its group.
    ...(best ? [best] : []),
    ...images.filter((id) => id !== best),
  ]
    .map((id) => entry(id, 'image', preset.images === 'openai-images' && supportedOpenAiImageModel(id)))
    .concat([...(list?.videos ?? [])].sort((a, b) => a.localeCompare(b)).map((id) => entry(id, 'video', false)));
}

export function apiConnectionModel(target: RuntimeTarget, host: Host = currentHost()) {
  const connection = validateApiConnection(target.apiConnection);
  const limits = customApiLimits(connection, host);
  return {
    provider: apiPreset('custom-api')!.runtimeProvider,
    id: connection.model,
    name: connection.model,
    api: connection.protocol,
    baseUrl: connection.baseUrl,
    reasoning: false,
    input: ['text'],
    contextWindow: limits.contextWindow,
    maxTokens: limits.maxTokens,
    cost: {
      input: connection.price?.input ?? 0,
      output: connection.price?.output ?? 0,
      cacheRead: connection.price?.input ?? 0,
      cacheWrite: (connection.price?.input ?? 0) * 2,
    },
  };
}

export const apiCatalog = (target: RuntimeTarget) => {
  const preset = apiPreset(target.apiProvider)!;
  if (preset.id === 'custom-api') return [apiConnectionModel(target)];
  if (preset.id === 'meta-model-api')
    return metaModelIds.map((id) => ({
      provider: preset.runtimeProvider,
      id,
      name: id,
      api: preset.endpoint!.api,
      baseUrl: preset.endpoint!.baseUrl,
      reasoning: false,
      input: ['text'],
      // shortcut: limits are unverified; reuse custom API limits until official limits are confirmed.
      contextWindow: 32768,
      maxTokens: 4096,
      cost: {
        input: id === 'muse-wonder-1.0' ? 4 : 1.25,
        output: id === 'muse-wonder-1.0' ? 20 : 4.25,
        cacheRead: id === 'muse-wonder-1.0' ? 0.2 : 0.15,
        // Pi's unknown cache-write placeholder, not a verified Meta price.
        cacheWrite: 0,
      },
    }));
  return getBuiltinModels(preset.runtimeProvider as BuiltinProvider);
};

export function mergeApiModels(target: RuntimeTarget, models: ModelInfo[]): ModelInfo[] {
  const preset = apiPreset(target.apiProvider);
  if (preset?.id === 'custom-api') {
    const connection = validateApiConnection(target.apiConnection);
    const id = `${preset.runtimeProvider}/${connection.model}`;
    return models
      .filter((model) => model.id === id)
      .map(({ price: _price, priceSource: _source, ...model }) => ({
        ...model,
        efforts: ['off'],
        ...(connection.price ? { price: connection.price, priceSource: 'user-estimate' as const } : {}),
      }));
  }
  if (!preset?.endpoint || preset.tier === 'free') return models;
  const list = readApiModelList(target);
  const prefix = `${preset.runtimeProvider}/`;
  const catalog = new Set(apiCatalog(target).map((model) => `${prefix}${model.id}`));
  const retired = new Set(list?.retired.map((id) => `${prefix}${id}`));
  const current = models.filter((model) => catalog.has(model.id) && !retired.has(model.id));
  // Most platforms drop a delisted model from their list instead of dating its shutdown, so once the key's own list
  // is in, a catalog model it no longer names is hidden too. Without a list (not loaded, failed, offline) the catalog
  // stands; a list that names none of the catalog uses other ids, not a key that may call nothing.
  const listed = list?.ids.length ? listedBy(list) : undefined;
  const named = listed && current.filter((model) => listed(model.id.slice(prefix.length)));
  const known = named?.length ? named : current;
  return [
    ...known,
    ...(list?.ids ?? []).flatMap((id): ModelInfo[] => {
      const fullId = `${preset.runtimeProvider}/${id}`;
      return catalog.has(fullId) || retired.has(fullId)
        ? []
        : [{ id: fullId, label: id, efforts: [], discovered: true }];
    }),
  ];
}

/** A paid key lists only what it may call, so an automatic pick must stay inside that list. */
export function keyListedModels(target: RuntimeTarget, models: ModelInfo[]): ModelInfo[] {
  const preset = apiPreset(target.apiProvider);
  const list =
    target.gateway === 'api' && preset?.endpoint && preset.tier !== 'free' && preset.id !== 'custom-api'
      ? readApiModelList(target)
      : undefined;
  if (!preset || !list?.ids.length) return models;
  const listed = listedBy(list);
  const prefix = `${preset.runtimeProvider}/`;
  const narrowed = mergeApiModels(target, models).filter(
    (model) => model.id.startsWith(prefix) && listed(model.id.slice(prefix.length)),
  );
  return narrowed.length ? narrowed : models;
}

/** A corrected key must not inherit the old key's cooldown or pending result. */
export function clearApiModelList(target: RuntimeTarget): void {
  if (!target.agentDir || (underTest() && !testPath(target.agentDir))) return;
  const file = cacheFile(target);
  rmSync(file, { force: true });
  attempts.delete(file);
  flights.delete(file);
}

/** Per-card cache includes failed attempts, so a bad key cannot cause repeated daily requests. */
export function refreshApiModelList(
  target: RuntimeTarget,
  key: string | undefined,
  fetchImpl: typeof fetch = fetch,
  now = Date.now(),
): Promise<void> {
  const preset = apiPreset(target.apiProvider);
  if (!target.agentDir || !preset?.endpoint || preset.tier === 'free' || !key) return Promise.resolve();
  if (underTest() && !testPath(target.agentDir)) return Promise.resolve();
  const file = cacheFile(target);
  const pending = flights.get(file);
  if (pending) return pending;
  const cached = readApiModelList(target);
  const checkedAt = attempts.get(file) ?? cached?.checkedAt;
  if (checkedAt !== undefined && now >= checkedAt && now - checkedAt < day && (cached?.media || attempts.has(file)))
    return Promise.resolve();
  attempts.set(file, now);
  const task = probeFreeSource(target, key, fetchImpl)
    .then((result) => {
      if (flights.get(file) !== task) return;
      const list: ModelList = {
        preset: preset.id,
        checkedAt: now,
        ids: result.error ? (cached?.ids ?? []) : result.models.map((model) => model.id),
        retired: result.error ? (cached?.retired ?? []) : (result.retiredIds ?? []),
        ...(result.error ? (cached?.media ? { media: true as const } : {}) : { media: true as const }),
        ...((result.error ? cached?.images : result.imageModelIds)?.length
          ? { images: result.error ? cached!.images : result.imageModelIds }
          : {}),
        ...((result.error ? cached?.videos : result.videoModelIds)?.length
          ? { videos: result.error ? cached!.videos : result.videoModelIds }
          : {}),
        // An empty list is kept: it records that this key lists no voice model, unlike an absent one.
        ...((result.error ? cached?.voices : result.voiceModelIds)
          ? { voices: result.error ? cached!.voices : result.voiceModelIds }
          : {}),
        ...((result.error ? cached?.aliases : result.aliasIds)?.length
          ? { aliases: result.error ? cached!.aliases : result.aliasIds }
          : {}),
      };
      mkdirSync(target.agentDir!, { recursive: true });
      writeFileSync(file, `${JSON.stringify(list)}\n`, 'utf8');
    })
    .catch(() => undefined)
    .finally(() => {
      if (flights.get(file) === task) flights.delete(file);
    });
  flights.set(file, task);
  return task;
}
