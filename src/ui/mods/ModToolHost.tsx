import { useEffect, useMemo, useRef, useState } from 'react';
import type { ModToolClaim, ModToolOffer, ModToolSettle, ModToolStart } from '../../shared/mod-tools';
import type { Conversation, Project } from '../../shared/types';
import { useConversationMode } from '../conversation-mode-session';
import { holdUiUpdate } from '../ui-update-guard';
import type { Api } from '../Workspace';
import { modToolSlot } from '../../shared/mods-manifest';
import { ModFrame } from './ModFrame';
import { ModBridgeError, type ModHostContext } from './mod-host-bridge';
import { MOD_TOOL_OFFER_EVENT, modToolFrame, waitForModToolFrame } from './mod-tool-frames';
import { useModHost } from './use-mod-host';

/** A window that shows the Mod claims at once, one that has it hidden soon after, the others last. */
const HIDDEN_MS = 75;
const DEFER_MS = 150;
/** ModFrame itself gives up after 10 seconds. */
const OPEN_MS = 12_000;
/** Several calls in a row reuse one hidden frame. */
const IDLE_MS = 5000;

type Notify = (notice: { tone: 'info'; message: string; names: string[] }) => void;
const unavailable = () => {
  throw new ModBridgeError('E_UNAVAILABLE');
};

/** The same frame, bridge and sandbox as the visible Mod, minus everything that needs a person looking at it. */
function BackgroundMod({
  claim,
  api,
  hostVersion,
  notify,
}: {
  claim: ModToolClaim;
  api: Api;
  hostVersion: string;
  notify: Notify;
}) {
  const conversation = useMemo(
    () =>
      ({
        ...claim.conversation,
        modeBinding: { modeId: claim.modId, version: claim.version, instanceId: claim.instanceId },
      }) as Conversation,
    [claim],
  );
  const mode = useConversationMode(api, conversation);
  const visible = useModHost({
    enabled: true,
    conversation,
    project: claim.project as Project | undefined,
    view: mode.view,
    hostVersion,
    messages: [],
    read: mode.readState,
    save: mode.saveState,
    insert: unavailable,
    notify: (title, message) => notify({ tone: 'info', message: '{0} · {1}', names: [title, message] }),
    api,
  });
  const host = useMemo<ModHostContext | undefined>(
    () =>
      visible && {
        ...visible,
        // No chat is on screen, so none is read, and nothing may open a file chooser or a sign-in over the user's work.
        messages: unavailable,
        speak: undefined,
        ...(visible.data
          ? {
              data: {
                ...visible.data,
                call: async (method, args) =>
                  method.startsWith('files.') ||
                  method === 'connections.authorize' ||
                  method === 'connections.reconnect'
                    ? unavailable()
                    : visible.data!.call(method, args),
              },
            }
          : {}),
      },
    [visible],
  );
  const slot = host && modToolSlot(host.manifest);
  if (!host || !slot) return null;
  return (
    <ModFrame
      host={host}
      slot={slot}
      hidden
      background
      running={false}
      messages={{ count: 0 }}
      state={
        mode.view?.instance ? { revision: mode.view.instance.revision, values: mode.view.instance.state } : undefined
      }
    />
  );
}

/**
 * This window's half of an agent's Mod tool call: claim it, find or open the Mod's frame, run the author's handler
 * there and send its answer back. The server decides everything else, and hands the arguments out only at `start`.
 */
export function ModToolHost({ api, hostVersion, notify }: { api: Api; hostVersion: string; notify: Notify }) {
  const [open, setOpen] = useState<ModToolClaim[]>([]);
  const users = useRef(new Map<string, number>());
  const latest = useRef(api);
  latest.current = api;
  useEffect(() => {
    let alive = true;
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const release = (instanceId: string) => {
      const left = (users.current.get(instanceId) ?? 1) - 1;
      users.current.set(instanceId, left);
      if (left) return;
      const timer = setTimeout(() => {
        timers.delete(timer);
        if (users.current.get(instanceId)) return;
        users.current.delete(instanceId);
        setOpen((items) => items.filter((item) => item.instanceId !== instanceId));
      }, IDLE_MS);
      timers.add(timer);
    };
    const run = async ({ id, instanceId }: ModToolOffer) => {
      const post = <T,>(step: string, body: unknown = {}) =>
        latest.current<T>(`/api/mod-tool-calls/${encodeURIComponent(id)}/${step}`, body, 'POST');
      const known = modToolFrame(instanceId);
      if (known?.background !== false)
        await new Promise((resolve) => setTimeout(resolve, known ? HIDDEN_MS : DEFER_MS));
      if (!alive) return;
      const claim = await post<ModToolClaim>('claim');
      const letUpdate = holdUiUpdate();
      let mounted = false;
      try {
        if (!modToolFrame(instanceId)) {
          mounted = true;
          users.current.set(instanceId, (users.current.get(instanceId) ?? 0) + 1);
          setOpen((items) => (items.some((item) => item.instanceId === instanceId) ? items : [...items, claim]));
        }
        const frame = await waitForModToolFrame(instanceId, OPEN_MS);
        let outcome: ModToolSettle = { ok: false, code: 'E_UNAVAILABLE' };
        if (frame) {
          const call = await post<ModToolStart>('start');
          outcome = await frame.call(call.tool, call.arguments, call.timeoutMs);
        }
        await post('settle', outcome);
      } finally {
        letUpdate();
        if (mounted) release(instanceId);
      }
    };
    const offered = (event: Event) => {
      // Losing the claim to another window, or a call that ended meanwhile, is normal and needs no notice here.
      void run((event as CustomEvent<ModToolOffer>).detail).catch(() => undefined);
    };
    window.addEventListener(MOD_TOOL_OFFER_EVENT, offered);
    return () => {
      alive = false;
      for (const timer of timers) clearTimeout(timer);
      window.removeEventListener(MOD_TOOL_OFFER_EVENT, offered);
    };
  }, []);
  return open.map((claim) => (
    <BackgroundMod key={claim.instanceId} claim={claim} api={api} hostVersion={hostVersion} notify={notify} />
  ));
}
