/**
 * Grok Build 2.x, the CLI that unified Grok and Cursor's CLIs (`grok --version` 2.0.15: "[unified]"). It still takes
 * 1.x's flags, stream format and ACP start, but its tools have Cursor's names, and a 1.x name in a tool denylist
 * "names no tool, so they remove nothing" (recorded 2026-12-09; docs/GROK-BUILD-2.md).
 */
export const grokUnified = (version: unknown): boolean =>
  typeof version === 'string' &&
  // Discovery adds `+unified` when `--version` says `[unified]`. Otherwise a one- or two-digit major of 2 or more, so a
  // Cursor CLI's date version (2026.12.04-…) is never taken for one.
  (/\+unified$/.test(version) || Number(/^(\d{1,2})\.\d+\.\d+(?!\d)/.exec(version)?.[1]) >= 2);
/** grokToolDenylist in 2.x names: with it, 2.0.15 reports an empty tool list. */
export const grokUnifiedToolDenylist = [
  'Agent',
  'search_tool',
  'use_tool',
  'read_file',
  'grep',
  'search_replace',
  'write',
  'run_terminal_command',
];
/** 2.x's shell tool; 1.x called it Bash. */
export const grokUnifiedShell = 'run_terminal_command';
