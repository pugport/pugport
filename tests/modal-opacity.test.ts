import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve as resolvePath } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

// Every dialog, drawer, menu and popover panel must be fully opaque in both themes, so the page behind it
// never shows through its text. Only the full-screen dimmer behind a dialog may be translucent.
const ui = fileURLToPath(new URL('../src/ui/', import.meta.url));
const files = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? files(join(dir, entry.name)) : entry.name.endsWith('.css') ? [join(dir, entry.name)] : [],
  );
// Read the sheets in the real cascade order: main.tsx's stylesheet imports in order, each preceded by its own
// @imports (studio.css pulls in design-tokens.css first), then any sheet a lazily loaded component imports.
const sheets: string[] = [];
function load(file: string) {
  if (sheets.includes(file)) return;
  const css = readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  for (const m of css.matchAll(/@import\s+['"](\.[^'"]+\.css)['"]/g)) load(resolvePath(dirname(file), m[1]!));
  sheets.push(file);
}
const entry = readFileSync(join(ui, 'main.tsx'), 'utf8');
for (const m of entry.matchAll(/^import\s+['"](\.[^'"]+\.css)['"];?$/gm)) load(join(ui, m[1]!));
for (const file of files(ui).sort()) load(file);

/** Top-level rules only: media and support queries are variants, not the base surface. */
function rules(css: string) {
  const text = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const out: { selectors: string[]; body: string }[] = [];
  let depth = 0,
    start = 0,
    prelude = '';
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '{') {
      if (depth === 0) {
        // Statements such as @import end with a semicolon and carry no block.
        prelude = text.slice(start, i).split(';').at(-1)!.trim();
        start = i + 1;
      }
      depth++;
    } else if (text[i] === '}') {
      depth--;
      if (depth === 0) {
        if (!prelude.startsWith('@'))
          out.push({
            selectors: prelude.split(',').map((s) => s.trim().replace(/\s+/g, ' ')),
            body: text.slice(start, i),
          });
        start = i + 1;
      }
    }
  }
  return out;
}
const all = sheets.flatMap((file) => rules(readFileSync(file, 'utf8')));
const declarations = (body: string) =>
  Object.fromEntries(
    [...body.matchAll(/(--[\w-]+|background(?:-color)?)\s*:\s*([^;]+);?/g)].map((m) => [m[1]!, m[2]!.trim()]),
  );
const dark = ":root[data-theme='dark']";
const tokens = (theme: 'light' | 'dark') =>
  Object.assign(
    {},
    ...all.filter((r) => r.selectors.includes(':root')).map((r) => declarations(r.body)),
    ...(theme === 'dark' ? all.filter((r) => r.selectors.includes(dark)).map((r) => declarations(r.body)) : []),
  ) as Record<string, string>;

function resolve(value: string, vars: Record<string, string>, depth = 0): string {
  assert.ok(depth < 20, `var() cycle in ${value}`);
  const next = value.replace(
    /var\((--[\w-]+)(?:,\s*([^()]*(?:\([^()]*\))?[^()]*))?\)/g,
    (_, name: string, fallback?: string) => {
      const found = vars[name] ?? fallback;
      assert.ok(found !== undefined, `undefined token ${name}`);
      return found!;
    },
  );
  return next === value ? value : resolve(next, vars, depth + 1);
}

function alpha(color: string): number {
  const value = color.trim().toLowerCase();
  if (value === 'transparent') return 0;
  const hex = value.match(/^#([\da-f]+)$/);
  if (hex) {
    const digits = hex[1]!;
    if (digits.length === 3 || digits.length === 6) return 1;
    if (digits.length === 4) return parseInt(digits[3]! + digits[3]!, 16) / 255;
    if (digits.length === 8) return parseInt(digits.slice(6), 16) / 255;
  }
  const rgb = value.match(/^rgba?\(([^)]*)\)$/);
  if (rgb) {
    const parts = rgb[1]!.split(/[\s,/]+/).filter(Boolean);
    return parts.length > 3 ? (parts[3]!.endsWith('%') ? parseFloat(parts[3]!) / 100 : Number(parts[3])) : 1;
  }
  const mix = value.match(/^color-mix\(in srgb,\s*(.+?)\s+([\d.]+)%,\s*(.+?)(?:\s+([\d.]+)%)?\)$/);
  if (mix) {
    const share = Number(mix[2]) / 100;
    return alpha(mix[1]!) * share + alpha(mix[3]!) * (1 - share);
  }
  throw new Error(`cannot read the alpha of ${color}`);
}

/** The background a panel ends up with in a theme: the last base rule, then any dark-theme override. */
function background(className: string, theme: 'light' | 'dark') {
  const selectors = [className, ...(theme === 'dark' ? [`${dark} ${className}`] : [])];
  let found: string | undefined;
  for (const rule of all) {
    if (!rule.selectors.some((s) => s === selectors[0])) continue;
    const bg = declarations(rule.body);
    found = bg.background ?? bg['background-color'] ?? found;
  }
  if (theme === 'dark')
    for (const rule of all) {
      if (!rule.selectors.some((s) => s === selectors[1])) continue;
      const bg = declarations(rule.body);
      found = bg.background ?? bg['background-color'] ?? found;
    }
  return found;
}

const panels = [
  '.quota-zoom',
  '.modal',
  '.native-dialog',
  '.routine-dialog',
  '.palette',
  '.history-search-dialog',
  '.context-menu',
  '.chip-menu',
  '.ui-select-popover',
  '.composer-menu',
  '.mention-menu',
  '.composer-popover',
  '.side-sheet',
  '.store-drawer',
  '.store-source-popover',
  '.bot-dialog',
  '.bot-ws-drawer',
  '.mod-menu',
  '.side-chat-history-menu',
  '.delegation-tree-popover',
  '.connector-picker-popover',
  '.background-popover',
  '.settings-add-menu',
  '.inbox-panel',
  '.quote-editor',
  '.toolbar-tip',
  '.rail-preview',
  '.background-task-peek',
  '.pinned-window',
  '.problem-report-panel',
  '.conversation-trace',
  '.md-table-reader',
  '.spend-confirm',
];

for (const theme of ['light', 'dark'] as const) {
  const vars = tokens(theme);
  for (const panel of panels)
    test(`${theme}: ${panel} is a solid surface`, () => {
      const value = background(panel, theme);
      assert.ok(value, `${panel} sets no background`);
      const color = resolve(value!, vars);
      assert.equal(alpha(color), 1, `${panel}: ${value} → ${color}`);
    });
  test(`${theme}: the quota detail dims the page behind a solid sheet`, () => {
    const dimmer = alpha(resolve(background('.quota-zoom-backdrop', theme)!, vars));
    assert.ok(dimmer >= 0.35 && dimmer <= 0.8, `dimmer alpha ${dimmer}`);
    // The enlarged card is content on the sheet; it must not paint its own translucent tile over it.
    const card = all.find((r) => r.selectors.includes(`${dark} .quota-zoom > .quota-card`));
    assert.equal(card && declarations(card.body).background, 'transparent');
  });
}

test('the quota detail keeps a device badge in its online/offline status color', () => {
  const status = all.filter((r) => r.selectors.some((s) => /^\.device-status(\.online|:not\(\.online\))$/.test(s)));
  assert.ok(status.length >= 2, 'device status colors are defined');
  for (const rule of all) {
    if (!/\bcolor\s*:/.test(rule.body.replace(/background(-color)?\s*:/g, ''))) continue;
    for (const selector of rule.selectors) {
      if (!selector.startsWith('.quota-zoom')) continue;
      const target = selector.split(' ').at(-1)!;
      if (!target.includes('.plan-badge') && !target.includes('.device-status')) continue;
      assert.match(target, /:not\(\.device-status\)/, `${selector} overrides the device status color`);
    }
  }
});

test('the quota sheet opens solid instead of fading in from translucent', () => {
  const source = readFileSync(new URL('../src/ui/QuotaZoom.tsx', import.meta.url), 'utf8');
  const opening = source.slice(source.indexOf('animation.current = element.animate('), source.indexOf('duration: 260'));
  assert.ok(opening.length > 0);
  assert.doesNotMatch(opening, /opacity/);
});
