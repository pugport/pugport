import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { before, test } from 'node:test';
import express from 'express';
import type { Conversation, ConversationMessage, Project, Workflow } from '../src/shared/types.ts';
import { organizeUndoRoutes } from '../src/server/organize-undo-routes.ts';
import type { WorkspaceStore } from '../src/server/workspace-store.ts';
import { PUG_PACK_RECENT_MS, pugPackPresence } from '../src/ui/pug-pack/pug-pack-presence.ts';
import { findNode, nextTurn, uiBundle, uiHarness, type UiNode } from './helpers/ui-harness.ts';
import { removeTreeOptions } from './helpers/temp-dir.ts';

const stamp = '2026-12-01T12:00:00.000Z';
const conversation: Conversation = {
  id: 'review-chat',
  projectId: 'review-project',
  title: 'Review chat',
  createdAt: stamp,
  updatedAt: stamp,
};
function workflow(id: string, extra: Partial<Workflow> = {}): Workflow {
  return {
    id,
    conversationId: conversation.id,
    projectId: conversation.projectId,
    userMessageId: `${id}-message`,
    input: { content: `Task ${id}`, mode: 'chat', permissionMode: 'read-only', executionPolicy: 'cli-first' },
    status: 'completed',
    phase: 'done',
    plan: [],
    runIds: [`${id}-run`],
    memoryRevision: 0,
    memoryExcerpt: '',
    createdAt: stamp,
    updatedAt: stamp,
    ...extra,
  } as Workflow;
}
const pack = (endedAt: string, status: Workflow['status'] = 'completed') => [
  workflow('root', { status, endedAt }),
  workflow('child', {
    status,
    endedAt,
    delegation: { parentId: 'root', requestId: 'r1', role: 'worker' },
  } as Partial<Workflow>),
];

test('a finished Pug Pack stays in the sidebar for 24 hours after it ended, then fades', () => {
  const ended = Date.parse(stamp);
  assert.equal(pugPackPresence(pack(stamp), ended + 60_000).memberCount, 2);
  assert.equal(pugPackPresence(pack(stamp), ended + PUG_PACK_RECENT_MS - 1).memberCount, 2);
  assert.deepEqual(pugPackPresence(pack(stamp), ended + PUG_PACK_RECENT_MS + 1), { memberCount: 0, activeCount: 0 });
  // A pack still working counts however long ago it started.
  const running = pugPackPresence(pack(stamp, 'running'), ended + 30 * PUG_PACK_RECENT_MS);
  assert.equal(running.memberCount, 2);
  assert.equal(running.activeCount, 2);
});

test('the sidebar Pug Pack pill uses the same collaboration gate as the dashboard it opens', () => {
  const studio = readFileSync(new URL('../src/ui/Studio.tsx', import.meta.url), 'utf8');
  assert.match(
    studio,
    /const packChatId =\s*conversation && !conversation\.incognito && canUseConversationCollaboration\(project, conversation\)/,
  );
  const workspace = readFileSync(new URL('../src/ui/Workspace.tsx', import.meta.url), 'utf8');
  assert.match(workspace, /!conversation\.incognito && canUseConversationCollaboration\(project, conversation\)/);
});

test('Archived / Recently Deleted counts render as plain counts, not keyboard shortcuts', async () => {
  const h = uiHarness(await uiBundle('src/ui/DesktopFeatures.tsx'));
  const tree = h.render('ContextMenu', {
    x: 0,
    y: 0,
    onClose() {},
    items: [
      { label: '已归档', count: '7', onSelect() {} },
      { label: '复制', shortcut: '⌘C', onSelect() {} },
    ],
  });
  const count = findNode(tree, (node) => node.props.className === 'context-menu-count');
  assert.deepEqual([count?.props.children].flat(), ['7']);
  const kbds: unknown[] = [];
  findNode(tree, (node) => {
    if (node.type === 'kbd') kbds.push([node.props.children].flat()[0]);
    return false;
  });
  assert.deepEqual(kbds, ['⌘C']);
  h.unmount();
  const studio = readFileSync(new URL('../src/ui/Studio.tsx', import.meta.url), 'utf8');
  assert.match(studio, /count: historyCount\(historyCounts\.archived\)/);
  assert.match(studio, /count: historyCount\(historyCounts\.deleted\)/);
});

const findAll = (tree: unknown, check: (node: UiNode) => boolean) => {
  const found: UiNode[] = [];
  findNode(tree, (node) => {
    if (check(node)) found.push(node);
    return false;
  });
  return found;
};

let workspaceCode: string;
before(async () => {
  workspaceCode = await uiBundle('src/ui/Workspace.tsx');
});

test('Trace branch-and-replay ignores a double click and file undo reaches the organize-undo endpoint', async () => {
  const task = workflow('task-1');
  const message: ConversationMessage = {
    id: task.userMessageId,
    conversationId: conversation.id,
    role: 'user',
    content: 'Synthetic request',
    createdAt: stamp,
  } as ConversationMessage;
  const calls: [string, unknown, string | undefined][] = [];
  let releaseBranch!: (value: unknown) => void;
  const notices: { tone: string; message: string }[] = [];
  let undoReply: Record<string, unknown> = { ok: true, alreadyUndone: false, undone: 1, remaining: 0, text: 'done' };
  const api = async (path: string, body?: unknown, method?: string) => {
    calls.push([path, body, method]);
    if (path.endsWith('/edit-and-resend')) return new Promise((resolve) => (releaseBranch = resolve));
    if (path.endsWith('/organize-undo')) return undoReply;
    return { messages: [message], workflows: [task] };
  };
  const state = {
    app: { name: 'Fixture', version: 'test', platform: 'darwin', dataDir: 'fixture' },
    projects: [],
    conversations: [conversation],
    conversationMessages: [message],
    workflows: [task],
    runs: [],
    runtimes: [],
    targets: [],
    approvals: [],
    plugins: [],
    refreshing: false,
    settings: { maxQuotaAgeSeconds: 120, reservePercent: 10, refreshSeconds: 60 },
  };
  const opened: Conversation[] = [];
  const props = {
    state,
    conversation,
    api,
    notify: (notice: { tone: string; message: string }) => notices.push(notice),
    onConversation: (next: Conversation) => opened.push(next),
    onAddProject() {},
    onMemory() {},
    onInspect() {},
    traceRequest: { runId: 'task-1-run', nonce: 1 },
  };
  const h = uiHarness(workspaceCode);
  h.render('ConversationWorkspace', props);
  await nextTurn();
  h.render('ConversationWorkspace', props);
  await nextTurn();
  const tree = h.render('ConversationWorkspace', props);
  const trace = findNode(tree, (node) => typeof node.props.onBranchAndReplay === 'function');
  assert.ok(trace, 'the Trace is open');
  assert.equal(typeof trace.props.onUndoCheckpoint, 'function', 'file undo is wired');

  trace.props.onBranchAndReplay({ conversationId: conversation.id, workflowId: task.id });
  trace.props.onBranchAndReplay({ conversationId: conversation.id, workflowId: task.id });
  await nextTurn();
  assert.equal(calls.filter(([path]) => path.endsWith('/edit-and-resend')).length, 1, 'one branch per click');
  releaseBranch({ conversation: { ...conversation, id: 'branch' } });
  await nextTurn();
  await nextTurn();
  assert.deepEqual(
    opened.map((item) => item.id),
    ['branch'],
  );

  await trace.props.onUndoCheckpoint('journal-1', '/fixture/a.txt');
  assert.deepEqual(JSON.parse(JSON.stringify(calls.at(-1))), [
    `/api/conversations/${conversation.id}/organize-undo`,
    { id: 'journal-1' },
    'POST',
  ]);
  assert.deepEqual({ ...notices.at(-1) }, { tone: 'success', message: '已撤销这次文件整理。' });
  // A partial or blocked undo shows what the undo itself reported, never "已撤销".
  for (const reply of [
    { undone: 1, remaining: 1, text: '已移回 1 项；1 项没有移回：原位置已有同名文件，没有覆盖' },
    { undone: 0, remaining: 1, text: '没有移回任何文件：已经不在了' },
  ]) {
    undoReply = { ok: true, alreadyUndone: false, ...reply };
    await trace.props.onUndoCheckpoint('journal-1', '/fixture/a.txt');
    assert.deepEqual({ ...notices.at(-1) }, { tone: 'error', message: reply.text });
  }
  h.unmount();
});

test('organize-undo only puts back a tidy-up journal that belongs to the conversation', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pugport-organize-undo-'));
  t.after(() => rmSync(root, removeTreeOptions));
  const journals = join(root, 'journals');
  const projectDir = join(root, 'project');
  mkdirSync(journals);
  mkdirSync(join(projectDir, 'sorted'), { recursive: true });
  writeFileSync(join(projectDir, 'sorted', 'a.txt'), 'synthetic');
  const previous = process.env.COMBORUNNER_FILE_MOVES_DIR;
  process.env.COMBORUNNER_FILE_MOVES_DIR = journals;
  t.after(() => {
    if (previous === undefined) delete process.env.COMBORUNNER_FILE_MOVES_DIR;
    else process.env.COMBORUNNER_FILE_MOVES_DIR = previous;
  });
  const journal = (id: string, conversationId: string) =>
    writeFileSync(
      join(journals, `${id}.json`),
      JSON.stringify({
        id,
        at: stamp,
        conversationId,
        moves: [{ from: join(projectDir, 'a.txt'), to: join(projectDir, 'sorted', 'a.txt') }],
        recycled: [],
        created: [],
      }),
    );
  journal('journal-own', conversation.id);
  journal('journal-other', 'another-chat');
  const project = { id: conversation.projectId, path: projectDir, name: 'Fixture' } as Project;
  const records: Record<string, unknown> = {
    [`conversation:${conversation.id}`]: conversation,
    [`project:${project.id}`]: project,
  };
  const store = {
    get: (kind: string, id: string) => records[`${kind}:${id}`],
    conversationWorkflows: () => [],
  } as unknown as WorkspaceStore;
  const app = express();
  app.use(express.json());
  organizeUndoRoutes(app, { store, appRoot: join(root, 'app'), dataDir: join(root, 'data') });
  const server = app.listen(0, '127.0.0.1');
  t.after(() => server.close());
  await new Promise((resolve) => server.once('listening', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const post = (chat: string, body: unknown) =>
    fetch(`${url}/api/conversations/${chat}/organize-undo`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });

  assert.equal((await post(conversation.id, { id: '../escape' })).status, 400);
  assert.equal((await post(conversation.id, { id: 'journal-other' })).status, 404, 'another chat’s journal');
  assert.equal((await post('missing-chat', { id: 'journal-own' })).status, 404);
  type UndoReply = { ok: boolean; alreadyUndone: boolean; undone: number; remaining: number; text: string };
  const undone = await post(conversation.id, { id: 'journal-own' });
  assert.equal(undone.status, 200);
  const done = (await undone.json()) as UndoReply;
  assert.equal(done.ok, true);
  assert.deepEqual([done.undone, done.remaining], [1, 0]);
  assert.equal(readFileSync(join(projectDir, 'a.txt'), 'utf8'), 'synthetic');
  const again = await post(conversation.id, { id: 'journal-own' });
  assert.equal(((await again.json()) as UndoReply).alreadyUndone, true);

  // A move that cannot go back (its original place is taken) is reported as remaining, with the undo's own text.
  writeFileSync(join(projectDir, 'sorted', 'b.txt'), 'moved');
  writeFileSync(join(projectDir, 'b.txt'), 'someone else');
  writeFileSync(
    join(journals, 'journal-blocked.json'),
    JSON.stringify({
      id: 'journal-blocked',
      at: stamp,
      conversationId: conversation.id,
      moves: [{ from: join(projectDir, 'b.txt'), to: join(projectDir, 'sorted', 'b.txt') }],
      recycled: [],
      created: [],
    }),
  );
  const blocked = (await (await post(conversation.id, { id: 'journal-blocked' })).json()) as UndoReply;
  assert.deepEqual([blocked.undone, blocked.remaining], [0, 1]);
  assert.match(blocked.text, /b\.txt/);
  assert.equal(readFileSync(join(projectDir, 'b.txt'), 'utf8'), 'someone else', 'nothing was overwritten');
});

test('a completed reply footer uses the persisted story counts and server undo state, and a 409 hides the undo', async () => {
  const task = workflow('done-1', { finalMessageId: 'done-1-reply' });
  const messages = [
    {
      id: task.userMessageId,
      conversationId: conversation.id,
      role: 'user',
      content: 'Synthetic request',
      createdAt: stamp,
      workflowId: task.id,
    },
    {
      id: 'done-1-reply',
      conversationId: conversation.id,
      role: 'assistant',
      content: 'Synthetic answer',
      createdAt: stamp,
      workflowId: task.id,
    },
  ] as ConversationMessage[];
  // What a state broadcast carries for a finished run: no events, but the bounded summary fields.
  const run = {
    id: 'done-1-run',
    workflowId: task.id,
    prompt: '',
    projectPath: '',
    kind: 'general',
    status: 'completed',
    startedAt: stamp,
    endedAt: '2026-12-01T12:00:42.000Z',
    output: 'Synthetic answer',
    summary: true,
    events: [],
    route: { runtimeId: 'mock', model: 'm', kind: 'general', reasons: [], warnings: [] },
    storySummary: {
      stepCount: 6,
      toolCallCount: 5,
      sourceCount: 3,
      fileChangeCount: 2,
      failedStepCount: 0,
      durationMs: 42_000,
      outcome: 'completed',
    },
    memoryNotices: [
      { rollbackId: 'rb-undone', target: 'user', action: 'add', summary: 'Prefers tea', at: stamp, undoneAt: stamp },
      { rollbackId: 'rb-live', target: 'memory', action: 'add', summary: 'Uses metric units', at: stamp },
    ],
  };
  const calls: string[] = [];
  const api = async (path: string) => {
    calls.push(path);
    if (path.includes('/rollback/'))
      throw Object.assign(new Error('该记忆条目已被后续修改或删除，无法自动撤销。'), { status: 409 });
    return { messages, workflows: [task] };
  };
  const state = {
    app: { name: 'Fixture', version: 'test', platform: 'darwin', dataDir: 'fixture' },
    projects: [],
    conversations: [conversation],
    conversationMessages: messages,
    workflows: [task],
    runs: [run],
    runtimes: [],
    targets: [],
    approvals: [],
    plugins: [],
    refreshing: false,
    settings: { maxQuotaAgeSeconds: 120, reservePercent: 10, refreshSeconds: 60 },
  };
  const props = {
    state,
    conversation,
    api,
    notify() {},
    onConversation() {},
    onAddProject() {},
    onMemory() {},
    onInspect() {},
  };
  const h = uiHarness(workspaceCode);
  h.render('ConversationWorkspace', props);
  await nextTurn();
  const historyOf = (current: typeof props) => {
    const element = findNode(h.render('ConversationWorkspace', current), (node) =>
      String(node.type?.name).startsWith('ConversationHistory'),
    )!;
    const history = uiHarness(workspaceCode);
    const footer = findNode(history.render('ConversationHistory', element.props), (node) =>
      String(node.type?.name).startsWith('ReplyStoryFooter'),
    );
    history.unmount();
    return footer;
  };
  const footer = historyOf(props)!;
  assert.ok(footer, 'the final reply has a story footer');
  // The footer gets its run from one memoized lookup over state.runs.
  assert.equal(footer.props.run.id, run.id);
  const f = uiHarness(workspaceCode);
  const render = () => f.render('ReplyStoryFooter', footer.props);
  const strip = findNode(render(), (node) => String(node.type?.name).startsWith('StorySummaryStrip'));
  assert.ok(strip, 'the strip shows for a summarized run that kept its counts');
  assert.equal(strip.props.run.storySummary.stepCount, 6);
  const toasts = () =>
    new Map(
      findAll(render(), (node) => String(node.type?.name).startsWith('MemoryWriteToast')).map((node) => [
        node.props.notice.rollbackId,
        node.props,
      ]),
    );
  assert.equal(toasts().get('rb-undone')?.notice.undoneAt, stamp, 'the server undone state wins after reload');
  assert.equal(toasts().get('rb-live')?.unavailable, undefined);
  await toasts().get('rb-live')!.onUndo('rb-live');
  await nextTurn();
  assert.ok(calls.some((path) => path === '/api/memory/rollback/rb-live/undo'));
  assert.match(String(toasts().get('rb-live')?.unavailable), /无法自动撤销/);
  f.unmount();
  // A summary saved before story counts were kept shows no misleading "1 步" strip.
  const legacy = uiHarness(workspaceCode);
  assert.equal(
    findNode(legacy.render('ReplyStoryFooter', { ...footer.props, run: { ...run, storySummary: undefined } }), (node) =>
      String(node.type?.name).startsWith('StorySummaryStrip'),
    ),
    undefined,
  );
  legacy.unmount();
  h.unmount();
});
