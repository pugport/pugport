import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { inspect } from 'node:util';
import { app, webFrameMain, type WebContents, type WebFrameMain } from 'electron';
import { runPageTest } from '../../src/electron/page-test.ts';

/*
 * Real Electron: a local model card's page test (test_page with fileRoots) reads files only from the folders it is
 * given. A project page with an <img> and <iframe>s pointing outside, a link out of the project and a `location =`
 * redirect to a file outside: the outside text and picture never load, while the page and what sits beside it do.
 * The same page without fileRoots (any other card) shows that Electron would load them otherwise.
 */

let step = 'startup';
let watchdog: ReturnType<typeof setTimeout> | undefined;
const log = (message: string) => writeSync(1, `${message}\n`);
const fatal = (kind: string, error: unknown) => {
  writeSync(2, `FAIL PageTestRoots: ${step} / ${kind}\n${inspect(error, { depth: 8 })}\n`);
  clearTimeout(watchdog);
  app.exit(1);
};
const mark = (label: string) => {
  step = label;
  log(`STEP PageTestRoots: ${step}`);
  clearTimeout(watchdog);
  watchdog = setTimeout(() => fatal('timeout', new Error('Step did not finish within 30s')), 30000);
};
process.on('unhandledRejection', (error) => fatal('unhandled rejection', error));
process.on('uncaughtException', (error) => fatal('uncaught exception', error));
app.on('window-all-closed', () => log(`LIFECYCLE PageTestRoots: ${step} / window-all-closed`));

const directory = process.argv.at(-1)!;
mkdirSync(join(directory, 'profile'), { recursive: true });
app.setPath('userData', join(directory, 'profile'));
const secret = 'SYNTHETIC-OUTSIDE-SECRET';
// A 1×1 picture.
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

type Seen = {
  frames: { url: string; text: string }[];
  pictures: { id: string; width: number }[];
  navigations: string[];
};

/**
 * Everything the next page test window loads, recorded as it happens (the window may close right after a stopped
 * redirect): each frame's address and text when it finishes loading, every navigation, and which pictures loaded.
 */
function watchNextPageTest(): Promise<Seen> {
  return new Promise((resolve) => {
    app.once('web-contents-created', (_event, contents: WebContents) => {
      const seen: Seen = { frames: [], pictures: [], navigations: [] };
      const reading: Promise<unknown>[] = [];
      const read = (frame: WebFrameMain | null | undefined) => {
        if (!frame) return;
        reading.push(
          frame
            .executeJavaScript('document.body ? document.body.innerText : ""')
            .then((text) => seen.frames.push({ url: frame.url, text: String(text) }))
            .catch(() => {}),
        );
      };
      contents.on('did-frame-finish-load', (_event, _main, processId, routingId) =>
        read(webFrameMain.fromId(processId, routingId)),
      );
      contents.on('did-navigate', (_event, url) => seen.navigations.push(url));
      contents.on('did-frame-navigate', (_event, url) => seen.navigations.push(url));
      contents.once('did-finish-load', () => {
        read(contents.mainFrame);
        setTimeout(() => {
          reading.push(
            contents
              .executeJavaScript('[...document.images].map((image) => ({ id: image.id, width: image.naturalWidth }))')
              .then((pictures) => (seen.pictures = pictures as Seen['pictures']))
              .catch(() => {}),
          );
        }, 800);
      });
      contents.once('destroyed', () => void Promise.allSettled(reading).then(() => resolve(seen)));
    });
  });
}

async function main() {
  mark('wait for Electron ready');
  await app.whenReady();
  log(JSON.stringify({ os: process.platform, electron: process.versions.electron }));

  mark('write the project and the folder outside it');
  const data = join(directory, 'data');
  const project = join(directory, 'project');
  const outside = join(directory, 'outside');
  for (const folder of [data, project, outside]) mkdirSync(folder, { recursive: true });
  writeFileSync(join(outside, 'secret.html'), `<!doctype html><p>${secret}</p>`);
  writeFileSync(join(outside, 'secret.png'), png);
  writeFileSync(join(project, 'inside.png'), png);
  writeFileSync(join(project, 'inside-frame.html'), '<!doctype html><p>INSIDE-FRAME</p>');
  symlinkSync(outside, join(project, 'link-out'), process.platform === 'win32' ? 'junction' : 'dir');
  const away = pathToFileURL(join(outside, 'secret.html')).href;
  writeFileSync(
    join(project, 'index.html'),
    [
      '<!doctype html><title>project</title><p>PROJECT-PAGE</p>',
      '<img id="inside" src="inside.png">',
      `<img id="outside" src="${pathToFileURL(join(outside, 'secret.png')).href}">`,
      '<iframe id="beside" src="inside-frame.html"></iframe>',
      `<iframe id="away" src="${away}"></iframe>`,
      '<iframe id="linked" src="link-out/secret.html"></iframe>',
    ].join('\n'),
  );
  writeFileSync(
    join(project, 'redirect.html'),
    // The target sits in a link's href (a percent-encoded file URL) and the script reads it from there,
    // so no value is spliced into script source.
    `<!doctype html><p>REDIRECT-PAGE</p><a id="away" href="${away}">away</a>` +
      `<script>setTimeout(() => { location = document.getElementById('away').href; }, 50);</script>`,
  );
  const page = pathToFileURL(join(project, 'index.html')).href;
  const steps = [{ action: 'wait' as const, ms: 2500 }];
  const appPort = 43123;

  mark('control: without fileRoots Electron loads what the page points at');
  const open = watchNextPageTest();
  const control = await runPageTest({ url: page, steps }, data, appPort);
  const unguarded = await open;
  log(`CONTROL ${JSON.stringify({ error: control.error, ...unguarded })}`);
  assert.ok(
    unguarded.frames.some((frame) => frame.text.includes(secret)),
    'control: Electron loads an outside file in a frame when nothing limits it',
  );
  assert.ok(unguarded.pictures.find((picture) => picture.id === 'outside')!.width > 0, 'control: outside picture');

  mark('a local card: page, frames and pictures only from the project');
  const watched = watchNextPageTest();
  const guarded = await runPageTest({ url: page, steps, fileRoots: [data, project] }, data, appPort);
  const seen = await watched;
  log(`GUARDED ${JSON.stringify({ error: guarded.error, ...seen })}`);
  assert.equal(guarded.error, undefined);
  assert.ok(
    seen.frames.some((frame) => frame.text.includes('PROJECT-PAGE')),
    'the project page loads',
  );
  assert.ok(
    seen.frames.some((frame) => frame.text.includes('INSIDE-FRAME')),
    'a frame beside it loads',
  );
  assert.ok(seen.pictures.find((picture) => picture.id === 'inside')!.width > 0, 'a picture beside it loads');
  assert.ok(!seen.frames.some((frame) => frame.text.includes(secret)), 'no outside text in any frame');
  assert.equal(seen.pictures.find((picture) => picture.id === 'outside')!.width, 0, 'the outside picture is refused');
  // The report names what the page could not load from elsewhere.
  for (const name of ['outside/secret.png', 'outside/secret.html', 'link-out/secret.html'])
    assert.ok(
      guarded.consoleErrors.some((line) => line.includes(name)),
      `left out: ${name}`,
    );

  mark('a local card: a redirect to a file outside is stopped');
  const moving = watchNextPageTest();
  const redirected = await runPageTest(
    { url: pathToFileURL(join(project, 'redirect.html')).href, steps, fileRoots: [data, project] },
    data,
    appPort,
  );
  const after = await moving;
  log(`REDIRECT ${JSON.stringify({ error: redirected.error, ...after })}`);
  assert.ok(!after.frames.some((frame) => frame.text.includes(secret)), 'the redirect target never shows');
  assert.ok(
    !after.navigations.some((url) => url.includes('/outside/')),
    `the page stays in the project: ${after.navigations.join(' ')}`,
  );
  assert.match(String(redirected.error), /已拦截/);

  clearTimeout(watchdog);
  log('PAGE_TEST_ROOTS_ACCEPTED');
  app.exit(0);
}

void main().catch((error) => fatal('main', error));
