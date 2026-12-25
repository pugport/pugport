/** 'Ctrl+Shift+F' as this computer writes it. Ctrl+Tab stays: macOS keeps ⌘Tab for switching apps. */
export function shownKeys(text: string, commandKey: boolean | undefined): string {
  if (!commandKey || text === 'Ctrl+Tab') return text;
  return text.replaceAll('Ctrl+Shift+', '⇧⌘').replaceAll('Ctrl+', '⌘').replaceAll('Alt+', '⌥⌘');
}
