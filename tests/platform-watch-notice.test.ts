import assert from 'node:assert/strict';
import { test } from 'node:test';
import { folderTimeNotice } from '../src/server/platform/watch-notice.ts';
import { fakeFs, fakeHost, fakeTree } from './helpers/fake-host.ts';

const windows = fakeHost('win32', {
  fs: fakeTree({ 'C:\\work\\app\\src': 'dir', 'C:\\work\\app\\src\\main.ts': 'file', 'C:\\work\\node_modules': 'dir' }),
});

test('on Windows only a folder change is a time notice; files, renames and unreadable paths still count', () => {
  assert.equal(folderTimeNotice('change', 'C:\\work\\app', 'src', windows), true);
  assert.equal(folderTimeNotice('change', 'C:\\work', 'node_modules', windows), true);
  // A recursive watch names nested paths with backslashes.
  assert.equal(folderTimeNotice('change', 'C:\\work\\app', 'src\\main.ts', windows), false);
  assert.equal(folderTimeNotice('rename', 'C:\\work\\app', 'src', windows), false);
  assert.equal(folderTimeNotice('change', 'C:\\work\\app', 'gone', windows), false);
  const locked = fakeHost('win32', {
    fs: fakeFs({
      lstatSync: () => {
        throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
      },
    }),
  });
  assert.equal(folderTimeNotice('change', 'C:\\work\\app', 'src', locked), false);
});

test('on macOS and Linux a folder notice always counts', () => {
  for (const platform of ['darwin', 'linux'] as const) {
    const host = fakeHost(platform, { fs: fakeTree({ '/work/app/src': 'dir', '/work/node_modules': 'dir' }) });
    assert.equal(folderTimeNotice('change', '/work/app', 'src', host), false);
    assert.equal(folderTimeNotice('change', '/work', 'node_modules', host), false);
  }
});
