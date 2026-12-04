import { test } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { fork } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { removeTreeOptions } from './helpers/temp-dir.ts';

// The backend awaits its lock check before it adds its IPC listeners. This child does the same, with the backend's
// handling: a desktop 'shutdown' sent meanwhile and a parent lost meanwhile must both still stop it, exactly once.
const child = `
process.send('started');
await new Promise((done) => setTimeout(done, 400));
let stops = 0;
const stop = (why) => {
  if (stops++) return;
  console.log(why);
  setTimeout(() => process.exit(0), 100);
};
process.once('disconnect', () => stop('disconnect'));
if (process.connected === false) stop('disconnected-before-listener');
process.on('message', (message) => {
  if (message?.type === 'shutdown') stop('shutdown');
});
setTimeout(() => process.exit(1), 2000);
`;

test('an IPC shutdown or a lost parent during the startup await still stops the backend once', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pugport-early-ipc-'));
  t.after(() => rmSync(dir, removeTreeOptions));
  const file = join(dir, 'child.mjs');
  writeFileSync(file, child);
  const run = async (parent: 'shutdown' | 'leave') => {
    const proc = fork(file, [], { stdio: ['ignore', 'pipe', 'inherit', 'ipc'], windowsHide: true });
    let out = '';
    proc.stdout!.on('data', (chunk) => (out += chunk));
    proc.on('message', (message) => {
      if (message !== 'started') return;
      if (parent === 'shutdown') proc.send({ type: 'shutdown' });
      else proc.disconnect();
    });
    const [code] = await once(proc, 'exit');
    return { code, lines: out.trim().split(/\r?\n/) };
  };
  assert.deepEqual(await run('shutdown'), { code: 0, lines: ['shutdown'] });
  const left = await run('leave');
  assert.equal(left.code, 0);
  assert.equal(left.lines.length, 1);
  assert.match(left.lines[0]!, /^disconnect/);
});

test('the backend checks for a parent lost before its disconnect listener existed', () => {
  const source = readFileSync(new URL('../src/server/main.ts', import.meta.url), 'utf8');
  const listener = source.indexOf("process.once('disconnect'");
  const check = source.indexOf('if (process.connected === false) void stop();');
  assert.ok(listener > 0 && check > listener, 'main.ts must check process.connected after adding its listener');
});
