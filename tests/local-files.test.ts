import '../src/server/platform/under-test.ts';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, sep } from 'node:path';
import { apiPreset } from '../src/shared/api-providers.ts';
import type { ExecuteContext, RunAttachment, RuntimeSnapshot, RuntimeTarget, Workflow } from '../src/shared/types.ts';
import { accountSnapshot } from '../src/server/accounting.ts';
import { apiTarget } from '../src/server/api-providers.ts';
import { createPresentation, createWord } from '../src/server/connectors-office-xml.ts';
import { probeFreeSource } from '../src/server/free-sources.ts';
import { localDocument, localFileContext, localFileText } from '../src/server/local-files.ts';
import { createPiAdapter, piAdapter } from '../src/server/adapters/pi.ts';
import { claudeAdapter } from '../src/server/adapters/claude.ts';
import { codexAdapter } from '../src/server/adapters/codex.ts';
import { Controller } from '../src/server/controller.ts';
import { Workspace } from '../src/server/workspace.ts';
import { fakeHost } from './helpers/fake-host.ts';
import { saveAttachment } from './helpers/attachments.ts';
import { idleMachineReading } from './helpers/machine-reading.ts';
import { removeTreeOptions } from './helpers/temp-dir.ts';
import { findNode, text as nodeText, uiBundle, uiHarness } from './helpers/ui-harness.ts';

/* A local model on macOS gets dragged-in files as text read on this computer; nothing goes anywhere else. */

const mac = fakeHost('darwin');
const card = (preset: string, root = 'fixture', id = `api-${preset}`): RuntimeTarget =>
  apiTarget(root, root, apiPreset(preset)!, id, apiPreset(preset)!.label);
const word = createWord(['Quarterly plan', 'Ship the synthetic widget in March.']);
const slides = createPresentation([{ title: 'Roadmap', paragraphs: ['Synthetic launch on Friday.'] }]);
// No component is installed in a test checkout, so documents take oMLX's converter or the built-in reader.
const appRoot = mkdtempSync(join(tmpdir(), 'pugport-local-files-root-'));
test.after(() => rmSync(appRoot, removeTreeOptions));

function folder(t: TestContext) {
  const directory = realpathSync.native(mkdtempSync(join(tmpdir(), 'pugport-local-files-')));
  t.after(() => rmSync(directory, removeTreeOptions));
  const file = (name: string, content: string | Buffer, text?: string): RunAttachment => {
    const path = join(directory, name);
    writeFileSync(path, content);
    return {
      id: name,
      name,
      path,
      mimeType: 'application/octet-stream',
      size: Buffer.byteLength(content),
      kind: 'file',
      text,
    };
  };
  return { directory, file };
}

/** Only oMLX's MarkItDown may be asked; it answers with the Markdown of the PDF it was sent. */
function converter(t: TestContext, answer = '# Synthetic PDF\n\nInvoice total: 42.') {
  const asked: { model: string; file: { filename: string; file_data: string } }[] = [];
  t.mock.method(globalThis, 'fetch', async (url: unknown, init?: RequestInit) => {
    assert.equal(String(url), 'http://127.0.0.1:8000/v1/chat/completions', 'only the local server is asked');
    const body = JSON.parse(String(init?.body));
    asked.push({ model: body.model, file: body.messages[0].content[0].file });
    return Response.json({ choices: [{ message: { role: 'assistant', content: answer } }] });
  });
  return asked;
}

test('oMLX lists its MarkItDown once the user exposes it: the card converts documents there, and it is no chat model', async () => {
  const listing = (models: object[]) =>
    (async (url: unknown) =>
      String(url).endsWith('/status')
        ? Response.json({ models: [] })
        : Response.json({ data: models })) as typeof fetch;
  const exposed = await probeFreeSource(
    card('omlx'),
    undefined,
    listing([
      { id: 'synthetic-chat', model_type: 'llm' },
      { id: 'MarkItDown', model_type: 'markitdown' },
    ]),
    mac,
  );
  assert.deepEqual(exposed, { models: [{ id: 'synthetic-chat', name: 'synthetic-chat' }], converter: 'MarkItDown' });
  const snapshot = await createPiAdapter({ host: mac, key: () => undefined, probe: async () => exposed }).discover({
    ...card('omlx'),
    enabled: false,
  });
  assert.equal(snapshot.localConverter, 'MarkItDown');
  assert.equal(snapshot.capabilities.documentInput, true);
  const hidden = await probeFreeSource(
    card('omlx'),
    undefined,
    listing([{ id: 'synthetic-chat', model_type: 'llm' }]),
    mac,
  );
  assert.equal(hidden.converter, undefined);
  const plain = await createPiAdapter({ host: mac, key: () => undefined, probe: async () => hidden }).discover({
    ...card('omlx'),
    enabled: false,
  });
  assert.equal(plain.localConverter, undefined);
  assert.notEqual(plain.capabilities.documentInput, true);
});

test('a dragged-in file is read on this computer: text as is, Word and PowerPoint built in, PDF through oMLX', async (t) => {
  const f = folder(t);
  const asked = converter(t);
  const read = (file: RunAttachment, omlx = true, limit = 60_000) =>
    localFileText(file, {
      appRoot,
      omlx: omlx ? { baseUrl: 'http://127.0.0.1:8000/v1', model: 'MarkItDown' } : undefined,
      omlxCard: true,
      limit,
    });
  assert.deepEqual(await read(f.file('notes.md', '# Notes\n\nKeep the synthetic plan.')), {
    name: 'notes.md',
    path: join(f.directory, 'notes.md'),
    text: '# Notes\n\nKeep the synthetic plan.',
  });
  assert.equal((await read(f.file('plan.docx', word))).text, 'Quarterly plan\nShip the synthetic widget in March.');
  assert.equal((await read(f.file('deck.pptx', slides))).text, '## 1\nRoadmap\nSynthetic launch on Friday.');
  assert.equal(asked.length, 0, 'Word and PowerPoint need no server');

  const pdf = await read(f.file('invoice.pdf', Buffer.from('%PDF-1.4 synthetic')));
  assert.equal(pdf.text, '# Synthetic PDF\n\nInvoice total: 42.');
  assert.equal(asked.length, 1);
  assert.equal(asked[0]!.model, 'MarkItDown');
  assert.equal(asked[0]!.file.filename, 'invoice.pdf');
  assert.equal(
    asked[0]!.file.file_data,
    `data:application/pdf;base64,${Buffer.from('%PDF-1.4 synthetic').toString('base64')}`,
  );

  // Without the converter a PDF is named as such, with what to turn on.
  const missing = await read(f.file('scan.pdf', Buffer.from('%PDF-1.4')), false);
  assert.equal(missing.text, undefined);
  assert.match(missing.problem!, /PDF.*读取本机办公文档.*oMLX 的设置里打开 MarkItDown/);
  const video = await read(f.file('clip.mp4', Buffer.from([0, 0, 0, 24, 102, 116, 121, 112])));
  assert.match(video.problem!, /\.mp4.*不能读视频和音频/);
  const long = await read(f.file('log.txt', 'x'.repeat(500)), true, 100);
  assert.deepEqual([long.text?.length, long.truncated], [100, true]);
  assert.equal(asked.length, 1);
});

test('a run on a local card on macOS gets the files as text; a cloud card and other systems are unchanged', async (t) => {
  const f = folder(t);
  converter(t);
  const files = [
    f.file('plan.docx', word),
    f.file('short.md', 'Already in the preview.', 'Already in the preview.'),
    f.file('clip.mp4', Buffer.from([0, 0, 0, 24])),
  ];
  const local = { ...card('omlx', f.directory), id: 'local' };
  const context = await localFileContext(local, files, { appRoot, host: mac, model: 'pugport-omlx/synthetic' });
  assert.match(context.prompt, /这台电脑在本机读出的附件文字/);
  assert.match(
    context.prompt,
    /<attachment-content name="plan\.docx">\nQuarterly plan\nShip the synthetic widget in March\.\n<\/attachment-content>/,
  );
  assert.ok(!context.prompt.includes('Already in the preview.'), 'a file shown whole in the preview is not repeated');
  assert.match(context.prompt, /clip\.mp4：本机模型读不了这种文件/);
  assert.deepEqual(
    context.problems.map((file) => file.name),
    ['clip.mp4'],
  );
  // The model's context window bounds what is added: half of it, here the 32,768-token default.
  const big = await localFileContext(local, [f.file('big.txt', 'y'.repeat(40_000))], { appRoot, host: mac });
  assert.match(big.prompt, /只放了前 16384 字/);

  for (const [target, host] of [
    [{ ...card('anthropic', f.directory), id: 'cloud' }, mac],
    [local, fakeHost('win32')],
    [local, fakeHost('linux')],
  ] as const)
    assert.deepEqual(await localFileContext(target, files, { appRoot, host }), { prompt: '', problems: [] });
  assert.equal(
    await localDocument({ ...card('anthropic', f.directory), id: 'cloud' }, files[0]!.path, { appRoot, host: mac }),
    undefined,
  );
  assert.equal(
    await localDocument(local, files[0]!.path, { appRoot, host: mac }),
    'Quarterly plan\nShip the synthetic widget in March.',
  );
  await assert.rejects(
    localDocument(local, f.file('scan.pdf', Buffer.from('%PDF')).path, { appRoot, host: mac }),
    /scan\.pdf：要在这台电脑上读 PDF/,
  );
});

test('files sent to a pinned local card arrive as text, a video is named as unreadable, and nothing else runs', async (t) => {
  const directory = realpathSync.native(mkdtempSync(join(tmpdir(), 'pugport-local-files-desk-')));
  const controller = new Controller(appRoot, join(directory, 'data'), {
    host: mac,
    readAccountIdentity: () => undefined,
  });
  clearInterval(controller.timer);
  controller.settings.taskJudgment = 'local';
  t.mock.method(controller, 'refresh', async () => {});
  t.mock.method(controller, 'machineReading', idleMachineReading);
  t.mock.method(globalThis, 'fetch', async (url: unknown) => {
    assert.equal(String(url), 'http://127.0.0.1:8000/health', 'no file leaves the computer');
    return Response.json({ status: 'healthy' });
  });
  const workspace = new Workspace(controller, { autoTick: false, retryMs: 20 });
  const others: string[] = [];
  for (const adapter of [codexAdapter, claudeAdapter])
    t.mock.method(adapter, 'execute', async (ctx: ExecuteContext) => {
      others.push(ctx.target.id);
      return { output: 'Must not run.' };
    });
  t.after(async () => {
    await workspace.close();
    await controller.close();
    assert.ok(
      basename(directory).startsWith('pugport-local-files-desk-') &&
        directory.startsWith(realpathSync.native(tmpdir()) + sep),
    );
    rmSync(directory, removeTreeOptions);
  });
  const local = { ...card('omlx', directory), id: 'local', label: 'Local' };
  const cloud: RuntimeTarget = {
    id: 'cloud',
    provider: 'claude',
    label: 'Cloud',
    command: 'unused',
    environment: 'native',
    enabled: true,
  };
  controller.targets = [local, cloud];
  const discovered = await createPiAdapter({
    host: mac,
    key: () => undefined,
    probe: async () => ({ models: [{ id: 'synthetic', name: 'synthetic' }] }),
  }).discover({ ...local, enabled: false });
  controller.snapshots = [
    accountSnapshot(discovered, local),
    {
      id: 'cloud',
      provider: 'claude',
      label: 'Cloud',
      environment: 'native',
      installed: true,
      status: 'ready',
      models: [{ id: 'claude-model', label: 'Model', efforts: [] }],
      quota: { status: 'unknown', source: 'fixture', observedAt: new Date().toISOString(), windows: [] },
      capabilities: { execute: true, resume: false, cancel: true, approvals: true, imageInput: true },
      refreshedAt: new Date().toISOString(),
    },
  ];
  const runs: ExecuteContext[] = [];
  t.mock.method(piAdapter, 'execute', async (ctx: ExecuteContext) => {
    runs.push(ctx);
    return { output: 'Read them.' };
  });
  const project = await workspace.createProject(directory);
  const conversation = workspace.createConversation(project.id);
  const attach = (name: string, data: Buffer) =>
    saveAttachment(workspace.attachments, conversation.id, {
      name,
      mimeType: 'application/octet-stream',
      dataBase64: data.toString('base64'),
    });
  const docx = await attach('plan.docx', word);
  const video = await attach('clip.mp4', Buffer.from([0, 0, 0, 24, 102, 116, 121, 112]));
  const sent = await workspace.send(conversation.id, {
    content: 'Summarise the plan and the clip.',
    mode: 'chat',
    permissionMode: 'read-only',
    executionPolicy: 'cli-first',
    runtimeId: 'local',
    model: 'pugport-omlx/synthetic',
    allowExecutorFallback: false,
    attachmentIds: [docx.id, video.id],
  });
  const deadline = Date.now() + 20_000;
  let flow = workspace.store.get<Workflow>('workflow', sent.workflow.id)!;
  while (!['completed', 'blocked', 'failed', 'cancelled'].includes(flow.status) && Date.now() < deadline) {
    await workspace.tickQueue();
    await new Promise((resolve) => setTimeout(resolve, 20));
    flow = workspace.store.get<Workflow>('workflow', sent.workflow.id)!;
  }
  assert.equal(flow.status, 'completed', flow.error ?? JSON.stringify(flow.scheduling ?? ''));
  assert.equal(runs.length, 1);
  assert.match(
    runs[0]!.input.prompt,
    /<attachment-content name="plan\.docx">\nQuarterly plan\nShip the synthetic widget in March\./,
  );
  assert.match(runs[0]!.input.prompt, /clip\.mp4：本机模型读不了这种文件（\.mp4）/);
  const run = controller.run(flow.runIds.at(-1)!)!;
  assert.ok(
    run.events.some((event) => event.data?.kind === 'local-file' && /clip\.mp4：本机模型读不了/.test(event.text ?? '')),
    'the user is told which file the local model could not read',
  );
  assert.deepEqual(others, []);
});

test('the composer tells what a pinned local card takes: pictures per model, documents per what this computer converts', async () => {
  const picker = uiHarness(await uiBundle('src/ui/Workspace.tsx'));
  const local = { ...card('omlx'), id: 'local' };
  const runtime = (imageInput: boolean, documentInput?: boolean): RuntimeSnapshot => ({
    id: 'local',
    provider: 'pi',
    label: 'Local',
    environment: 'native',
    installed: true,
    status: 'ready',
    local: true,
    models: [{ id: 'pugport-omlx/synthetic', label: 'synthetic', efforts: ['off'], imageInput }],
    quota: { status: 'unknown', source: 'fixture', observedAt: '2026-12-08T00:00:00Z', windows: [] },
    capabilities: { execute: true, resume: true, cancel: true, approvals: true, imageInput, documentInput },
    refreshedAt: '2026-12-08T00:00:00Z',
  });
  const hint = (snapshot: RuntimeSnapshot) =>
    findNode(
      picker.render('WorkspaceExecutionFields', {
        state: { targets: [local], runtimes: [snapshot] },
        policy: 'api-only',
        selection: 'local',
        model: 'pugport-omlx/synthetic',
        onSelection() {},
        onModel() {},
      }),
      (node) => String(node.props.className ?? '').includes('composer-local-input'),
    );
  assert.equal(nodeText(hint(runtime(true))), '这台电脑上的模型能收：图片和文件');
  assert.equal(nodeText(hint(runtime(false))), '这台电脑上的模型能收：文件（不能看图）');
  assert.match(hint(runtime(false))!.props.title, /PDF 和 Excel 要先在「扩展」里装/);
  assert.match(hint(runtime(false, true))!.props.title, /PDF、Excel 等文件在这台电脑上读成文字/);
  assert.equal(hint({ ...runtime(true), local: false }), undefined, 'a cloud card shows no such line');
});
