import { publishSessionToken } from '../src/server/platform/desktop-endpoint.ts';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import type { ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import express from 'express';
import { TerminalChat, conversationTitle } from '../src/cli/chat.ts';
import { PugPortClient } from '../src/cli/client.ts';
import { ChatFooter, PugEditor, PugHeader, ReplyBlock, shortPath } from '../src/cli/components.ts';
import { applyRunEvent, newLiveRun, replyView } from '../src/cli/conversation-view.ts';
import { pickChoices, pickLabel } from '../src/cli/model-picker.ts';
import { messageRouting } from '../src/cli/routing.ts';
import { stripTerminalSequences, TuiMainScreen, visibleWidth, type Terminal, type TUI } from '../src/cli/pi-tui.ts';
import { pugLogoLines, pugLogoWidth } from '../src/cli/pug-logo.ts';
import { Theme } from '../src/cli/theme.ts';
import { terminalCommandRoutes } from '../src/server/terminal-command.ts';
import type { RunRecord, RuntimeSnapshot, RuntimeTarget, Workflow } from '../src/shared/types.ts';
import { findNode, nextTurn, uiBundle, uiHarness } from './helpers/ui-harness.ts';
import { listenForFetch } from './helpers/fetch-port.ts';
import { fakeHost } from './helpers/fake-host.ts';
import { removeTreeOptions } from './helpers/temp-dir.ts';
import { terminalTyped } from './helpers/terminal-typed.ts';

const plain = new Theme(false);
const colored = new Theme(true, 'dark', 'truecolor');
const text = (lines: readonly string[]) => stripTerminalSequences(lines.join('\n'));

/** An in-memory terminal: records what the TUI writes and lets the test type. */
class FakeTerminal implements Terminal {
  output = '';
  title = '';
  private onInput?: (data: string) => void;
  constructor(
    readonly columns = 100,
    readonly rows = 40,
  ) {}
  start(onInput: (data: string) => void) {
    this.onInput = onInput;
  }
  stop() {}
  async drainInput() {}
  write(data: string) {
    this.output += data;
  }
  get kittyProtocolActive() {
    return false;
  }
  moveBy() {}
  hideCursor() {}
  showCursor() {}
  clearLine() {}
  clearFromCursor() {}
  clearScreen() {}
  setTitle(title: string) {
    this.title = title;
  }
  setProgress() {}
  setProgramStatus() {}
  type(data: string) {
    this.onInput?.(data);
  }
  get screen() {
    return stripTerminalSequences(this.output);
  }
}

async function until(check: () => boolean, what: string, ms = 8000) {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await new Promise((done) => setTimeout(done, 20));
  }
}

test('the pug: half-block pixels in colour, a line drawing without colour, always the same width', () => {
  const drawn = pugLogoLines({ color: true, mode: 'truecolor' });
  assert.equal(drawn.length, 9);
  assert.ok(drawn.join('').includes('▀'));
  assert.ok(drawn.every((line) => stripTerminalSequences(line).length === pugLogoWidth));
  const line = pugLogoLines({ color: false });
  assert.ok(line.every((row) => !row.includes('\x1b') && row.length === pugLogoWidth));
  assert.match(line.join('\n'), /\(@\) {2}\(@\)/);
});

test('header: the pug beside name, quota and mode; one line face on narrow terminals; no colour codes with NO_COLOR', () => {
  const info = () => ({ version: '9.9.9', write: false, quota: 'Claude 60% · Codex 140%' });
  const wide = new PugHeader(colored, info).render(100);
  assert.ok(wide.length >= 9, 'logo height');
  assert.ok(wide.join('').includes('▀'));
  const shown = text(wide);
  assert.match(shown, /PugPort v9\.9\.9/);
  assert.match(shown, /额度 Claude 60% · Codex 140%/);
  assert.match(shown, /只读/);
  assert.match(shown, /Esc 取消回复/);
  const narrow = new PugHeader(plain, () => ({ ...info(), write: true })).render(50);
  // Only the plain reset that ends a cut line; no colours.
  assert.equal(narrow.join('\n').replaceAll('\x1b[0m', '').includes('\x1b'), false);
  assert.match(narrow[0]!, /\(•ᴥ•\) PugPort v9\.9\.9/);
  assert.match(narrow.join('\n'), /可修改这个文件夹里的文件/);
  assert.ok(narrow.every((row) => visibleWidth(row) <= 50));
});

test('footer: folder and mode, then quota on the left and the account that answered last on the right', () => {
  const home = process.env.USERPROFILE || process.env.HOME || '/home/user';
  assert.equal(shortPath(join(home, 'code', 'app'), home), join('~', 'code', 'app'));
  assert.equal(shortPath(home, home), '~');
  assert.equal(shortPath(join(home, '..', 'elsewhere'), home), join(home, '..', 'elsewhere'));
  const footer = new ChatFooter(plain, () => ({
    cwd: join(home, 'code', 'app'),
    write: true,
    title: 'Terminal · hi',
    quota: 'Claude 60%',
    last: 'Claude B · opus-test',
  })).render(80);
  assert.equal(footer.length, 2);
  assert.match(footer[0]!, /code.app • 可改文件 • Terminal · hi/);
  assert.match(footer[1]!, /^额度 Claude 60% +上一条：Claude B · opus-test$/);
  assert.equal(visibleWidth(footer[1]!), 80);

  // A long folder is cut from the front, here through a wide character; the mode and a lost connection stay.
  const [place] = new ChatFooter(plain, () => ({
    cwd: join(home, 'Projects', 'a-very-long-folder-name', '.claude', '工作树', 'some-task-4293f7'),
    write: true,
    title: 'Terminal · hi',
    quota: '',
    offline: '正在重新连接 PugPort…',
  })).render(60);
  assert.match(text([place!]), /^….*some-task-4293f7 • 可改文件 • 正在重新连接 PugPort… • …$/);
  assert.equal(visibleWidth(place!), 60);
});

test('a reply: who answered, its tool calls, then the answer as Markdown; failures show the reason', () => {
  const live = newLiveRun();
  applyRunEvent(live, {
    seq: 1,
    at: '',
    type: 'tool',
    text: 'Read',
    data: { toolCallId: 't1', tool: 'Read', path: 'src/a.ts', status: 'inProgress' },
  });
  applyRunEvent(live, { seq: 2, at: '', type: 'tool', text: 'Read', data: { toolCallId: 't1', status: 'completed' } });
  applyRunEvent(live, { seq: 3, at: '', type: 'text', text: '## Done\n\nAll **good**.' });
  // A replayed event is ignored.
  assert.equal(applyRunEvent(live, { seq: 3, at: '', type: 'text', text: 'again' }), false);
  const workflow = {
    id: 'w1',
    conversationId: 'c1',
    status: 'running',
    phase: 'execute',
    runIds: ['r1'],
    agentPreset: { id: 'investigation', name: '只读调查' },
  } as unknown as Workflow;
  const runs = [
    { id: 'r1', route: { runtimeId: 'claude-b', model: 'opus-test' }, output: '', events: [] },
  ] as unknown as RunRecord[];
  const targets: RuntimeTarget[] = [
    { id: 'claude-b', label: 'Claude B', provider: 'claude', enabled: true, command: '', environment: 'native' },
  ];
  const view = replyView({ workflow, runs, live: new Map([['r1', live]]), targets });
  assert.equal(view.label, '只读调查 · Claude B · opus-test');
  assert.equal(view.activity, 'Claude B · opus-test 正在回复');
  assert.deepEqual(view.tools, [{ id: 't1', name: 'Read', detail: 'src/a.ts', status: 'done' }]);
  const block = new ReplyBlock(plain);
  block.update(view);
  const shown = text(block.render(60));
  assert.match(shown, /● PugPort · 只读调查 · Claude B · opus-test/);
  assert.match(shown, /✓ Read src\/a\.ts/);
  assert.match(shown, /Done/);
  assert.match(shown, /All good\./);

  const failed = replyView({
    workflow: { ...workflow, status: 'failed', error: '额度用完了' } as Workflow,
    runs,
    live: new Map(),
    targets,
  });
  block.update(failed);
  assert.match(text(block.render(60)), /额度用完了/);
});

test('editor: the working status sits in the top rule; Esc and Ctrl+C reach the chat first', () => {
  const terminal = new FakeTerminal(60, 20);
  const ui = new TuiMainScreen(terminal);
  const editor = new PugEditor(ui, plain.editor(), { paddingX: 1 });
  assert.match(editor.render(40)[0]!, /^─{40}$/);
  editor.status = () => '⠋ Claude B 正在回复 · Esc 取消';
  assert.match(editor.render(40)[0]!, /^── ⠋ Claude B 正在回复 · Esc 取消 ─+$/);
  const seen: string[] = [];
  editor.onEscape = () => (seen.push('esc'), true);
  editor.onCtrlC = () => seen.push('ctrl+c');
  editor.handleInput('\x1b');
  editor.handleInput('\x03');
  assert.deepEqual(seen, ['esc', 'ctrl+c']);
});

/** A fake backend for the chat: projects, conversations, messages, cancel and the live event stream. */
async function fakeChatBackend(
  t: TestContext,
  extra: { targets?: object[]; runtimes?: object[]; images?: string[] } = {},
) {
  const token = 'fixture-session-token-chat';
  const posts: Array<{ url: string; token?: string; body: any }> = [];
  const streams = new Set<ServerResponse>();
  const now = new Date().toISOString();
  const target = {
    id: 'claude-b',
    provider: 'claude',
    label: 'Claude B',
    enabled: true,
    command: 'x',
    environment: 'native',
  };
  const runtime = {
    id: 'claude-b',
    provider: 'claude',
    label: 'Claude B',
    status: 'ready',
    models: [],
    quota: { windows: [{ label: '5h', usedPercent: 40, durationMinutes: 300 }], observedAt: now },
  };
  const state: Record<string, any> = {
    app: { name: 'PugPort', version: 'test', platform: process.platform, dataDir: '' },
    runtimes: [runtime, ...(extra.runtimes ?? [])],
    targets: [target, ...(extra.targets ?? [])],
    settings: { agentPresets: [] },
    runs: [],
    workflows: [],
    conversationMessages: [],
    projects: [],
    // Earlier terminal conversations in this folder, for --continue; the newest one wins.
    conversations: [
      { id: 'c-old', projectId: 'p1', title: 'Terminal · older', createdAt: '2026-01-01', updatedAt: '2026-01-01' },
      { id: 'c0', projectId: 'p1', title: 'Terminal · earlier', createdAt: now, updatedAt: now },
      { id: 'c-app', projectId: 'p1', title: 'Started in the app', createdAt: now, updatedAt: '2099-01-01' },
    ],
  };
  const earlier = {
    conversation: state.conversations[1],
    messages: [
      { id: 'h1', conversationId: 'c0', role: 'user', content: 'earlier question', createdAt: now },
      {
        id: 'h2',
        conversationId: 'c0',
        role: 'assistant',
        content: 'earlier answer',
        createdAt: now,
        replyIdentity: {
          automatic: true,
          kind: 'model',
          runs: [{ runId: 'r0', runtimeId: 'claude-b', model: 'opus-old', confirmed: true }],
        },
      },
    ],
    workflows: [],
  };
  const send = (event: string, value: unknown) => {
    for (const res of streams) res.write(`event: ${event}\ndata: ${JSON.stringify(value)}\n\n`);
  };
  const app = express();
  app.use(express.json());
  app.get('/api/health', (_req, res) => res.json({ ok: true }));
  app.use((req, res, next) => {
    if (req.method === 'GET') return next();
    posts.push({ url: req.url, token: req.header('x-agent-token'), body: req.body });
    if (req.header('x-agent-token') !== token) return res.status(403).json({ error: 'Local session token required' });
    next();
  });
  app.get('/api/events', (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.write(`event: state\ndata: ${JSON.stringify(state)}\n\n`);
    streams.add(res);
    req.on('close', () => streams.delete(res));
  });
  app.post('/api/projects', (req, res) => res.status(201).json({ id: 'p1', name: 'app', path: req.body.path }));
  app.get('/api/conversations/c0', (_req, res) => res.json(earlier));
  app.post('/api/workflows/:id/cancel', (_req, res) => res.json({ ok: true }));
  let resultReads = 0;
  app.get('/api/external/tasks/w1/result', (_req, res) => {
    resultReads++;
    res.json({
      status: 'completed',
      result: 'Final hello from Claude.',
      images: (extra.images ?? []).map((path) => ({ path, mimeType: 'image/png' })),
    });
  });
  const uploads: { name: string; bytes: string; token?: string }[] = [];
  app.post('/api/conversations/c1/attachments', async (req, res) => {
    let bytes = '';
    for await (const chunk of req) bytes += chunk;
    const name = decodeURIComponent(req.header('x-attachment-name') ?? '');
    uploads.push({ name, bytes, token: req.header('x-agent-token') });
    res
      .status(201)
      .json({ id: `att-${uploads.length}`, name, mimeType: 'application/octet-stream', size: 1, kind: 'file' });
  });
  app.post('/api/conversations/c0/messages', (req, res) =>
    res.status(201).json({ message: { id: 'm9', role: 'user', content: req.body.content } }),
  );
  app.post('/api/conversations', (req, res) =>
    res
      .status(201)
      .json({ id: 'c1', projectId: req.body.projectId, title: req.body.title, createdAt: now, updatedAt: now }),
  );
  app.post('/api/conversations/c1/messages', (req, res) => {
    const workflow = {
      id: 'w1',
      conversationId: 'c1',
      status: 'running',
      phase: 'execute',
      runIds: ['r1'],
      input: req.body,
    };
    res.status(201).json({ message: { id: 'm1', role: 'user', content: req.body.content }, workflow });
    // The reply streams in, then the workflow settles with its saved final message.
    setTimeout(() => {
      state.workflows = [workflow];
      state.runs = [
        {
          id: 'r1',
          workflowId: 'w1',
          route: { runtimeId: 'claude-b', model: 'opus-test' },
          output: '',
          events: [],
          status: 'running',
        },
      ];
      send('state', state);
      send('run', { runId: 'r1', event: { seq: 1, at: now, type: 'text', text: 'Streaming hello ' } });
      send('run', { runId: 'r1', event: { seq: 2, at: now, type: 'text', text: 'from Claude' } });
    }, 50);
    setTimeout(() => {
      state.workflows = [{ ...workflow, status: 'completed', phase: 'summarize', finalMessageId: 'm2' }];
      state.conversationMessages = [
        {
          id: 'm2',
          conversationId: 'c1',
          role: 'assistant',
          content: 'Final hello from Claude.',
          createdAt: now,
          workflowId: 'w1',
          ...(extra.images
            ? {
                attachments: extra.images.map((_, index) => ({
                  id: `a${index}`,
                  name: `image-${index}.png`,
                  mimeType: 'image/png',
                  size: 1,
                  kind: 'image',
                })),
                generatedImages: extra.images.map((_, index) => ({
                  attachmentId: `a${index}`,
                  executor: 'Claude B',
                  runtimeId: 'claude-b',
                  tool: 'codex-image-gen',
                  imageModel: null,
                })),
              }
            : {}),
          replyIdentity: {
            automatic: true,
            kind: 'model',
            runs: [{ runId: 'r1', runtimeId: 'claude-b', model: 'opus-test', confirmed: true }],
          },
        },
      ];
      send('state', state);
    }, 1200);
  });
  const server = await listenForFetch(app);
  t.after(() => {
    for (const res of streams) res.end();
    server.closeAllConnections();
    server.close();
  });
  t.after(publishSessionToken(token, (server.address() as AddressInfo).port));
  return { port: (server.address() as AddressInfo).port, posts, token, uploads, resultReads: () => resultReads };
}

test('terminal chat: sends through automatic routing, streams the reply with who answered, Ctrl+C on idle exits', async (t) => {
  const backend = await fakeChatBackend(t);
  const terminal = new FakeTerminal(100, 40);
  const opened: string[] = [];
  const chat = new TerminalChat(
    { cwd: process.cwd(), write: false, resume: false },
    {
      client: new PugPortClient(backend.port),
      theme: new Theme(false),
      openDesktop: () => (opened.push('open'), true),
      terminal,
      renderer: (term): TUI => new TuiMainScreen(term),
    },
  );
  // A failed assertion must not leave the chat reconnecting forever and the test file never exiting.
  t.after(() => chat.quit());
  const finished = chat.run();
  await until(() => terminal.screen.includes('额度 Claude 60%'), 'the quota from the first state');
  assert.match(terminal.title, /^PugPort · /);
  for (const key of 'hello pug') terminal.type(key);
  terminal.type('\r');
  await until(() => terminal.screen.includes('Streaming hello from Claude'), 'the streamed reply');
  assert.match(terminal.screen, /PugPort · Claude B · opus-test/);
  assert.match(terminal.screen, /Claude B · opus-test 正在回复 · Esc 取消/);
  // Esc while it runs asks PugPort to cancel that reply.
  terminal.type('\x1b');
  await until(() => backend.posts.some((post) => post.url === '/api/workflows/w1/cancel'), 'the cancel request');
  await until(() => terminal.screen.includes('Final hello from Claude.'), 'the final answer');
  await until(() => terminal.screen.includes('上一条：Claude B · opus-test'), 'the footer label');

  const urls = backend.posts.map((post) => post.url);
  assert.deepEqual(urls, [
    '/api/projects',
    '/api/conversations',
    '/api/conversations/c1/messages',
    '/api/workflows/w1/cancel',
  ]);
  assert.deepEqual(backend.posts[0]!.body, { path: process.cwd() });
  assert.equal(backend.posts[1]!.body.title, conversationTitle('hello pug'));
  assert.match(backend.posts[1]!.body.title, /^Terminal · hello pug$/);
  const { clientMessageId, ...body } = backend.posts[2]!.body;
  assert.match(clientMessageId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(body, {
    content: 'hello pug',
    mode: 'auto',
    permissionMode: 'read-only',
    executionPolicy: 'cli-first',
    allowUnknownQuota: false,
    autoEscalate: true,
  });
  assert.ok(backend.posts.every((post) => post.token === backend.token));
  assert.equal(terminal.output.includes(backend.token), false);

  // Slash commands stay in the terminal.
  for (const key of '/open') terminal.type(key);
  terminal.type('\x1b'); // close the completion list
  terminal.type('\r');
  await until(() => terminal.screen.includes('正在打开 PugPort 桌面应用'), 'the /open note');
  assert.deepEqual(opened, ['open']);

  terminal.type('\x03');
  assert.equal(await finished, 0);
});

test(
  'terminal chat: a dragged file waits above the editor, /remove or Backspace drops one, Enter sends the rest',
  {
    // Terminal types a dragged file as a POSIX path; the chat takes files on macOS only.
    skip: process.platform === 'win32' && 'terminal paths are POSIX paths',
  },
  async (t) => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'pugport-tui-files-')));
    t.after(() => rmSync(dir, removeTreeOptions));
    writeFileSync(join(dir, 'shot one.png'), 'synthetic picture');
    writeFileSync(join(dir, 'plan.pdf'), '%PDF-1.4 synthetic');
    const backend = await fakeChatBackend(t);
    const terminal = new FakeTerminal(140, 40);
    const chat = new TerminalChat(
      { cwd: dir, write: false, resume: false },
      {
        client: new PugPortClient(backend.port),
        theme: new Theme(false),
        openDesktop: () => true,
        terminal,
        renderer: (term): TUI => new TuiMainScreen(term),
        host: fakeHost('darwin'),
      },
    );
    t.after(() => chat.quit());
    const finished = chat.run();
    await until(() => terminal.screen.includes('额度 Claude 60%'), 'the quota from the first state');
    const type = (text: string) => {
      for (const key of text) terminal.type(key);
    };
    const escaped = (name: string) => terminalTyped(`${dir}/${name}`);
    // A path typed key by key is words: it is never attached.
    type(`cat ${dir}/plan.pdf | head`);
    await new Promise((done) => setTimeout(done, 100));
    assert.doesNotMatch(terminal.screen, /附件：/);
    for (let index = 0; index < `cat ${dir}/plan.pdf | head`.length; index++) terminal.type('\x7f');
    // A drop arrives as one paste (bracketed), or in a terminal without bracketed paste as one burst.
    terminal.type(`\x1b[200~${escaped('shot one.png')} \x1b[201~`);
    await until(() => terminal.screen.includes('附件：shot one.png'), 'the first file');
    terminal.type(`${dir}/plan.pdf `);
    await until(() => terminal.screen.includes('附件：1. shot one.png、2. plan.pdf'), 'both files');
    // Backspace on the empty editor gives the last file's path back to the editor, as text.
    terminal.type('\x7f');
    await until(() => terminal.screen.includes('去掉了 plan.pdf，路径放回了输入框'), 'the Backspace removal');
    type(' stays text; what is in the picture?');
    terminal.type('\r');
    await until(() => terminal.screen.includes('Final hello from Claude.'), 'the answer');

    assert.deepEqual(
      backend.posts.map((post) => post.url),
      ['/api/projects', '/api/conversations', '/api/conversations/c1/attachments', '/api/conversations/c1/messages'],
    );
    assert.deepEqual(backend.posts[0]!.body, { path: dir });
    assert.deepEqual(backend.uploads, [{ name: 'shot one.png', bytes: 'synthetic picture', token: backend.token }]);
    const message = backend.posts[3]!.body;
    assert.match(message.content, /\/plan\.pdf +stays text; what is in the picture\?$/, 'the given-back path is text');
    assert.deepEqual(message.attachmentIds, ['att-1']);
    assert.match(terminal.screen, /what is in the picture\?\s+附件：shot one\.png/);
    terminal.type('\x03');
    assert.equal(await finished, 0);
  },
);

test(
  'terminal chat: /remove gives a dropped file back to the editor as its path',
  { skip: process.platform === 'win32' && 'terminal paths are POSIX paths' },
  async (t) => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'pugport-tui-files-')));
    t.after(() => rmSync(dir, removeTreeOptions));
    writeFileSync(join(dir, 'plan.pdf'), '%PDF-1.4 synthetic');
    const backend = await fakeChatBackend(t);
    const terminal = new FakeTerminal(140, 40);
    const chat = new TerminalChat(
      { cwd: dir, write: false, resume: false },
      {
        client: new PugPortClient(backend.port),
        theme: new Theme(false),
        openDesktop: () => true,
        terminal,
        renderer: (term): TUI => new TuiMainScreen(term),
        host: fakeHost('darwin'),
      },
    );
    t.after(() => chat.quit());
    const finished = chat.run();
    await until(() => terminal.screen.includes('额度 Claude 60%'), 'the quota from the first state');
    terminal.type(`\x1b[200~'${dir}/plan.pdf'\x1b[201~`);
    await until(() => terminal.screen.includes('附件：plan.pdf'), 'the file');
    for (const key of '/remove 1') terminal.type(key);
    terminal.type('\x1b');
    terminal.type('\r');
    await until(() => terminal.screen.includes('去掉了 plan.pdf，路径放回了输入框；没有待发的附件了。'), 'the note');
    // The path is back as it was dropped, quotes and all, as text.
    for (const key of ' please') terminal.type(key);
    terminal.type('\r');
    await until(() => backend.posts.some((post) => post.url === '/api/conversations/c1/messages'), 'the message');
    const message = backend.posts.find((post) => post.url === '/api/conversations/c1/messages')!.body;
    assert.match(message.content, new RegExp(`^'${dir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/plan\\.pdf' +please$`));
    assert.equal(message.attachmentIds, undefined);
    assert.deepEqual(backend.uploads, []);
    await until(() => terminal.screen.includes('Final hello from Claude.'), 'the answer');
    terminal.type('\x03');
    assert.equal(await finished, 0);
  },
);

test(
  'terminal chat: a dropped file that cannot go (empty, too large, one too many) comes back as its path',
  { skip: process.platform === 'win32' && 'terminal paths are POSIX paths' },
  async (t) => {
    const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'pugport-tui-files-')));
    t.after(() => rmSync(dir, removeTreeOptions));
    writeFileSync(join(dir, 'empty.txt'), '');
    const backend = await fakeChatBackend(t);
    const terminal = new FakeTerminal(140, 40);
    const chat = new TerminalChat(
      { cwd: dir, write: false, resume: false },
      {
        client: new PugPortClient(backend.port),
        theme: new Theme(false),
        openDesktop: () => true,
        terminal,
        renderer: (term): TUI => new TuiMainScreen(term),
        host: fakeHost('darwin'),
      },
    );
    t.after(() => chat.quit());
    const finished = chat.run();
    await until(() => terminal.screen.includes('额度 Claude 60%'), 'the quota from the first state');
    terminal.type(`\x1b[200~${dir}/empty.txt\x1b[201~`);
    await until(() => terminal.screen.includes('没有附上：empty.txt 是空文件。路径放回了输入框。'), 'the refusal');
    for (const key of ' was empty') terminal.type(key);
    terminal.type('\r');
    await until(() => backend.posts.some((post) => post.url === '/api/conversations/c1/messages'), 'the message');
    const message = backend.posts.find((post) => post.url === '/api/conversations/c1/messages')!.body;
    assert.match(message.content, /\/empty\.txt +was empty$/);
    assert.equal(message.attachmentIds, undefined);
    assert.deepEqual(backend.uploads, []);
    await until(() => terminal.screen.includes('Final hello from Claude.'), 'the answer');
    terminal.type('\x03');
    assert.equal(await finished, 0);
  },
);

test('terminal chat on Windows and Linux: a path in the message stays text, as before', async (t) => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'pugport-tui-files-')));
  t.after(() => rmSync(dir, removeTreeOptions));
  writeFileSync(join(dir, 'plan.pdf'), '%PDF-1.4 synthetic');
  const backend = await fakeChatBackend(t);
  const terminal = new FakeTerminal(140, 40);
  const chat = new TerminalChat(
    { cwd: dir, write: false, resume: false },
    {
      client: new PugPortClient(backend.port),
      theme: new Theme(false),
      openDesktop: () => true,
      terminal,
      renderer: (term): TUI => new TuiMainScreen(term),
      host: fakeHost('linux'),
    },
  );
  t.after(() => chat.quit());
  const finished = chat.run();
  await until(() => terminal.screen.includes('额度 Claude 60%'), 'the quota from the first state');
  for (const key of `${dir}/plan.pdf what is it`) terminal.type(key);
  terminal.type('\r');
  await until(() => terminal.screen.includes('Final hello from Claude.'), 'the answer');
  assert.deepEqual(backend.uploads, []);
  assert.equal(backend.posts.at(-1)!.body.content, `${dir}/plan.pdf what is it`);
  assert.equal(backend.posts.at(-1)!.body.attachmentIds, undefined);
  terminal.type('\x03');
  assert.equal(await finished, 0);
});

const apiCard = {
  id: 'work-key',
  provider: 'pi',
  label: 'Work Key',
  enabled: true,
  command: 'x',
  environment: 'native',
  gateway: 'api',
  apiProvider: 'openai',
};
const apiRuntime = {
  ...apiCard,
  status: 'ready',
  models: [{ id: 'openai/gpt-4.1', label: 'GPT-4.1', efforts: [] }],
  mediaModels: [
    { id: 'openai/gpt-image-1', label: 'GPT Image 1', modality: 'image' },
    { id: 'openai/gpt-image-0', label: 'Old image', modality: 'image', unsupported: true },
    { id: 'openai/sora-2', label: 'Sora 2', modality: 'video', unsupported: true },
  ],
  quota: { status: 'unknown', source: 'fixture', observedAt: null, windows: [] },
};

test('/model does not call a card with expiring credit pay-per-use; its budget comes from the provider entry', () => {
  const now = Date.parse('2026-11-30T00:00:00Z');
  const state = {
    targets: [apiCard] as RuntimeTarget[],
    runtimes: [apiRuntime] as unknown as RuntimeSnapshot[],
  };
  const budget = {
    policy: {
      limitUsd: 200,
      startedAt: '2026-11-01T00:00:00Z',
      expiresAt: '2026-12-12T05:00:00Z',
      perRunUsd: 1,
      preferExpiring: true,
    },
    spentUsd: 0,
    reservedUsd: 0,
  };
  const notes = (extra: object) =>
    pickChoices({ ...state, ...extra } as Parameters<typeof pickChoices>[0], now).map((choice) => choice.description);
  assert.ok(
    notes({})
      .slice(1)
      .every((note) => note.includes('按次计费')),
  );
  assert.ok(
    notes({ apiProviders: [{ targetId: 'work-key', budget }] })
      .slice(1)
      .every((note) => !note.includes('按次计费')),
  );
});

test('/model choices: 全自动, then each usable executor with its own default, its models and its image models', () => {
  const choices = pickChoices({
    targets: [
      { id: 'claude', provider: 'claude', label: 'Claude · 本机', enabled: true, command: '', environment: 'native' },
      { id: 'cursor', provider: 'cursor', label: 'Cursor', enabled: true, command: '', environment: 'native' },
      { id: 'off', provider: 'grok', label: 'Grok', enabled: false, command: '', environment: 'native' },
      apiCard,
    ] as RuntimeTarget[],
    runtimes: [
      { id: 'claude', status: 'ready', models: [{ id: 'opus', label: 'Opus test', efforts: [] }] },
      { id: 'cursor', status: 'missing', models: [] },
      apiRuntime,
    ] as unknown as RuntimeSnapshot[],
  });
  assert.deepEqual(
    choices.map((choice) => [choice.label, choice.description]),
    [
      ['全自动', '每条消息由 PugPort 按剩余额度挑选执行器和模型'],
      ['Claude', '执行器自己的默认模型'],
      ['Claude · Opus test', ''],
      ['Work Key', '执行器自己的默认模型 · 按次计费，钉选后可用'],
      ['Work Key · GPT-4.1', '按次计费，钉选后可用'],
      ['Work Key · GPT Image 1', '生图 · 按次计费，钉选后可用'],
    ],
  );
  assert.equal(choices[0]!.pick, undefined);
  assert.deepEqual(choices[1]!.pick, { runtimeId: 'claude', label: 'Claude' });
  assert.deepEqual(choices.at(-1)!.pick, {
    runtimeId: 'work-key',
    model: 'openai/gpt-image-1',
    label: 'Work Key · GPT Image 1',
    image: true,
  });
  assert.equal(pickLabel(undefined), '全自动');
  assert.equal(pickLabel(choices[4]!.pick), '固定：Work Key · GPT-4.1');
});

test('/model lists the newest models first and older generations and dated snapshots last, as the desktop does', () => {
  const ids = [
    'gpt-4.1',
    'gpt-4o',
    'gpt-4o-2024-08-06',
    'gpt-5.4',
    'gpt-5.4-2026-03-05',
    'gpt-5.5',
    'gpt-6-astra',
    'gpt-6-luna',
    'gpt-6.1-sol',
    'gpt-6.2-astra',
    'gpt-6.2-sol',
    'gpt-6.3-astra',
    'o3',
  ];
  const choices = pickChoices({
    targets: [apiCard] as RuntimeTarget[],
    runtimes: [
      { ...apiRuntime, models: ids.map((id) => ({ id: `openai/${id}`, label: id, efforts: [] })), mediaModels: [] },
    ] as unknown as RuntimeSnapshot[],
  });
  assert.deepEqual(
    choices.slice(2).map((choice) => [choice.pick?.model?.slice('openai/'.length), choice.description.split(' · ')[0]]),
    [
      ['gpt-6.3-astra', '按次计费，钉选后可用'],
      ['gpt-6.2-astra', '按次计费，钉选后可用'],
      ['gpt-6.2-sol', '按次计费，钉选后可用'],
      ['gpt-6.1-sol', '按次计费，钉选后可用'],
      ['gpt-6-astra', '按次计费，钉选后可用'],
      ['gpt-6-luna', '按次计费，钉选后可用'],
      ['o3', '按次计费，钉选后可用'],
      ['gpt-5.5', '更早的型号'],
      ['gpt-5.4', '更早的型号'],
      ['gpt-5.4-2026-03-05', '更早的型号'],
      ['gpt-4.1', '更早的型号'],
      ['gpt-4o', '更早的型号'],
      ['gpt-4o-2024-08-06', '更早的型号'],
    ],
  );
});

test('terminal chat /model: the pick holds for every later message, @ overrides one, 全自动 goes back', async (t) => {
  const backend = await fakeChatBackend(t, { targets: [apiCard], runtimes: [apiRuntime] });
  const terminal = new FakeTerminal(110, 40);
  const chat = new TerminalChat(
    { cwd: process.cwd(), write: false, resume: false },
    {
      client: new PugPortClient(backend.port),
      theme: new Theme(false),
      openDesktop: () => true,
      terminal,
      renderer: (term): TUI => new TuiMainScreen(term),
    },
  );
  t.after(() => chat.quit());
  const finished = chat.run();
  const enter = (text: string) => {
    for (const key of text) terminal.type(key);
    terminal.type('\r');
  };
  const shown = () => text(chat.ui.render(110));
  const sent = async (count: number) => {
    await until(
      () => backend.posts.filter((post) => post.url === '/api/conversations/c1/messages').length === count,
      `message ${count}`,
    );
    const { clientMessageId: _id, ...body } = backend.posts.filter(
      (post) => post.url === '/api/conversations/c1/messages',
    )[count - 1]!.body;
    return body;
  };
  await until(() => terminal.screen.includes('额度 Claude 60%'), 'the first state');
  assert.match(shown(), /只读 • 全自动/);

  enter('/model');
  await until(() => shown().includes('选执行器和模型'), 'the picker');
  assert.match(shown(), /✓ 全自动/);
  assert.match(shown(), /Work Key · GPT Image 1 +生图 · 按次计费，钉选后可用/);
  assert.doesNotMatch(shown(), /Sora 2|Old image/);
  enter('image');
  await until(() => shown().includes('之后的消息都用 Work Key · GPT Image 1 生图'), 'the pick note');
  assert.doesNotMatch(shown(), /选执行器和模型/);
  assert.match(shown(), /只读 • 固定：Work Key · GPT Image 1/);

  enter('draw a pug');
  assert.deepEqual(await sent(1), {
    content: 'draw a pug',
    ...messageRouting({ write: false }),
    runtimeId: 'work-key',
    model: 'openai/gpt-image-1',
  });
  enter('@Claude B and you?');
  assert.deepEqual(await sent(2), {
    content: '@Claude B and you?',
    ...messageRouting({ write: false }),
    runtimeId: 'claude-b',
  });
  enter('@只读调查 look again');
  const role = await sent(3);
  assert.equal(role.agentPresetId, 'investigation');
  assert.equal(role.runtimeId, 'work-key');
  assert.equal(role.model, 'openai/gpt-image-1');

  // Esc leaves the pick as it was; 全自动 goes back to today's routing.
  enter('/model');
  await until(() => shown().includes('选执行器和模型'), 'the picker again');
  assert.match(shown(), /✓ Work Key · GPT Image 1/);
  terminal.type('\x1b');
  assert.doesNotMatch(shown(), /选执行器和模型/);
  enter('still fixed');
  assert.equal((await sent(4)).model, 'openai/gpt-image-1');
  enter('/model');
  await until(() => shown().includes('选执行器和模型'), 'the picker a third time');
  enter('auto');
  await until(() => shown().includes('回到全自动'), 'the automatic note');
  assert.match(shown(), /只读 • 全自动/);
  enter('plain');
  assert.deepEqual(await sent(5), { content: 'plain', ...messageRouting({ write: false }) });

  terminal.type('\x03');
  terminal.type('\x03');
  assert.equal(await finished, 0);
});

test('terminal chat --local: fixed to the local model from the start, says the card was turned on, never falls back', async (t) => {
  const backend = await fakeChatBackend(t);
  const terminal = new FakeTerminal(110, 40);
  const local = { runtimeId: 'api-omlx', label: 'oMLX', model: 'pugport-omlx/qwen', enabled: true as const };
  const chat = new TerminalChat(
    { cwd: process.cwd(), write: false, resume: false, local },
    {
      client: new PugPortClient(backend.port),
      theme: new Theme(false),
      openDesktop: () => true,
      terminal,
      renderer: (term): TUI => new TuiMainScreen(term),
    },
  );
  t.after(() => chat.quit());
  const finished = chat.run();
  const shown = () => text(chat.ui.render(110));
  await until(() => terminal.screen.includes('额度 Claude 60%'), 'the first state');
  assert.match(shown(), /已启用本机模型卡片“oMLX”。/);
  assert.match(shown(), /只读 • 固定：oMLX · qwen/);
  // The state lists no such card (turned off in the app since): the message still goes to it, and fails there.
  for (const key of 'hello') terminal.type(key);
  terminal.type('\r');
  const message = () => backend.posts.find((post) => post.url === '/api/conversations/c1/messages');
  await until(() => !!message(), 'the message');
  const { clientMessageId: _id, ...body } = message()!.body;
  assert.deepEqual(body, {
    content: 'hello',
    ...messageRouting({ write: false }),
    runtimeId: 'api-omlx',
    model: 'pugport-omlx/qwen',
    allowExecutorFallback: false,
    autoEscalate: false,
  });
  assert.doesNotMatch(shown(), /已不可用|全自动/);
  terminal.type('\x03');
  terminal.type('\x03');
  assert.equal(await finished, 0);
});

test('terminal chat: a reply with pictures prints where they are and opens each once', async (t) => {
  const images = [join(process.cwd(), 'fixture-a.png'), join(process.cwd(), 'fixture-b.png')];
  const backend = await fakeChatBackend(t, { images });
  const terminal = new FakeTerminal(160, 40);
  const opened: string[] = [];
  const chat = new TerminalChat(
    { cwd: process.cwd(), write: false, resume: false },
    {
      client: new PugPortClient(backend.port),
      theme: new Theme(false),
      openDesktop: () => true,
      openFile: (path) => opened.push(path),
      terminal,
      renderer: (term): TUI => new TuiMainScreen(term),
    },
  );
  t.after(() => chat.quit());
  const finished = chat.run();
  await until(() => terminal.screen.includes('额度 Claude 60%'), 'the first state');
  for (const key of 'draw a pug') terminal.type(key);
  terminal.type('\r');
  await until(() => opened.length === 2, 'both pictures opened');
  const shown = text(chat.ui.render(160));
  assert.match(shown, /Final hello from Claude\./);
  for (const path of images) assert.ok(shown.includes(`图片 ${path}`), path);
  // Later state frames neither print nor open them again.
  await new Promise((done) => setTimeout(done, 700));
  assert.deepEqual(opened, images);
  assert.equal(backend.resultReads(), 1);
  chat.quit();
  assert.equal(await finished, 0);
});

test('terminal chat --continue: picks the newest terminal conversation in this folder and shows its history', async (t) => {
  const backend = await fakeChatBackend(t);
  const terminal = new FakeTerminal(100, 40);
  const chat = new TerminalChat(
    { cwd: process.cwd(), write: true, resume: true },
    {
      client: new PugPortClient(backend.port),
      theme: new Theme(false),
      openDesktop: () => false,
      terminal,
      renderer: (term): TUI => new TuiMainScreen(term),
    },
  );
  t.after(() => chat.quit());
  const finished = chat.run();
  await until(() => terminal.screen.includes('接着上次的对话：Terminal · earlier'), 'the resumed conversation');
  assert.match(terminal.screen, /earlier question/);
  assert.match(terminal.screen, /PugPort · Claude B · opus-old/);
  assert.match(terminal.screen, /earlier answer/);
  assert.match(terminal.screen, /可改文件/);
  // The next message goes into that conversation, writable.
  for (const key of 'and now?') terminal.type(key);
  terminal.type('\r');
  await until(() => backend.posts.some((post) => post.url === '/api/conversations/c0/messages'), 'the follow-up');
  const followUp = backend.posts.find((post) => post.url === '/api/conversations/c0/messages')!;
  assert.equal(followUp.body.permissionMode, 'workspace-write');
  assert.equal(followUp.body.content, 'and now?');
  assert.equal(
    backend.posts.some((post) => post.url === '/api/conversations'),
    false,
  );
  chat.quit();
  assert.equal(await finished, 0);
});

test('connect settings: install, remove and retry use the persisted PATH API', async () => {
  const code = await uiBundle('src/ui/Extensions.tsx');
  const h = uiHarness(code, { Error });
  let installed = false;
  let fail = false;
  const methods: string[] = [];
  const props = {
    notify() {},
    api: async (_path: string, _body: unknown, method: string) => {
      methods.push(method);
      if (fail) throw new Error('synthetic access denied');
      if (method === 'POST') installed = true;
      if (method === 'DELETE') installed = false;
      return { folder: 'C:/Synthetic/PugPort/dist/bin', platform: 'win32', installed, automatic: true };
    },
  };
  const initial = h.render('TerminalCommand', props);
  assert.equal(initial.props.control.props.disabled, true);
  assert.equal(initial.props.control.props.children[1], '正在检查…');
  await nextTurn();
  let tree = h.render('TerminalCommand', props);
  assert.equal(tree.props.control.props.children[1], '加入 PATH');
  tree.props.control.props.onClick();
  await nextTurn();
  tree = h.render('TerminalCommand', props);
  assert.equal(tree.props.status, '已加入');
  assert.equal(tree.props.control, undefined);
  assert.equal(
    findNode(tree, (node) => node.props['aria-label'] === '加入 PATH 的命令'),
    undefined,
  );
  const remove = findNode(tree, (node) => node.type === 'button' && node.props.children === '从 PATH 移除')!;
  assert.ok(remove);
  fail = true;
  remove.props.onClick();
  await nextTurn();
  tree = h.render('TerminalCommand', props);
  assert.equal(findNode(tree, (node) => node.props.role === 'alert')!.props.children, 'synthetic access denied');
  assert.equal(tree.props.control.props.children, '重试');
  fail = false;
  tree.props.control.props.onClick();
  await nextTurn();
  tree = h.render('TerminalCommand', props);
  assert.equal(tree.props.status, undefined);
  assert.deepEqual(methods, ['GET', 'POST', 'DELETE', 'DELETE']);
  h.unmount();
});

test('the server returns the persisted terminal installation status through an injected reader', async (t) => {
  const root = join('C:', 'PugPort', 'resources', 'app');
  const folder = join(root, 'dist', 'bin');
  const app = express();
  terminalCommandRoutes(app, {
    root: join('C:', 'nowhere'),
    path: async () => ({ folder, platform: 'win32', installed: false, automatic: true }),
  });
  const server = await listenForFetch(app);
  t.after(() => server.close());
  const response = await fetch(
    `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/external/terminal-command`,
  );
  assert.equal(response.status, 200);
  assert.equal((await response.json()).installed, false);
});
