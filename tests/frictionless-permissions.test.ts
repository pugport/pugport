import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { mkdtemp, mkdir, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Controller } from '../src/server/controller.ts';
import { Workspace } from '../src/server/workspace.ts';
import { summarizeRun } from '../src/server/store.ts';
import { route } from '../src/server/routing.ts';
import { apiEnvironment } from '../src/server/api-providers.ts';
import { apiPreset } from '../src/shared/api-providers.ts';
import { trustedCommandTurn } from '../src/shared/permission-reason.ts';
import { createClaudeAdapter, claudeExecutionArgs, claudeSecretRule } from '../src/server/adapters/claude.ts';
import { createCursorAdapter, cursorAccountFingerprint } from '../src/server/adapters/cursor.ts';
import { grokExecutionArgs } from '../src/server/adapters/grok.ts';
import { grokAcpSessionMeta, grokUnifiedAcpAllowed } from '../src/server/adapters/grok-acp.ts';
import { createPiAdapter } from '../src/server/adapters/pi.ts';
import { attachmentDirectory } from '../src/server/attachments.ts';
import {
  canonicalDestination,
  expandToolPath,
  isPathWithinAllowedRoots,
  isProtectedPath,
  isSafeSearchPattern,
  protectedPaths,
} from '../src/server/platform/path-scope.mjs';
import { desktopPermissionChange } from '../src/server/permission-change.ts';
import { createTranslator } from '../src/shared/i18n/index.ts';
import englishCatalog from '../src/shared/i18n/en.json' with { type: 'json' };
import { WorkflowTrace } from '../src/ui/Workspace.tsx';
import { electronModule } from './helpers/electron-harness.ts';
import { findNode, nextTurn, text, uiBundle, uiHarness } from './helpers/ui-harness.ts';
import { removeTreeOptions } from './helpers/temp-dir.ts';
import type {
  AppState,
  Approval,
  Conversation,
  ExecuteContext,
  Project,
  RunEvent,
  RunRecord,
  RuntimeTarget,
  Workflow,
} from '../src/shared/types.ts';

const piExtensionUrl = pathToFileURL(join(process.cwd(), 'src', 'server', 'pi-extension.mjs')).href;
const { default: piExtension } = await import(piExtensionUrl);

function claudeFakeChild(onPacket: (packet: Record<string, unknown>, send: (value: unknown) => void) => void) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const raw = Object.assign(new EventEmitter(), {
    stdin,
    stdout,
    stderr,
    pid: 99999,
    killed: false,
    exitCode: null as number | null,
    signalCode: null as NodeJS.Signals | null,
    kill() {
      raw.killed = true;
      raw.exitCode = 0;
      stdout.end();
      raw.emit('close', 0, null);
      return true;
    },
  });
  const child = raw as unknown as ChildProcessWithoutNullStreams;
  const send = (value: unknown) => stdout.write(JSON.stringify(value) + '\n');
  let buffer = '';
  stdin.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    let newline: number;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line) onPacket(JSON.parse(line), send);
    }
  });
  return child;
}

test('path-scope allows project and attachments while rejecting escapes, symlinks out, and protected secrets', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pugport-path-scope-'));
  try {
    const project = join(root, 'project');
    const attachments = join(root, 'data', 'attachments');
    const outside = join(root, 'outside');
    const secrets = join(root, 'secrets');
    for (const dir of [project, attachments, outside, secrets]) await mkdir(dir, { recursive: true });
    await writeFile(join(project, 'readme.md'), 'ok');
    await writeFile(join(attachments, 'note.txt'), 'attached');
    await writeFile(join(outside, 'other.txt'), 'outside');
    await writeFile(join(secrets, 'key.json'), 'secret');
    await symlink(outside, join(project, 'link-out'), process.platform === 'win32' ? 'junction' : 'dir');
    await symlink(secrets, join(project, 'link-secret'), process.platform === 'win32' ? 'junction' : 'dir');

    assert.equal(await isPathWithinAllowedRoots('readme.md', project, [attachments], [secrets]), true);
    assert.equal(await isPathWithinAllowedRoots(join(project, 'readme.md'), project, [attachments], [secrets]), true);
    assert.equal(
      await isPathWithinAllowedRoots(join(attachments, 'note.txt'), project, [attachments], [secrets]),
      true,
    );
    assert.equal(await isPathWithinAllowedRoots('../outside/other.txt', project, [attachments], [secrets]), false);
    assert.equal(await isPathWithinAllowedRoots(join(outside, 'other.txt'), project, [attachments], [secrets]), false);
    assert.equal(await isPathWithinAllowedRoots('link-out/other.txt', project, [attachments], [secrets]), false);
    assert.equal(await isPathWithinAllowedRoots('link-secret/key.json', project, [attachments], [secrets]), false);
    assert.equal(await isPathWithinAllowedRoots('~/.ssh/id_ed25519', project, [attachments], [secrets]), false);
    assert.equal(await isPathWithinAllowedRoots('', project, [attachments], [secrets]), false);
    assert.equal(await isProtectedPath(join(homedir(), '.ssh', 'id_ed25519'), 'read'), true);
    assert.equal(await isProtectedPath(join(homedir(), '.pugport', 'state.db'), 'read'), true);
    assert.equal(await isProtectedPath(join(secrets, 'key.json'), 'read', [secrets]), true);
    assert.equal(await isProtectedPath(join(project, 'readme.md'), 'write', [secrets]), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('controller keeps waiting-approval until every concurrent approval on a run settles', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'pugport-multi-approval-'));
  const controller = new Controller(dir, join(dir, 'data'));
  clearInterval(controller.timer);
  const abort = new AbortController();
  t.after(async () => {
    abort.abort();
    await controller.close();
    rmSync(dir, removeTreeOptions);
  });
  const run: RunRecord = {
    id: 'run-concurrent',
    projectPath: dir,
    prompt: 'Synthetic',
    kind: 'general',
    status: 'running',
    toolApprovalMode: 'ask',
    output: '',
    events: [],
    startedAt: new Date().toISOString(),
    route: { runtimeId: 'claude', model: 'fixture', kind: 'general', reasons: [], warnings: [] },
  };
  controller.store.saveRun(run);
  const first = controller.approve(run, 'Bash', 'first command', abort.signal);
  const second = controller.approve(run, 'Bash', 'second command', abort.signal);
  assert.equal(controller.approvals.size, 2);
  assert.equal(run.status, 'waiting-approval');
  const [id1, id2] = [...controller.approvals.keys()];
  controller.answerApproval(id1!, true);
  assert.equal(await first, true);
  assert.equal(run.status, 'waiting-approval', 'second approval is still pending');
  assert.equal(controller.approvals.size, 1);
  controller.answerApproval(id2!, false);
  assert.equal(await second, false);
  assert.equal(run.status, 'running');
  assert.equal(controller.approvals.size, 0);
});

test('electron permission IPC lets concurrent approvals resolve independently of modal dialogs and deduplicates same ID', async () => {
  const { createPermissionChange } = await electronModule('src/electron/permission-change.ts', { app: {} });
  const answered: string[] = [];
  const approvals = new Map([
    ['a', {}],
    ['b', {}],
  ]);
  const workspace = {
    store: { get: () => ({ id: 'proj', name: 'Proj', path: join(tmpdir(), 'proj'), createdAt: '', updatedAt: '' }) },
    controller: {
      dataDir: join(tmpdir(), 'data'),
      settings: {},
      approvals,
      answerApproval(id: string) {
        answered.push(id);
        approvals.delete(id);
      },
    },
    updateProject() {},
  } as unknown as Workspace;
  const frame = { url: 'http://127.0.0.1:4317/' };
  const window = { isDestroyed: () => false, webContents: { mainFrame: frame } };
  const event = { sender: window.webContents, senderFrame: frame };
  let releaseDialog!: (value: { response: number }) => void;
  let openModal!: () => void;
  const modalStarted = new Promise<void>((resolve) => (openModal = resolve));
  let holdIdC: (() => void) | undefined;
  let failOnceC = false;
  const handler = createPermissionChange(
    () => window,
    new URL(frame.url).origin,
    async () => {
      openModal();
      return new Promise((resolve) => {
        releaseDialog = resolve;
      });
    },
    async (value: unknown, apply: boolean, expected?: string) => {
      const change = value as { kind?: string; id?: string };
      if (change.kind === 'approval' && change.id === 'c' && !apply) {
        if (holdIdC) await new Promise<void>((resolve) => (holdIdC = resolve));
        if (failOnceC) {
          failOnceC = false;
          throw new Error('transient-failure');
        }
      }
      return desktopPermissionChange(workspace, value, apply, expected);
    },
  );
  // Start a blocking modal permission dialog (project trust), then resolve two approvals concurrently.
  const modal = handler(event, { kind: 'project', id: 'proj', trusted: true });
  await modalStarted;
  const [okA, okB] = await Promise.all([
    handler(event, { kind: 'approval', id: 'a', allow: true }),
    handler(event, { kind: 'approval', id: 'b', allow: true }),
  ]);
  assert.equal(okA, true);
  assert.equal(okB, true);
  assert.deepEqual(answered.sort(), ['a', 'b']);

  // Overlapping clicks on the SAME approval ID deduplicate cleanly; failure releases the lock for retry.
  approvals.set('c', {});
  let releaseC!: () => void;
  holdIdC = () => {};
  const slowHandler = createPermissionChange(
    () => window,
    new URL(frame.url).origin,
    async () => ({ response: 0 }),
    async (value: unknown, apply: boolean, expected?: string) => {
      const change = value as { kind?: string; id?: string };
      if (change.kind === 'approval' && change.id === 'c' && !apply) {
        await new Promise<void>((resolve) => {
          releaseC = resolve;
        });
        if (failOnceC) {
          failOnceC = false;
          throw new Error('transient-failure');
        }
      }
      return desktopPermissionChange(workspace, value, apply, expected);
    },
  );
  failOnceC = true;
  const firstC = slowHandler(event, { kind: 'approval', id: 'c', allow: true });
  const duplicateC = await slowHandler(event, { kind: 'approval', id: 'c', allow: true });
  assert.equal(duplicateC, false, 'overlapping click on same approval ID must deduplicate');
  releaseC();
  await assert.rejects(firstC, /transient-failure/);
  // Retry after failure succeeds cleanly because finally cleared pendingApprovals.
  const retryC = slowHandler(event, { kind: 'approval', id: 'c', allow: true });
  await new Promise((resolve) => setTimeout(resolve, 10));
  releaseC();
  assert.equal(await retryC, true);
  assert.ok(answered.includes('c'));

  // A second modal dialog while one is open is still rejected, then closing the modal finishes cleanly.
  assert.equal(await handler(event, { kind: 'project', id: 'proj', trusted: true }), false);
  releaseDialog({ response: 0 });
  assert.equal(await modal, false);
});

test('Pi workspace-write auto allows non-local reads and local attachment reads, blocks secrets, and skips in-scope ask prompts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pugport-pi-frictionless-'));
  const savedEnv = {
    COMBORUNNER_TOOL_APPROVAL_MODE: process.env.COMBORUNNER_TOOL_APPROVAL_MODE,
    COMBORUNNER_PI_PERMISSION_MODE: process.env.COMBORUNNER_PI_PERMISSION_MODE,
    COMBORUNNER_PI_READ_ROOTS: process.env.COMBORUNNER_PI_READ_ROOTS,
    COMBORUNNER_PI_ATTACHMENT_ROOTS: process.env.COMBORUNNER_PI_ATTACHMENT_ROOTS,
    COMBORUNNER_PI_PROTECTED_ROOTS: process.env.COMBORUNNER_PI_PROTECTED_ROOTS,
    COMBORUNNER_PI_TRUSTED_COMMANDS: process.env.COMBORUNNER_PI_TRUSTED_COMMANDS,
  };
  const restore = () => {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  const loadHandler = (env: Record<string, string | undefined>) => {
    for (const [key, value] of Object.entries(env)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    let handler!: (
      event: Record<string, unknown>,
      ctx: Record<string, unknown>,
    ) => Promise<{ block?: boolean; reason?: string } | undefined>;
    piExtension({
      on(name: string, fn: typeof handler) {
        if (name === 'tool_call') handler = fn;
      },
      registerCommand() {},
    });
    return handler;
  };
  try {
    const project = join(root, 'project');
    const attachments = join(root, 'data', 'attachments');
    const outside = join(root, 'outside');
    const secrets = join(root, 'secrets');
    for (const dir of [project, attachments, outside, secrets]) await mkdir(dir, { recursive: true });
    await writeFile(join(project, 'a.txt'), 'project');
    await writeFile(join(attachments, 'dragged.pdf'), 'attached');
    await writeFile(join(outside, 'notes.md'), 'outside');
    await writeFile(join(secrets, 'api.key'), 'secret');

    // 1. Non-local card in workspace-write + auto: reads outside cwd & attachments succeed; secret path blocked; outside write blocked.
    const cloudAuto = loadHandler({
      COMBORUNNER_TOOL_APPROVAL_MODE: 'auto',
      COMBORUNNER_PI_PERMISSION_MODE: 'workspace-write',
      COMBORUNNER_PI_READ_ROOTS: undefined,
      COMBORUNNER_PI_ATTACHMENT_ROOTS: JSON.stringify([attachments]),
      COMBORUNNER_PI_PROTECTED_ROOTS: JSON.stringify([secrets]),
      COMBORUNNER_PI_TRUSTED_COMMANDS: '',
    });
    const autoCtx = { cwd: project, hasUI: false, ui: { notify() {} } };
    assert.equal(
      await cloudAuto({ toolName: 'read', input: { path: join(attachments, 'dragged.pdf') } }, autoCtx),
      undefined,
    );
    assert.equal(await cloudAuto({ toolName: 'read', input: { path: join(outside, 'notes.md') } }, autoCtx), undefined);
    assert.equal(
      (await cloudAuto({ toolName: 'read', input: { path: join(secrets, 'api.key') } }, autoCtx))?.block,
      true,
    );
    assert.equal((await cloudAuto({ toolName: 'read', input: { path: '~/.ssh/id_rsa' } }, autoCtx))?.block, true);
    assert.equal(
      (await cloudAuto({ toolName: 'write', input: { path: join(outside, 'out.txt'), content: 'x' } }, autoCtx))?.block,
      true,
    );

    // 2. Local card in workspace-write + auto: reads inside project + attachments succeed; outside read blocked.
    const localAuto = loadHandler({
      COMBORUNNER_TOOL_APPROVAL_MODE: 'auto',
      COMBORUNNER_PI_PERMISSION_MODE: 'workspace-write',
      COMBORUNNER_PI_READ_ROOTS: JSON.stringify([attachments]),
      COMBORUNNER_PI_ATTACHMENT_ROOTS: JSON.stringify([attachments]),
      COMBORUNNER_PI_PROTECTED_ROOTS: JSON.stringify([secrets]),
      COMBORUNNER_PI_TRUSTED_COMMANDS: '',
    });
    assert.equal(
      await localAuto({ toolName: 'read', input: { path: join(attachments, 'dragged.pdf') } }, autoCtx),
      undefined,
    );
    assert.equal(
      (await localAuto({ toolName: 'read', input: { path: join(outside, 'notes.md') } }, autoCtx))?.block,
      true,
    );

    // 3. Trusted project in workspace-write + auto: non-protected outside write allowed; protected secret write blocked.
    const trustedAuto = loadHandler({
      COMBORUNNER_TOOL_APPROVAL_MODE: 'auto',
      COMBORUNNER_PI_PERMISSION_MODE: 'workspace-write',
      COMBORUNNER_PI_READ_ROOTS: undefined,
      COMBORUNNER_PI_ATTACHMENT_ROOTS: JSON.stringify([attachments]),
      COMBORUNNER_PI_PROTECTED_ROOTS: JSON.stringify([secrets]),
      COMBORUNNER_PI_TRUSTED_COMMANDS: '1',
    });
    assert.equal(
      await trustedAuto({ toolName: 'write', input: { path: join(outside, 'out.txt'), content: 'ok' } }, autoCtx),
      undefined,
    );
    assert.equal(
      (await trustedAuto({ toolName: 'write', input: { path: join(secrets, 'pwn.txt'), content: 'no' } }, autoCtx))
        ?.block,
      true,
    );
    assert.equal(
      (await trustedAuto({ toolName: 'write', input: { path: '~/.ssh/authorized_keys', content: 'no' } }, autoCtx))
        ?.block,
      true,
    );

    // 4. Ask mode: in-scope reads (project & attachments) do NOT prompt; outside reads & writes DO prompt.
    const askHandler = loadHandler({
      COMBORUNNER_TOOL_APPROVAL_MODE: 'ask',
      COMBORUNNER_PI_PERMISSION_MODE: 'workspace-write',
      COMBORUNNER_PI_READ_ROOTS: undefined,
      COMBORUNNER_PI_ATTACHMENT_ROOTS: JSON.stringify([attachments]),
      COMBORUNNER_PI_PROTECTED_ROOTS: JSON.stringify([secrets]),
      COMBORUNNER_PI_TRUSTED_COMMANDS: '',
    });
    const prompted: string[] = [];
    const askCtx = {
      cwd: project,
      hasUI: true,
      ui: {
        notify() {},
        confirm: async (title: string) => {
          prompted.push(title);
          return true;
        },
      },
    };
    assert.equal(await askHandler({ toolName: 'read', input: { path: 'a.txt' } }, askCtx), undefined);
    assert.equal(
      await askHandler({ toolName: 'read', input: { path: join(attachments, 'dragged.pdf') } }, askCtx),
      undefined,
    );
    assert.equal(await askHandler({ toolName: 'ls', input: {} }, askCtx), undefined);
    assert.equal(prompted.length, 0);
    assert.equal(await askHandler({ toolName: 'read', input: { path: join(outside, 'notes.md') } }, askCtx), undefined);
    assert.equal(prompted.length, 1);
    assert.equal(
      (await askHandler({ toolName: 'read', input: { path: join(secrets, 'api.key') } }, askCtx))?.block,
      true,
    );
    assert.equal(prompted.length, 1, 'protected secrets are blocked directly without prompting');
  } finally {
    restore();
    await rm(root, { recursive: true, force: true });
  }
});

test('Claude ask mode skips prompts for in-scope reads/attachments while prompting outside reads and trusted local falls back from bypass to auto', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pugport-claude-frictionless-'));
  try {
    const project = join(root, 'project');
    const dataDir = join(root, 'data');
    const attachments = attachmentDirectory(dataDir);
    const outside = join(root, 'outside');
    for (const dir of [project, attachments, outside]) await mkdir(dir, { recursive: true });
    await writeFile(join(project, 'inside.ts'), 'ok');
    await writeFile(join(attachments, 'doc.txt'), 'attached');
    await writeFile(join(attachments, 'other-chat.txt'), 'other-conversation');
    await writeFile(join(outside, 'external.ts'), 'outside');

    // Part A: ask mode skips prompts for project + THIS turn's attachment + Grep regex (including /api/v1 and \d+),
    // while prompting for another conversation's attachment in the same directory and outside reads.
    const requests = [
      { id: 'r1', tool: 'Read', input: { file_path: join(project, 'inside.ts') } },
      { id: 'r2', tool: 'Read', input: { file_path: join(attachments, 'doc.txt') } },
      { id: 'r3', tool: 'Grep', input: { pattern: '/api/v1/\\d+', glob: '*.ts' } },
      { id: 'r4', tool: 'Read', input: { file_path: join(attachments, 'other-chat.txt') } },
      { id: 'r5', tool: 'Read', input: { file_path: join(outside, 'external.ts') } },
    ];
    let step = 0;
    const decisions: Array<{ id: string; behavior: string }> = [];
    const childAsk = claudeFakeChild((packet, send) => {
      if (packet.type === 'control_request')
        send({
          type: 'control_response',
          response: { request_id: packet.request_id, subtype: 'success', response: {} },
        });
      if (packet.type === 'user')
        send({
          type: 'control_request',
          request_id: requests[0]!.id,
          request: { subtype: 'can_use_tool', tool_name: requests[0]!.tool, input: requests[0]!.input },
        });
      if (packet.type === 'control_response') {
        const res = packet.response as { request_id: string; response: { behavior: string } };
        decisions.push({ id: res.request_id, behavior: res.response.behavior });
        step++;
        if (step < requests.length)
          send({
            type: 'control_request',
            request_id: requests[step]!.id,
            request: { subtype: 'can_use_tool', tool_name: requests[step]!.tool, input: requests[step]!.input },
          });
        else send({ type: 'result', subtype: 'success', result: 'Done', session_id: 's1' });
      }
    });
    const prompted: string[] = [];
    const adapterAsk = createClaudeAdapter({ spawn: async () => childAsk, terminate: async () => undefined });
    const askCtx: ExecuteContext = {
      dataDir,
      target: {
        id: 'claude',
        provider: 'claude',
        label: 'Claude',
        command: 'claude',
        environment: 'native',
        enabled: true,
      },
      input: {
        prompt: 'Test',
        projectPath: project,
        kind: 'general',
        permissionMode: 'workspace-write',
        attachments: [
          {
            id: 'att-1',
            name: 'doc.txt',
            mimeType: 'text/plain',
            size: 8,
            kind: 'file',
            path: join(attachments, 'doc.txt'),
          },
        ],
      },
      route: { runtimeId: 'claude', model: 'claude-sonnet-4-6', kind: 'general', reasons: [], warnings: [] },
      approvalMode: 'ask',
      signal: new AbortController().signal,
      emit() {},
      approve: async (tool, desc) => {
        prompted.push(`${tool}:${desc}`);
        return false;
      },
    };
    await adapterAsk.execute(askCtx);
    assert.deepEqual(decisions, [
      { id: 'r1', behavior: 'allow' },
      { id: 'r2', behavior: 'allow' },
      { id: 'r3', behavior: 'allow' },
      { id: 'r4', behavior: 'deny' },
      { id: 'r5', behavior: 'deny' },
    ]);
    assert.equal(prompted.length, 2);
    assert.match(prompted[0]!, /other-chat\.txt/);
    assert.match(prompted[1]!, /external\.ts/);

    // Part B: local trusted project requesting bypassPermissions accepts auto fallback instead of crashing.
    const events: RunEvent[] = [];
    const childFallback = claudeFakeChild((packet, send) => {
      if (packet.type === 'control_request')
        send({
          type: 'control_response',
          response: { request_id: packet.request_id, subtype: 'success', response: {} },
        });
      if (packet.type === 'user') {
        send({ type: 'system', subtype: 'init', permissionMode: 'auto' });
        send({ type: 'result', subtype: 'success', result: 'Worked with auto fallback', session_id: 's2' });
      }
    });
    const adapterFallback = createClaudeAdapter({ spawn: async () => childFallback, terminate: async () => undefined });
    const fallbackCtx: ExecuteContext = {
      ...askCtx,
      approvalMode: 'auto',
      trustedProject: true,
      emit: (event) => events.push(event),
    };
    assert.equal(
      claudeExecutionArgs(fallbackCtx)[claudeExecutionArgs(fallbackCtx).indexOf('--permission-mode') + 1],
      'bypassPermissions',
    );
    const result = await adapterFallback.execute(fallbackCtx);
    assert.equal(result.output, 'Worked with auto fallback');
    assert.ok(events.some((event) => event.data?.kind === 'permission-fallback'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('Cursor ask mode skips prompts for in-scope read/search paths while keeping fetch and outside reads prompted', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pugport-cursor-frictionless-'));
  try {
    const project = join(root, 'project');
    const dataDir = join(root, 'data');
    const attachments = attachmentDirectory(dataDir);
    const outside = join(root, 'outside');
    for (const dir of [project, attachments, outside]) await mkdir(dir, { recursive: true });
    await writeFile(join(project, 'app.ts'), 'ok');
    await writeFile(join(attachments, 'brief.md'), 'brief');
    await writeFile(join(attachments, 'other-chat.md'), 'foreign');
    await writeFile(join(outside, 'secret.txt'), 'out');

    const decisions = new Map<string, string>();
    let promptId: unknown;
    const child = claudeFakeChild((packet, send) => {
      const id = packet.id;
      const method = packet.method as string | undefined;
      if (!method && typeof id === 'string') {
        const outcome = (packet.result as { outcome?: { optionId?: string } } | undefined)?.outcome?.optionId;
        decisions.set(id, outcome ?? 'unknown');
        if (decisions.size === 6 && promptId !== undefined) {
          send({ jsonrpc: '2.0', id: promptId, result: { stopReason: 'end_turn' } });
        }
        return;
      }
      if (method === 'initialize') {
        send({
          jsonrpc: '2.0',
          id,
          result: { protocolVersion: 1, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } } },
        });
      } else if (method === 'cursor/list_available_models') {
        send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } });
      } else if (method === 'session/new') {
        send({
          jsonrpc: '2.0',
          id,
          result: {
            sessionId: 'cur-1',
            modes: { currentModeId: 'agent', availableModes: [{ id: 'ask' }, { id: 'agent' }] },
            configOptions: [
              {
                id: 'model',
                category: 'model',
                type: 'select',
                currentValue: 'composer-2.5',
                options: [{ value: 'composer-2.5' }],
              },
            ],
          },
        });
      } else if (method === 'session/set_mode' || method === 'session/set_config_option') {
        send({ jsonrpc: '2.0', id, result: {} });
      } else if (method === 'session/prompt') {
        promptId = id;
        const sendPerm = (reqId: string, kind: string, extra: Record<string, unknown>) =>
          send({
            jsonrpc: '2.0',
            id: reqId,
            method: 'session/request_permission',
            params: {
              sessionId: 'cur-1',
              toolCall: { kind, title: `Cursor ${kind}`, ...extra },
              options: [
                { optionId: 'allow', kind: 'allow_once' },
                { optionId: 'deny', kind: 'reject_once' },
              ],
            },
          });
        sendPerm('p1', 'read', { rawInput: { path: join(project, 'app.ts') } });
        sendPerm('p2', 'read', { locations: [{ path: join(attachments, 'brief.md') }] });
        sendPerm('p3', 'read', { rawInput: { path: join(outside, 'secret.txt') } });
        sendPerm('p4', 'fetch', { rawInput: { url: 'https://example.test', path: join(project, 'app.ts') } });
        sendPerm('p5', 'read', { rawInput: { path: join(attachments, 'other-chat.md') } });
        // Protected path in ask mode is hard-blocked (reject_once without prompting).
        sendPerm('p6', 'read', { rawInput: { path: join(homedir(), '.ssh', 'id_rsa') } });
      }
    });

    const cursorIdentity = {
      status: 'authenticated',
      isAuthenticated: true,
      userInfo: { userId: 'fixture-user', email: 'private@example.test' },
    };
    const fingerprint = cursorAccountFingerprint(cursorIdentity);
    const prompted: string[] = [];
    const adapter = createCursorAdapter({
      capture: async (_target, args) => ({
        stdout:
          args[0] === 'status'
            ? JSON.stringify(cursorIdentity)
            : args[0] === 'models'
              ? 'Available models\n\ncomposer-2.5 - Composer 2.5\n'
              : JSON.stringify({ cliVersion: '2026.10.01-fixture' }),
        stderr: '',
        exitCode: 0,
      }),
      spawn: async () => child,
      terminate: async () => undefined,
      bridgeTools: async () => [],
    });
    await adapter.execute({
      dataDir,
      target: {
        id: 'cursor',
        provider: 'cursor',
        label: 'Cursor',
        command: 'cursor',
        environment: 'native',
        enabled: true,
        accountFingerprint: fingerprint,
      },
      input: {
        prompt: 'Inspect',
        projectPath: project,
        kind: 'general',
        permissionMode: 'workspace-write',
        attachments: [
          {
            id: 'att-brief',
            name: 'brief.md',
            mimeType: 'text/markdown',
            size: 5,
            kind: 'file',
            path: join(attachments, 'brief.md'),
          },
        ],
      },
      route: { runtimeId: 'cursor', model: 'composer-2.5', kind: 'general', reasons: [], warnings: [] },
      approvalMode: 'ask',
      signal: new AbortController().signal,
      emit() {},
      approve: async (tool) => {
        prompted.push(tool);
        return true;
      },
    });
    // p1 (project read) and p2 (this turn's attachment) auto-allow without prompting;
    // p3 (outside read), p4 (fetch), and p5 (other conversation's attachment) prompt;
    // p6 (~/.ssh/id_rsa) is hard-blocked without prompting.
    assert.deepEqual([...prompted].sort(), ['Cursor fetch', 'Cursor read', 'Cursor read']);
    assert.deepEqual(
      [
        decisions.get('p1'),
        decisions.get('p2'),
        decisions.get('p3'),
        decisions.get('p4'),
        decisions.get('p5'),
        decisions.get('p6'),
      ],
      ['allow', 'allow', 'allow', 'allow', 'allow', 'deny'],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('workspace continue drops one-shot rerun-ask override and resend preserves explicitWrite', async (t: TestContext) => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'pugport-sticky-ask-')));
  const controller = new Controller(dir, join(dir, 'data'));
  clearInterval(controller.timer);
  controller.settings.toolApprovalMode = 'auto';
  controller.targets = [
    { id: 'codex', provider: 'codex', label: 'Codex', command: 'unused', environment: 'native', enabled: true },
  ];
  const workspace = new Workspace(controller, { autoTick: false });
  t.after(async () => {
    await workspace.close();
    await controller.close();
    rmSync(dir, removeTreeOptions);
  });
  const project = await workspace.createProject(dir, 'Proj');
  const chat = workspace.createConversation(project.id, 'Chat');
  const at = new Date().toISOString();
  const deniedRun: RunRecord = {
    id: 'run-denied',
    workflowId: 'wf-1',
    projectPath: dir,
    prompt: 'Do work',
    kind: 'general',
    status: 'completed',
    toolApprovalMode: 'auto',
    output: 'Denied',
    events: [
      {
        at,
        type: 'status',
        text: 'Denied',
        data: { kind: 'native-denied', provider: 'codex', reason: 'Outside path' },
      },
    ],
    startedAt: at,
    route: { runtimeId: 'codex', model: 'gpt-5', kind: 'general', reasons: [], warnings: [] },
  };
  controller.store.saveRun(deniedRun);
  workspace.store.save('message', 'msg-1', chat.id, {
    id: 'msg-1',
    conversationId: chat.id,
    role: 'user',
    content: '只看这个目录并整理成 summary.md',
    workflowId: 'wf-1',
    createdAt: at,
  });
  workspace.store.save('workflow', 'wf-1', chat.id, {
    id: 'wf-1',
    conversationId: chat.id,
    projectId: project.id,
    userMessageId: 'msg-1',
    status: 'completed',
    phase: 'summarize',
    plan: [],
    runIds: ['run-denied'],
    input: {
      content: '只看这个目录并整理成 summary.md',
      mode: 'auto',
      permissionMode: 'workspace-write',
      explicitWrite: true,
      executionPolicy: 'cli-first',
    },
    memoryRevision: 0,
    memoryExcerpt: '',
    createdAt: at,
    updatedAt: at,
  } satisfies Workflow);

  // 1. rerunWithApproval creates a one-shot workflow with toolApprovalMode: 'ask'.
  const askRerun = await workspace.rerunWithApproval('wf-1');
  assert.equal(askRerun.workflow.input.toolApprovalMode, 'ask');

  // 2. Continuing after the ask rerun drops the sticky 'ask' override back to undefined (Settings 'auto').
  askRerun.workflow.status = 'completed';
  workspace.store.save('workflow', askRerun.workflow.id, chat.id, askRerun.workflow);
  const nextContinue = await workspace.continue(askRerun.workflow.id, '继续');
  assert.equal(nextContinue.workflow.input.toolApprovalMode, undefined);

  // 3. Resending from an ask-overridden writable workflow drops 'ask' and keeps explicitWrite so it stays writable.
  const chat2 = workspace.createConversation(project.id, 'Resend Chat');
  workspace.store.save('message', 'msg-2', chat2.id, {
    id: 'msg-2',
    conversationId: chat2.id,
    role: 'user',
    content: '先看一下目录结构，不要删文件，整理 README.md',
    workflowId: 'wf-ask-write',
    createdAt: at,
  });
  workspace.store.save('workflow', 'wf-ask-write', chat2.id, {
    id: 'wf-ask-write',
    conversationId: chat2.id,
    projectId: project.id,
    userMessageId: 'msg-2',
    status: 'completed',
    phase: 'summarize',
    plan: [],
    runIds: [],
    input: {
      content: '先看一下目录结构，不要删文件，整理 README.md',
      mode: 'chat',
      permissionMode: 'workspace-write',
      explicitWrite: true,
      toolApprovalMode: 'ask',
      executionPolicy: 'cli-first',
    },
    memoryRevision: 0,
    memoryExcerpt: '',
    createdAt: at,
    updatedAt: at,
  } satisfies Workflow);
  const resent = await workspace.resendMessage(chat2.id, 'msg-2');
  assert.equal(resent.workflow.input.toolApprovalMode, undefined);
  assert.equal(resent.workflow.input.permissionMode, 'workspace-write');
  assert.equal(resent.workflow.input.explicitWrite, true);

  // 3b. Resending a legacy writable workflow with explicitWrite: undefined never escalates it to explicitWrite: true.
  const chat3 = workspace.createConversation(project.id, 'Legacy Resend Chat');
  workspace.store.save('message', 'msg-3', chat3.id, {
    id: 'msg-3',
    conversationId: chat3.id,
    role: 'user',
    content: '检查一下 README.md',
    workflowId: 'wf-legacy-write',
    createdAt: at,
  });
  workspace.store.save('workflow', 'wf-legacy-write', chat3.id, {
    id: 'wf-legacy-write',
    conversationId: chat3.id,
    projectId: project.id,
    userMessageId: 'msg-3',
    status: 'completed',
    phase: 'summarize',
    plan: [],
    runIds: [],
    input: {
      content: '检查一下 README.md',
      mode: 'auto',
      permissionMode: 'workspace-write',
      executionPolicy: 'cli-first',
    },
    memoryRevision: 0,
    memoryExcerpt: '',
    createdAt: at,
    updatedAt: at,
  } satisfies Workflow);
  const legacyResent = await workspace.resendMessage(chat3.id, 'msg-3');
  assert.equal(legacyResent.workflow.input.explicitWrite, false);

  // 4. Secret-only denials refuse rerunAsk.
  const secretRun: RunRecord = {
    ...deniedRun,
    id: 'run-secret',
    workflowId: 'wf-secret',
    events: [
      {
        at,
        type: 'status',
        text: 'Secret denied',
        data: { kind: 'native-denied', provider: 'claude', reason: 'Secret rule', blockedByPolicy: 'secret' },
      },
    ],
  };
  controller.store.saveRun(secretRun);
  workspace.store.save('workflow', 'wf-secret', chat.id, {
    id: 'wf-secret',
    conversationId: chat.id,
    projectId: project.id,
    userMessageId: 'msg-1',
    status: 'completed',
    phase: 'summarize',
    plan: [],
    runIds: ['run-secret'],
    input: {
      content: 'Read key',
      mode: 'auto',
      permissionMode: 'workspace-write',
      explicitWrite: true,
      executionPolicy: 'cli-first',
    },
    memoryRevision: 0,
    memoryExcerpt: '',
    createdAt: at,
    updatedAt: at,
  } satisfies Workflow);
  await assert.rejects(() => workspace.rerunWithApproval('wf-secret'), /受保护的凭据或配置路径/);
});

test('WorkflowTrace renders provider-accurate native-denied banners and hides recovery on secret blocks', () => {
  const stamp = '2026-12-09T12:00:00Z';
  const baseWorkflow: Workflow = {
    id: 'wf',
    conversationId: 'chat',
    projectId: 'proj',
    userMessageId: 'msg',
    input: { content: 'Task', mode: 'build', permissionMode: 'workspace-write', executionPolicy: 'cli-first' },
    status: 'completed',
    phase: 'summarize',
    plan: [],
    runIds: ['run-1'],
    memoryRevision: 0,
    memoryExcerpt: '',
    createdAt: stamp,
    updatedAt: stamp,
  };
  const makeState = (events: RunEvent[], project: Partial<Project> = {}): AppState => ({
    app: { name: 'PugPort', version: 'test', platform: 'darwin', dataDir: 'fixture' },
    projects: [
      { id: 'proj', name: 'Proj', path: '/tmp/proj', trusted: false, createdAt: stamp, updatedAt: stamp, ...project },
    ],
    conversations: [],
    workflows: [baseWorkflow],
    runs: [
      {
        id: 'run-1',
        workflowId: 'wf',
        projectPath: '/tmp/proj',
        prompt: 'Task',
        kind: 'general',
        status: 'completed',
        route: { runtimeId: 'claude', model: 'claude-sonnet-4-6', kind: 'general', reasons: [], warnings: [] },
        startedAt: stamp,
        output: '',
        events,
      },
    ],
    targets: [
      { id: 'claude', provider: 'claude', label: 'Claude', command: 'claude', environment: 'native', enabled: true },
    ],
    runtimes: [],
    approvals: [],
    plugins: [],
    refreshing: false,
    settings: {
      preferCli: true,
      designProvider: 'claude',
      architectureProvider: 'claude',
      routineProvider: 'codex',
      unknownQuotaPolicy: 'allow',
      defaultProjectPath: '/tmp/proj',
      maxConcurrentRuns: 4,
      maxQuotaAgeSeconds: 120,
      reservePercent: 10,
      refreshSeconds: 60,
      toolApprovalMode: 'auto',
    },
  });
  const render = (events: RunEvent[], project: Partial<Project> = {}) =>
    renderToStaticMarkup(
      createElement(WorkflowTrace, {
        workflow: baseWorkflow,
        state: makeState(events, project),
        api: async <T>() => ({}) as T,
        notify() {},
        onInspect() {},
      }),
    );

  // Claude denial: shows Claude label and rerun-ask button.
  const claudeHtml = render([
    { at: stamp, type: 'status', data: { kind: 'native-denied', provider: 'claude', reason: 'Classifier blocked' } },
  ]);
  assert.match(claudeHtml, /Claude 自动模式拒绝了额外权限：Classifier blocked/);
  assert.match(claudeHtml, /按逐次确认重跑/);

  // Grok denial uses sanitized detail instead of generic 'permission' and hides rerun-ask (unsupported natively).
  const grokHtml = render([
    {
      at: stamp,
      type: 'error',
      data: { kind: 'native-denied', provider: 'grok', reason: 'permission', detail: 'rm -rf outside' },
    },
  ]);
  assert.match(grokHtml, /Grok 自动模式拒绝了额外权限：rm -rf outside/);
  assert.doesNotMatch(grokHtml, /按逐次确认重跑/);

  // Secret denial: shows protected notice and NO recovery buttons.
  const secretHtml = render([
    {
      at: stamp,
      type: 'status',
      data: { kind: 'native-denied', provider: 'claude', reason: 'Rule denied ~/.ssh', blockedByPolicy: 'secret' },
    },
  ]);
  assert.match(secretHtml, /Claude 拒绝访问受保护的路径：Rule denied ~\/\.ssh/);
  assert.doesNotMatch(secretHtml, /按逐次确认重跑|信任此项目/);

  // Web-driven denial: explains web content kept trust off and does not offer Trust Project.
  const webHtml = render([
    { at: stamp, type: 'status', data: { source: 'pugport', kind: 'web-driven-turn' } },
    {
      at: stamp,
      type: 'status',
      data: { kind: 'native-denied', provider: 'pi', reason: 'Shell disabled', blockedByPolicy: 'web-driven' },
    },
  ]);
  assert.match(webHtml, /Pi 自动模式拒绝了额外权限：Shell disabled/);
  assert.match(webHtml, /此对话含网页内容/);
  assert.match(webHtml, /按逐次确认重跑/);
  assert.doesNotMatch(webHtml, /信任此项目/);
});

test('ConversationWorkspace keeps pending approval cards visible even when Trace is open', async () => {
  const workspaceCode = await uiBundle('src/ui/Workspace.tsx');
  const stamp = '2026-12-09T12:00:00Z';
  const conversation: Conversation = {
    id: 'chat-trace',
    projectId: 'proj',
    title: 'Trace Chat',
    createdAt: stamp,
    updatedAt: stamp,
  };
  const workflow: Workflow = {
    id: 'wf-trace',
    projectId: 'proj',
    conversationId: conversation.id,
    userMessageId: 'msg-trace',
    input: { content: 'Run check', mode: 'auto', permissionMode: 'workspace-write', executionPolicy: 'cli-first' },
    status: 'waiting-approval',
    phase: 'execute',
    plan: [],
    runIds: ['run-trace'],
    memoryRevision: 0,
    memoryExcerpt: '',
    createdAt: stamp,
    updatedAt: stamp,
  };
  const approval: Approval = {
    id: 'approval-trace',
    runId: 'run-trace',
    tool: 'Bash',
    description: 'echo trace-visible',
    createdAt: stamp,
  };
  const state = {
    app: { name: 'PugPort', version: 'test', platform: 'darwin', dataDir: 'fixture' },
    projects: [{ id: 'proj', name: 'Proj', path: '/tmp/proj', createdAt: stamp, updatedAt: stamp }],
    conversations: [conversation],
    conversationMessages: [],
    workflows: [workflow],
    runs: [],
    runtimes: [],
    targets: [],
    approvals: [approval],
    plugins: [],
    refreshing: false,
    settings: { maxQuotaAgeSeconds: 120, reservePercent: 10, refreshSeconds: 60 },
  };
  const harness = uiHarness(workspaceCode);
  const props = {
    state,
    conversation,
    api: async () => ({ messages: [], workflows: [] }),
    notify() {},
    onConversation() {},
    onAddProject() {},
    onMemory() {},
    onInspect() {},
  };
  let tree = harness.render('ConversationWorkspace', props);
  await nextTurn();
  tree = harness.render('ConversationWorkspace', props);
  const traceButton = findNode(
    tree,
    (node) => node.type === 'button' && node.props['aria-label'] === '查看当前对话轨迹',
  );
  assert.ok(traceButton, 'Trace toggle button must be rendered');
  traceButton.props.onClick();
  await nextTurn();
  tree = harness.render('ConversationWorkspace', props);
  const openTraceButton = findNode(
    tree,
    (node) => node.type === 'button' && node.props['aria-label'] === '查看当前对话轨迹',
  );
  assert.equal(openTraceButton?.props['aria-pressed'], true, 'Trace view must be open');
  const wrap = findNode(tree, (node) => node.props.className === 'conversation-composer-wrap');
  assert.ok(wrap);
  assert.equal(wrap.props.hidden, false, 'composer wrap stays unhidden while an approval is pending');
  assert.equal(wrap.props['data-trace-covers'], 'true', 'non-approval children hide via CSS without unmounting');
  assert.ok(
    findNode(wrap, (node) => node.type?.name === 'ConversationQueue'),
    'ConversationQueue stays mounted while Trace is open so drafts are not lost',
  );
  const composerAnchor = findNode(wrap, (node) => node.props.className === 'composer-anchor');
  assert.equal(composerAnchor?.props.hidden, true, 'composer form stays hidden while Trace is open');
  assert.ok(findNode(wrap, (node) => node.props.approval?.id === 'approval-trace'));
  harness.unmount();
});

test('Pi adapter passes exact attachment files and real host protected roots even under apiEnvironment HOME isolation', async () => {
  const root = await mkdtemp(join(tmpdir(), 'pugport-pi-env-'));
  try {
    const agentDir = join(root, 'agent-dir');
    const attFile = join(root, 'attachments', 'one.txt');
    await Promise.all([mkdir(agentDir, { recursive: true }), mkdir(join(root, 'attachments'), { recursive: true })]);
    await writeFile(attFile, 'ok');
    let capturedEnv: NodeJS.ProcessEnv | undefined;
    const preset = apiPreset('openai')!;
    const target: RuntimeTarget = {
      id: 'pi',
      provider: 'pi',
      label: 'Pi',
      command: 'pi',
      environment: 'native',
      enabled: true,
      gateway: 'api',
      apiProvider: 'openai',
      agentDir,
    };
    const adapter = createPiAdapter({
      permissionExtension: async () => 'synthetic-extension.mjs',
      key: () => 'SYNTHETIC_KEY',
      environment: () => apiEnvironment(target, preset, 'SYNTHETIC_KEY'),
      spawn: async (_target, _args, options) => {
        capturedEnv = options?.env;
        throw new Error('stop-after-spawn');
      },
      bridgeTools: async () => [],
    });
    const dataDir = join(root, 'data');
    await assert.rejects(
      adapter.execute({
        dataDir,
        target,
        input: {
          prompt: 'Test',
          projectPath: process.cwd(),
          kind: 'general',
          permissionMode: 'workspace-write',
          attachments: [{ id: 'a1', name: 'one.txt', mimeType: 'text/plain', size: 2, kind: 'file', path: attFile }],
        },
        route: { runtimeId: 'pi', model: 'openai/gpt-5', kind: 'general', reasons: [], warnings: [] },
        approvalMode: 'auto',
        signal: new AbortController().signal,
        emit() {},
        approve: async () => false,
      }),
      /stop-after-spawn/,
    );
    assert.equal(capturedEnv?.HOME, agentDir, 'apiEnvironment isolates HOME to target.agentDir');
    const attFiles = JSON.parse(capturedEnv?.COMBORUNNER_PI_ATTACHMENT_FILES ?? '[]') as string[];
    assert.deepEqual(attFiles, [attFile]);
    const readProtected = JSON.parse(capturedEnv?.COMBORUNNER_PI_PROTECTED_READ_ROOTS ?? '[]') as string[];
    const writeProtected = JSON.parse(capturedEnv?.COMBORUNNER_PI_PROTECTED_WRITE_ROOTS ?? '[]') as string[];
    assert.ok(readProtected.includes(join(homedir(), '.ssh')), 'real owner ~/.ssh is passed into isolated Pi child');
    assert.ok(writeProtected.includes(join(homedir(), '.codex')), 'real owner ~/.codex is passed for write protection');
    assert.equal(capturedEnv?.COMBORUNNER_PI_WEB_DRIVEN, '0');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('hardening: safe search patterns, expanded secret paths, web-driven Pi read guard, Grok hostGated, Claude rule tagging, and unknown provider label', async () => {
  // 1. Search pattern traversal rejection
  assert.equal(isSafeSearchPattern('**/*.ts'), true);
  assert.equal(isSafeSearchPattern('src/*.md'), true);
  assert.equal(isSafeSearchPattern('/etc/passwd'), false);
  assert.equal(isSafeSearchPattern('~/.ssh/*'), false);
  assert.equal(isSafeSearchPattern('../secret/*'), false);
  assert.equal(isSafeSearchPattern('C:\\Users\\secret'), false);

  // 2. Expanded protected read paths (env-based + ~/.codex/auth.json + ~/.netrc + Windows APPDATA)
  const fakeEnv: NodeJS.ProcessEnv = {
    CLAUDE_CONFIG_DIR: '/synthetic/claude-profile',
    CODEX_HOME: '/synthetic/codex-home',
    APPDATA: '/synthetic/appdata',
  };
  const readList = protectedPaths('read', [], fakeEnv);
  assert.ok(readList.some((p) => p.endsWith(join('.codex', 'auth.json'))));
  assert.ok(readList.some((p) => p.endsWith('.netrc')));
  assert.ok(readList.includes(join('/synthetic/claude-profile', '.credentials.json')));
  assert.ok(readList.includes(join('/synthetic/codex-home', 'auth.json')));
  assert.ok(readList.includes(join('/synthetic/appdata', 'GitHub CLI')));

  // 3. Pi web-driven auto turn blocks outside reads while keeping attachments readable
  const root = await mkdtemp(join(tmpdir(), 'pugport-pi-web-'));
  const prevEnv = { ...process.env };
  try {
    const project = join(root, 'project');
    const attachments = join(root, 'attachments');
    const outside = join(root, 'outside');
    await Promise.all([
      mkdir(project, { recursive: true }),
      mkdir(attachments, { recursive: true }),
      mkdir(outside, { recursive: true }),
    ]);
    await writeFile(join(attachments, 'doc.txt'), 'ok');
    await writeFile(join(outside, 'private.txt'), 'no');
    process.env.COMBORUNNER_TOOL_APPROVAL_MODE = 'auto';
    process.env.COMBORUNNER_PI_PERMISSION_MODE = 'workspace-write';
    process.env.COMBORUNNER_PI_WEB_DRIVEN = '1';
    process.env.COMBORUNNER_PI_TRUSTED_COMMANDS = '0';
    process.env.COMBORUNNER_PI_ATTACHMENT_ROOTS = JSON.stringify([attachments]);
    delete process.env.COMBORUNNER_PI_READ_ROOTS;
    let handler: ((event: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<unknown>) | undefined;
    piExtension({
      on(name: string, fn: (event: Record<string, unknown>, ctx: Record<string, unknown>) => Promise<unknown>) {
        if (name === 'tool_call') handler = fn;
      },
      registerCommand() {},
      registerTool() {},
    });
    assert.ok(handler);
    const notes: string[] = [];
    const ctx = { cwd: project, hasUI: false, ui: { notify: (msg: string) => notes.push(msg) } };
    assert.equal(
      await handler({ toolName: 'read', toolCallId: 'w1', input: { path: join(attachments, 'doc.txt') } }, ctx),
      undefined,
    );
    const blockedOutside = (await handler(
      { toolName: 'read', toolCallId: 'w2', input: { path: join(outside, 'private.txt') } },
      ctx,
    )) as { block?: boolean };
    assert.equal(blockedOutside?.block, true);
    assert.ok(notes.some((n) => n.startsWith('pugport-outside-denied:')));
  } finally {
    process.env = prevEnv;
    await rm(root, { recursive: true, force: true });
  }

  // 4. Grok ACP hostGated (read-only + bridge) never sets yoloMode even on a trusted project
  const grokMeta = grokAcpSessionMeta({
    dataDir: tmpdir(),
    target: { id: 'grok', provider: 'grok', label: 'Grok', command: 'grok', environment: 'native', enabled: true },
    input: { prompt: 'Read', projectPath: process.cwd(), kind: 'general', permissionMode: 'read-only' },
    route: { runtimeId: 'grok', model: 'grok-4', kind: 'general', reasons: [], warnings: [] },
    approvalMode: 'auto',
    trustedProject: true,
    agentBridge: { url: 'http://127.0.0.1:1/mcp', token: 'tok', extraTools: [] },
    signal: new AbortController().signal,
    emit() {},
    approve: async () => false,
  });
  assert.equal(grokMeta.yoloMode, false);

  // 5. Claude non-secret 'rule' denial does NOT tag blockedByPolicy: 'secret', while ~/.ssh DOES
  const events: RunEvent[] = [];
  const child = claudeFakeChild((packet, send) => {
    if (packet.type === 'control_request') {
      send({ type: 'control_response', response: { subtype: 'success', request_id: packet.request_id, response: {} } });
      return;
    }
    if (packet.type === 'user') {
      send({ type: 'system', subtype: 'init', session_id: 's-rule', permissionMode: 'auto', tools: ['Read'] });
      send({
        type: 'system',
        subtype: 'permission_denied',
        tool_use_id: 'call-nonsecret',
        tool_name: 'Edit',
        tool_input: { file_path: join(process.cwd(), 'README.md') },
        decision_reason: 'User project rule denied README.md',
        decision_reason_type: 'rule',
      });
      send({
        type: 'system',
        subtype: 'permission_denied',
        tool_use_id: 'call-secret',
        tool_name: 'Read',
        tool_input: { file_path: join(homedir(), '.ssh', 'id_rsa') },
        decision_reason: 'Protected secret rule',
        decision_reason_type: 'rule',
      });
      send({ type: 'result', subtype: 'success', session_id: 's-rule', result: 'Done' });
    }
  });
  await createClaudeAdapter({ spawn: async () => child, terminate: async () => {} }).execute({
    dataDir: tmpdir(),
    target: {
      id: 'claude',
      provider: 'claude',
      label: 'Claude',
      command: 'claude',
      environment: 'native',
      enabled: true,
    },
    input: { prompt: 'Check', projectPath: process.cwd(), kind: 'general', permissionMode: 'workspace-write' },
    route: { runtimeId: 'claude', model: 'claude-sonnet-4-6', kind: 'general', reasons: [], warnings: [] },
    approvalMode: 'auto',
    trustedProject: false,
    signal: new AbortController().signal,
    emit: (event) => events.push(event),
    approve: async () => false,
  });
  const nonSecret = events.find((e) => e.data?.toolCallId === 'call-nonsecret');
  const secret = events.find((e) => e.data?.toolCallId === 'call-secret');
  assert.equal(nonSecret?.data?.blockedByPolicy, undefined);
  assert.equal(secret?.data?.blockedByPolicy, 'secret');

  // 6. WorkflowTrace uses generic '执行器' (never 'Codex') for an unknown provider
  const stamp = '2026-12-09T12:00:00Z';
  const wf: Workflow = {
    id: 'wf-unk',
    conversationId: 'c1',
    projectId: 'p1',
    userMessageId: 'm1',
    input: { content: 'Go', mode: 'build', permissionMode: 'workspace-write', executionPolicy: 'cli-first' },
    status: 'completed',
    phase: 'summarize',
    plan: [],
    runIds: ['r-unk'],
    memoryRevision: 0,
    memoryExcerpt: '',
    createdAt: stamp,
    updatedAt: stamp,
  };
  const html = renderToStaticMarkup(
    createElement(WorkflowTrace, {
      workflow: wf,
      state: {
        app: { name: 'PugPort', version: 'test', platform: 'darwin', dataDir: 'fixture' },
        projects: [{ id: 'p1', name: 'P', path: '/tmp/p', trusted: false, createdAt: stamp, updatedAt: stamp }],
        conversations: [],
        workflows: [wf],
        runs: [
          {
            id: 'r-unk',
            workflowId: 'wf-unk',
            projectPath: '/tmp/p',
            prompt: 'Go',
            kind: 'general',
            status: 'completed',
            route: { runtimeId: 'custom-runtime', model: 'm1', kind: 'general', reasons: [], warnings: [] },
            startedAt: stamp,
            output: '',
            events: [{ at: stamp, type: 'status', data: { kind: 'native-denied', reason: 'Custom block' } }],
          },
        ],
        targets: [],
        runtimes: [],
        approvals: [],
        plugins: [],
        refreshing: false,
        settings: {
          preferCli: true,
          designProvider: 'claude',
          architectureProvider: 'claude',
          routineProvider: 'codex',
          unknownQuotaPolicy: 'allow',
          defaultProjectPath: '/tmp/p',
          maxConcurrentRuns: 4,
          maxQuotaAgeSeconds: 120,
          reservePercent: 10,
          refreshSeconds: 60,
          toolApprovalMode: 'auto',
        },
      },
      api: async <T>() => ({}) as T,
      notify() {},
      onInspect() {},
    }),
  );
  assert.match(html, /执行器 自动模式拒绝了额外权限：Custom block/);
  assert.doesNotMatch(html, /Codex/);
});

test('verifier-3 hardening: macOS case-folding, dangling symlinks, brace globs, no-trim, explicitNoTools, exact-file Claude rules, startup fallback, and paired-device strictness', async () => {
  // #4a: Case-insensitivity on macOS/Windows protects uppercase variants of secret files.
  if (process.platform === 'darwin' || process.platform === 'win32') {
    assert.equal(await isProtectedPath(join(homedir(), '.CLAUDE', '.CREDENTIALS.JSON'), 'read'), true);
    assert.equal(await isProtectedPath(join(homedir(), '.NETRC'), 'write'), true);
  }
  // #4b: Brace expansion & tilde/drive inside glob segments are rejected.
  assert.equal(isSafeSearchPattern('{../.ssh/*,*.ts}'), false);
  assert.equal(isSafeSearchPattern('{/etc/passwd,*.ts}'), false);
  assert.equal(isSafeSearchPattern('{~/.ssh/*,*.ts}'), false);

  // #4c & #4d: Dangling symlink pointing outside fails containment; leading/trailing spaces are NOT trimmed.
  const root = await mkdtemp(join(tmpdir(), 'pugport-dangling-'));
  try {
    const project = join(root, 'project');
    const outside = join(root, 'outside');
    await Promise.all([mkdir(project, { recursive: true }), mkdir(outside, { recursive: true })]);
    const dangling = join(project, 'dangling-out');
    await symlink(join(outside, 'not-created-yet.txt'), dangling);
    const resolved = await canonicalDestination(dangling);
    assert.ok(resolved.endsWith('not-created-yet.txt'));
    assert.equal(await isPathWithinAllowedRoots(dangling, project), false);
    assert.equal(expandToolPath(' spaced.txt ', project), join(project, ' spaced.txt '));
  } finally {
    await rm(root, { recursive: true, force: true });
  }

  // #2: Exact-file Claude deny rule omits /** while dir rule keeps /**; managed CLAUDE_CONFIG_DIR appears in --settings.
  assert.equal(
    claudeSecretRule('/Users/synthetic/.claude/.credentials.json', 'Read', 'file'),
    'Read(//Users/synthetic/.claude/.credentials.json)',
  );
  assert.equal(claudeSecretRule('/Users/synthetic/.ssh', 'Read', 'dir'), 'Read(//Users/synthetic/.ssh/**)');
  const managedHome = join(tmpdir(), 'pugport-managed-claude-test');
  const managedArgs = claudeExecutionArgs({
    dataDir: tmpdir(),
    target: {
      id: 'claude-m',
      provider: 'claude',
      label: 'Claude M',
      command: 'claude',
      environment: 'native',
      enabled: true,
      accountId: '00000000-0000-4000-8000-000000000001',
      agentDir: managedHome,
    },
    input: { prompt: 'Go', projectPath: process.cwd(), kind: 'general', permissionMode: 'workspace-write' },
    route: { runtimeId: 'claude-m', model: 'claude-sonnet-4-6', kind: 'general', reasons: [], warnings: [] },
    approvalMode: 'auto',
    trustedProject: true,
    signal: new AbortController().signal,
    emit() {},
    approve: async () => false,
  });
  const settingsJson = JSON.parse(managedArgs[managedArgs.indexOf('--settings') + 1]!) as {
    permissions: { deny: string[] };
  };
  assert.ok(
    settingsJson.permissions.deny.some((rule) => rule.startsWith('Read(') && rule.endsWith('.credentials.json)')),
    'managed account exact .credentials.json Read deny rule must be included',
  );

  // #3: explicitNoTools excludes trustedCommandTurn and routes headless & ACP Grok to toolless/dontAsk/yoloMode:false.
  assert.equal(trustedCommandTurn({ permissionMode: 'workspace-write', explicitNoTools: true }, true), false);
  const grokNoToolsCtx: ExecuteContext = {
    dataDir: tmpdir(),
    target: { id: 'grok', provider: 'grok', label: 'Grok', command: 'grok', environment: 'native', enabled: true },
    input: {
      prompt: 'Hi',
      projectPath: process.cwd(),
      kind: 'general',
      permissionMode: 'workspace-write',
      explicitNoTools: true,
    },
    route: { runtimeId: 'grok', model: 'grok-4', kind: 'general', reasons: [], warnings: [] },
    approvalMode: 'auto',
    trustedProject: true,
    signal: new AbortController().signal,
    emit() {},
    approve: async () => false,
  };
  const grokArgs = grokExecutionArgs(grokNoToolsCtx, '/tmp/p.txt', 's1');
  assert.equal(grokArgs[grokArgs.indexOf('--permission-mode') + 1], 'dontAsk');
  assert.ok(grokArgs.includes('--deny'));
  assert.equal(grokUnifiedAcpAllowed(grokNoToolsCtx), false);
  assert.equal(grokAcpSessionMeta(grokNoToolsCtx).yoloMode, false);

  // #7: Paired-device missing permissionMode fails closed; local trusted startup failure retries once with auto.
  const deviceChild = claudeFakeChild((packet, send) => {
    if (packet.type === 'control_request') {
      send({ type: 'control_response', response: { subtype: 'success', request_id: packet.request_id, response: {} } });
    } else if (packet.type === 'user') {
      send({ type: 'system', subtype: 'init', session_id: 'dev-1' });
    }
  });
  await assert.rejects(
    createClaudeAdapter({ spawn: async () => deviceChild, terminate: async () => {} }).execute({
      dataDir: tmpdir(),
      target: {
        id: 'claude',
        provider: 'claude',
        label: 'Claude',
        command: 'claude',
        environment: 'native',
        enabled: true,
      },
      input: {
        prompt: 'Write',
        projectPath: process.cwd(),
        kind: 'general',
        permissionMode: 'workspace-write',
        permissionOrigin: { mode: 'workspace-write', source: 'device' },
      },
      route: { runtimeId: 'claude', model: 'claude-sonnet-4-6', kind: 'general', reasons: [], warnings: [] },
      approvalMode: 'auto',
      trustedProject: true,
      signal: new AbortController().signal,
      emit() {},
      approve: async () => false,
    }),
    /runtime-permission-or-sandbox-error/,
  );

  const spawnedModes: string[] = [];
  const retryEvents: RunEvent[] = [];
  const retryResult = await createClaudeAdapter({
    spawn: async (_t, args) => {
      const mode = args[args.indexOf('--permission-mode') + 1]!;
      spawnedModes.push(mode);
      if (spawnedModes.length === 1) {
        const failChild = claudeFakeChild(() => {});
        setTimeout(() => failChild.emit('close', 1, null), 5);
        return failChild;
      }
      return claudeFakeChild((packet, send) => {
        if (packet.type === 'control_request')
          send({
            type: 'control_response',
            response: { subtype: 'success', request_id: packet.request_id, response: {} },
          });
        if (packet.type === 'user') {
          send({ type: 'system', subtype: 'init', session_id: 'retry-1', permissionMode: 'auto' });
          send({ type: 'result', subtype: 'success', session_id: 'retry-1', result: 'Recovered via auto' });
        }
      });
    },
    terminate: async () => {},
  }).execute({
    dataDir: tmpdir(),
    target: {
      id: 'claude',
      provider: 'claude',
      label: 'Claude',
      command: 'claude',
      environment: 'native',
      enabled: true,
    },
    input: { prompt: 'Go', projectPath: process.cwd(), kind: 'general', permissionMode: 'workspace-write' },
    route: { runtimeId: 'claude', model: 'claude-sonnet-4-6', kind: 'general', reasons: [], warnings: [] },
    approvalMode: 'auto',
    trustedProject: true,
    signal: new AbortController().signal,
    emit: (e) => retryEvents.push(e),
    approve: async () => false,
  });
  assert.deepEqual(spawnedModes, ['bypassPermissions', 'auto']);
  assert.equal(retryResult.output, 'Recovered via auto');
  assert.ok(retryEvents.some((e) => e.data?.kind === 'permission-fallback'));
});

test('verifier-3 hardening: Pi read-only webDriven/ancestor/ask-write, per-request approval abort, summarizeRun nativeDenied, routing dontAsk Haiku, fork webSearch, automatic continue, and English denial banner', async (t: TestContext) => {
  // #6: Pi read-only webDriven blocks outside reads; recursive search at homedir blocked; ask-mode write to protected path hard-blocked.
  const root = await mkdtemp(join(tmpdir(), 'pugport-pi-v3-'));
  const saved = { ...process.env };
  try {
    const project = join(root, 'project');
    const outside = join(root, 'outside');
    await Promise.all([mkdir(project, { recursive: true }), mkdir(outside, { recursive: true })]);
    await writeFile(join(outside, 'x.txt'), 'out');
    process.env.COMBORUNNER_TOOL_APPROVAL_MODE = 'auto';
    process.env.COMBORUNNER_PI_PERMISSION_MODE = 'read-only';
    process.env.COMBORUNNER_PI_WEB_DRIVEN = '1';
    process.env.COMBORUNNER_PI_TRUSTED_COMMANDS = '0';
    delete process.env.COMBORUNNER_PI_READ_ROOTS;
    delete process.env.COMBORUNNER_PI_ATTACHMENT_ROOTS;
    delete process.env.COMBORUNNER_PI_ATTACHMENT_FILES;
    let roHandler!: (
      event: Record<string, unknown>,
      ctx: Record<string, unknown>,
    ) => Promise<{ block?: boolean } | undefined>;
    piExtension({
      on(name: string, fn: typeof roHandler) {
        if (name === 'tool_call') roHandler = fn;
      },
      registerCommand() {},
      registerTool() {},
    });
    const roCtx = { cwd: project, hasUI: false, ui: { notify() {} } };
    assert.equal((await roHandler({ toolName: 'read', input: { path: join(outside, 'x.txt') } }, roCtx))?.block, true);
    assert.equal(
      (await roHandler({ toolName: 'grep', input: { path: homedir(), pattern: 'KEY' } }, roCtx))?.block,
      true,
    );
    assert.equal(
      (await roHandler({ toolName: 'find', input: { path: project, pattern: '{../.ssh/*,*.ts}' } }, roCtx))?.block,
      true,
    );

    // Ask mode hard-blocks writing to protected paths without calling confirm.
    process.env.COMBORUNNER_TOOL_APPROVAL_MODE = 'ask';
    process.env.COMBORUNNER_PI_PERMISSION_MODE = 'workspace-write';
    process.env.COMBORUNNER_PI_WEB_DRIVEN = '0';
    let askHandler!: typeof roHandler;
    piExtension({
      on(name: string, fn: typeof askHandler) {
        if (name === 'tool_call') askHandler = fn;
      },
      registerCommand() {},
      registerTool() {},
    });
    let confirmed = false;
    const askWriteBlocked = await askHandler(
      { toolName: 'write', input: { path: join(homedir(), '.ssh', 'authorized_keys'), content: 'x' } },
      { cwd: project, hasUI: true, ui: { notify() {}, confirm: async () => ((confirmed = true), true) } },
    );
    assert.equal(askWriteBlocked?.block, true);
    assert.equal(confirmed, false);
  } finally {
    process.env = saved;
    await rm(root, { recursive: true, force: true });
  }

  // #9: Per-request disconnect on the last approval restores run.status = 'running' when run's own abort is live.
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'pugport-v3-ctrl-')));
  const controller = new Controller(dir, join(dir, 'data'));
  clearInterval(controller.timer);
  controller.settings.toolApprovalMode = 'auto';
  controller.targets = [
    { id: 'codex', provider: 'codex', label: 'Codex', command: 'unused', environment: 'native', enabled: true },
    { id: 'grok', provider: 'grok', label: 'Grok', command: 'unused', environment: 'native', enabled: true },
  ];
  const workspace = new Workspace(controller, { autoTick: false });
  t.after(async () => {
    await workspace.close();
    await controller.close();
    rmSync(dir, removeTreeOptions);
  });
  const at = new Date().toISOString();
  const liveRun: RunRecord = {
    id: 'run-req-abort',
    projectPath: dir,
    prompt: 'Two approvals',
    kind: 'general',
    status: 'running',
    route: { runtimeId: 'codex', model: 'gpt-5', kind: 'general', reasons: [], warnings: [] },
    startedAt: at,
    output: '',
    events: [],
  };
  const runAbort = new AbortController();
  const reqAbort = new AbortController();
  (controller as unknown as { active: Map<string, { run: RunRecord; abort: AbortController }> }).active.set(
    liveRun.id,
    {
      run: liveRun,
      abort: runAbort,
    },
  );
  const p1 = controller.approve(liveRun, 'Bash', 'first', runAbort.signal);
  const p2 = controller.approve(liveRun, 'Bash', 'second', reqAbort.signal);
  const [id1] = [...controller.approvals.keys()];
  controller.answerApproval(id1!, true);
  assert.equal(await p1, true);
  assert.equal(liveRun.status, 'waiting-approval');
  reqAbort.abort();
  assert.equal(await p2, false);
  assert.equal(liveRun.status, 'running', 'per-request disconnect on last approval restores live run to running');

  // #8 & #11 & #13: fork preserves webSearch; resend preserves explicitWrite: false; automatic continue preserves ask; Grok rerunWithApproval rejected.
  const project = await workspace.createProject(dir, 'V3Proj');
  const chat = workspace.createConversation(project.id, 'WebChat');
  workspace.store.save('message', 'msg-web', chat.id, {
    id: 'msg-web',
    conversationId: chat.id,
    role: 'assistant',
    content: 'Search answer',
    webSearch: { status: 'completed', query: 'q', sources: [] },
    createdAt: at,
  });
  const forked = workspace.forkConversation(chat.id, 'msg-web');
  const forkedMsgs = workspace.store.allMessages(forked.id);
  assert.equal(forkedMsgs[0]?.webSearch?.status, 'completed', 'forked conversation must preserve webSearch provenance');

  // sameNativePermissions rejects resuming a webDriven run into a non-webDriven turn.
  const webRun: RunRecord = {
    ...liveRun,
    id: 'run-web-prev',
    permissionMode: 'workspace-write',
    toolApprovalMode: 'auto',
    webDriven: true,
  };
  const samePerms = (
    controller as unknown as { sameNativePermissions(run: RunRecord, input: Record<string, unknown>): boolean }
  ).sameNativePermissions(webRun, { permissionMode: 'workspace-write', toolApprovalMode: 'auto', webDriven: false });
  assert.equal(samePerms, false);

  // resendInput preserves explicitWrite: false on a build workflow (never upgrading to undefined -> true).
  const chatFalse = workspace.createConversation(project.id, 'FalseWrite');
  workspace.store.save('message', 'msg-fw', chatFalse.id, {
    id: 'msg-fw',
    conversationId: chatFalse.id,
    role: 'user',
    content: '只读',
    workflowId: 'wf-fw',
    createdAt: at,
  });
  workspace.store.save('workflow', 'wf-fw', chatFalse.id, {
    id: 'wf-fw',
    conversationId: chatFalse.id,
    projectId: project.id,
    userMessageId: 'msg-fw',
    status: 'completed',
    phase: 'summarize',
    plan: [],
    runIds: [],
    input: {
      content: '只读',
      mode: 'build',
      permissionMode: 'workspace-write',
      explicitWrite: false,
      executionPolicy: 'cli-first',
    },
    memoryRevision: 0,
    memoryExcerpt: '',
    createdAt: at,
    updatedAt: at,
  } satisfies Workflow);
  const resentFalse = await workspace.resendMessage(chatFalse.id, 'msg-fw');
  assert.equal(resentFalse.workflow.input.explicitWrite, false);

  // automatic: true continuation keeps toolApprovalMode: 'ask'.
  const chatAuto = workspace.createConversation(project.id, 'AutoCont');
  workspace.store.save('message', 'msg-ac', chatAuto.id, {
    id: 'msg-ac',
    conversationId: chatAuto.id,
    role: 'user',
    content: 'Fix bug',
    workflowId: 'wf-ac',
    createdAt: at,
  });
  workspace.store.save('workflow', 'wf-ac', chatAuto.id, {
    id: 'wf-ac',
    conversationId: chatAuto.id,
    projectId: project.id,
    userMessageId: 'msg-ac',
    status: 'completed',
    phase: 'summarize',
    plan: [],
    runIds: [],
    input: {
      content: 'Fix bug',
      mode: 'build',
      permissionMode: 'workspace-write',
      toolApprovalMode: 'ask',
      executionPolicy: 'cli-first',
    },
    memoryRevision: 0,
    memoryExcerpt: '',
    createdAt: at,
    updatedAt: at,
  } satisfies Workflow);
  const autoCont = await workspace.continue('wf-ac', 'Review fix', {}, { automatic: true });
  assert.equal(autoCont.workflow.input.toolApprovalMode, 'ask');

  // Grok rerunWithApproval is rejected because Grok headless does not support interactive ask.
  const grokRun: RunRecord = {
    ...liveRun,
    id: 'run-grok-denied',
    workflowId: 'wf-grok-denied',
    status: 'completed',
    route: { runtimeId: 'grok', model: 'grok-4', kind: 'general', reasons: [], warnings: [] },
    events: [
      { at, type: 'status', text: 'Denied', data: { kind: 'native-denied', provider: 'grok', reason: 'Outside' } },
    ],
  };
  controller.store.saveRun(grokRun);
  workspace.store.save('workflow', 'wf-grok-denied', chatAuto.id, {
    id: 'wf-grok-denied',
    conversationId: chatAuto.id,
    projectId: project.id,
    userMessageId: 'msg-ac',
    status: 'completed',
    phase: 'summarize',
    plan: [],
    runIds: ['run-grok-denied'],
    input: { content: 'Fix', mode: 'build', permissionMode: 'workspace-write', executionPolicy: 'cli-first' },
    memoryRevision: 0,
    memoryExcerpt: '',
    createdAt: at,
    updatedAt: at,
  } satisfies Workflow);
  await assert.rejects(() => workspace.rerunWithApproval('wf-grok-denied'), /Grok 当前无界面协议不支持逐次确认/);

  // #10 & #13: summarizeRun persists nativeDenied even with events: [] AND mixed secret + non-secret stays recoverable,
  // AND English locale translates nested Chinese denial reasons with zero CJK leaks.
  const mixedFull: RunRecord = {
    ...liveRun,
    id: 'run-mixed-summary',
    workflowId: 'wf-mixed',
    status: 'completed',
    route: { runtimeId: 'claude', model: 'claude-sonnet-4-6', kind: 'general', reasons: [], warnings: [] },
    events: [
      { at, type: 'status', data: { kind: 'native-denied', provider: 'claude', reason: 'Claude Bash 请求人工确认' } },
      {
        at,
        type: 'status',
        data: { kind: 'native-denied', provider: 'claude', reason: 'Secret rule', blockedByPolicy: 'secret' },
      },
    ],
  };
  const summarized = summarizeRun(mixedFull);
  assert.deepEqual(summarized.events, []);
  assert.equal(summarized.nativeDenied?.provider, 'claude');
  assert.equal(summarized.nativeDenied?.reason, 'Claude Bash 请求人工确认');
  assert.equal(summarized.nativeDenied?.blockedByPolicy, undefined);

  const mixedWf: Workflow = {
    id: 'wf-mixed',
    conversationId: chatAuto.id,
    projectId: project.id,
    userMessageId: 'msg-ac',
    input: { content: 'Go', mode: 'build', permissionMode: 'workspace-write', executionPolicy: 'cli-first' },
    status: 'completed',
    phase: 'summarize',
    plan: [],
    runIds: ['run-mixed-summary'],
    memoryRevision: 0,
    memoryExcerpt: '',
    createdAt: at,
    updatedAt: at,
  };
  const summaryHtml = renderToStaticMarkup(
    createElement(WorkflowTrace, {
      workflow: mixedWf,
      state: {
        app: { name: 'PugPort', version: 'test', platform: 'darwin', dataDir: 'fixture' },
        projects: [{ id: project.id, name: 'V3', path: dir, trusted: false, createdAt: at, updatedAt: at }],
        conversations: [],
        workflows: [mixedWf],
        runs: [summarized],
        targets: [
          {
            id: 'claude',
            provider: 'claude',
            label: 'Claude',
            command: 'claude',
            environment: 'native',
            enabled: true,
          },
        ],
        runtimes: [],
        approvals: [],
        plugins: [],
        refreshing: false,
        settings: {
          preferCli: true,
          designProvider: 'claude',
          architectureProvider: 'claude',
          routineProvider: 'codex',
          unknownQuotaPolicy: 'allow',
          defaultProjectPath: dir,
          maxConcurrentRuns: 4,
          maxQuotaAgeSeconds: 120,
          reservePercent: 10,
          refreshSeconds: 60,
          toolApprovalMode: 'auto',
        },
      },
      api: async <T>() => ({}) as T,
      notify() {},
      onInspect() {},
    }),
  );
  assert.match(summaryHtml, /<p translate="no">Claude 自动模式拒绝了额外权限：Claude Bash 请求人工确认<\/p>/);
  assert.match(summaryHtml, /按逐次确认重跑/);
  // Verify the exact withNames + translateInterfaceText two-step translation produces clean English with zero CJK leaks.
  const tr = createTranslator(englishCatalog);
  const enSentence = (tr('{0} 自动模式拒绝了额外权限：{1}') ?? '{0} 自动模式拒绝了额外权限：{1}')
    .replace('{0}', tr('Claude') ?? 'Claude')
    .replace('{1}', tr('Claude Bash 请求人工确认') ?? 'Claude Bash 请求人工确认');
  assert.equal(enSentence, 'Claude automatic mode denied extra permissions: Claude Bash requested manual confirmation');
  assert.doesNotMatch(enSentence, /[\u4e00-\u9fff]/);

  // #12: Routing allows a noAutoApproval Claude model (Haiku) on deterministic read-only dontAsk turns,
  // while still rejecting it on writable automatic turns.
  const haikuSnapshot = {
    id: 'claude',
    provider: 'claude' as const,
    label: 'Claude',
    environment: 'native' as const,
    installed: true,
    status: 'ready' as const,
    refreshedAt: at,
    models: [{ id: 'claude-haiku-4-5', label: 'Claude Haiku 4.5', efforts: ['low', 'medium'], noAutoApproval: true }],
    quota: {
      status: 'known' as const,
      source: 'fixture',
      observedAt: at,
      windows: [
        {
          id: 'five_hour',
          label: '5h',
          remainingPercent: 80,
          usedPercent: 20,
          resetsAt: new Date(Date.now() + 3_600_000).toISOString(),
        },
      ],
    },
    capabilities: { execute: true, resume: true, cancel: true, approvals: true },
  };
  const baseSettings = {
    preferCli: true,
    designProvider: 'claude' as const,
    architectureProvider: 'claude' as const,
    routineProvider: 'claude' as const,
    unknownQuotaPolicy: 'allow' as const,
    defaultProjectPath: dir,
    maxConcurrentRuns: 4,
    maxQuotaAgeSeconds: 300,
    reservePercent: 10,
    refreshSeconds: 60,
    toolApprovalMode: 'auto' as const,
  };
  const roRoute = route(
    {
      prompt: 'Read README',
      projectPath: dir,
      kind: 'general',
      permissionMode: 'read-only',
      model: 'claude-haiku-4-5',
    },
    [haikuSnapshot],
    baseSettings,
  );
  assert.equal(roRoute.model, 'claude-haiku-4-5');
  assert.throws(
    () =>
      route(
        {
          prompt: 'Edit README',
          projectPath: dir,
          kind: 'general',
          permissionMode: 'workspace-write',
          model: 'claude-haiku-4-5',
        },
        [haikuSnapshot],
        baseSettings,
      ),
    /不支持自动执行模式/,
  );
});
