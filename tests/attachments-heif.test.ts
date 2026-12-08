import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import { Attachments } from '../src/server/attachments.ts';
import { heifPhoto, heifToJpeg, sipsArguments, type JpegConverter } from '../src/server/platform/heif.ts';
import { Store } from '../src/server/store.ts';
import { WorkspaceStore } from '../src/server/workspace-store.ts';
import { saveAttachment } from './helpers/attachments.ts';
import { fakeHost } from './helpers/fake-host.ts';
import { removeTreeOptions } from './helpers/temp-dir.ts';

/* An iPhone or AirDrop photo is HEIC; on macOS it becomes a JPEG on this computer so executors can see it. */

function fixture(t: TestContext, toJpeg: JpegConverter | undefined) {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'pugport-heif-'))),
    db = new Store(dir),
    store = new WorkspaceStore(db.db),
    files = new Attachments(dir, store, toJpeg),
    conversationId = randomUUID();
  store.save('conversation', conversationId, 'project', { id: conversationId });
  t.after(() => {
    db.close();
    rmSync(dir, removeTreeOptions);
  });
  return { files, conversationId, dir };
}
// The first bytes of an HEIC file: a `ftyp` box with the `heic` brand. The rest does not matter to the fake converter.
const heic = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypheicmif1heic'), Buffer.alloc(64, 1)]);
/** What sips would write: a real JPEG, scaled when asked to fit a long edge. */
const fakeSips =
  (calls: { longEdge?: number }[], width = 3000, height = 2000): JpegConverter =>
  async (_from, to, longEdge) => {
    calls.push({ longEdge });
    const scale = longEdge ? Math.min(1, longEdge / Math.max(width, height)) : 1;
    const image = sharp({
      create: { width: Math.round(width * scale), height: Math.round(height * scale), channels: 3, background: '#3a6' },
    });
    writeFileSync(to, await image.jpeg().toBuffer());
  };

test('HEIF photos are recognised by their ftyp brand; other files are not', () => {
  assert.equal(heifPhoto(heic), true);
  assert.equal(heifPhoto(Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypmif1heic')])), true);
  assert.equal(heifPhoto(Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypisommp42')])), false, 'an MP4');
  assert.equal(heifPhoto(Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from('ftypavifmif1')])), false, 'AVIF');
  assert.equal(heifPhoto(Buffer.from('%PDF-1.4 synthetic')), false);
  // Only macOS has sips; Windows and Linux keep HEIC as a file.
  assert.equal(
    heifToJpeg(fakeHost('win32'), () => true),
    undefined,
  );
  assert.equal(
    heifToJpeg(fakeHost('linux'), () => true),
    undefined,
  );
  assert.equal(
    heifToJpeg(fakeHost('darwin'), () => false),
    undefined,
  );
  assert.equal(typeof heifToJpeg(fakeHost('darwin'), () => true), 'function');
});

test('on macOS an HEIC photo is saved as a JPEG picture, with a smaller copy when it is large', async (t) => {
  const calls: { longEdge?: number }[] = [];
  const { files, conversationId, dir } = fixture(t, fakeSips(calls));
  const saved = await saveAttachment(files, conversationId, {
    name: 'IMG_0042.HEIC',
    mimeType: 'image/heic',
    dataBase64: heic.toString('base64'),
  });
  assert.deepEqual([saved.name, saved.mimeType, saved.kind], ['IMG_0042.jpg', 'image/jpeg', 'image']);
  const stored = files.get(conversationId, saved.id);
  assert.match(stored.path, /\.jpg$/);
  assert.deepEqual([stored.width, stored.height], [3000, 2000]);
  assert.ok(
    readFileSync(stored.path)
      .subarray(0, 3)
      .equals(Buffer.from([255, 216, 255])),
    'a JPEG on disk',
  );
  // The window cannot make the smaller copy of an HEIC itself; it is made here at the fitted size.
  assert.deepEqual(calls, [{ longEdge: undefined }, { longEdge: 2048 }]);
  assert.deepEqual([stored.fitted?.mimeType, stored.fitted?.width, stored.fitted?.height], ['image/jpeg', 2048, 1365]);
  // Only the two JPEGs are left: no temporary file and no HEIC copy.
  assert.equal(readdirSync(join(dir, 'attachments')).length, 2);

  // A small photo needs no smaller copy.
  const small: { longEdge?: number }[] = [];
  const quiet = fixture(t, fakeSips(small, 800, 600));
  const photo = await saveAttachment(quiet.files, quiet.conversationId, {
    name: 'scan.heif',
    mimeType: 'image/heif',
    dataBase64: heic.toString('base64'),
  });
  assert.equal(photo.name, 'scan.jpg');
  assert.equal(quiet.files.get(quiet.conversationId, photo.id).fitted, undefined);
  assert.equal(small.length, 1);
});

test('when sips cannot read it, or off macOS, the photo stays a file under its own name', async (t) => {
  const failing = fixture(t, async () => {
    throw new Error('sips: unable to render');
  });
  const kept = await saveAttachment(failing.files, failing.conversationId, {
    name: 'IMG_0042.HEIC',
    mimeType: 'image/heic',
    dataBase64: heic.toString('base64'),
  });
  assert.deepEqual([kept.name, kept.kind, kept.mimeType], ['IMG_0042.HEIC', 'file', 'application/octet-stream']);
  assert.equal(readdirSync(join(failing.dir, 'attachments')).length, 1, 'no half-written JPEG is left');

  const elsewhere = fixture(t, undefined);
  const file = await saveAttachment(elsewhere.files, elsewhere.conversationId, {
    name: 'IMG_0042.HEIC',
    mimeType: 'image/heic',
    dataBase64: heic.toString('base64'),
  });
  assert.equal(file.kind, 'file');
});

test(
  'with the real sips on this Mac, an HEIC photo arrives as a JPEG picture',
  {
    skip: (process.platform !== 'darwin' || !existsSync('/usr/bin/sips')) && 'sips is a macOS tool',
  },
  async (t) => {
    // Tests may not start system tools through the backend's launcher, so this one runs sips with the same arguments.
    const { files, conversationId, dir } = fixture(t, async (from, to, longEdge) => {
      execFileSync('/usr/bin/sips', sipsArguments(from, to, longEdge), { stdio: 'ignore' });
    });
    const png = join(dir, 'source.png');
    const photo = join(dir, 'source.heic');
    writeFileSync(
      png,
      await sharp({ create: { width: 64, height: 48, channels: 3, background: '#d84' } })
        .png()
        .toBuffer(),
    );
    try {
      execFileSync('/usr/bin/sips', ['-s', 'format', 'heic', png, '--out', photo], { stdio: 'ignore' });
    } catch {
      return t.skip('this macOS cannot write HEIC');
    }
    const saved = await saveAttachment(files, conversationId, {
      name: 'IMG_0001.HEIC',
      mimeType: 'image/heic',
      dataBase64: readFileSync(photo).toString('base64'),
    });
    assert.deepEqual([saved.name, saved.mimeType, saved.kind], ['IMG_0001.jpg', 'image/jpeg', 'image']);
    const stored = files.get(conversationId, saved.id);
    assert.deepEqual([stored.width, stored.height], [64, 48]);
  },
);
