/**
 * The one place that decides how terminal messages are routed. Everything goes through PugPort's own automatic
 * routing, exactly as the desktop composer sends in its default 自动 state: no runtime, model or effort unless
 * the user fixes an executor and model with /model, or @-pins a role or executor for that one message. Routing
 * rules the app gains later then apply to the terminal without changes here; a terminal rules option would also
 * be added here.
 */
import { setTimeout as sleep } from 'node:timers/promises';
import { inferCaller, type CallerContext, type CallerProbeInput } from '../shared/caller-signals.ts';
import type { MessageInput } from '../shared/types.ts';
import type { LocalModelPick } from '../server/platform/local-models.ts';
import { defaultComposerSelection } from '../ui/composer-memory.ts';
import type { PugPortClient } from './client.ts';
import type { FixedPick } from './model-picker.ts';

/** The routing fields of `POST /api/conversations/:id/messages`. */
export function messageRouting(options: { write: boolean }) {
  return {
    mode: defaultComposerSelection.mode,
    // Read-only unless the terminal was started with --write.
    permissionMode: options.write ? 'workspace-write' : 'read-only',
    executionPolicy: defaultComposerSelection.policy,
    allowUnknownQuota: false,
    autoEscalate: true,
  } satisfies Omit<MessageInput, 'content'>;
}

/** The executor and model fixed with /model, as the desktop composer sends its executor and model chips. */
export function pinnedRouting(pick: { runtimeId: string; model?: string; local?: true } | undefined) {
  if (!pick) return {};
  return {
    runtimeId: pick.runtimeId,
    ...(pick.model ? { model: pick.model } : {}),
    // --local runs on the local model or fails: never moved to another card or a stronger model.
    ...(pick.local ? { allowExecutorFallback: false, autoEscalate: false } : {}),
  };
}

/** `pugport --local`: the chat is fixed to the local card and model the server chose. */
export function localPick(local: LocalModelPick): FixedPick {
  const model = local.model.slice(local.model.indexOf('/') + 1);
  return { runtimeId: local.runtimeId, model: local.model, label: `${local.label} · ${model}`, local: true };
}

/** The lines shown when --local had to start the local model server, add the local card or turn it on. */
export function localModelNotice(local: LocalModelPick) {
  const lines = [
    ...(local.started
      ? [`已用 ${local.started.launcher} 启动 ${local.started.server}，用了 ${local.started.seconds} 秒。`]
      : []),
    ...(local.added
      ? [`已添加本机模型卡片“${local.label}”。`]
      : local.enabled
        ? [`已启用本机模型卡片“${local.label}”。`]
        : []),
  ];
  return lines.length ? lines.join('\n') : undefined;
}

/** Covers PugPort starting the local model server (up to two minutes) before `--local` gets its card. */
export const localModelTimeoutMs = 180_000;

/** `--local`: the line to show while PugPort starts the local model server, read before the request that waits. */
export async function localServerStarting(client: Pick<PugPortClient, 'get'>): Promise<string | undefined> {
  const status = await client.get<{ starting?: string }>('/api/external/local-model').catch(() => undefined);
  return status?.starting;
}

/**
 * `--local`: sends `request`, which waits while PugPort starts the local model server, and shows PugPort's line about
 * that start, then each new one while it waits (the server is up and loading its model).
 */
export async function withLocalServerStart<T>(
  client: Pick<PugPortClient, 'get'>,
  show: (line: string) => void,
  request: () => Promise<T>,
  everyMs = 2000,
): Promise<T> {
  let shown = await localServerStarting(client);
  if (!shown) return request();
  show(shown);
  const done = new AbortController();
  const pending = request();
  void (async () => {
    while (!done.signal.aborted) {
      await sleep(everyMs, undefined, { signal: done.signal }).catch(() => undefined);
      if (done.signal.aborted) return;
      const line = await localServerStarting(client);
      if (!done.signal.aborted && line && line !== shown) show((shown = line));
    }
  })();
  try {
    return await pending;
  } finally {
    done.abort();
  }
}

/** `POST /api/external/tasks` for `pugport ask`; PugPort routes it like any other task from outside. */
export async function askCallerContext(
  projectPath: string,
  probe: () => Promise<CallerProbeInput>,
): Promise<CallerContext> {
  const observed = inferCaller(await probe());
  if (observed.client !== 'unknown') return observed;
  return {
    client: 'terminal',
    mode: 'write',
    roots: [projectPath],
    cwd: projectPath,
    evidence: ['identity: pugport command'],
    verified: false,
  };
}

export function askRequest(options: {
  task: string;
  projectPath: string;
  write: boolean;
  agent?: string;
  model?: string;
  local?: boolean;
  lean?: boolean;
  callerContext?: CallerContext;
}) {
  return {
    task: options.task,
    projectPath: options.projectPath,
    caller: 'Terminal',
    ...(options.write
      ? {
          write: true,
          callerContext:
            options.callerContext ??
            ({
              client: 'terminal',
              mode: 'write',
              roots: [options.projectPath],
              cwd: options.projectPath,
              evidence: ['identity: pugport command'],
              verified: false,
            } satisfies CallerContext),
        }
      : {}),
    ...(options.agent ? { agent: options.agent } : {}),
    ...(options.model ? { model: options.model } : {}),
    ...(options.local ? { local: true as const } : {}),
    ...(options.lean ? { lean: true as const } : {}),
  };
}
