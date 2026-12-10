import type { ExecuteContext } from '../../shared/types.js';
import { trustedCommandTurn } from '../../shared/permission-reason.ts';

/**
 * A write task a paired PugPort sent to this computer, which the owner runs as their own.
 */
export const deviceFullAccess = (ctx: Pick<ExecuteContext, 'input' | 'trustedProject'>): boolean =>
  trustedCommandTurn(ctx.input, ctx.trustedProject === true) && ctx.input.permissionOrigin?.source === 'device';

/**
 * The shared trusted-project full-access decision across Codex, Claude, Grok and Pi: a writable turn in a project
 * the owner trusts (or a paired device's writable task), not acting on untrusted or web-search content.
 */
export const trustedFullAccess = (ctx: Pick<ExecuteContext, 'input' | 'trustedProject'>): boolean =>
  trustedCommandTurn(ctx.input, ctx.trustedProject === true);

/** Alias kept for Codex callers and tests. */
export const codexFullAccess = trustedFullAccess;
