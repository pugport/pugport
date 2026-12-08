import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { constants } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path, { join } from 'node:path';
import test from 'node:test';
import type { Host } from '../src/server/platform/host.ts';
import {
  asciiJson,
  presenceHeld,
  presenceReleased,
  processPresence,
  processReplacement,
  sweepReleased,
} from '../src/server/platform/process-presence.ts';
import { EXCLUSIVE, fixturePresence } from './helpers/presence.ts';
import { removeTreeOptions } from './helpers/temp-dir.ts';

const failure = (code: string) => Object.assign(new Error(code), { code });

/**
 * A Windows file system in memory: a file opened with EXCLUSIVE refuses every other open and its deletion until that
 * descriptor closes, as share mode 0 does. With `ignored` it behaves like a file system that ignores share modes (a VM
 * shared folder); with `EPERM` a held file refuses other opens with that error instead of a sharing violation.
 */
function windowsHost(sharing: 'honoured' | 'ignored' | 'EPERM' = 'honoured') {
  const directories = new Set<string>();
  const files = new Map<string, { holder?: number }>();
  const descriptors = new Map<number, string>();
  let next = 10;
  const calls: string[] = [];
  const fs = {
    constants,
    mkdirSync(directory: string) {
      for (let at = directory; at !== path.win32.dirname(at); at = path.win32.dirname(at)) directories.add(at);
    },
    readdirSync(directory: string) {
      return [...files.keys()]
        .filter((file) => path.win32.dirname(file) === directory)
        .map((file) => path.win32.basename(file));
    },
    unlinkSync(file: string) {
      calls.push(`unlink ${path.win32.basename(file)}`);
      const entry = files.get(file);
      if (!entry) throw failure('ENOENT');
      if (entry.holder !== undefined) throw failure('EBUSY');
      files.delete(file);
    },
    openSync(file: string, flags: number | string) {
      calls.push(`open ${path.win32.basename(file)} ${typeof flags === 'number' ? flags.toString(16) : flags}`);
      const entry = files.get(file);
      if (entry?.holder !== undefined && sharing !== 'ignored') throw failure(sharing === 'EPERM' ? 'EPERM' : 'EBUSY');
      const descriptor = next++;
      if (typeof flags === 'number' && flags & constants.O_CREAT) {
        if (entry && flags & constants.O_EXCL) throw failure('EEXIST');
        if (!directories.has(path.win32.dirname(file))) throw failure('ENOENT');
        files.set(file, flags & EXCLUSIVE ? { holder: descriptor } : {});
      } else if (!entry) throw failure('ENOENT');
      descriptors.set(descriptor, file);
      return descriptor;
    },
    closeSync(descriptor: number) {
      const file = descriptors.get(descriptor);
      descriptors.delete(descriptor);
      const entry = file === undefined ? undefined : files.get(file);
      if (entry?.holder === descriptor) delete entry.holder;
    },
    statSync(directory: string) {
      if (!directories.has(directory)) throw failure('ENOENT');
      return { isDirectory: () => true };
    },
  };
  const host = { platform: 'win32', env: {}, home: 'C:\\Users\\fixture', path: path.win32, fs } as unknown as Host;
  /** What a process that crashed while holding `file` leaves: the file, released. */
  const crash = (file: string) => {
    for (const [descriptor, name] of descriptors) if (name === file) fs.closeSync(descriptor);
  };
  return { host, files, directories, calls, crash };
}

test('presence is Windows only: elsewhere nothing is written and a record shows nothing', () => {
  const machine = windowsHost();
  const host = { ...machine.host, platform: 'darwin', path: path.posix } as Host;
  // On POSIX a held file can be deleted too, so nothing is swept.
  machine.directories.add('/home/a');
  machine.files.set('/home/a/x.presence', {});
  sweepReleased('/home/a', /\.presence$/, host);
  assert.equal(machine.files.has('/home/a/x.presence'), true);
  assert.equal(processPresence(host), undefined);
  assert.equal(presenceHeld('/tmp/x', host), undefined);
  assert.equal(
    presenceReleased('/home/a/.pugport/presence/pugport-00000000-0000-4000-8000-000000000000.presence', host),
    false,
  );
});

test('a process holds one presence file until it exits, and sweeps the ones of exited processes', () => {
  const machine = windowsHost();
  const { host, files, calls } = machine;
  const first = processPresence(host)!;
  assert.match(path.win32.basename(first), /^pugport-[0-9a-f-]{36}\.presence$/);
  assert.equal(path.win32.basename(path.win32.dirname(first)), 'presence');
  assert.equal(processPresence(host), first, 'created once per process');
  // Created atomically with no sharing; the check that the file system honours that is refused.
  assert.ok(
    calls.some((call) =>
      call.endsWith(
        `${path.win32.basename(first)} ${(constants.O_CREAT | constants.O_EXCL | constants.O_RDWR | EXCLUSIVE).toString(16)}`,
      ),
    ),
  );
  assert.equal(presenceHeld(first, host), true);
  assert.equal(presenceReleased(first, host), false);

  // Another process starts: the first one's file, still held, survives its sweep.
  const crashed = path.win32.join(path.win32.dirname(first), 'pugport-11111111-1111-4111-8111-111111111111.presence');
  files.set(crashed, {});
  const second = processPresence({ ...host } as Host);
  assert.ok(second);
  assert.notEqual(second, first);
  assert.equal(files.has(first), true);
  assert.equal(files.has(crashed), false, 'a released file of an exited process is swept');

  machine.crash(first);
  assert.equal(presenceHeld(first, host), false);
  assert.equal(presenceReleased(first, host), true, 'released: the pid, if it answers, names another process');
  files.delete(first);
  assert.equal(presenceHeld(first, host), undefined);
  assert.equal(presenceReleased(first, host), true, 'gone from a folder that is still there');
});

test('a file system that ignores share modes gives no presence, so records keep the pid check alone', () => {
  // Only a sharing violation (EBUSY) proves that other processes are refused; any other failure proves nothing.
  for (const sharing of ['ignored', 'EPERM'] as const) {
    const { host, files } = windowsHost(sharing);
    assert.equal(processPresence(host), undefined, sharing);
    assert.equal(files.size, 0, sharing);
  }
});

test('a record shows a released owner only through a presence path this module could have made', () => {
  const { host, files, directories, calls } = windowsHost();
  const directory = 'C:\\Users\\fixture\\.pugport\\presence';
  const name = 'pugport-22222222-2222-4222-8222-222222222222.presence';
  directories.add(directory);
  files.set(path.win32.join(directory, name), {});
  assert.equal(presenceReleased(path.win32.join(directory, name), host), true);
  for (const value of [
    undefined,
    42,
    '',
    `.pugport\\presence\\${name}`,
    `\\\\server\\share\\.pugport\\presence\\${name}`,
    `\\\\?\\C:\\Users\\fixture\\.pugport\\presence\\${name}`,
    `C:\\Users\\fixture\\.pugport\\presence\\..\\presence\\${name}`,
    `C:\\Users\\fixture\\.pugport\\other\\${name}`,
    `C:\\Users\\fixture\\presence\\${name}`,
    `${directory}\\pugport-not-a-uuid.presence`,
    `${directory}\\${name}.txt`,
  ]) {
    calls.length = 0;
    assert.equal(presenceReleased(value, host), false, String(value));
    assert.deepEqual(calls, [], `${String(value)} is never opened`);
  }
  // Missing from a folder this process cannot see (another drive mapping): nothing is shown.
  assert.equal(presenceReleased(`D:\\Users\\fixture\\.pugport\\presence\\${name}`, host), false);
});

test('records read outside Node are written as ASCII JSON that reads back unchanged', () => {
  const value = { port: 4317, presence: 'C:\\Users\\王宇\\José 😀\\.pugport\\presence\\x.presence', pid: 12 };
  const text = asciiJson(value);
  assert.match(text, /^[\x20-\x7e]*$/);
  assert.ok(text.includes('\\u738b\\u5b87'));
  assert.deepEqual(JSON.parse(text), value);
});

test('a parent replaced after this process started is reported, then any later change of start time', async () => {
  const answers = ['900', '900', '901', ''];
  const runs: string[] = [];
  const host = {
    platform: 'win32',
    env: { SystemRoot: 'C:\\Windows' },
    path: path.win32,
    run: async (file: string) => {
      runs.push(file);
      return { stdout: answers.shift() ?? '', stderr: '' };
    },
  } as unknown as Host;
  const later = processReplacement(42, 899, host);
  assert.equal(await later(), true, 'started after this process: another process took the id');
  const same = processReplacement(42, 1000, host);
  assert.equal(await same(), false);
  assert.equal(await same(), true, 'a new start time for the same id');
  assert.equal(await same(), undefined, 'unknown stays unknown');
  assert.equal(runs.length, 4);
  assert.equal(runs[0], 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe');
  const elsewhere = processReplacement(42, 0, { ...host, platform: 'darwin' } as Host);
  assert.equal(await elsewhere(), undefined);
  assert.equal(runs.length, 4, 'nothing runs outside Windows');
});

test('Windows: a real presence file stays held while its process runs and is released when it is killed', async (t) => {
  if (process.platform !== 'win32') return t.skip('share modes are a Windows file system feature');
  const own = processPresence();
  assert.ok(own);
  assert.equal(presenceHeld(own), true);
  assert.equal(presenceReleased(own), false);

  const root = await mkdtemp(join(tmpdir(), 'presence-'));
  t.after(() => rm(root, removeTreeOptions));
  /**
   * A child process that reports its presence, then waits to be killed or, with `exit`, exits on its own. One that
   * waits first starts a helper process of its own that keeps running: detached, since libuv puts other children in a
   * job that ends with their parent.
   */
  const child = (exit: boolean) => {
    const script = `
      import { processPresence } from ${JSON.stringify(new URL('../src/server/platform/process-presence.ts', import.meta.url).href)};
      import { spawn } from 'node:child_process';
      const presence = processPresence();
      ${
        exit
          ? 'console.log(JSON.stringify({ presence })); process.exitCode = 0;'
          : `const helper = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true, detached: true });
             console.log(JSON.stringify({ presence, helper: helper.pid }));
             setInterval(() => {}, 1000);`
      }
    `;
    const spawned = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const exited = new Promise((resolve) => spawned.once('exit', resolve));
    t.after(() => {
      if (spawned.exitCode === null && spawned.signalCode === null) spawned.kill('SIGKILL');
    });
    const reported = new Promise<{ presence: string; helper?: number }>((resolve, reject) => {
      let output = '';
      spawned.stdout.on('data', (chunk: Buffer) => {
        output += chunk;
        if (output.includes('\n')) resolve(JSON.parse(output.slice(0, output.indexOf('\n'))));
      });
      spawned.once('error', reject);
    });
    return { spawned, exited, reported };
  };
  const crashing = child(false);
  const { presence, helper } = await crashing.reported;
  assert.ok(presence);
  assert.ok(helper);
  t.after(() => {
    try {
      process.kill(helper, 'SIGKILL');
    } catch {}
  });
  assert.equal(presenceHeld(presence), true);
  assert.equal(presenceReleased(presence), false);
  // A crash: no exit handlers run, so the file stays where records name it. The helper it started still runs but did
  // not inherit the handle, so it cannot keep the crashed process looking alive.
  crashing.spawned.kill('SIGKILL');
  await crashing.exited;
  assert.doesNotThrow(() => process.kill(helper, 0), 'the helper outlives its parent');
  assert.equal(presenceHeld(presence), false);
  assert.equal(presenceReleased(presence), true);
  // A normal exit releases and deletes it before other exit handlers, so the run's temporary folder can be removed.
  const exiting = child(true);
  const gone = (await exiting.reported).presence;
  assert.ok(gone);
  await exiting.exited;
  assert.equal(presenceHeld(gone), undefined);

  // Released before the test ends: removing a folder around a held file retries at every level and can take hours.
  const fixture = fixturePresence(root, true);
  try {
    assert.equal(presenceReleased(fixture.file), false);
  } finally {
    fixture.release();
  }
  assert.equal(presenceReleased(fixture.file), true);
});
