import { chmodSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { apiPreset, isFreePreset } from '../shared/api-providers.ts';
import type { GateSummary, HybridCardReason, HybridRoute } from '../shared/hybrid.ts';
import { ollamaCloudModel } from '../shared/local-models.ts';
import type { PrivacyPolicy } from '../shared/privacy-gate.ts';
import type { RunAttachment, RuntimeSnapshot, RuntimeTarget } from '../shared/types.ts';
import type { Host } from './platform/host.ts';
import { localModelCard, targetMayLog } from './platform/local-models.ts';
import {
  applyAskDecisions,
  gateText,
  localClassifier,
  PrivacyVault,
  type GateResult,
  type PrivacyClassifier,
} from './privacy-gate.ts';

type Card = Pick<
  RuntimeTarget,
  'id' | 'provider' | 'gateway' | 'enabled' | 'apiProvider' | 'apiBaseUrl' | 'apiMayLog' | 'environment'
>;

/**
 * The cloud side must be an executor PugPort can start with no file access at all: Claude Code (no built-in tools,
 * strict MCP) or an API card run by Pi (tool list set by PugPort). Every other CLI reads this computer on its own.
 */
export function hybridCloudReason(target: Card | undefined, host?: Host): HybridCardReason | undefined {
  if (!target) return 'missing';
  if (!target.enabled) return 'disabled';
  const api = target.provider === 'pi' && target.gateway === 'api';
  const claude = target.provider === 'claude' && !target.gateway;
  if (!api && !claude) return 'reads-files';
  if (api && localModelCard(target, host)) return 'local';
  if (api && isFreePreset(target.apiProvider) && targetMayLog(target, host)) return 'may-log';
  return undefined;
}

export function hybridLocalReason(target: Card | undefined, host?: Host): HybridCardReason | undefined {
  if (!target) return 'missing';
  if (!localModelCard(target, host)) return 'not-local';
  if (!target.enabled) return 'disabled';
  return undefined;
}

/** Whether a snapshot can take a turn now; the saved pair stays valid while a card is only temporarily down. */
export function hybridCardUnavailable(snapshot: RuntimeSnapshot | undefined): boolean {
  return !snapshot || ['missing', 'auth-required', 'error'].includes(snapshot.status) || !snapshot.models.length;
}

export const hybridRouteSchema = z
  .object({
    cloud: z
      .object({
        runtimeId: z.string().min(1).max(100),
        model: z.string().min(1).max(300).optional(),
        effort: z.string().min(1).max(40).optional(),
      })
      .strict(),
    local: z.object({ runtimeId: z.string().min(1).max(100), model: z.string().min(1).max(300).optional() }).strict(),
  })
  .strict();

/** The pair as it may run now, or the reason it may not. Never substitutes another card. */
export function checkHybridRoute(
  route: HybridRoute | undefined,
  targets: readonly RuntimeTarget[],
  host?: Host,
): { cloud?: HybridCardReason; local?: HybridCardReason; unset?: true } {
  if (!route) return { unset: true };
  const cloud = hybridCloudReason(
    targets.find((target) => target.id === route.cloud.runtimeId),
    host,
  );
  const localCard = targets.find((target) => target.id === route.local.runtimeId);
  // Ollama lists models it sends to ollama.com next to the ones on this computer.
  const local =
    localCard?.apiProvider === 'ollama' && ollamaCloudModel(route.local.model)
      ? 'not-local'
      : hybridLocalReason(localCard, host);
  return { ...(cloud ? { cloud } : {}), ...(local ? { local } : {}) };
}

const idShape = /^[\w-]{1,80}$/;
const fileSchema = z
  .object({ version: z.literal(1), vault: z.unknown(), allowed: z.array(z.string().min(1)).max(10_000) })
  .strict();

/** One conversation's gate state: the placeholder vault and the values the user chose to let through. */
export class HybridSession {
  /** Hashes of text the local classifier has already read in this process, so history is not re-read every turn. */
  readonly classified = new Set<string>();
  constructor(
    readonly vault: PrivacyVault,
    readonly allowed: Set<string>,
    private readonly persist: (session: HybridSession) => void,
  ) {}
  save() {
    this.persist(this);
  }
}

/**
 * Vaults hold the original values, so they live in their own folder of the data directory, one owner-only file per
 * conversation, outside the records account sync reads. An incognito chat's vault is kept in memory only.
 */
export class HybridVaults {
  private readonly sessions = new Map<string, HybridSession>();
  private readonly directory: string;
  constructor(dataDir: string) {
    this.directory = join(dataDir, 'hybrid-vaults');
  }
  private path(conversationId: string) {
    if (!idShape.test(conversationId)) throw new Error('Invalid conversation id.');
    return join(this.directory, `${conversationId}.json`);
  }
  session(conversationId: string, options: { persist: boolean }): HybridSession {
    const known = this.sessions.get(conversationId);
    if (known) return known;
    const path = this.path(conversationId);
    let vault = new PrivacyVault();
    let allowed = new Set<string>();
    if (options.persist)
      try {
        const saved = fileSchema.parse(JSON.parse(readFileSync(path, 'utf8')));
        vault = PrivacyVault.fromJSON(saved.vault);
        allowed = new Set(saved.allowed);
      } catch (error) {
        // A damaged file must not be merged with: its placeholders could then name other values. Start over.
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') rmSync(path, { force: true });
      }
    const session = new HybridSession(vault, allowed, (current) => {
      if (!options.persist) return;
      mkdirSync(this.directory, { recursive: true, mode: 0o700 });
      const temporary = `${path}.${process.pid}.tmp`;
      writeFileSync(
        temporary,
        JSON.stringify({ version: 1, vault: current.vault.toJSON(), allowed: [...current.allowed] }),
        { mode: 0o600 },
      );
      chmodSync(temporary, 0o600);
      renameSync(temporary, path);
    });
    this.sessions.set(conversationId, session);
    return session;
  }
  /** With the conversation: its values have no use once it is gone. */
  delete(conversationId: string) {
    this.sessions.delete(conversationId);
    if (idShape.test(conversationId)) rmSync(this.path(conversationId), { force: true });
  }
  /** Files whose conversation no longer exists (deleted while the app was closed). */
  prune(existing: (conversationId: string) => boolean) {
    let names: string[] = [];
    try {
      names = readdirSync(this.directory);
    } catch {
      return;
    }
    for (const name of names) {
      const id = name.endsWith('.json') ? name.slice(0, -5) : '';
      if (!id || !existing(id)) rmSync(join(this.directory, name), { force: true });
    }
  }
}

/** The empty folder a cloud run starts in, so its CLI finds no project file, rule file or Git repository there. */
export function hybridScratch(dataDir: string, conversationId: string): string {
  if (!idShape.test(conversationId)) throw new Error('Invalid conversation id.');
  const directory = join(dataDir, 'hybrid-scratch', conversationId);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (readdirSync(directory).length) {
    rmSync(directory, { recursive: true, force: true });
    mkdirSync(directory, { recursive: true, mode: 0o700 });
  }
  return directory;
}

/** What the cloud side hears about attachments: that they exist and where, never their content. */
export function hybridAttachmentContext(files: readonly RunAttachment[]): string {
  if (!files.length) return '';
  return (
    '\n\nAttachments from the user (their content was not sent to you, pictures included; to use one, ask the local model with ask_local and copy its path into the task as written):\n' +
    files
      .map((file) => `Name: ${JSON.stringify(file.name)}\nPath on the computer: ${JSON.stringify(file.path)}`)
      .join('\n\n')
  );
}

/** A classifier that talks to the conversation's local card, or undefined when that card has no loopback address. */
export function hybridClassifier(
  target: RuntimeTarget | undefined,
  model: string | undefined,
  key: string | undefined,
  host?: Host,
): PrivacyClassifier | undefined {
  if (!target || !localModelCard(target, host)) return undefined;
  const baseUrl = target.apiBaseUrl ?? apiPreset(target.apiProvider)?.endpoint?.baseUrl;
  // Route strings carry the provider ("pugport-omlx/<model>"); the server knows the bare name.
  const name = model?.includes('/') ? model.slice(model.indexOf('/') + 1) : model;
  if (!baseUrl || !name) return undefined;
  try {
    return localClassifier({ baseUrl, model: name, ...(key ? { apiKey: key } : {}) });
  } catch {
    return undefined;
  }
}

/**
 * Once "Avery Example" is masked, "Avery" alone must not slip through in a later message: each part of a masked
 * name is masked on its own from then on. Short Latin parts are left, as the vault leaves short values.
 */
function rememberNameParts(vault: PrivacyVault) {
  for (const { category, value } of vault.known()) {
    if (category !== 'person-name') continue;
    const parts = value.split(/[\s,.\-·・]+/u).filter((part) => part && part !== value);
    for (const part of parts)
      if (part.length >= 4 || (part.length >= 2 && /[^\x00-\x7f]/.test(part)))
        vault.placeholderFor(part, 'person-name');
  }
}

export type HybridGateOptions = {
  session: HybridSession;
  policy: PrivacyPolicy;
  classify?: PrivacyClassifier;
  signal?: AbortSignal;
  deadlineMs?: number;
  /** Asks the user about values the policy leaves to them; absent or unanswered means they are masked. */
  ask?: (result: GateResult) => Promise<'mask' | 'allow'>;
};

/**
 * One crossing to the cloud. Values the user let through before stay let through; every other "ask" value is
 * masked unless the user answers now. The returned text is the only thing that may be sent on.
 */
export async function hybridGate(
  text: string,
  direction: GateSummary['direction'],
  options: HybridGateOptions,
): Promise<{ text: string; summary: GateSummary }> {
  const { session } = options;
  let result = await gateText(text, {
    policy: options.policy,
    vault: session.vault,
    ...(options.classify ? { classify: options.classify } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
    ...(options.deadlineMs ? { deadlineMs: options.deadlineMs } : {}),
  });
  if (result.asks.length) {
    const open = result.asks.filter((ask) => !session.allowed.has(ask.text));
    let answer: 'mask' | 'allow' = 'mask';
    // Text the local model could not read is not sent at all: nothing to ask the user about.
    const unread = !!options.classify && result.classifier !== 'ok';
    if (open.length && options.ask && !unread)
      answer = await options.ask({ ...result, asks: open }).catch(() => 'mask' as const);
    if (answer === 'allow') for (const ask of open) session.allowed.add(ask.text);
    result = applyAskDecisions(
      result,
      Object.fromEntries(result.asks.map((ask) => [ask.id, session.allowed.has(ask.text) ? 'allow' : 'mask'])),
      session.vault,
    );
  }
  rememberNameParts(session.vault);
  session.save();
  return { text: result.text, summary: { direction, findings: result.findings, classifier: result.classifier } };
}

const placeholderTail = /\[(?:\[(?:[A-Z]+(?:_(?:\d+\]?)?)?)?)?$/;

/** Puts the original values back into streamed text, holding back a token that is still arriving. */
export class StreamUnmasker {
  private held = '';
  constructor(private readonly vault: PrivacyVault) {}
  push(text: string): string {
    const whole = this.held + text;
    const cut = placeholderTail.exec(whole)?.index ?? whole.length;
    this.held = whole.slice(cut);
    return this.vault.unmask(whole.slice(0, cut));
  }
  flush(): string {
    const rest = this.vault.unmask(this.held);
    this.held = '';
    return rest;
  }
}
