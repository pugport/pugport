/*
 * Windows packages keep Chromium's own strings only in the interface's languages (scripts/package-policy.mjs). For
 * everyone else Chromium on Windows then starts in English and puts English first in navigator.languages, which
 * would switch the interface language. The desktop shell hands the page the user's preferred display languages
 * instead, in order: Chromium resolved its locale from the first of them and listed the rest after it, so the page
 * picks the same interface language as before. The regional format is not among them.
 */
export const SYSTEM_LANGUAGES_ARGUMENT = '--pugport-system-languages=';
const tag = /^[A-Za-z]{2,3}(?:[-_][A-Za-z0-9]{1,8}){0,4}$/;
export const isLanguageTag = (language: string) => tag.test(language);

// The desktop shell builds the argument in src/server/platform/system-languages.ts; the page reads it here.

export function systemLanguagesFrom(argv: readonly string[]): string[] | undefined {
  const value = argv.find((argument) => argument.startsWith(SYSTEM_LANGUAGES_ARGUMENT));
  const list = value?.slice(SYSTEM_LANGUAGES_ARGUMENT.length).split(',').filter(isLanguageTag);
  return list?.length ? list : undefined;
}
