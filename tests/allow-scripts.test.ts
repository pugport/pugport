import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const read = (file: string) => JSON.parse(readFileSync(new URL(`../${file}`, import.meta.url), 'utf8'));
const policy: Record<string, boolean> = read('package.json').allowScripts;
const locked: Record<string, { name?: string; version?: string; hasInstallScript?: boolean }> =
  read('package-lock.json').packages;
const withScripts = Object.entries(locked)
  .filter(([path, entry]) => path && entry.hasInstallScript)
  .map(([path, entry]) => ({ name: entry.name ?? path.slice(path.lastIndexOf('node_modules/') + 13), ...entry }));

test('every locked dependency with an install script has a reviewed allowScripts entry', () => {
  const unreviewed = withScripts.filter(
    ({ name, version }) => typeof policy[name] !== 'boolean' && policy[`${name}@${version}`] !== true,
  );
  assert.deepEqual(
    unreviewed.map(({ name, version }) => `${name}@${version}`),
    [],
    'Read the new script, then run npm approve-scripts or npm deny-scripts for it.',
  );
});

test('allowScripts names only locked packages that still have install scripts', () => {
  const current = new Set(withScripts.flatMap(({ name, version }) => [name, `${name}@${version}`]));
  assert.deepEqual(
    Object.keys(policy).filter((entry) => !current.has(entry)),
    [],
  );
});
