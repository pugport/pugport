import { z } from 'zod';
import { modReminderSchema, type ModReminder } from '../../shared/mod-reminders';
import {
  MOD_APPROVAL_PERMISSIONS,
  modManifestV2Schema,
  validateModeState,
  type ModManifestV2,
  type ModPermission,
} from '../../shared/mods-manifest';
import { modDataMethodSchemas, modDataPermission, type ModDataMethod } from '../../shared/mod-data';
import type { ModDataHost } from './mod-data-host';
import { modRunRequestSchema, type ModRunView } from '../../shared/conversation-modes';
import { registerUiUpdateBlocker } from '../ui-update-guard';
import { MOD_TOOL_ERROR_MAX, MOD_TOOL_RESULT_MAX_BYTES, type ModToolSettle } from '../../shared/mod-tools';
import { MOD_DIAGNOSTIC_TEXT_MAX, type ModDiagnostic } from '../../shared/mod-debug';
import {
  MOD_VOICE_INSTRUCTIONS_MAX,
  MOD_VOICE_SPEAK_MAX,
  type ModVoiceEvent,
  type ModVoiceOptions,
  type ModVoiceLiveUnavailable,
  type ModVoiceProvider,
  type ModVoiceSession,
} from './mod-voice';
export type ModVoiceStatus = {
  provider: ModVoiceProvider;
  available: boolean;
  /** A local system voice session could start, independent of GPT Live. */
  localAvailable: boolean;
  gptLive: { available: boolean; reason?: ModVoiceLiveUnavailable };
};

export const MOD_BRIDGE_MAX_BYTES = 600 * 1024;
export const MOD_BRIDGE_MAX_IN_FLIGHT = 16;
export const MOD_UI_SPEAK_MAX = 300;
export const MOD_UI_SPEAK_RATE_MIN = 0.5;
export const MOD_UI_SPEAK_RATE_MAX = 1.2;
export const MOD_UI_SPEAK_LIMIT = 10;
export const MOD_UI_SPEAK_WINDOW_MS = 10_000;
/** BCP-47 (RFC 5646) tag in any case: language[-script][-region](-variant)*(-extension)*[-x-private]. */
export const MOD_LANGUAGE_TAG =
  /^[a-z]{2,3}(?:-[a-z]{4})?(?:-(?:[a-z]{2}|\d{3}))?(?:-(?:[a-z\d]{5,8}|\d[a-z\d]{3}))*(?:-[a-wyz\d](?:-[a-z\d]{2,8})+)*(?:-x(?:-[a-z\d]{1,8})+)?$/i;
const pageHidden = () => typeof document !== 'undefined' && document.hidden;
const empty = z.object({}).strict();
/** JSON text, not a value: its size is known before anything parses it. */
const toolResult = z
  .object({
    type: z.literal('tool-result'),
    callId: z.string().max(100),
    json: z.string().optional(),
    error: z.string().optional(),
  })
  .strict();
const tokens = z.record(z.string().max(80), z.string().max(200));
const theme = z.enum(['light', 'dark']);
const state = z.object({ revision: z.number().int().nonnegative(), values: z.record(z.string(), z.string()) }).strict();
const info = z
  .object({
    apiVersion: z.literal(2),
    hostVersion: z.string().max(100),
    locale: z.string().max(40),
    theme,
    tokens,
    slot: z.enum(['mainView', 'rightPanel', 'sidebarPanel']),
    layout: z.enum(['workspace', 'panel', 'sidebar']),
    conversation: z.object({ id: z.string().max(200), title: z.string().max(1000) }).strict(),
    project: z
      .object({ id: z.string().max(200), name: z.string().max(1000) })
      .strict()
      .optional(),
  })
  .strict();
export type ModHostInfo = z.infer<typeof info>;
export type ModState = z.infer<typeof state>;
const message = z
  .object({
    id: z.string().max(200),
    role: z.enum(['user', 'assistant', 'system', 'tool']),
    content: z.string(),
    createdAt: z.string().max(100),
    attachments: z
      .array(z.object({ name: z.string().max(1000), kind: z.string().max(100) }).strict())
      .max(200)
      .optional(),
  })
  .strict();
export type ModMessage = z.infer<typeof message>;
export type ModHostContext = {
  conversationId: string;
  modId: string;
  version: string;
  instanceId: string;
  manifest: ModManifestV2;
  isCurrent(): boolean;
  info(): ModHostInfo;
  getState(): Promise<ModState>;
  setState(values: Record<string, string>, expectedRevision: number): Promise<ModState>;
  messages(): readonly ModMessage[];
  insert(text: string, mode: 'append' | 'replace'): void;
  chat?(open: boolean): void;
  toggleChat?(): void;
  notify(title: string, message: string): void;
  /** One-shot local pronunciation playback (no microphone, no API spend). */
  speak?: {
    speak(text: string, language: string, rate: number): void;
    cancel(): void;
  };
  /** Declared permissions this binding may use now; approval permissions only after the user approved them. */
  granted?(): readonly ModPermission[];
  reminder?: {
    get(): Promise<{ reminder: ModReminder | null }>;
    set(reminder: ModReminder | null): Promise<{}>;
  };
  runModel?(input: ModModelRun): Promise<{ runId: string }>;
  cancelModel?(runId: string): Promise<void>;
  /** Mod-owned storage, bank connections and file import; each method checks its own permission. */
  data?: ModDataHost;
  voice?: {
    /** The provider a start would use now, and whether any voice is available at all. */
    status(): Promise<ModVoiceStatus>;
    start(options: ModVoiceOptions, emit: (event: ModVoiceEvent) => void): Promise<ModVoiceSession | undefined>;
  };
  /** Debug channel: frame errors and console lines, and every request the bridge refused. */
  diagnostic?(entry: ModDiagnostic): void;
};
/** What the frame's shim posts; the host stamps its own time. */
const diag = z
  .object({
    pugport: z.literal(2),
    type: z.literal('diag'),
    level: z.enum(['error', 'warn', 'log']),
    text: z.string().max(4000),
    at: z.number(),
    dropped: z.number().int().positive().max(100000).optional(),
  })
  .strict();
const modelRun = modRunRequestSchema.omit({ instanceId: true });
export type ModModelRun = z.infer<typeof modelRun>;
export type ModPort = {
  postMessage(message: unknown): void;
  onmessage: ((event: MessageEvent) => void) | null;
  start(): void;
  close(): void;
};
const errors = {
  E_INVALID: 'Invalid request.',
  E_PERMISSION: 'Permission is not declared.',
  E_CONFLICT: 'State revision changed.',
  E_UNAVAILABLE: 'Mod is unavailable.',
  E_LIMIT: 'Request limit exceeded.',
} as const;
type ErrorCode = keyof typeof errors;
export class ModBridgeError extends Error {
  constructor(readonly code: ErrorCode) {
    super(errors[code]);
  }
}
const schemas = {
  'host.info': empty,
  'state.get': empty,
  'state.set': z
    .object({ values: z.record(z.string(), z.string()), expectedRevision: z.number().int().nonnegative() })
    .strict(),
  'messages.list': z
    .object({ limit: z.number().int().min(1).max(200).optional(), before: z.string().max(200).optional() })
    .strict(),
  'composer.insert': z.object({ text: z.string().max(16000), mode: z.enum(['append', 'replace']) }).strict(),
  'ui.setDirty': z.object({ dirty: z.boolean() }).strict(),
  'ui.chat': z.object({ open: z.boolean() }).strict(),
  'ui.notify': z.object({ message: z.string().min(1).max(200) }).strict(),
  'ui.speak': z
    .object({
      text: z.string().trim().min(1).max(MOD_UI_SPEAK_MAX),
      language: z.string().max(35).regex(MOD_LANGUAGE_TAG).optional(),
      rate: z.number().finite().min(MOD_UI_SPEAK_RATE_MIN).max(MOD_UI_SPEAK_RATE_MAX).optional(),
    })
    .strict(),
  'reminder.get': empty,
  'reminder.set': z.object({ reminder: modReminderSchema.nullable() }).strict(),
  'model.run': modelRun,
  'model.cancel': z.object({ runId: z.string().min(1).max(200) }).strict(),
  'voice.status': empty,
  'voice.start': z
    .object({
      language: z
        .string()
        .max(35)
        .regex(/^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/)
        .optional(),
      endSilenceMs: z.number().int().min(400).max(3000).optional(),
      provider: z.enum(['gpt-live', 'local']).optional(),
      instructions: z.string().max(MOD_VOICE_INSTRUCTIONS_MAX).optional(),
      maxMinutes: z.number().min(1).max(30).optional(),
      maxCostUsd: z.number().min(0.05).max(100).optional(),
      voice: z
        .string()
        .max(40)
        .regex(/^[a-z]+$/)
        .optional(),
    })
    .strict(),
  'voice.speak': z
    .object({ sessionId: z.string().max(100), text: z.string().min(1).max(MOD_VOICE_SPEAK_MAX) })
    .strict(),
  'voice.interrupt': z.object({ sessionId: z.string().max(100) }).strict(),
  'voice.instruct': z
    .object({ sessionId: z.string().max(100), text: z.string().min(1).max(MOD_VOICE_SPEAK_MAX) })
    .strict(),
  'voice.stop': z.object({ sessionId: z.string().max(100) }).strict(),
  ...modDataMethodSchemas,
};
const sessionEvent = { sessionId: z.string().max(100), seq: z.number().int().positive() };
const voiceEvent = z.discriminatedUnion('kind', [
  z
    .object({
      ...sessionEvent,
      kind: z.literal('state'),
      state: z.enum(['listening', 'hearing', 'speaking', 'stopped']),
      provider: z.enum(['gpt-live', 'local']),
      reason: z
        .enum(['mod', 'user', 'hidden', 'detached', 'idle', 'error', 'limit', 'interrupted', 'fallback', 'switched'])
        .optional(),
    })
    .strict(),
  z
    .object({
      ...sessionEvent,
      kind: z.literal('transcript'),
      turn: z.number().int().positive(),
      role: z.enum(['user', 'assistant']),
      text: z.string().max(20000),
      final: z.boolean(),
    })
    .strict(),
  z.object({ ...sessionEvent, kind: z.literal('error'), code: z.enum(['E_MIC', 'E_RECOGNITION']) }).strict(),
  z
    .object({
      ...sessionEvent,
      kind: z.literal('usage'),
      provider: z.enum(['gpt-live', 'local']),
      seconds: z.number().nonnegative(),
      costUsd: z.number().nonnegative(),
    })
    .strict(),
]);
const events = {
  ready: empty,
  state,
  messages: z.object({ count: z.number().int().nonnegative(), lastId: z.string().max(200).optional() }).strict(),
  run: z.object({ running: z.boolean() }).strict(),
  theme: z.object({ theme, tokens }).strict(),
  visibility: z.object({ visible: z.boolean() }).strict(),
  chat: z.object({ open: z.boolean() }).strict(),
  detached: empty,
  model: z
    .object({
      runId: z.string().max(200),
      status: z.enum(['completed', 'failed', 'cancelled']),
      text: z.string().optional(),
      error: z.enum(['E_FAILED', 'E_FORMAT', 'E_LIMIT', 'E_CANCELLED']).optional(),
      saveTo: z.string().max(40).optional(),
    })
    .strict(),
  voice: voiceEvent,
  connections: z
    .object({
      connections: z
        .array(
          z
            .object({
              id: z.string().max(100),
              provider: z.literal('plaid'),
              environment: z.enum(['sandbox', 'production']),
              institution: z
                .object({ id: z.string().max(200), name: z.string().max(200) })
                .strict()
                .optional(),
              status: z.enum(['connected', 'syncing', 'reauth_required', 'error', 'disconnected']),
              lastSyncedAt: z.string().max(40).optional(),
              lastAttemptAt: z.string().max(40).optional(),
              nextSyncAt: z.string().max(40).optional(),
              error: z
                .object({ code: z.string().max(100), message: z.string().max(500) })
                .strict()
                .optional(),
              products: z.array(z.string().max(40)).max(20),
            })
            .strict(),
        )
        .max(50),
    })
    .strict(),
};
/** The `model` event a settled run becomes. */
export function modelEvent(run: ModRunView) {
  return {
    runId: run.id,
    status: run.status,
    ...(run.text !== undefined ? { text: run.text } : {}),
    ...(run.error ? { error: run.error } : {}),
    ...(run.saveTo ? { saveTo: run.saveTo } : {}),
  };
}
export type ModHostEvent = keyof typeof events;
export const modEventSchemas = events;
const manifests = new Map<string, ModManifestV2>();
const notices = new Map<string, number[]>();
const speaks = new Map<string, number[]>();
/** Installed versions are immutable; eviction only drops a parsed copy, never live capabilities. */
export function invalidateModManifestCache(id?: string): void {
  for (const key of manifests.keys()) if (!id || key.startsWith(`${id}@`)) manifests.delete(key);
}
export function cachedModManifest(manifest: ModManifestV2): ModManifestV2 {
  const key = `${manifest.id}@${manifest.version}`;
  let value = manifests.get(key);
  if (!value) {
    value = modManifestV2Schema.parse(manifest);
    if (manifests.size >= 200) manifests.delete(manifests.keys().next().value!);
    manifests.set(key, value);
  }
  return value;
}
function bounded(value: unknown): boolean {
  const seen = new Set<object>();
  let bytes = 0;
  let nodes = 0;
  const add = (count: number) => (bytes += count) <= MOD_BRIDGE_MAX_BYTES;
  const string = (text: string) => {
    if (!add(2)) return false;
    for (let i = 0; i < text.length; i++) {
      const char = text.charCodeAt(i);
      let size = char < 0x20 ? (char === 8 || char === 9 || char === 10 || char === 12 || char === 13 ? 2 : 6) : 1;
      if (char === 34 || char === 92) size = 2;
      else if (
        char >= 0xd800 &&
        char <= 0xdbff &&
        i + 1 < text.length &&
        text.charCodeAt(i + 1) >= 0xdc00 &&
        text.charCodeAt(i + 1) <= 0xdfff
      ) {
        size = 4;
        i++;
      } else if (char >= 0xd800 && char <= 0xdfff) size = 6;
      else if (char >= 0x800) size = 3;
      else if (char >= 0x80) size = 2;
      if (!add(size)) return false;
    }
    return true;
  };
  const visit = (item: unknown, depth: number): boolean => {
    if (++nodes > 100000 || depth > 20) return false;
    if (typeof item === 'string') return string(item);
    if (item === null) return add(4);
    if (typeof item === 'boolean') return add(item ? 4 : 5);
    if (typeof item === 'number') return add(JSON.stringify(item).length);
    if (!item || typeof item !== 'object' || seen.has(item)) return false;
    seen.add(item);
    if (!add(2)) return false;
    if (Array.isArray(item)) {
      for (let i = 0; i < item.length; i++) {
        if ((i > 0 && !add(1)) || !visit(item[i], depth + 1)) return false;
      }
    } else {
      if (Object.getPrototypeOf(item) !== Object.prototype && Object.getPrototypeOf(item) !== null) return false;
      let first = true;
      for (const key in item) {
        if (!Object.hasOwn(item, key)) continue;
        if ((!first && !add(1)) || !string(key) || !add(1) || !visit((item as Record<string, unknown>)[key], depth + 1))
          return false;
        first = false;
      }
    }
    return true;
  };
  try {
    return visit(value, 0);
  } catch {
    return false;
  }
}
export function isModBridgePayloadBounded(value: unknown): boolean {
  return bounded(value);
}

function errorCode(error: unknown): ErrorCode {
  const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
  return typeof code === 'string' && Object.hasOwn(errors, code) ? (code as ErrorCode) : 'E_UNAVAILABLE';
}

/** Each port is a revocable capability for exactly one captured conversation binding. */
export function createModHostBridge(
  context: ModHostContext,
  hooks: { voiceChanged?(provider: ModVoiceProvider | undefined): void } = {},
) {
  const manifest = cachedModManifest(context.manifest);
  const binding = [context.conversationId, context.modId, context.version, context.instanceId].join('\0');
  let port: ModPort | undefined;
  let generation = 0;
  let detached = false;
  let dirty = false;
  let unblock: (() => void) | undefined;
  let pending = new Set<string>();
  let voice: ModVoiceSession | undefined;
  /** Held while voice.start awaits the devices, so ui.speak cannot slip in before the session exists. */
  let voiceStarting = false;
  let visible = true;
  let spoken = false;
  const stopVoice = (reason: 'user' | 'hidden' | 'detached') => voice?.stop(reason);
  const stopSpeak = () => {
    if (!spoken) return;
    spoken = false;
    context.speak?.cancel();
  };
  const current = () =>
    !detached &&
    context.isCurrent() &&
    manifest.id === context.modId &&
    manifest.version === context.version &&
    binding === [context.conversationId, context.modId, context.version, context.instanceId].join('\0');
  function send(target: ModPort, value: unknown) {
    try {
      target.postMessage(value);
    } catch {
      /* A removed frame no longer has a receiver. */
    }
  }
  function fail(target: ModPort, id: string, code: ErrorCode) {
    send(target, { type: 'response', id, error: { code, message: errors[code] } });
  }
  let watching: ReturnType<typeof setInterval> | undefined;
  /** A light poll while connected tells the Mod when a connection's status or data time changes. */
  function watchConnections() {
    if (
      !context.data ||
      !manifest.permissions?.includes('connections:read') ||
      !context.granted?.().includes('connections:read')
    )
      return;
    let last: string | undefined;
    const check = async () => {
      try {
        const connections = await context.data!.connections();
        const text = JSON.stringify(connections);
        if (last !== undefined && text !== last) emit('connections', { connections });
        last = text;
      } catch {
        /* The next check retries. */
      }
    };
    void check();
    watching = setInterval(() => void check(), 5000);
  }
  /** Tool calls the frame is running, by the id its answer must carry. */
  const toolCalls = new Map<string, (outcome: ModToolSettle) => void>();
  /** Runs the author's handler for one declared tool. The host started this call; the frame can only answer it. */
  function callTool(name: string, args: Record<string, unknown>, timeoutMs: number): Promise<ModToolSettle> {
    if (!port || !current()) return Promise.resolve({ ok: false, code: 'E_UNAVAILABLE' });
    const target = port;
    const callId = crypto.randomUUID();
    return new Promise((resolve) => {
      const finish = (outcome: ModToolSettle) => {
        clearTimeout(timer);
        toolCalls.delete(callId);
        resolve(outcome);
      };
      const timer = setTimeout(() => finish({ ok: false, code: 'E_TIMEOUT' }), timeoutMs);
      toolCalls.set(callId, finish);
      // Another window may have saved since this frame last heard; the port keeps order, so the handler sees it first.
      void Promise.resolve()
        .then(() => context.getState())
        .then(
          (value) => {
            if (!toolCalls.has(callId)) return;
            if (value.revision > seenRevision) emit('state', value);
            send(target, { type: 'tool', callId, name, args });
          },
          () => finish({ ok: false, code: 'E_UNAVAILABLE' }),
        );
    });
  }
  function toolAnswer({ callId, json, error }: z.infer<typeof toolResult>) {
    const finish = toolCalls.get(callId);
    if (!finish) return;
    if (json === undefined)
      return finish({ ok: false, code: 'E_TOOL', message: (error ?? '').slice(0, MOD_TOOL_ERROR_MAX) });
    if (new TextEncoder().encode(json).length > MOD_TOOL_RESULT_MAX_BYTES)
      return finish({ ok: false, code: 'E_LIMIT' });
    try {
      finish({ ok: true, result: JSON.parse(json) });
    } catch {
      finish({ ok: false, code: 'E_TOOL', message: 'The handler did not return JSON.' });
    }
  }
  function clean() {
    for (const finish of [...toolCalls.values()]) finish({ ok: false, code: 'E_UNAVAILABLE' });
    stopVoice('detached');
    stopSpeak();
    clearInterval(watching);
    watching = undefined;
    generation++;
    if (port) {
      for (const id of pending) fail(port, id, 'E_UNAVAILABLE');
      send(port, { type: 'event', event: 'detached', data: {} });
      port.onmessage = null;
      port.close();
      port = undefined;
    }
    pending = new Set();
    dirty = false;
    unblock?.();
    unblock = undefined;
  }
  function permission(name: ModPermission) {
    if (!manifest.permissions?.includes(name)) throw new ModBridgeError('E_PERMISSION');
    if (MOD_APPROVAL_PERMISSIONS.includes(name) && !context.granted?.().includes(name))
      throw new ModBridgeError('E_PERMISSION');
  }
  function session(id: string) {
    if (!voice || voice.id !== id) throw new ModBridgeError('E_INVALID');
    return voice;
  }
  function checkedState(value: unknown): ModState {
    const result = state.parse(value);
    result.values = validateModeState(manifest, result.values);
    return result;
  }
  async function dispatch(method: keyof typeof schemas, input: unknown): Promise<unknown> {
    if (Object.hasOwn(modDataMethodSchemas, method)) {
      permission(modDataPermission(method as ModDataMethod));
      if ((method === 'connections.authorize' || method === 'connections.reconnect') && !visible)
        throw new ModBridgeError('E_UNAVAILABLE');
      if (!context.data) throw new ModBridgeError('E_UNAVAILABLE');
      return context.data.call(method as ModDataMethod, input as Record<string, unknown>, () => current() && visible);
    }
    switch (method) {
      case 'host.info': {
        const result = info.parse(context.info());
        if (result.conversation.id !== context.conversationId) throw new ModBridgeError('E_UNAVAILABLE');
        return result;
      }
      case 'state.get':
        return delivered(await context.getState());
      case 'state.set': {
        const args = schemas[method].parse(input);
        let values: Record<string, string>;
        try {
          values = validateModeState(manifest, args.values);
        } catch {
          throw new ModBridgeError('E_INVALID');
        }
        return delivered(await context.setState(values, args.expectedRevision));
      }
      case 'messages.list': {
        permission('chat:read');
        const args = schemas[method].parse(input);
        const all = context.messages();
        const end = args.before ? all.findIndex((item) => item.id === args.before) : all.length;
        if (end < 0) throw new ModBridgeError('E_INVALID');
        return all.slice(Math.max(0, end - (args.limit ?? 200)), end).map((item) =>
          message.parse({
            id: item.id,
            role: item.role,
            content: item.content,
            createdAt: item.createdAt,
            ...(item.attachments ? { attachments: item.attachments.map(({ name, kind }) => ({ name, kind })) } : {}),
          }),
        );
      }
      case 'composer.insert': {
        permission('composer:draft');
        const args = schemas[method].parse(input);
        context.insert(args.text, args.mode);
        return {};
      }
      case 'ui.setDirty': {
        dirty = schemas[method].parse(input).dirty;
        if (!unblock) unblock = registerUiUpdateBlocker(() => dirty && current());
        return {};
      }
      case 'ui.chat': {
        if (!visible || context.info().layout !== 'workspace' || !context.chat)
          throw new ModBridgeError('E_UNAVAILABLE');
        context.chat(schemas[method].parse(input).open);
        return {};
      }
      case 'ui.notify': {
        const { message: text } = schemas[method].parse(input);
        const now = Date.now();
        for (const [id, times] of notices) if (times.every((time) => now - time >= 10000)) notices.delete(id);
        const times = (notices.get(manifest.id) ?? []).filter((time) => now - time < 10000);
        if (times.length >= 3) throw new ModBridgeError('E_LIMIT');
        notices.set(manifest.id, [...times, now]);
        context.notify(manifest.title, text);
        return {};
      }
      case 'ui.speak': {
        const args = schemas[method].parse(input);
        if (!visible || pageHidden() || !context.speak || voice || voiceStarting)
          throw new ModBridgeError('E_UNAVAILABLE');
        const now = Date.now();
        for (const [id, times] of speaks)
          if (times.every((time) => now - time >= MOD_UI_SPEAK_WINDOW_MS)) speaks.delete(id);
        const times = (speaks.get(manifest.id) ?? []).filter((time) => now - time < MOD_UI_SPEAK_WINDOW_MS);
        if (times.length >= MOD_UI_SPEAK_LIMIT) throw new ModBridgeError('E_LIMIT');
        speaks.set(manifest.id, [...times, now]);
        spoken = true;
        context.speak.cancel();
        context.speak.speak(args.text, args.language ?? 'en-US', args.rate ?? 1);
        return {};
      }
      case 'reminder.get':
      case 'reminder.set': {
        permission('reminder:set');
        if (!context.reminder) throw new ModBridgeError('E_UNAVAILABLE');
        return method === 'reminder.get'
          ? context.reminder.get()
          : context.reminder.set(schemas['reminder.set'].parse(input).reminder);
      }
      case 'model.run': {
        permission('model:run');
        if (!context.runModel) throw new ModBridgeError('E_UNAVAILABLE');
        return context.runModel(schemas[method].parse(input));
      }
      case 'model.cancel': {
        permission('model:run');
        if (!context.cancelModel) throw new ModBridgeError('E_UNAVAILABLE');
        await context.cancelModel(schemas[method].parse(input).runId);
        return {};
      }
      case 'voice.status': {
        permission('voice:session');
        return (
          (await context.voice?.status().catch(() => undefined)) ?? {
            provider: 'local',
            available: false,
            localAvailable: false,
            gptLive: { available: false },
          }
        );
      }
      case 'voice.start': {
        permission('voice:session');
        const options = schemas[method].parse(input);
        // The microphone only runs while the user can see the Mod; one session per frame.
        if (!context.voice || !visible) throw new ModBridgeError('E_UNAVAILABLE');
        if (voice || voiceStarting) throw new ModBridgeError('E_LIMIT');
        stopSpeak();
        let started: ModVoiceSession | undefined;
        voiceStarting = true;
        try {
          started = await context.voice.start(options, (event) => {
            if (event.kind === 'state' && event.state === 'stopped' && voice?.id === event.sessionId) {
              voice = undefined;
              hooks.voiceChanged?.(undefined);
            } else if (event.kind === 'state' && voice?.id === event.sessionId) hooks.voiceChanged?.(event.provider);
            emit('voice', event);
          });
        } catch {
          throw new ModBridgeError('E_UNAVAILABLE');
        } finally {
          voiceStarting = false;
        }
        if (!started) throw new ModBridgeError('E_LIMIT');
        if (!current() || !visible || voice) {
          started.stop('detached');
          throw new ModBridgeError('E_UNAVAILABLE');
        }
        voice = started;
        hooks.voiceChanged?.(started.provider());
        return { sessionId: started.id, provider: started.provider() };
      }
      case 'voice.speak': {
        permission('voice:session');
        const args = schemas[method].parse(input);
        session(args.sessionId).speak(args.text);
        return {};
      }
      case 'voice.instruct': {
        permission('voice:session');
        const args = schemas[method].parse(input);
        const live = session(args.sessionId);
        // Only GPT Live has a model to steer; a local session answers through model.run and speak.
        if (live.provider() !== 'gpt-live') throw new ModBridgeError('E_INVALID');
        live.instruct(args.text);
        return {};
      }
      case 'voice.interrupt': {
        permission('voice:session');
        session(schemas[method].parse(input).sessionId).interrupt();
        return {};
      }
      case 'voice.stop': {
        permission('voice:session');
        const { sessionId } = schemas[method].parse(input);
        // Stopping is idempotent: an ended session is already stopped.
        if (voice?.id === sessionId) voice.stop('mod');
        return {};
      }
    }
  }
  /** The newest saved state this frame knows. */
  let seenRevision = -1;
  function delivered(value: unknown) {
    const next = checkedState(value);
    seenRevision = Math.max(seenRevision, next.revision);
    return next;
  }
  function emit(event: ModHostEvent, data: unknown) {
    if (event === 'visibility' && data && typeof data === 'object' && 'visible' in data) {
      visible = data.visible === true;
      if (!visible) {
        stopVoice('hidden');
        stopSpeak();
      }
    }
    if (!port || !current() || !Object.hasOwn(events, event)) return;
    if (event === 'messages' && !manifest.permissions?.includes('chat:read')) return;
    const parsed = events[event].safeParse(data);
    if (!parsed.success || !bounded(parsed.data)) return;
    if (event === 'state') {
      try {
        // React may render an older view after a save was already answered; passing it on would undo that save on screen.
        if (checkedState(parsed.data).revision < seenRevision) return;
        delivered(parsed.data);
      } catch {
        return;
      }
    }
    send(port, { type: 'event', event, data: parsed.data });
  }
  function connect(next: ModPort) {
    clean();
    if (!current()) {
      next.close();
      return;
    }
    port = next;
    const ticket = generation;
    const active = pending;
    const record = (entry: Omit<ModDiagnostic, 'at'>) => {
      if (ticket === generation && current()) context.diagnostic?.({ ...entry, at: Date.now() });
    };
    // A refused request is recorded with its method; the frame only ever sees the error code.
    const refuse = (id: string, method: string, code: ErrorCode) => {
      fail(next, id, code);
      record({ level: 'error', source: 'bridge', text: `${method.slice(0, 60)} refused: ${code}` });
    };
    next.onmessage = (event) => {
      const raw: unknown = event.data;
      const answer = toolResult.safeParse(raw);
      if (answer.success) {
        if (ticket === generation && current()) toolAnswer(answer.data);
        return;
      }
      const line = diag.safeParse(raw);
      if (line.success) {
        record({
          level: line.data.level,
          source: 'frame',
          text: line.data.text.slice(0, MOD_DIAGNOSTIC_TEXT_MAX),
          ...(line.data.dropped ? { dropped: line.data.dropped } : {}),
        });
        return;
      }
      if (
        z
          .object({ type: z.literal('shortcut'), name: z.literal('chat') })
          .strict()
          .safeParse(raw).success
      ) {
        if (
          ticket === generation &&
          current() &&
          visible &&
          context.info().slot === 'mainView' &&
          context.info().layout === 'workspace'
        )
          context.toggleChat?.();
        return;
      }
      const request = z
        .object({
          type: z.literal('request'),
          id: z.string().min(1).max(100),
          method: z.string(),
          params: z.unknown().optional(),
        })
        .strict()
        .safeParse(raw);
      if (!request.success) return;
      const { id, method } = request.data;
      if (ticket !== generation || !current()) {
        fail(next, id, 'E_UNAVAILABLE');
        return;
      }
      if (!Object.hasOwn(schemas, method)) {
        refuse(id, method, 'E_INVALID');
        return;
      }
      const name = method as keyof typeof schemas;
      const args = schemas[name].safeParse(request.data.params ?? {});
      if (!bounded(raw)) {
        refuse(id, method, 'E_LIMIT');
        return;
      }
      if (!args.success || active.has(id)) {
        refuse(id, method, 'E_INVALID');
        return;
      }
      if (active.size >= MOD_BRIDGE_MAX_IN_FLIGHT) {
        refuse(id, method, 'E_LIMIT');
        return;
      }
      active.add(id);
      void dispatch(name, args.data)
        .then((result) => {
          if (ticket !== generation || !current()) {
            fail(next, id, 'E_UNAVAILABLE');
            return;
          }
          if (!bounded(result)) {
            refuse(id, method, 'E_LIMIT');
            return;
          }
          send(next, { type: 'response', id, result });
        })
        .catch((error) => {
          if (ticket !== generation || !current()) fail(next, id, 'E_UNAVAILABLE');
          else refuse(id, method, errorCode(error));
        })
        .finally(() => active.delete(id));
    };
    next.start();
    emit('ready', {});
    watchConnections();
  }
  return {
    connect,
    emit,
    callTool,
    /** The host's own Stop control; the Mod receives a stopped state with reason `user`. */
    stopVoice: () => stopVoice('user'),
    detach() {
      detached = true;
      clean();
    },
  };
}
