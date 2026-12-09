import { isLanguageTag, SYSTEM_LANGUAGES_ARGUMENT } from '../../shared/system-languages.ts';
import type { Host } from './host.ts';

/**
 * Windows only (src/shared/system-languages.ts explains why): the argument that hands each window's page the system's
 * own language list. Other systems get none and keep navigator.languages as it is; `read` is only called on Windows.
 */
// Defaults to this process rather than currentHost(): the desktop shell imports this, and it needs no more of a Host.
export function systemLanguagesArgument(read: () => readonly string[], host: Pick<Host, 'platform'> = process) {
  if (host.platform !== 'win32') return [];
  const list = [...new Set(read().filter(isLanguageTag))].slice(0, 12);
  return list.length ? [`${SYSTEM_LANGUAGES_ARGUMENT}${list.join(',')}`] : [];
}
