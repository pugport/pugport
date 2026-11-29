import assert from 'node:assert/strict';
import { test } from 'node:test';
import { currentHost } from '../src/server/platform/host.ts';

// Exits at once and leaves a child running with its output, as `(job &)` in a shell's startup files does.
const leavesJob = `require('node:child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 4000)'], { stdio: 'inherit', detached: true, windowsHide: true }).unref()`;

test('runSync with discardOutput returns when the program exits, not when a child it left running does', () => {
  const began = Date.now();
  assert.equal(currentHost().runSync(process.execPath, ['-e', leavesJob], { timeout: 3000, discardOutput: true }), '');
  const elapsed = Date.now() - began;
  assert.ok(elapsed < 1500, `returned after ${elapsed} ms`);
});
