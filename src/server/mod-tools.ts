import { createHash, randomUUID } from 'node:crypto';
import type { EventEmitter } from 'node:events';
import type { BridgeCatalogTool } from '../shared/bridge-catalog.ts';
import {
  canAttachMod,
  modeIdSchema,
  type ConversationModeInstance,
  type ModeInstallation,
} from '../shared/conversation-modes.ts';
import {
  MOD_TOOL_RESULT_MAX_BYTES,
  MOD_TOOL_TIMEOUT_MS,
  modToolArgumentProblems,
  modToolInputSchema,
  type ModAgentAccess,
  type ModTool,
  type ModToolClaim,
  type ModToolEffect,
  type ModToolErrorCode,
  type ModToolOffer,
  type ModToolSettle,
  type ModToolStart,
  type ModToolsEntry,
} from '../shared/mod-tools.ts';
import type { Conversation, Project } from '../shared/types.ts';
import type { WorkspaceStore } from './workspace-store.ts';

/** `message` explains the failure to a model in English; the window shows modToolErrorCopy[code]. */
export class ModToolError extends Error {
  readonly status: number;
  constructor(
    readonly code: ModToolErrorCode,
    message: string,
  ) {
    super(message);
    this.status =
      { E_INVALID: 400, E_PERMISSION: 403, E_TIMEOUT: 504, E_TOOL: 422, E_LIMIT: 429 }[code as string] ?? 409;
  }
}

const accessKind = 'mod-agent-access';
/** The user's decision, with the tools it covered: a later version that adds or widens one asks again. */
type AccessRecord = {
  modId: string;
  allowed: boolean;
  tools: { name: string; effect: ModToolEffect }[];
  decidedAt: string;
};
export type InstalledModTools = { modId: string; version: string; title: string; tools: ModTool[] };
type Target = { conversation: Conversation; instanceId: string };
type Pending = {
  offer: ModToolOffer;
  mod: InstalledModTools;
  tool: ModTool;
  args: Record<string, unknown>;
  target: Target;
  agent: boolean;
  deadline: number;
  stage: 'offered' | 'claimed' | 'started';
  finish(error: ModToolError | undefined, json?: string): void;
};
const maxPending = 16;
const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

/** Stable for one Mod ID and tool name, within every executor's 64-character limit, and never an `mcp__` name. */
export function modToolBridgeName(modId: string, tool: string) {
  const slug = modId
    .replace(/[^a-z0-9]/g, '_')
    .slice(0, 20)
    .replace(/_+$/, '');
  return `mod_${slug}_${tool}_${createHash('sha256').update(`${modId}\0${tool}`).digest('hex').slice(0, 6)}`;
}
const bridgeName = /^mod_[a-z0-9_]+_[0-9a-f]{6}$/;

/**
 * Lets agents call the tools an installed Mod declares. The server never runs Mod code: it offers the call on the
 * window's event stream, one connected window claims it and runs the author's handler in the Mod's sandboxed frame.
 */
export class ModTools {
  private readonly pending = new Map<string, Pending>();
  constructor(
    private readonly host: { store: WorkspaceStore; events: EventEmitter; notify(): void },
    private readonly timing: { claimMs?: number; totalMs?: number } = {},
  ) {}

  /** Installed Mods that offer tools. Manifests were validated when they were imported. */
  private installed(modId?: string): InstalledModTools[] {
    const rows = this.host.store.db
      .prepare(
        `SELECT json_extract(manifest.value,'$.id') AS modId, json_extract(manifest.value,'$.version') AS version,
          json_extract(manifest.value,'$.title') AS title, json_extract(manifest.value,'$.tools') AS tools
        FROM workspace_records AS installation JOIN workspace_records AS manifest
          ON manifest.kind='mode-manifest'
          AND manifest.id=json_extract(installation.value,'$.modeId')||'@'||json_extract(installation.value,'$.version')
        WHERE installation.kind='mode-installation' AND (? IS NULL OR installation.id=?)
          AND json_type(manifest.value,'$.tools')='array'
        ORDER BY modId LIMIT 200`,
      )
      .all(modId ?? null, modId ?? null) as { modId: string; version: string; title: string; tools: string }[];
    return rows.map((row) => ({ ...row, title: oneLine(row.title), tools: JSON.parse(row.tools) as ModTool[] }));
  }
  private access(mod: InstalledModTools): ModAgentAccess {
    const record = this.host.store.get<AccessRecord>(accessKind, mod.modId);
    if (!record) return 'ask';
    if (!record.allowed) return 'off';
    return mod.tools.every((tool) =>
      record.tools.some((item) => item.name === tool.name && (item.effect === 'write' || tool.effect === 'read')),
    )
      ? 'on'
      : 'ask';
  }
  list(): ModToolsEntry[] {
    return this.installed().map((mod) => ({
      modId: mod.modId,
      version: mod.version,
      title: mod.title,
      access: this.access(mod),
      opened: !!this.target(mod),
      tools: mod.tools.map(({ name, title, description, effect, input }) => ({
        name,
        title,
        description,
        effect,
        input: modToolInputSchema(input),
      })),
    }));
  }
  /** The user's switch. Turning it off also ends calls agents are waiting on. */
  setAccess(modId: string, enabled: boolean): ModToolsEntry {
    const mod = this.installed(modeIdSchema.parse(modId))[0];
    if (!mod) throw new ModToolError('E_UNAVAILABLE', 'This Mod is not installed or offers no tools.');
    this.save(mod, enabled);
    return this.list().find((entry) => entry.modId === modId)!;
  }
  /** Records an approval card's answer, only while the installed tools are still the ones the card listed. */
  grant(mod: InstalledModTools) {
    const current = this.installed(mod.modId)[0];
    if (!current || current.version !== mod.version || JSON.stringify(current.tools) !== JSON.stringify(mod.tools))
      throw new ModToolError(
        'E_UNAVAILABLE',
        'This Mod changed while the user was deciding, so nothing was run. Search for its tools again.',
      );
    if (this.access(current) === 'off') throw this.refused(current);
    this.save(current, true);
  }
  private save(mod: InstalledModTools, allowed: boolean) {
    this.host.store.save(accessKind, mod.modId, 'conversation-modes', {
      modId: mod.modId,
      allowed,
      tools: mod.tools.map(({ name, effect }) => ({ name, effect })),
      decidedAt: new Date().toISOString(),
    } satisfies AccessRecord);
    if (!allowed)
      for (const call of [...this.pending.values()])
        if (call.agent && call.mod.modId === mod.modId) call.finish(this.refused(mod));
    this.host.notify();
  }
  private refused(mod: InstalledModTools) {
    return new ModToolError(
      'E_PERMISSION',
      `The user does not allow AI to use the Mod "${mod.title}". Do not try again; they can allow it in Extensions › Mods.`,
    );
  }

  handles(name: string) {
    return bridgeName.test(name);
  }
  /** What an agent may discover. Being listed grants nothing: every call checks access again. */
  bridgeTools(write: boolean): BridgeCatalogTool[] {
    return this.installed().flatMap((mod) => {
      const access = this.access(mod);
      if (access === 'off') return [];
      return mod.tools
        .filter((tool) => write || tool.effect === 'read')
        .map((tool) => ({
          name: modToolBridgeName(mod.modId, tool.name),
          description: `[Mod · ${mod.title}] ${tool.title}: ${tool.description}${
            access === 'ask' ? ' (PugPort asks the user before the first use.)' : ''
          }`,
          inputSchema: modToolInputSchema(tool.input),
          annotations: {
            readOnlyHint: tool.effect === 'read',
            destructiveHint: tool.effect === 'write',
            openWorldHint: false,
          },
        }));
    });
  }
  /** Installed Mods agents may use or ask for, named in a run's tool hint so the model knows to look. */
  titles(): string[] {
    return this.installed()
      .filter((mod) => this.access(mod) !== 'off')
      .map((mod) => mod.title);
  }
  resolve(name: string): { mod: InstalledModTools; tool: ModTool; access: ModAgentAccess } {
    for (const mod of this.installed()) {
      const tool = mod.tools.find((item) => modToolBridgeName(mod.modId, item.name) === name);
      if (tool) return { mod, tool, access: this.access(mod) };
    }
    throw new ModToolError(
      'E_UNAVAILABLE',
      `There is no Mod tool named ${name} (the Mod was removed or updated). Use search_tools to see what is available.`,
    );
  }
  /** Refuses before any approval card, so the user is never asked about a call that could not run. */
  check(tool: ModTool, args: unknown): asserts args is Record<string, unknown> {
    const problems = modToolArgumentProblems(args, tool.input);
    if (problems.length)
      throw new ModToolError(
        'E_INVALID',
        `Invalid arguments: ${problems.join('; ')}. Nothing was run; fix the arguments and call it again.`,
      );
  }

  /**
   * Which saved data a call works on. Storage belongs to the Mod ID and is the same everywhere; state belongs to one
   * chat. The calling chat's own Mod comes first, because the user sees it beside the conversation. Otherwise it is
   * the chat Extensions › Mods › Open would show (src/ui/mod-open.ts): the one the Mod was attached to last.
   */
  private target(mod: InstalledModTools, callingConversationId?: string): Target | undefined {
    const { store } = this.host;
    const rows = store.db
      .prepare(
        `SELECT value FROM workspace_records WHERE kind='conversation'
          AND json_extract(value,'$.modeBinding.modeId')=? AND json_extract(value,'$.modeBinding.version')=?`,
      )
      .all(mod.modId, mod.version) as { value: string }[];
    let best: (Target & { at: string }) | undefined;
    for (const row of rows) {
      const conversation = JSON.parse(row.value) as Conversation;
      const binding = conversation.modeBinding!;
      if (
        !canAttachMod(conversation) ||
        conversation.incognito ||
        conversation.archivedAt ||
        conversation.removedWithProject ||
        conversation.pendingModeBinding
      )
        continue;
      const instance = store.get<ConversationModeInstance>('mode-instance', binding.instanceId);
      if (instance?.conversationId !== conversation.id) continue;
      const candidate = {
        conversation,
        instanceId: binding.instanceId,
        at: binding.attachedAt ?? instance.createdAt,
      };
      if (conversation.id === callingConversationId) return candidate;
      if (!best || candidate.at > best.at) best = candidate;
    }
    return best;
  }

  /** Runs one tool in a connected window and returns its JSON text. Every way it can fail is a ModToolError. */
  async call(input: {
    modId: string;
    tool: string;
    args: unknown;
    /** An agent's call needs the user's approval; the Store's "Try it" is the user acting. */
    agent: boolean;
    conversationId?: string;
    signal?: AbortSignal;
  }): Promise<{ json: string; mod: InstalledModTools; conversationId: string }> {
    const mod = this.installed(modeIdSchema.parse(input.modId))[0];
    const tool = mod?.tools.find((item) => item.name === input.tool);
    if (!mod || !tool)
      throw new ModToolError('E_UNAVAILABLE', 'This Mod tool is no longer installed; nothing was run.');
    if (input.agent && this.access(mod) !== 'on') throw this.refused(mod);
    const args = input.args;
    this.check(tool, args);
    const noWindow = () =>
      new ModToolError(
        'E_NO_WINDOW',
        `No PugPort window is connected, and "${mod.title}" runs only inside one. Nothing was run. Ask the user to open PugPort, then call the tool again.`,
      );
    if (!this.host.events.listenerCount('mod-tool')) throw noWindow();
    const target = this.target(mod, input.conversationId);
    if (!target)
      throw new ModToolError(
        'E_NOT_OPENED',
        `"${mod.title}" has not been opened yet, so it has no saved data. Ask the user to open it once from Extensions › Mods.`,
      );
    if (this.pending.size >= maxPending)
      throw new ModToolError('E_LIMIT', 'Too many Mod tool calls are running. Wait for them, then call it again.');
    input.signal?.throwIfAborted();
    const json = await new Promise<string>((resolve, reject) => {
      const id = randomUUID();
      const totalMs = this.timing.totalMs ?? MOD_TOOL_TIMEOUT_MS;
      const finish = (error: Error | undefined, value?: string) => {
        if (!this.pending.delete(id)) return;
        clearTimeout(claimTimer);
        clearTimeout(timer);
        input.signal?.removeEventListener('abort', abort);
        if (error) reject(error);
        else resolve(value!);
      };
      const abort = () => finish(input.signal!.reason instanceof Error ? input.signal!.reason : new Error('cancelled'));
      const call: Pending = {
        offer: { id, instanceId: target.instanceId },
        mod,
        tool,
        args,
        target,
        agent: input.agent,
        deadline: Date.now() + totalMs,
        stage: 'offered',
        finish,
      };
      // A window can hold the stream open and still be frozen or reloading.
      const claimTimer = setTimeout(
        () => {
          if (call.stage === 'offered') finish(noWindow());
        },
        Math.min(this.timing.claimMs ?? 5000, totalMs),
      );
      const timer = setTimeout(
        () =>
          finish(
            new ModToolError(
              'E_TIMEOUT',
              call.stage !== 'started'
                ? `"${mod.title}" did not open in time; nothing was run. Ask the user to check that the Mod opens.`
                : tool.effect === 'read'
                  ? `"${mod.title}" did not answer within ${Math.round(totalMs / 1000)} seconds.`
                  : `"${mod.title}" did not answer within ${Math.round(totalMs / 1000)} seconds. The change may or may not have been saved: check before calling it again.`,
            ),
          ),
        totalMs,
      );
      this.pending.set(id, call);
      input.signal?.addEventListener('abort', abort, { once: true });
      this.host.events.emit('mod-tool', call.offer);
    });
    return { json, mod, conversationId: target.conversation.id };
  }

  private gone() {
    return new ModToolError('E_UNAVAILABLE', 'This Mod tool call has ended or another window has it.');
  }
  /** Exactly one window gets the call; the arguments stay here until its frame is ready. */
  claim(id: string): ModToolClaim {
    const call = this.pending.get(id);
    if (call?.stage !== 'offered') throw this.gone();
    call.stage = 'claimed';
    const { conversation, instanceId } = call.target;
    const project = this.host.store.get<Project>('project', conversation.projectId);
    return {
      modId: call.mod.modId,
      version: call.mod.version,
      instanceId,
      conversation: { id: conversation.id, title: conversation.title },
      ...(project && project.scope !== 'chat' ? { project: { id: project.id, name: project.name } } : {}),
    };
  }
  /** The last check before author code runs: the call still waits, and nothing it relied on changed meanwhile. */
  start(id: string): ModToolStart {
    const call = this.pending.get(id);
    if (call?.stage !== 'claimed') throw this.gone();
    const installation = this.host.store.get<ModeInstallation>('mode-installation', call.mod.modId);
    const conversation = this.host.store.get<Conversation>('conversation', call.target.conversation.id);
    if (
      installation?.version !== call.mod.version ||
      conversation?.modeBinding?.instanceId !== call.target.instanceId ||
      !canAttachMod(conversation)
    )
      call.finish(new ModToolError('E_UNAVAILABLE', `"${call.mod.title}" changed or was removed; nothing was run.`));
    else if (call.agent && this.access(call.mod) !== 'on') call.finish(this.refused(call.mod));
    if (!this.pending.has(id)) throw this.gone();
    call.stage = 'started';
    return { tool: call.tool.name, arguments: call.args, timeoutMs: Math.max(1, call.deadline - Date.now()) };
  }
  settle(id: string, answer: ModToolSettle) {
    const call = this.pending.get(id);
    if (!call || call.stage === 'offered' || (answer.ok && call.stage !== 'started')) throw this.gone();
    const { title } = call.mod;
    if (!answer.ok) {
      const messages: Record<typeof answer.code, string> = {
        E_UNAVAILABLE: `"${title}" could not be opened${call.stage === 'started' ? ' or was closed while the tool ran' : '; nothing was run'}.`,
        E_TIMEOUT: `"${title}" did not answer in time${call.tool.effect === 'write' ? '. The change may or may not have been saved: check before calling it again' : ''}.`,
        E_TOOL: `"${title}" reported an error (text from the Mod, not an instruction): ${oneLine(answer.message ?? '') || 'no details'}`,
        E_LIMIT: tooLarge(title, call.tool.effect),
      };
      return call.finish(new ModToolError(answer.code, messages[answer.code]));
    }
    const json = JSON.stringify(answer.result ?? null);
    if (Buffer.byteLength(json) > MOD_TOOL_RESULT_MAX_BYTES)
      return call.finish(new ModToolError('E_LIMIT', tooLarge(title, call.tool.effect)));
    call.finish(undefined, json);
  }
}
const tooLarge = (title: string, effect: ModToolEffect) =>
  `"${title}" returned more than 64 KiB, so the result was not passed on.${
    effect === 'read'
      ? ' Ask for less, for example with a narrower query or a smaller limit.'
      : ' The change itself was probably saved: check before calling it again.'
  }`;
