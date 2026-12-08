import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import express from 'express';
import { parseArgs } from '../src/cli/args.ts';
import { runAsk } from '../src/cli/ask.ts';
import { askFiles, attachmentLine, attachmentProblem, namedFiles } from '../src/cli/attachments.ts';
import type { PugPortClient } from '../src/cli/client.ts';
import { Theme } from '../src/cli/theme.ts';
import { attachmentUploadRoute } from '../src/server/attachment-routes.ts';
import type { Attachments } from '../src/server/attachments.ts';
import { callerGuards } from '../src/server/caller-identity.ts';
import { Controller } from '../src/server/controller.ts';
import { ExternalTasks } from '../src/server/external-tasks.ts';
import { localApiGuard, ownerApiGuard } from '../src/server/local-api-guard.ts';
import { Workspace } from '../src/server/workspace.ts';
import { listenForFetch } from './helpers/fetch-port.ts';
import { fakeHost } from './helpers/fake-host.ts';
import { removeTreeOptions } from './helpers/temp-dir.ts';

/* Files the user drags into the terminal, or names with `ask --file`, go up as the desktop composer's drops do. */

const screenshot = '截屏 2026-12-08 10.23.45.png';
function folder(t: TestContext) {
  const directory = realpathSync.native(mkdtempSync(join(tmpdir(), 'pugport-cli-files-')));
  t.after(() => rmSync(directory, removeTreeOptions));
  writeFileSync(join(directory, screenshot), 'synthetic picture');
  writeFileSync(join(directory, 'plan.pdf'), '%PDF-1.4 synthetic');
  writeFileSync(join(directory, "it's notes.txt"), 'synthetic notes');
  mkdirSync(join(directory, 'docs'));
  writeFileSync(join(directory, 'docs', 'inside.txt'), 'never read');
  return directory;
}
const captured = () => {
  let text = '';
  return {
    write: (chunk: string) => {
      text += chunk;
    },
    get text() {
      return text;
    },
  };
};

// What Terminal and iTerm2 type for a dragged file is a POSIX path; the chat takes files on macOS only.
const posix = { skip: process.platform === 'win32' && 'terminal paths are POSIX paths' };

test(
  'dragged paths: escaped spaces, quotes, file:// and ~/ name files; folders, missing paths and words stay text',
  posix,
  (t) => {
    const dir = folder(t);
    const escaped = `${dir}/${screenshot}`.replace(/([ '])/g, '\\$1');
    const both = namedFiles(`${escaped} '${dir}/plan.pdf' what is in these?`, '/elsewhere');
    assert.deepEqual(
      both.files.map((file) => file.name),
      [screenshot, 'plan.pdf'],
    );
    assert.equal(both.text, 'what is in these?');
    assert.equal(both.files[0]!.path, join(dir, screenshot));
    assert.equal(both.files[0]!.size, 'synthetic picture'.length);

    assert.deepEqual(
      namedFiles(`"${dir}/it's notes.txt" ${pathToFileURL(join(dir, 'plan.pdf')).href} ~/plan.pdf ./plan.pdf`, dir, {
        home: dir,
      }).files.map((file) => file.name),
      ["it's notes.txt", 'plan.pdf'],
      'one file named four ways is attached once',
    );
    // Never a folder or anything inside it, nor a path that names nothing, nor a word with a slash.
    const kept = `look at ${dir}/docs and /nonexistent/x.png, /help or a/b`;
    assert.deepEqual(namedFiles(kept, dir), { text: kept, files: [] });

    // While typing, only a path followed by a space counts: the terminal adds one after a dragged path.
    const typing = `${dir}/plan.pdf`;
    assert.deepEqual(namedFiles(typing, dir, { complete: true }).files, []);
    const dragged = namedFiles(`compare ${dir}/plan.pdf with`, dir, { complete: true });
    assert.deepEqual([dragged.text, dragged.files.map((file) => file.name)], ['compare with', ['plan.pdf']]);
  },
);

test('the attached line numbers several files; limits are the desktop limits', () => {
  const file = (name: string, size = 10) => ({ path: `/x/${name}`, name, size });
  assert.equal(attachmentLine([file('a.png')]), '附件：a.png');
  assert.equal(attachmentLine([file('a.png'), file('b.pdf')]), '附件：1. a.png、2. b.pdf');
  assert.match(attachmentProblem(Array.from({ length: 9 }, (_, i) => file(`${i}.txt`)))!, /最多带 8 个文件/);
  assert.match(attachmentProblem([file('big.mov', 51 * 1024 * 1024)])!, /big\.mov 超过 50 MB/);
  assert.match(attachmentProblem([file('empty.txt', 0)])!, /empty\.txt 是空文件/);
  assert.equal(attachmentProblem([file('a.png')]), undefined);
});

test('ask --file: repeatable, only for ask; each must be a file, never a folder', (t) => {
  const dir = folder(t);
  assert.deepEqual(parseArgs(['ask', '--file', 'a.png', '--file=b.pdf', 'what is this']), {
    kind: 'ask',
    task: 'what is this',
    write: false,
    files: ['a.png', 'b.pdf'],
  });
  assert.match((parseArgs(['--file', 'a.png']) as { message: string }).message, /--file 只用于 pugport ask/);
  assert.equal(parseArgs(['ask', 'x', '--file']).kind, 'error');
  assert.deepEqual(
    askFiles(['plan.pdf', `${dir}/plan.pdf`, `${dir}/${screenshot}`], dir).map((file) => file.name),
    ['plan.pdf', screenshot],
  );
  assert.throws(() => askFiles(['docs'], dir), /找不到文件：docs（--file 只收单个文件，不收文件夹）/);
  assert.throws(() => askFiles(['missing.png'], dir), /找不到文件：missing\.png/);
});

function askClient() {
  const calls: { kind: 'post' | 'upload'; url: string; body?: any; name?: string; bytes?: string }[] = [];
  const client = {
    post: async (url: string, body: any) => {
      calls.push({ kind: 'post', url, body });
      if (url === '/api/projects') return { id: 'p1' };
      if (url === '/api/conversations') return { id: 'c1' };
      return { taskId: 'task', conversationId: url.split('/')[4] };
    },
    upload: async (conversationId: string, name: string, bytes: Uint8Array) => {
      calls.push({ kind: 'upload', url: conversationId, name, bytes: Buffer.from(bytes).toString() });
      return { id: `a-${calls.filter((call) => call.kind === 'upload').length}` };
    },
    get: async (url: string) =>
      url.includes('/result?') ? { status: 'completed', result: 'A green square.' } : { status: 'completed' },
  } as unknown as PugPortClient;
  return { client, calls };
}

test('pugport ask --file uploads the files into this folder conversation, then sends the task with them', async (t) => {
  const dir = folder(t);
  const { client, calls } = askClient();
  const stderr = captured();
  const deps = { client, cwd: dir, theme: new Theme(false), stdout: captured(), stderr, host: fakeHost('darwin') };
  assert.equal(await runAsk({ task: 'what is in it', write: false, files: ['plan.pdf', screenshot] }, deps), 0);
  assert.deepEqual(calls, [
    { kind: 'post', url: '/api/projects', body: { path: dir } },
    { kind: 'post', url: '/api/conversations', body: { projectId: 'p1', title: 'what is in it' } },
    { kind: 'upload', url: 'c1', name: 'plan.pdf', bytes: '%PDF-1.4 synthetic' },
    { kind: 'upload', url: 'c1', name: screenshot, bytes: 'synthetic picture' },
    {
      kind: 'post',
      url: '/api/external/conversations/c1/messages',
      body: { message: 'what is in it', write: false, attachmentIds: ['a-1', 'a-2'] },
    },
  ]);
  assert.match(stderr.text, new RegExp(`附件：1\\. plan\\.pdf、2\\. ${screenshot}`));

  // A resumed conversation takes them; --local picks this Mac's model there.
  const resumed = askClient();
  await runAsk(
    { task: 'and this', write: false, resumeId: 'c7', files: ['plan.pdf'] },
    { ...deps, client: resumed.client },
  );
  assert.deepEqual(
    resumed.calls.map((call) => [call.kind, call.url]),
    [
      ['upload', 'c7'],
      ['post', '/api/external/conversations/c7/messages'],
    ],
  );
  const local = askClient();
  await runAsk({ task: 'look', write: false, local: true, files: ['plan.pdf'] }, { ...deps, client: local.client });
  assert.deepEqual(local.calls.at(-1)!.body, { message: 'look', write: false, local: true, attachmentIds: ['a-1'] });

  // A folder or a missing file: exit 2 before anything is created or sent.
  const none = askClient();
  const said = captured();
  assert.equal(
    await runAsk({ task: 'x', write: false, files: ['docs'] }, { ...deps, client: none.client, stderr: said }),
    2,
  );
  assert.deepEqual(none.calls, []);
  assert.match(said.text, /不收文件夹/);

  // Windows and Linux keep ask as it was.
  for (const platform of ['win32', 'linux'] as const) {
    const elsewhere = askClient();
    const told = captured();
    assert.equal(
      await runAsk(
        { task: 'x', write: false, files: ['plan.pdf'] },
        { ...deps, client: elsewhere.client, stderr: told, host: fakeHost(platform) },
      ),
      2,
    );
    assert.deepEqual(elsewhere.calls, []);
    assert.match(told.text, /--file 目前只在 macOS 上可用/);
  }
});

test('a follow-up message carries its uploaded files and, with local, this Mac local card pinned', async (t) => {
  const directory = realpathSync.native(mkdtempSync(join(tmpdir(), 'pugport-cli-follow-')));
  const controller = new Controller(directory, join(directory, 'data'));
  clearInterval(controller.timer);
  const workspace = new Workspace(controller, { autoTick: false });
  t.after(async () => {
    await workspace.close();
    await controller.close();
    rmSync(directory, removeTreeOptions);
  });
  t.mock.method(controller, 'useLocalModel', async () => ({
    runtimeId: 'api-omlx',
    label: 'oMLX',
    model: 'pugport-omlx/synthetic',
  }));
  const project = await workspace.createProject(directory);
  const conversation = workspace.createConversation(project.id, 'Terminal files');
  const tasks = new ExternalTasks(workspace);
  const sent: any[] = [];
  const send = async (_id: string, body: unknown) => (sent.push(body), {});
  const ids = ['00000000-0000-4000-8000-000000000001'];
  const local = await tasks.follow(conversation.id, { message: 'look', local: true, attachmentIds: ids }, send);
  assert.equal(local?.local?.runtimeId, 'api-omlx');
  assert.deepEqual(ids, sent[0].attachmentIds);
  assert.deepEqual(
    [sent[0].runtimeId, sent[0].model, sent[0].allowExecutorFallback, sent[0].autoEscalate],
    ['api-omlx', 'pugport-omlx/synthetic', false, false],
  );
  await tasks.follow(conversation.id, { message: 'plain' }, send);
  assert.equal(sent[1].attachmentIds, undefined);
  await assert.rejects(
    tasks.follow(conversation.id, { message: 'x', local: true, executors: ['Codex'] }, send),
    /A local task names at most its model/,
  );
});

test('the terminal may upload files with its session token; PugPort executors may not', async (t) => {
  const saved: string[] = [];
  // The caller check is cached per connection, so each kind of caller gets its own server.
  const serve = async (executor: boolean) => {
    const app = express();
    const hosts = new Set<string>();
    app.use(localApiGuard('token', hosts, new Set()));
    app.use(ownerApiGuard('owner'));
    const { refuseExecutors } = callerGuards(async () => executor);
    app.post('/api/conversations/:id/attachments', refuseExecutors);
    attachmentUploadRoute(app, {
      saveStream: async (_id: string, input: { name: string }, stream: AsyncIterable<Buffer>) => {
        let bytes = '';
        for await (const chunk of stream) bytes += chunk;
        saved.push(`${input.name}:${bytes}`);
        return { id: 'a1', name: input.name };
      },
    } as unknown as Attachments);
    const server = await listenForFetch(app);
    t.after(() => new Promise<void>((done) => server.close(() => done())));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    hosts.add(new URL(base).host);
    return (headers: Record<string, string> = {}) =>
      fetch(`${base}/api/conversations/c1/attachments`, {
        method: 'POST',
        headers: {
          'x-agent-token': 'token',
          'content-type': 'application/octet-stream',
          'x-attachment-name': encodeURIComponent(screenshot),
          ...headers,
        },
        body: 'synthetic picture',
      });
  };
  const terminal = await serve(false);
  assert.equal((await terminal()).status, 201);
  assert.deepEqual(saved, [`${screenshot}:synthetic picture`]);
  assert.equal((await terminal({ 'x-pugport-executor': '1' })).status, 403);
  const started = await serve(true);
  assert.equal((await started()).status, 403, 'a process PugPort started is refused even without the header');
  assert.equal((await started({ 'x-pugport-owner': 'owner' })).status, 201, 'the desktop window still uploads');
  assert.equal(saved.length, 2);

  // main.ts: the executor check runs before the upload handler, behind both guards.
  const source = readFileSync(new URL('../src/server/main.ts', import.meta.url), 'utf8');
  const refusal = source.indexOf("app.post('/api/conversations/:id/attachments', refuseExecutors);");
  assert.ok(refusal > source.indexOf('app.use(ownerApiGuard('));
  assert.ok(refusal > source.indexOf('app.use(localApiGuard('));
  assert.ok(refusal < source.indexOf('attachmentUploadRoute(app, workspace.attachments);'));
});
