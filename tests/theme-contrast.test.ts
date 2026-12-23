import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const css = readFileSync(new URL('../src/ui/studio.css', import.meta.url), 'utf8');
const luminance = (hex: string) => {
  const rgb = hex.match(/[\da-f]{2}/gi)!.map((part) => {
    const channel = parseInt(part, 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return rgb[0]! * 0.2126 + rgb[1]! * 0.7152 + rgb[2]! * 0.0722;
};
const contrast = (a: string, b: string) => {
  const x = luminance(a),
    y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
};
for (const [index, theme] of ['light', 'dark'].entries()) {
  const base = Object.fromEntries(
    [...css.split('}')[index]!.matchAll(/--([\w-]+):\s*(#[\da-f]{6})/gi)].map((m) => [m[1], m[2]!]),
  );
  for (const accent of ['blue', 'violet', 'teal', 'pink']) {
    test(`${theme} ${accent}: accent text and button labels reach AA`, () => {
      const selector = `:root${theme === 'dark' ? "[data-theme='dark']" : ''}[data-accent='${accent}']`;
      const block = css.split('}').find((part) => part.trim().startsWith(selector));
      const tokens = {
        ...base,
        ...Object.fromEntries([...(block ?? '').matchAll(/--([\w-]+):\s*(#[\da-f]{6})/gi)].map((m) => [m[1], m[2]!])),
      };
      if (accent !== 'blue') assert.ok(block, selector);
      for (const background of ['bg-app', 'bg', 'panel', 'sidebar', 'raised'])
        assert.ok(
          contrast(tokens['accent-text']!, tokens[background]!) >= 4.5,
          `${background}: ${contrast(tokens['accent-text']!, tokens[background]!)}`,
        );
      const label = contrast(tokens['on-accent']!, tokens.accent!);
      assert.ok(label >= 4.5, `button: ${label}`);
      const hovered = contrast(tokens['on-accent']!, tokens['accent-hover']!);
      assert.ok(hovered >= 4.5, `button on hover: ${hovered}`);
    });
  }
}
for (const [index, theme] of ['light', 'dark'].entries()) {
  const tokens = Object.fromEntries(
    [...css.split('}')[index]!.matchAll(/--([\w-]+):\s*(#[\da-f]{6})/gi)].map((match) => [match[1], match[2]!]),
  );
  for (const text of ['text', 'muted', 'faint']) {
    for (const background of ['bg', 'panel', 'sidebar', 'raised']) {
      test(`${theme}: --${text} on --${background} reaches 4.5:1`, () => {
        const a = luminance(tokens[text]!);
        const b = luminance(tokens[background]!);
        const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
        assert.ok(ratio >= 4.5, `${ratio.toFixed(3)}:1`);
      });
    }
  }
  test(`${theme}: faint stays less prominent than muted`, () => {
    assert.ok(
      theme === 'light'
        ? luminance(tokens.faint!) > luminance(tokens.muted!)
        : luminance(tokens.faint!) < luminance(tokens.muted!),
    );
  });
}

for (const [index, theme] of ['light', 'dark'].entries()) {
  test(`${theme}: active find text reaches 4.5:1 on warning`, () => {
    const tokens = Object.fromEntries(
      [...css.split('}')[index]!.matchAll(/--([\w-]+):\s*(#[\da-f]{6})/gi)].map((match) => [match[1], match[2]!]),
    );
    const a = luminance(tokens.bg!);
    const b = luminance(tokens.warning!);
    assert.ok((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05) >= 4.5);
    const search = readFileSync(new URL('../src/ui/search.css', import.meta.url), 'utf8');
    assert.match(search, /::highlight\(conversation-find-active\)\s*\{[^}]*color: var\(--bg\)/);
  });
}

const tokensCss = readFileSync(new URL('../src/ui/design-tokens.css', import.meta.url), 'utf8');

test('design tokens are imported first and define the semantic layer', () => {
  assert.match(css, /^@import '\.\/design-tokens\.css';/);
  for (const name of [
    'surface-l0',
    'surface-l1',
    'surface-l2',
    'radius-control',
    'radius-card',
    'radius-overlay',
    'text-xs',
    'text-sm',
    'text-md',
    'text-lg',
    'space-1',
    'space-2',
    'space-3',
    'space-4',
    'space-6',
    'space-8',
  ])
    assert.match(tokensCss, new RegExp(`--${name}:`), name);
  const contrastMore = tokensCss.slice(tokensCss.indexOf('@media (prefers-contrast: more)'));
  assert.match(contrastMore, /--control-border: #8a8d99/);
  assert.match(contrastMore, /\[data-theme='dark'\][^{]*\{\s*--control-border: #72768a/);
});

for (const [index, theme] of ['light', 'dark'].entries()) {
  const tokens = Object.fromEntries(
    [...css.split('}')[index]!.matchAll(/--([\w-]+):\s*(#[\da-f]{6})/gi)].map((match) => [match[1], match[2]!]),
  );
  for (const text of ['text', 'muted', 'faint']) {
    for (const surface of ['surface-0', 'surface-1', 'surface-2']) {
      test(`${theme}: --${text} on --${surface} reaches 4.5:1`, () => {
        assert.ok(tokens[surface], surface);
        const ratio = contrast(tokens[text]!, tokens[surface]!);
        assert.ok(ratio >= 4.5, `${ratio.toFixed(3)}:1`);
      });
    }
  }
}

test('studio, settings and composer stay under the border budget', () => {
  let total = 0;
  for (const file of ['studio', 'settings', 'composer']) {
    const source = readFileSync(new URL(`../src/ui/${file}.css`, import.meta.url), 'utf8').replace(
      /\/\*[\s\S]*?\*\//g,
      '',
    );
    for (const match of source.matchAll(/(?<![-\w])border\s*:\s*([^;]+);/g))
      if (!/^(0|none)\b/.test(match[1]!.trim())) total += 1;
  }
  assert.ok(total < 30, `${total} border declarations`);
});

for (const [index, theme] of ['light', 'dark'].entries()) {
  test(`${theme}: primary and confirm destructive buttons keep AA contrast on hover`, () => {
    const tokens = Object.fromEntries(
      [...css.split('}')[index]!.matchAll(/--([\w-]+):\s*(#[\da-f]{6})/gi)].map((match) => [match[1], match[2]!]),
    );
    const onDanger = css.match(/--on-danger:\s*(#[\da-f]{6})/i)![1]!;
    assert.ok(tokens['danger-solid'], 'danger-solid token');
    assert.ok(tokens['danger-hover'], 'danger-hover token');
    assert.ok(
      contrast(onDanger, tokens['danger-solid']!) >= 4.5,
      `danger-solid: ${contrast(onDanger, tokens['danger-solid']!).toFixed(2)}:1`,
    );
    assert.ok(
      contrast(onDanger, tokens['danger-hover']!) >= 4.5,
      `danger-hover: ${contrast(onDanger, tokens['danger-hover']!).toFixed(2)}:1`,
    );
    assert.match(css, /\.button\.primary\.danger:hover:not\(:disabled\)\s*\{[^}]*background:\s*var\(--danger-hover\)/);
    assert.match(
      css,
      /\.confirm-dialog\s+\.button\.danger:hover:not\(:disabled\)\s*\{[^}]*background:\s*var\(--danger-hover\)/,
    );
  });
}
