import { withoutMentionName } from './mentions.ts';

/*
 * Messages kept from agents outside PugPort (Muse, Grok Bot and older ones) that could once be called with @@. They
 * were removed on 2026-12-22 (docs/decisions/2026-12-22-remove-external-agents.md): saved replies stay readable, are
 * never acted on again, and their third-party words stay away from executors that have tools.
 */

/** Words a web agent wrote, or an answer written from them: quoting one makes that message tool-less. */
export const carriesThirdPartyWords = (message: {
  externalAgent?: { untrusted?: boolean };
  combinedFrom?: readonly string[];
  untrustedContent?: boolean;
}) => !!message.externalAgent?.untrusted || !!message.combinedFrom?.length || !!message.untrustedContent;

/** A web agent's reply, an answer written from it, or the user's message to one: kept out of executors' context. */
export const isThirdPartyExchange = (message: {
  externalAgent?: { untrusted?: boolean };
  externalRequest?: { thirdParty?: boolean };
  combinedFrom?: readonly string[];
  untrustedContent?: boolean;
}) => carriesThirdPartyWords(message) || !!message.externalRequest?.thirdParty;

/** Read-only: what is saved on such an agent's reply. Older records carry more fields, which nothing reads. */
export type ExternalAgentMessage = {
  agentId: string;
  name: string;
  /** Anything but `done` never finished, and never will. */
  status: 'queued' | 'working' | 'done' | 'failed' | 'needs-user';
  /** Written by a third party: shown as its reply; executors only ever see it without tools. */
  untrusted?: boolean;
  /** True when a long web reply exceeded the 100,000-character capture cap. */
  truncated?: boolean;
  /** When the user pasted the answer in themselves. */
  importedAt?: string;
  /** Old Codex Cloud replies. */
  task?: {
    diff?: string;
    diffTruncated?: boolean;
    files?: number;
    added?: number;
    removed?: number;
    applied?: { at: string; ok: boolean; output: string };
  };
};

/** The message without the `@名字` that called a device. */
export function withoutMention(text: string, name: string): string {
  return withoutMentionName(text, name)
    .replace(/[ \t]{2,}/g, ' ')
    .trim();
}
