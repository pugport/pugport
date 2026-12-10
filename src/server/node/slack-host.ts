import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { secretsDirectory } from '../api-providers.ts';
import { SlackConfigStore, validAppToken, validBotToken } from '../slack-config.ts';
import type { SlackBotResolver, SlackGateway } from '../slack-gateway.ts';
import { slackHandoverBotSchema, type SlackHandoverBot, type SlackHostRequest } from './peer-protocol.ts';

export const slackConfigStoreFor = (role: 'desktop' | 'node') =>
  new SlackConfigStore(role === 'node' ? join(secretsDirectory(), 'slack-gateway-node.json') : undefined);

/**
 * The desktop's Slack Bot bindings, as the node running Slack applies them: the same channel-first match as the
 * desktop's BotsService, always read-only and untrusted, and never a DM without its own channel binding.
 */
export function handedOverSlackBots(bots: readonly SlackHandoverBot[]): SlackBotResolver {
  return {
    resolve: ({ channel, dm }) => {
      const exact = bots.find((bot) => (bot.channel ?? '').trim() === channel);
      if (dm && !exact) return undefined;
      const matched = exact ?? bots.find((bot) => !(bot.channel ?? '').trim());
      if (!matched) return undefined;
      return {
        botId: matched.botId,
        enabled: matched.enabled,
        ...(matched.presetId ? { presetId: matched.presetId } : {}),
        forceReadOnly: true,
        forceUntrusted: true,
      };
    },
    bindings: () =>
      bots.map((bot) => ({
        botId: bot.botId,
        ...(bot.channel?.trim() ? { channel: bot.channel.trim() } : {}),
        enabled: bot.enabled,
      })),
  };
}

export function nodeSlackHost(deps: {
  store: SlackConfigStore;
  gateway: Pick<SlackGateway, 'saveTokens' | 'setStandby' | 'setEnabled'> & Partial<Pick<SlackGateway, 'setBots'>>;
  flagFile: string;
  desktopName: string;
}): {
  hostsSlack(): boolean;
  host(request: SlackHostRequest): Promise<{ slackHost: boolean }>;
  /** After a restart: the Bot bindings handed over with Slack apply again while this node still runs it. */
  restoreBots(): void;
} {
  const { store, gateway, flagFile, desktopName } = deps;
  let work: Promise<unknown> = Promise.resolve();
  const readFlag = (): { host?: unknown; bots?: unknown } => {
    try {
      return JSON.parse(readFileSync(flagFile, 'utf8')) as { host?: unknown; bots?: unknown };
    } catch {
      return {};
    }
  };
  const applyBots = (bots: readonly SlackHandoverBot[] | undefined) =>
    gateway.setBots?.(bots?.length ? handedOverSlackBots(bots) : undefined);
  return {
    hostsSlack() {
      return readFlag().host === true;
    },
    restoreBots() {
      const flag = readFlag();
      const bots =
        flag.host === true
          ? slackHandoverBotSchema
              .array()
              .max(50)
              .safeParse(flag.bots ?? [])
          : undefined;
      applyBots(bots?.success ? bots.data : undefined);
    },
    host(request) {
      const next = work
        .catch(() => {})
        .then(async () => {
          if (request.host) {
            // Checked before anything is saved, so a bad token changes nothing here.
            validAppToken(request.appToken);
            validBotToken(request.botToken);
            const hosting = readFlag().host === true;
            // A repeat handover with the same tokens (the desktop re-sending changed Bot bindings) keeps the
            // running Slack connection; only the users and Bot bindings change.
            const unchanged = await store.update((config) => {
              const same =
                hosting &&
                config.enabled === true &&
                config.appToken === request.appToken &&
                config.botToken === request.botToken;
              config.users = request.users;
              return same;
            });
            if (!unchanged) await gateway.saveTokens({ appToken: request.appToken, botToken: request.botToken });
            const bots = request.bots?.length ? request.bots : undefined;
            writeFileSync(flagFile, JSON.stringify({ host: true, ...(bots ? { bots } : {}) }) + '\n');
            applyBots(bots);
            if (!unchanged) {
              await gateway.setStandby(undefined);
              await gateway.setEnabled(true);
            }
          } else {
            writeFileSync(flagFile, JSON.stringify({ host: false }) + '\n');
            applyBots(undefined);
            await gateway.setStandby(desktopName);
            // Releasing hosting disables the node; its saved settings still belong to it.
            await store.update((config) => {
              config.enabled = false;
            });
          }
          return { slackHost: request.host };
        });
      work = next;
      return next;
    },
  };
}

/** First-start copy only: the shared file can belong to a running desktop and must never be changed. */
export async function migrateNodeSlackConfig(
  shared: SlackConfigStore,
  own: SlackConfigStore,
  flag: boolean,
): Promise<boolean> {
  if (!flag || (await own.exists())) return false;
  const previous = await shared.read();
  if (!previous.appToken || !previous.botToken) return false;
  return own.copyIfAbsent(previous);
}
