import { currentHost, type Host } from './host.ts';
import { localModelSources } from './local-models.ts';
import { localServerLauncher } from './local-servers.ts';

/** A model oMLX or Ollama has on this Mac, read from its folder: the server is never started to find out. */
export type InstalledLocalModel = {
  server: 'omlx' | 'ollama';
  /** The name its server lists it under. */
  id: string;
  bytes: number;
  images: boolean;
  /** The one its server is set to load first. */
  preferred: boolean;
  /** Its chat template takes a reasoning effort instead of an on/off switch. */
  effort: boolean;
};

/**
 * The largest model this Mac runs with room left for the system and the conversation: its weights plus about a fifth
 * for the context, within 70% of memory.
 */
export const localModelLimit = (totalBytes: number) => Math.floor((totalBytes * 0.7) / 1.2);

// Speech, search and draft models sit in the same folders and answer no chat.
const helperName = /embed|rerank|whisper|parakeet|(?:^|[-_/])(?:tts|asr|stt|dflash2?|eagle3?|draft)(?:[-_/.]|$)/i;

function json(host: Host, path: string): Record<string, any> | undefined {
  try {
    const value: unknown = JSON.parse(String(host.fs.readFileSync(path, 'utf8')));
    return value && typeof value === 'object' ? (value as Record<string, any>) : undefined;
  } catch {
    return undefined;
  }
}

function names(host: Host, path: string): string[] {
  try {
    return host.fs
      .readdirSync(path)
      .map(String)
      .filter((name) => !name.startsWith('.'));
  } catch {
    return [];
  }
}

function omlxModel(host: Host, folder: string, id: string): Omit<InstalledLocalModel, 'preferred'> | undefined {
  const files = names(host, folder);
  if (!files.includes('config.json') || files.includes('adapter_config.json') || helperName.test(id)) return;
  const weights = files.filter((file) => file.endsWith('.safetensors'));
  if (!weights.length) return;
  const config = json(host, host.path.join(folder, 'config.json'));
  const architectures = Array.isArray(config?.architectures) ? config.architectures.map(String) : [];
  if (architectures.length && !architectures.some((name) => /CausalLM|ConditionalGeneration/.test(name))) return;
  // A download still under way has its config and only some of its parts.
  const shards = json(host, host.path.join(folder, 'model.safetensors.index.json'))?.weight_map;
  if (shards && Object.values(shards).some((file) => !weights.includes(String(file)))) return;
  try {
    let template = '';
    if (files.includes('chat_template.jinja'))
      template = String(host.fs.readFileSync(host.path.join(folder, 'chat_template.jinja'), 'utf8'));
    return {
      server: 'omlx',
      id,
      bytes: weights.reduce((sum, file) => sum + host.fs.statSync(host.path.join(folder, file)).size, 0),
      images: !!config?.vision_config,
      effort: /\breasoning_effort\b/.test(template),
    };
  } catch {
    return;
  }
}

function omlxModels(host: Host): InstalledLocalModel[] {
  const home = host.path.join(host.home, '.omlx');
  const model = json(host, host.path.join(home, 'settings.json'))?.model;
  const listed = [...(Array.isArray(model?.model_dirs) ? model.model_dirs : []), model?.model_dir].filter(
    (path): path is string => typeof path === 'string' && host.path.isAbsolute(path),
  );
  const settings = json(host, host.path.join(home, 'model_settings.json'))?.models ?? {};
  const found = new Map<string, InstalledLocalModel>();
  const add = (folder: string, id: string) => {
    const value = found.has(id) ? undefined : omlxModel(host, folder, id);
    if (value)
      found.set(id, { ...value, preferred: settings[id]?.is_pinned === true || settings[id]?.is_default === true });
    return !!value;
  };
  for (const root of new Set(listed.length ? listed : [host.path.join(home, 'models')]))
    for (const name of names(host, root)) {
      const folder = host.path.join(root, name);
      // A model, or a publisher's folder with its models one level down.
      if (!add(folder, name)) for (const child of names(host, folder)) add(host.path.join(folder, child), child);
    }
  return [...found.values()];
}

function ollamaModels(host: Host): InstalledLocalModel[] {
  const root = host.path.join(host.env.OLLAMA_MODELS || host.path.join(host.home, '.ollama', 'models'), 'manifests');
  return names(host, root).flatMap((registry) =>
    names(host, host.path.join(root, registry)).flatMap((space) =>
      names(host, host.path.join(root, registry, space)).flatMap((model) =>
        names(host, host.path.join(root, registry, space, model)).flatMap((tag): InstalledLocalModel[] => {
          const layers = json(host, host.path.join(root, registry, space, model, tag))?.layers;
          const own = Array.isArray(layers) ? layers.filter((layer) => typeof layer?.size === 'number') : [];
          // A model Ollama sends to ollama.com has a manifest here but no weights.
          if (!own.some((layer) => String(layer.mediaType).endsWith('.model')) || helperName.test(model)) return [];
          const prefix = registry === 'registry.ollama.ai' ? '' : `${registry}/`;
          return [
            {
              server: 'ollama',
              id: `${prefix}${!prefix && space === 'library' ? '' : `${space}/`}${model}:${tag}`,
              bytes: own.reduce((sum, layer) => sum + layer.size, 0),
              images: own.some((layer) => String(layer.mediaType).endsWith('.projector')),
              preferred: false,
              effort: false,
            },
          ];
        }),
      ),
    ),
  );
}

/** The chat models on this Mac whose server PugPort can start, oMLX first. LM Studio's are known only while it runs. */
export function installedLocalModels(host: Host = currentHost()): InstalledLocalModel[] {
  if (!localModelSources(host)) return [];
  return [
    ...(localServerLauncher('omlx', host) ? omlxModels(host) : []),
    ...(localServerLauncher('ollama', host) ? ollamaModels(host) : []),
  ];
}
