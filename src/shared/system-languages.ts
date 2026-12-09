/*
 * Windows packages keep Chromium's own strings only in the interface's languages (scripts/package-policy.mjs). For
 * everyone else Chromium on Windows then starts in English and puts English first in navigator.languages, which
 * would switch the interface language. The desktop shell hands the page the system's own list instead: the system
 * locale first (the one Chromium used to resolve), then the preferred languages, as navigator.languages read before.
 */
export const SYSTEM_LANGUAGES_ARGUMENT = '--pugport-system-languages=';
const tag = /^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{1,8}){0,4}$/;

/** The renderer argument; only Windows needs it, other platforms keep navigator.languages as it is. */
export function systemLanguagesArgument(platform: string, languages: readonly string[]): string[] {
  if (platform !== 'win32') return [];
  const list = [...new Set(languages.filter((language) => tag.test(language)))].slice(0, 12);
  return list.length ? [`${SYSTEM_LANGUAGES_ARGUMENT}${list.join(',')}`] : [];
}

export function systemLanguagesFrom(argv: readonly string[]): string[] | undefined {
  const value = argv.find((argument) => argument.startsWith(SYSTEM_LANGUAGES_ARGUMENT));
  const list = value
    ?.slice(SYSTEM_LANGUAGES_ARGUMENT.length)
    .split(',')
    .filter((language) => tag.test(language));
  return list?.length ? list : undefined;
}
