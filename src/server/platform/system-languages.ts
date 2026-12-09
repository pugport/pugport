import { isLanguageTag, SYSTEM_LANGUAGES_ARGUMENT } from '../../shared/system-languages.ts';
import type { Host } from './host.ts';

/** The two Electron `app` methods this reads; `getSystemLocale` is listed only to say that it is never called. */
type LanguageSource = { getPreferredSystemLanguages?(): string[]; getSystemLocale?(): string };

/**
 * Windows only (src/shared/system-languages.ts explains why): the argument that hands each window's page the user's
 * preferred display languages, in order. The regional format (`getSystemLocale()` on Windows) is not a display
 * language: English Windows with a Chinese regional format must stay English. Other systems get no argument and keep
 * navigator.languages as it is.
 */
// Defaults to this process rather than currentHost(): the desktop shell imports this, and it needs no more of a Host.
export function systemLanguagesArgument(app: LanguageSource, host: Pick<Host, 'platform'> = process) {
  if (host.platform !== 'win32') return [];
  const list = [...new Set((app.getPreferredSystemLanguages?.() ?? []).filter(isLanguageTag))].slice(0, 12);
  return list.length ? [`${SYSTEM_LANGUAGES_ARGUMENT}${list.join(',')}`] : [];
}
