import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { parse } from '@babel/parser';

/**
 * Test files that open pull requests change and that still hold a removal without retries. They move to
 * `removeTreeOptions` once those pull requests merge, so this change does not conflict with them. Remove an entry
 * when its pull requests merge or close. Do not add new files here: a new test passes `removeTreeOptions`.
 */
const waitingForOpenPullRequests = new Set([
  'tests/antigravity.test.ts', // #99
  'tests/attachments-workflow.test.ts', // #123
  'tests/controller-core.test.ts', // #99, #117, #120
  'tests/cursor-http.test.ts', // #99
  'tests/discovery.test.ts', // #99
  'tests/extensions.test.ts', // #99
  'tests/grok-discovery-helper.test.ts', // #124
  'tests/in-place-retry.test.ts', // #114
  'tests/npm-license-supplements.test.ts', // #117
  'tests/pi-extension.test.ts', // #117
  'tests/pi-native-probe.mjs', // #117
  'tests/pi.test.ts', // #117
  'tests/platform-windows-pins.test.ts', // #99
  'tests/retired-jev.test.ts', // #99
  'tests/run-export.test.ts', // #113
  'tests/sandbox-learning-report.test.ts', // #115, #120
  'tests/sandbox-report-directory.test.ts', // #120
  'tests/sandbox-sdk-capabilities.test.ts', // #115, #120
  'tests/verification-sandbox.test.ts', // #111
]);

type Node = { type: string; start: number; loc: { start: { line: number } }; [key: string]: unknown };

function* sources(directory: string): Generator<string> {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = join(directory, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules' && entry.name !== 'fixtures') yield* sources(full);
    } else if (/\.(ts|tsx|mts|cts|js|cjs|mjs)$/.test(entry.name) && !/\.d\.c?ts$/.test(entry.name)) yield full;
  }
}

function visit(node: unknown, found: (node: Node) => void) {
  if (!node || typeof (node as Node).type !== 'string') return;
  found(node as Node);
  for (const [key, value] of Object.entries(node)) {
    if (key === 'loc' || key.endsWith('Comments')) continue;
    if (Array.isArray(value)) for (const child of value) visit(child, found);
    else if (value && typeof (value as Node).type === 'string') visit(value, found);
  }
}

const isRemoval = (callee: Node) =>
  (callee.type === 'Identifier' && ['rm', 'rmSync'].includes(callee.name as string)) ||
  (callee.type === 'MemberExpression' &&
    !callee.computed &&
    ['rm', 'rmSync'].includes((callee.property as Node).name as string));

/** `{ recursive: true, force: true }` with no `maxRetries` and nothing spread in that could carry it. */
function withoutRetries(options: Node) {
  if (options.type !== 'ObjectExpression') return false;
  const names = new Set<string>();
  for (const property of options.properties as Node[]) {
    if (property.type !== 'ObjectProperty') return false;
    const key = property.key as Node;
    names.add(key.type === 'Identifier' ? (key.name as string) : String(key.value));
  }
  return names.has('recursive') && names.has('force') && !names.has('maxRetries');
}

test('every recursive forced removal in tests retries while Windows still holds the folder', () => {
  const root = process.cwd();
  const offenders: string[] = [];
  for (const file of sources(join(root, 'tests'))) {
    const name = relative(root, file).split(sep).join('/');
    if (waitingForOpenPullRequests.has(name)) continue;
    const typescript = /\.[mc]?tsx?$/.test(file);
    const program = parse(readFileSync(file, 'utf8'), {
      sourceType: 'unambiguous',
      allowReturnOutsideFunction: true,
      plugins: typescript ? (file.endsWith('x') ? ['typescript', 'jsx'] : ['typescript']) : ['jsx'],
    }).program;
    visit(program, (node) => {
      const args = node.arguments as Node[] | undefined;
      if (node.type === 'CallExpression' && isRemoval(node.callee as Node) && args?.[1] && withoutRetries(args[1]))
        offenders.push(`${name}:${node.loc.start.line}`);
    });
  }
  assert.deepEqual(
    offenders,
    [],
    'A recursive forced rm/rmSync in tests must retry, or Windows fails it with EPERM/EBUSY while a just-exited ' +
      "process or antivirus still holds the folder. Import { removeTreeOptions } from './helpers/temp-dir.ts' and " +
      'pass it as the options (in .cjs/.mjs files or child-process scripts, add maxRetries: 10, retryDelay: 200).',
  );
});
