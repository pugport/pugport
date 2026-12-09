/**
 * A path as Terminal types it for a dropped file: every backslash, space, quote and shell character preceded by a
 * backslash, backslashes included, so the path can be read back exactly.
 */
export const terminalTyped = (path: string) => path.replace(/[\\\s'"`$!&|;()<>*?[\]{}#~]/g, '\\$&');
