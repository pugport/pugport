import { machineLoadReasons } from '../src/shared/machine-load.ts';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../src/server/store.ts';
import { WorkspaceStore } from '../src/server/workspace-store.ts';
import { ScheduledTasks, nextRunAt, routineSchema } from '../src/server/scheduled-tasks.ts';
import { userPicked } from '../src/server/workspace.ts';
import type { Routine, RoutineInput } from '../src/shared/scheduled-tasks.ts';
import type { Conversation, MessageInput, Project, Workflow } from '../src/shared/types.ts';
import type { Workspace } from '../src/server/workspace.ts';
import { fixture as realFixture } from './helpers/session-workspace.ts';
import express from 'express';
import { scheduledTaskRoutes } from '../src/server/scheduled-task-routes.ts';
import { listenForFetch } from './helpers/fetch-port.ts';
import { Inbox } from '../src/server/inbox.ts';
import type { RunRecord } from '../src/shared/types.ts';

const input: RoutineInput = {
  name: 'Daily review',
  prompt: 'Summarize the synthetic project.',
  schedule: { type: 'daily', time: '09:00' },
  permissionMode: 'read-only',
  // Tests about other behaviour may be weeks late; the late limit has its own tests.
  lateLimitHours: 168,
};
// Synthetic project folders that are absolute on the machine running the test.
const source = process.platform === 'win32' ? 'C:/source' : '/source';
const otherSource = process.platform === 'win32' ? 'C:/other-source' : '/other-source';
function fixture(t: TestContext) {
  const db = new DatabaseSync(':memory:');
  const store = new WorkspaceStore(db, { recoverInterrupted: false });
  let now = new Date('2026-01-05T12:00:00Z');
  let count = 0;
  const sent: { input: MessageInput; options: unknown }[] = [];
  const projects: string[] = [];
  const conversations: Conversation[] = [];
  const conversation = (projectId: string, title = '') => {
    const value = { id: `conversation-${++count}`, projectId, title } as Conversation;
    conversations.push(value);
    store.save('conversation', value.id, projectId, value);
    return value;
  };
  const durableStore = Object.assign(Object.create(Store.prototype) as Store, { db });
  const inbox = new Inbox(
    db,
    () => {},
    () => now.getTime(),
  );
  const runs = new Map<string, RunRecord>();
  const workspace = {
    store,
    controller: { store: durableStore, inbox, run: (id: string) => runs.get(id), settings: { agentPresets: [] } },
    createProject: async (path: string) => {
      projects.push(path);
      const project = { id: 'project', path } as Project;
      store.save('project', project.id, project.id, project);
      return project;
    },
    createConversation: conversation,
    createGeneralConversation: async (title = '') => {
      store.save('project', 'general', 'general', { id: 'general', scope: 'chat' });
      return conversation('general', title);
    },
    cancel: (id: string) => {
      const workflow = store.get<Workflow>('workflow', id)!;
      store.save('workflow', id, workflow.conversationId, { ...workflow, status: 'cancelled' });
    },
    send: async (id: string, body: MessageInput, _parent?: string, _delegation?: unknown, options?: unknown) => {
      sent.push({ input: body, options });
      const workflow = {
        id: `workflow-${sent.length}`,
        conversationId: id,
        status: 'queued',
        runIds: [],
      } as unknown as Workflow;
      store.save('workflow', workflow.id, id, workflow);
      return { workflow };
    },
  } as unknown as Pick<
    Workspace,
    'store' | 'controller' | 'send' | 'createProject' | 'createConversation' | 'createGeneralConversation' | 'cancel'
  >;
  const tasks = new ScheduledTasks(workspace, () => now);
  t.after(async () => {
    await tasks.close();
    db.close();
  });
  const finish = (id: string, status: Workflow['status'] = 'completed') => {
    const workflow = store.get<Workflow>('workflow', id)!;
    store.save('workflow', id, workflow.conversationId, { ...workflow, status });
  };
  return {
    tasks,
    workspace,
    inbox,
    runs,
    sent,
    projects,
    conversations,
    finish,
    time: (value: string) => (now = new Date(value)),
    restart: () => new ScheduledTasks(workspace, () => now),
  };
}

test('calendar schedules use local dates, strict next occurrence and weekday boundaries', () => {
  const start = new Date(2026, 0, 9, 10); // Friday
  assert.equal(nextRunAt({ type: 'daily', time: '09:00' }, start), new Date(2026, 0, 10, 9).toISOString());
  assert.equal(nextRunAt({ type: 'weekdays', time: '09:00' }, start), new Date(2026, 0, 12, 9).toISOString());
  assert.equal(
    nextRunAt({ type: 'weekly', weekday: 5, time: '10:00' }, start),
    new Date(2026, 0, 16, 10).toISOString(),
  );
  assert.equal(nextRunAt({ type: 'interval', hours: 3 }, start), new Date(+start + 10800000).toISOString());
});

test('DST spring gap advances, autumn fold runs once, intervals remain elapsed hours', () => {
  const previous = process.env.TZ;
  process.env.TZ = 'America/New_York';
  try {
    assert.equal(
      nextRunAt({ type: 'daily', time: '02:30' }, new Date('2026-03-08T05:00Z')),
      '2026-03-08T07:30:00.000Z',
    );
    assert.equal(
      nextRunAt({ type: 'daily', time: '02:30' }, new Date('2026-03-08T07:30Z')),
      '2026-03-09T06:30:00.000Z',
    );
    assert.equal(
      nextRunAt({ type: 'weekdays', time: '09:00' }, new Date('2026-03-06T15:00Z')),
      '2026-03-09T13:00:00.000Z',
    );
    assert.equal(
      nextRunAt({ type: 'weekly', weekday: 0, time: '09:00' }, new Date('2026-03-01T15:00Z')),
      '2026-03-08T13:00:00.000Z',
    );
    assert.equal(
      nextRunAt({ type: 'daily', time: '01:30' }, new Date('2026-11-01T04:00Z')),
      '2026-11-01T05:30:00.000Z',
    );
    assert.equal(
      nextRunAt({ type: 'daily', time: '01:30' }, new Date('2026-11-01T05:30Z')),
      '2026-11-02T06:30:00.000Z',
    );
    for (const start of ['2026-03-08T06:30Z', '2026-11-01T05:30Z'])
      assert.equal(Date.parse(nextRunAt({ type: 'interval', hours: 2 }, new Date(start))) - Date.parse(start), 7200000);
  } finally {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  }
});

test('new routines are paused, validated, persisted and editable without silently enabling', async (t) => {
  const f = fixture(t);
  const routine = f.tasks.create(input);
  assert.equal(routine.enabled, false);
  f.time('2026-02-01T12:00Z');
  await f.tasks.tick();
  assert.equal(f.sent.length, 0);
  assert.equal(f.tasks.update(routine.id, { ...input, name: 'Renamed' }).enabled, false);
  assert.equal(f.restart().get(routine.id).name, 'Renamed');
  for (const schedule of [
    { type: 'daily', time: '25:00' },
    { type: 'interval', hours: 0 },
    { type: 'weekly', weekday: 7, time: '09:00' },
  ])
    assert.equal(routineSchema.safeParse({ ...input, schedule }).success, false);
  assert.equal(routineSchema.safeParse({ ...input, permissionMode: 'workspace-write' }).success, false);
  assert.equal(routineSchema.safeParse({ ...input, enabled: true }).success, false);
  f.tasks.remove(routine.id);
  assert.equal(f.tasks.list().length, 0);
});

test('a previously bound routine never recreates a removed or purged project from its old path', async (t) => {
  const f = fixture(t);
  const routine = f.tasks.create({ ...input, projectPath: source });
  const first = await f.tasks.runNow(routine.id);
  f.finish(first.history.at(-1)!.workflowId);
  const projectId = f.tasks.get(routine.id).projectId!;
  f.workspace.store.db.prepare("DELETE FROM workspace_records WHERE kind='project' AND id=?").run(projectId);
  const afterPurge = await f.tasks.runNow(routine.id);
  assert.equal(afterPurge.history.at(-1)?.status, 'failed');
  assert.match(afterPurge.history.at(-1)?.reason ?? '', /重新选择项目/);
  assert.deepEqual(f.projects, [source]);
  assert.equal(f.sent.length, 1);
  f.workspace.store.save('project', projectId, projectId, {
    id: projectId,
    path: source,
    removedAt: '2026-10-25',
  });
  const removed = await f.tasks.runNow(routine.id);
  assert.equal(removed.history.at(-1)?.status, 'failed');
  assert.equal(f.sent.length, 1);
  assert.deepEqual(f.projects, [source]);
});

test('an explicitly changed routine project path can establish a new binding after the previous project was purged', async (t) => {
  const f = fixture(t);
  const routine = f.tasks.create({ ...input, projectPath: source });
  const first = await f.tasks.runNow(routine.id);
  f.finish(first.history.at(-1)!.workflowId);
  const old = f.tasks.get(routine.id).projectId!;
  f.workspace.store.db.prepare("DELETE FROM workspace_records WHERE kind='project' AND id=?").run(old);
  f.tasks.update(routine.id, { ...input, projectPath: otherSource });
  const changed = await f.tasks.runNow(routine.id);
  assert.equal(changed.history.at(-1)?.status, 'queued');
  assert.deepEqual(f.projects, [source, otherSource]);
  assert.equal(f.sent.length, 2);
});

test('a purge pause saved during an outstanding project lookup prevents conversation creation and dispatch', async (t) => {
  const f = fixture(t);
  const routine = f.tasks.create({ ...input, projectPath: source });
  f.tasks.setEnabled(routine.id, true);
  const create = f.workspace.createProject;
  let release!: () => void;
  f.workspace.createProject = async (path) => {
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    return create(path);
  };
  const pending = f.tasks.runNow(routine.id);
  assert.ok(release);
  const stored = f.workspace.store.get<Routine>('routine', routine.id)!;
  f.workspace.store.save('routine', routine.id, routine.id, { ...stored, enabled: false });
  release();
  const result = await pending;
  assert.equal(result.history.at(-1)?.status, 'cancelled');
  assert.equal(f.sent.length, 0);
  assert.equal(f.conversations.length, 0);
  assert.equal(f.tasks.get(routine.id).enabled, false);
});

test('due tick starts once; several missed days catch up once, including after restart', async (t) => {
  const f = fixture(t);
  const routine = f.tasks.create(input);
  f.tasks.setEnabled(routine.id, true);
  f.time('2026-02-01T20:00Z');
  await Promise.all([f.tasks.tick(), f.tasks.tick(), f.tasks.tick()]);
  assert.equal(f.sent.length, 1);
  f.finish('workflow-1');
  await f.restart().tick();
  assert.equal(f.sent.length, 1);
  assert.ok(Date.parse(f.tasks.get(routine.id).nextRunAt) > Date.parse('2026-02-01T20:00Z'));
  assert.match(f.conversations[0].title, /^Daily review · 2026-02-01$/);
  assert.equal(f.conversations[0].projectId, 'general');
});

test('queued, running and awaiting-confirmation instances never overlap; history follows workflow', async (t) => {
  const f = fixture(t);
  const routine = f.tasks.create(input);
  f.tasks.setEnabled(routine.id, true);
  await f.tasks.runNow(routine.id);
  for (const status of ['queued', 'running', 'waiting-resource', 'waiting-confirmation', 'waiting-approval'] as const) {
    f.finish('workflow-1', status);
    await f.tasks.tick();
    await assert.rejects(f.tasks.runNow(routine.id), /上一次运行还没结束/);
    assert.equal(f.sent.length, 1);
    assert.equal(f.tasks.get(routine.id).history[0].status, status);
  }
  f.finish('workflow-1');
  f.time('2026-03-01T20:00Z');
  await f.tasks.tick();
  assert.equal(f.sent.length, 2);
  await f.tasks.tick();
  assert.equal(f.sent.length, 2);
});

test('manual run works paused; resume skips deliberately paused windows and preserves settings', async (t) => {
  const f = fixture(t);
  const routine = f.tasks.create({
    ...input,
    permissionMode: 'workspace-write',
    projectPath: process.cwd(),
    executor: 'card',
    model: 'model',
    effort: 'high',
  });
  await f.tasks.runNow(routine.id);
  assert.equal(f.tasks.get(routine.id).enabled, false);
  assert.deepEqual(f.sent[0].options, { unattended: true });
  assert.equal(f.sent[0].input.runtimeId, 'card');
  assert.equal(f.sent[0].input.model, 'model');
  assert.equal(f.sent[0].input.effort, 'high');
  assert.equal(f.sent[0].input.explicitWrite, true);
  // Write permission lets a routine change files; it does not make every run a file task.
  assert.equal(f.sent[0].input.expectsFileChanges, undefined);
  assert.deepEqual(f.projects, [process.cwd()]);
  f.finish('workflow-1');
  f.time('2026-03-01T20:00Z');
  f.tasks.setEnabled(routine.id, true);
  await f.tasks.tick();
  assert.equal(f.sent.length, 1);
  f.tasks.setEnabled(routine.id, false);
  f.time('2026-04-01T20:00Z');
  await f.tasks.tick();
  assert.equal(f.sent.length, 1);
});

test('in-flight dispatch rejects manual clicks, preserves edits and cancels on pause', async (t) => {
  const f = fixture(t);
  const routine = f.tasks.create(input);
  let release!: () => void;
  const send = f.workspace.send;
  f.workspace.send = async (...args) => {
    await new Promise<void>((resolve) => (release = resolve));
    return send(...args);
  };
  const first = f.tasks.runNow(routine.id);
  await assert.rejects(f.tasks.runNow(routine.id), /上一次运行还没结束/);
  await Promise.resolve();
  f.tasks.update(routine.id, { ...input, name: 'Edited during launch' });
  f.tasks.setEnabled(routine.id, false);
  release();
  await first;
  assert.equal(f.tasks.get(routine.id).name, 'Edited during launch');
  assert.equal(f.tasks.get(routine.id).enabled, false);
  assert.equal(f.sent.length, 1);
  assert.equal(f.tasks.get(routine.id).history.at(-1)?.status, 'cancelled');
});

test('pause then resume keeps an in-flight starting run', async (t) => {
  const f = fixture(t);
  const routine = f.tasks.create(input);
  f.tasks.setEnabled(routine.id, true);
  const create = f.workspace.createGeneralConversation;
  let release!: () => void;
  f.workspace.createGeneralConversation = async (title) => {
    await new Promise<void>((resolve) => (release = resolve));
    return create(title);
  };
  const pending = f.tasks.runNow(routine.id);
  assert.equal(f.tasks.get(routine.id).history[0].status, 'starting');
  f.tasks.setEnabled(routine.id, false);
  f.tasks.setEnabled(routine.id, true);
  release();
  await pending;
  assert.equal(f.sent.length, 1);
  assert.equal(f.tasks.get(routine.id).history[0].status, 'queued');
  assert.equal(f.tasks.get(routine.id).enabled, true);
});

test('crash recovery picks the earliest matching workflow in a shared conversation', (t) => {
  const f = fixture(t);
  const routine = f.tasks.create(input);
  const at = '2026-01-05T12:00:00.000Z';
  const workflows = [
    { id: 'later-user', createdAt: '2026-01-05T12:02:00.000Z', status: 'running' },
    { id: 'routine-run', createdAt: at, status: 'completed' },
    { id: 'older', createdAt: '2026-01-05T11:59:00.000Z', status: 'failed' },
  ] as Workflow[];
  const lookup = t.mock.method(f.workspace.store, 'workflows', () => workflows);
  f.workspace.store.save('routine', routine.id, routine.id, {
    ...routine,
    history: [{ at, workflowId: '', conversationId: 'shared', status: 'starting' }],
  });
  const recovered = f.restart().get(routine.id).history[0];
  assert.equal(lookup.mock.calls[0].arguments[0], 'shared');
  assert.equal(recovered.workflowId, 'routine-run');
  assert.equal(recovered.status, 'completed');
  assert.equal(f.workspace.store.get<Routine>('routine', routine.id)!.history[0].workflowId, 'routine-run');
});

test('failed launches are recorded and consumed; last 50 runs retained', async (t) => {
  const f = fixture(t);
  const routine = f.tasks.create(input);
  f.workspace.createGeneralConversation = async () => {
    throw new Error('Synthetic unavailable folder');
  };
  f.tasks.setEnabled(routine.id, true);
  for (let day = 1; day <= 55; day++) {
    f.time(new Date(Date.UTC(2026, 1, day, 20)).toISOString());
    await f.tasks.tick();
  }
  const history = f.tasks.get(routine.id).history;
  assert.equal(history.length, 50);
  assert.ok(history.every((run) => run.status === 'failed' && run.reason === 'Synthetic unavailable folder'));
  await f.tasks.tick();
  assert.deepEqual(f.tasks.get(routine.id).history, history);
});

test('real send path queues a busy machine with CPU reason and no prompt, even when idle', async (t) => {
  const { workspace, controller, directory } = realFixture(t);
  t.mock.method(controller, 'machineReading', () => ({
    totalBytes: 16 * 1024 ** 3,
    cpus: 8,
    cpuPercent: 92,
    availableMemoryBytes: 8 * 1024 ** 3,
  }));
  const tasks = new ScheduledTasks(workspace);
  const routine = tasks.create({ ...input, projectPath: directory, executor: 'mock' });
  const result = await tasks.runNow(routine.id);
  await workspace.tickQueue();
  const workflow = workspace.store.get<Workflow>('workflow', result.history[0].workflowId)!;
  assert.equal(workflow.status, 'waiting-resource');
  assert.equal(workflow.machineLoadChoice, 'wait');
  assert.equal(workflow.scheduling!.reason, machineLoadReasons.cpu);
  assert.equal(workflow.runIds.length, 0);
  assert.equal(workflow.input.permissionMode, 'read-only');
  await tasks.close();
});

test('HTTP routes create, edit, pause, resume, run and delete with validation', async (t) => {
  const f = fixture(t);
  const app = express();
  app.use(express.json());
  scheduledTaskRoutes(app, f.tasks);
  app.use((error: Error, _req: express.Request, res: express.Response, _next: express.NextFunction) =>
    res.status(400).json({ error: error.message }),
  );
  const server = await listenForFetch(app);
  t.after(
    () =>
      new Promise<void>((done) => {
        server.close(() => done());
        server.closeAllConnections();
      }),
  );
  const address = server.address() as { port: number };
  const request = (suffix = '', method = 'GET', body?: unknown) =>
    fetch(`http://127.0.0.1:${address.port}/api/scheduled-tasks${suffix}`, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const created = await request('', 'POST', input);
  assert.equal(created.status, 201);
  const routine = (await created.json()) as { id: string; enabled: boolean };
  assert.equal(routine.enabled, false);
  assert.equal(((await (await request()).json()) as unknown[]).length, 1);
  assert.equal((await request(`/${routine.id}`, 'PUT', { ...input, name: 'Changed' })).status, 200);
  assert.equal((await request(`/${routine.id}`, 'PATCH', { enabled: true })).status, 200);
  assert.equal((await request(`/${routine.id}`, 'PATCH', { enabled: false })).status, 200);
  assert.equal((await request(`/${routine.id}/run`, 'POST', {})).status, 200);
  assert.equal(f.sent.length, 1);
  assert.equal((await request('', 'POST', { ...input, permissionMode: 'workspace-write' })).status, 400);
  assert.equal((await request(`/${routine.id}`, 'DELETE')).status, 200);
  assert.equal(((await (await request()).json()) as unknown[]).length, 0);
  assert.ok(f.workspace.store.get('workflow', 'workflow-1'), 'deleting a routine preserves its conversation workflow');
});

test('minute timer is unrefed and stops cleanly; immediate completed runs can share a clock instant', async (t) => {
  const f = fixture(t);
  const intervals: number[] = [];
  let unrefed = false;
  let stopped = false;
  t.mock.method(globalThis, 'setInterval', (_callback: () => void, delay: number) => {
    intervals.push(delay);
    return { unref: () => (unrefed = true) };
  });
  t.mock.method(globalThis, 'clearInterval', () => (stopped = true));
  f.tasks.start();
  f.tasks.start();
  assert.deepEqual(intervals, [60000]);
  assert.equal(unrefed, true);
  const routine = f.tasks.create(input);
  await f.tasks.runNow(routine.id);
  f.finish('workflow-1');
  await f.tasks.runNow(routine.id);
  f.finish('workflow-2');
  assert.deepEqual(
    f.tasks.get(routine.id).history.map((run) => run.workflowId),
    ['workflow-1', 'workflow-2'],
  );
  await f.tasks.close();
  assert.equal(stopped, true);
  await assert.rejects(f.tasks.runNow(routine.id));
});

test('routine reservation commits with FULL before dispatch and returns to NORMAL', async (t) => {
  const f = fixture(t);
  const routine = f.tasks.create(input);
  const save = f.workspace.store.save.bind(f.workspace.store);
  let committed = false;
  t.mock.method(f.workspace.store, 'save', (...args: Parameters<typeof save>) => {
    if (args[0] === 'routine' && (args[3] as { history: { status: string }[] }).history.at(-1)?.status === 'starting') {
      assert.equal(f.workspace.store.db.prepare('PRAGMA synchronous').get()!.synchronous, 2);
      committed = true;
    }
    return save(...args);
  });
  const send = f.workspace.send.bind(f.workspace);
  t.mock.method(f.workspace, 'send', (...args: Parameters<typeof send>) => {
    assert.ok(committed);
    assert.equal(f.workspace.store.db.prepare('PRAGMA synchronous').get()!.synchronous, 1);
    return send(...args);
  });
  await f.tasks.runNow(routine.id);
  assert.ok(committed);
});

test('runs reuse a local-day conversation across restart and replace deleted conversations in the same project', async (t) => {
  const f = fixture(t);
  f.time(new Date(2026, 0, 5, 12).toISOString());
  const general = t.mock.method(f.workspace, 'createGeneralConversation');
  const routine = f.tasks.create(input);
  const first = await f.tasks.runNow(routine.id);
  f.finish('workflow-1');
  const second = await f.restart().runNow(routine.id);
  assert.equal(second.lastConversationId, first.lastConversationId);
  assert.equal(f.conversations.length, 1);
  assert.equal(f.sent[1].input.queue, true);
  f.finish('workflow-2');
  f.time(new Date(2026, 0, 6, 0, 1).toISOString());
  const third = await f.tasks.runNow(routine.id);
  assert.notEqual(third.lastConversationId, first.lastConversationId);
  f.finish('workflow-3');
  f.workspace.store.deleteConversation(third.lastConversationId!);
  const fourth = await f.tasks.runNow(routine.id);
  assert.notEqual(fourth.lastConversationId, third.lastConversationId);
  assert.equal(fourth.projectId, first.projectId);
  assert.equal(f.conversations.length, 3);
  assert.equal(general.mock.callCount(), 1);
  assert.equal(f.workspace.store.projects(true).length, 1);
});

test('changing project path resets conversation reuse', async (t) => {
  const f = fixture(t);
  const routine = await f.tasks.runNow(f.tasks.create(input).id);
  f.finish('workflow-1');
  f.tasks.update(routine.id, { ...input, projectPath: process.cwd() });
  const changed = await f.tasks.runNow(routine.id);
  assert.notEqual(changed.lastConversationId, routine.lastConversationId);
  assert.equal(changed.projectId, 'project');
});

test('removed projects fail scheduled runs without restoring or creating empty conversations', async (t) => {
  const { workspace, directory } = realFixture(t);
  const project = await workspace.createProject(directory);
  const conversation = workspace.createConversation(project.id);
  workspace.removeProject(project.id);
  const tasks = new ScheduledTasks(workspace);
  t.after(() => tasks.close());
  const routine = tasks.create({ ...input, projectPath: directory });
  const failed = await tasks.runNow(routine.id);
  assert.equal(failed.history[0].status, 'failed');
  assert.equal(failed.history[0].reason, '项目已从列表移除');
  assert.ok(workspace.store.get<Project>('project', project.id)?.removedAt);
  assert.equal(workspace.store.list('conversation').length, 1);
  assert.ok(workspace.store.get<Conversation>('conversation', conversation.id)?.deletedAt);
  assert.equal(workspace.store.workflows().length, 0);
});

test('pausing or deleting cancels unstarted runs but preserves started runs', async (t) => {
  const f = fixture(t);
  for (const status of ['queued', 'waiting-resource', 'running'] as const) {
    for (const remove of [false, true]) {
      const routine = await f.tasks.runNow(f.tasks.create(input).id);
      const id = routine.history[0].workflowId;
      f.finish(id, status);
      if (remove) f.tasks.remove(routine.id);
      else f.tasks.setEnabled(routine.id, false);
      assert.equal(
        f.workspace.store.get<Workflow>('workflow', id)?.status,
        status === 'running' ? status : 'cancelled',
      );
    }
  }
});

test('deletion during conversation creation stops dispatch and never recreates the routine', async (t) => {
  const f = fixture(t);
  const routine = f.tasks.create(input);
  const create = f.workspace.createGeneralConversation;
  let release!: () => void;
  f.workspace.createGeneralConversation = async (title) => {
    await new Promise<void>((resolve) => (release = resolve));
    return create(title);
  };
  const pending = f.tasks.runNow(routine.id);
  f.tasks.remove(routine.id);
  release();
  await pending;
  assert.equal(f.sent.length, 0);
  assert.equal(f.workspace.store.get('routine', routine.id), undefined);
});

test('clock rollback repairs distant interval and calendar dates; idle ticks only refresh the last workflow', async (t) => {
  const f = fixture(t);
  for (const schedule of [
    { type: 'interval', hours: 2 },
    { type: 'weekly', weekday: 1, time: '09:00' },
  ] as const) {
    f.time('2026-06-01T12:00Z');
    const routine = f.tasks.create({ ...input, schedule });
    f.tasks.setEnabled(routine.id, true);
    f.time('2026-01-05T12:00Z');
    await f.tasks.tick();
    assert.equal(f.tasks.get(routine.id).nextRunAt, nextRunAt(schedule, new Date('2026-01-05T12:00Z')));
    f.tasks.remove(routine.id);
  }
  const routine = f.tasks.create(input);
  const history: Routine['history'] = Array.from({ length: 50 }, (_, i) => ({
    at: '',
    workflowId: `old-${i}`,
    status: 'completed',
  }));
  history[49].status = 'queued';
  f.workspace.store.save('routine', routine.id, routine.id, { ...routine, history });
  const get = t.mock.method(f.workspace.store, 'get');
  const list = t.mock.method(f.workspace.store, 'list');
  await f.tasks.tick();
  assert.equal(list.mock.calls.filter((call) => call.arguments[0] === 'routine').length, 1);
  assert.deepEqual(
    get.mock.calls.filter((call) => call.arguments[0] === 'workflow').map((call) => call.arguments[1]),
    ['old-49'],
  );
});

test('scheduled and manual routine runs skip route confirmation while ordinary sends still require it', async (t) => {
  const { workspace, controller, directory } = realFixture(t);
  controller.settings.decisionMode = 'confirm';
  t.mock.method(controller, 'machineReading', () => ({
    totalBytes: 16 * 1024 ** 3,
    cpus: 8,
    cpuPercent: 92,
    availableMemoryBytes: 8 * 1024 ** 3,
  }));
  let now = new Date('2026-01-05T12:00Z');
  const tasks = new ScheduledTasks(workspace, () => now);
  t.after(() => tasks.close());
  const routine = tasks.create({ ...input, projectPath: directory, executor: 'mock' });
  const manual = await tasks.runNow(routine.id);
  const first = workspace.store.get<Workflow>('workflow', manual.history[0].workflowId)!;
  assert.equal(first.requiresConfirmation, false);
  tasks.setEnabled(routine.id, false);
  tasks.setEnabled(routine.id, true);
  now = new Date('2026-01-06T20:00Z');
  await tasks.tick();
  const scheduled = workspace.store.get<Workflow>('workflow', tasks.get(routine.id).history.at(-1)!.workflowId)!;
  assert.equal(scheduled.requiresConfirmation, false);
  assert.equal(scheduled.machineLoadChoice, 'wait');
  const normal = await workspace.send(scheduled.conversationId, { ...scheduled.input, queue: true });
  assert.equal(normal.workflow.requiresConfirmation, true);
});

/** A local wall time, so the tests mean the same in every time zone. */
const local = (...parts: [number, number, number, number, number?]) => new Date(...parts).toISOString();
/** The default late limit, which the shared input above lifts for unrelated tests. */
const onTime: RoutineInput = { ...input, lateLimitHours: undefined };

test('a run that nobody approves is cancelled when the next run is due, with history and inbox notices', async (t) => {
  const f = fixture(t);
  f.time(local(2026, 0, 5, 12));
  const routine = f.tasks.create(onTime);
  f.tasks.setEnabled(routine.id, true);
  f.time(local(2026, 0, 6, 9, 5));
  await f.tasks.tick();
  assert.equal(f.sent.length, 1);
  f.finish('workflow-1', 'waiting-approval');
  await f.tasks.tick();
  const waiting = f.inbox.list().find((notice) => notice.key === `${routine.id}:waiting`);
  assert.equal(waiting?.kind, 'routine');
  assert.equal(waiting?.severity, 'action');
  assert.equal(waiting?.title, '定时任务「Daily review」在等你批准');
  assert.deepEqual(waiting?.action, { kind: 'open-routines' });
  // An executor sweep does not mistake a routine's notice for a removed executor's.
  f.inbox.reconcile([], []);
  assert.ok(f.inbox.list().some((notice) => notice.key === `${routine.id}:waiting`));

  f.time(local(2026, 0, 7, 9, 1));
  await f.tasks.tick();
  const [first, second] = f.tasks.get(routine.id).history;
  assert.equal(first.status, 'cancelled');
  assert.equal(first.reason, '一直没人批准，已取消；下次按时运行。');
  assert.equal(f.workspace.store.get<Workflow>('workflow', 'workflow-1')?.status, 'cancelled');
  assert.equal(second.workflowId, 'workflow-2');
  assert.equal(f.sent.length, 2);
  const notices = f.inbox.list();
  assert.equal(
    notices.some((notice) => notice.key === `${routine.id}:waiting`),
    false,
  );
  const outcome = notices.find((notice) => notice.key === routine.id);
  assert.equal(outcome?.title, '定时任务「Daily review」等得太久，已取消');
  assert.equal(outcome?.body, '一直没人批准，已取消；下次按时运行。');
});

test('a run still waiting for the machine is cancelled after the wait limit, before the next run is due', async (t) => {
  const f = fixture(t);
  f.time(local(2026, 0, 5, 12));
  const routine = f.tasks.create({ ...onTime, schedule: { type: 'weekly', weekday: 1, time: '09:00' } });
  await f.tasks.runNow(routine.id);
  f.finish('workflow-1', 'waiting-resource');
  f.time(local(2026, 0, 5, 23, 59));
  await f.tasks.tick();
  assert.equal(f.tasks.get(routine.id).history[0].status, 'waiting-resource');
  assert.equal(f.inbox.list().length, 0);
  f.time(local(2026, 0, 6, 0, 0));
  await f.tasks.tick();
  const [run] = f.tasks.get(routine.id).history;
  assert.equal(run.status, 'cancelled');
  assert.equal(run.reason, '一直等不到空闲的资源，已取消；下次按时运行。');
  assert.equal(f.workspace.store.get<Workflow>('workflow', 'workflow-1')?.status, 'cancelled');
  assert.equal(f.sent.length, 1);
});

test('a due time while the last run still works is skipped once in history and in the inbox', async (t) => {
  const f = fixture(t);
  f.time(local(2026, 0, 5, 12));
  const routine = f.tasks.create({ ...onTime, schedule: { type: 'interval', hours: 1 } });
  f.tasks.setEnabled(routine.id, true);
  f.time(local(2026, 0, 5, 13, 1));
  await f.tasks.tick();
  f.finish('workflow-1', 'running');
  for (const hour of [14, 15]) {
    f.time(local(2026, 0, 5, hour, 1));
    await f.tasks.tick();
  }
  assert.equal(f.sent.length, 1);
  let history = f.tasks.get(routine.id).history;
  assert.deepEqual(
    history.map((run) => run.status),
    ['running', 'skipped'],
  );
  assert.equal(history[1].at, local(2026, 0, 5, 15));
  assert.equal(history[1].reason, '上一次运行还没结束，这次跳过。');
  const skipped = f.inbox.list().find((notice) => notice.key === `${routine.id}:skipped`);
  assert.equal(skipped?.title, '定时任务「Daily review」跳过了一次运行');
  assert.equal(skipped?.count, 2);
  // The skipped time never became the current run: the running one still finishes and clears the notice.
  f.finish('workflow-1');
  f.time(local(2026, 0, 5, 15, 2));
  await f.tasks.tick();
  history = f.tasks.get(routine.id).history;
  assert.equal(history[0].status, 'completed');
  assert.equal(
    f.inbox.list().some((notice) => notice.key === `${routine.id}:skipped`),
    false,
  );
  f.time(local(2026, 0, 5, 16, 1));
  await f.tasks.tick();
  assert.equal(f.sent.length, 2);
});

test('a missed time more than the late limit behind is skipped; the latest missed time within it still runs', async (t) => {
  const f = fixture(t);
  const schedule = { type: 'daily', time: '03:00' } as const;
  f.time(local(2026, 0, 5, 12));
  const routine = f.tasks.create({ ...onTime, schedule });
  f.tasks.setEnabled(routine.id, true);
  // The app opens at 2 p.m.: the 03:00 run is eleven hours late.
  f.time(local(2026, 0, 6, 14));
  await f.tasks.tick();
  assert.equal(f.sent.length, 0);
  let current = f.tasks.get(routine.id);
  assert.equal(current.history[0].status, 'skipped');
  assert.equal(current.history[0].at, local(2026, 0, 6, 3));
  assert.equal(current.history[0].reason, '应用没在运行或电脑在睡眠，这次晚了超过 6 小时，已跳过；下次按时运行。');
  assert.equal(current.nextRunAt, local(2026, 0, 7, 3));
  assert.equal(f.inbox.list()[0].title, '定时任务「Daily review」跳过了一次运行');
  // Closed over several days, opened at 05:00: today's 03:00 is two hours late and runs, once.
  f.time(local(2026, 0, 12, 5));
  await f.tasks.tick();
  assert.equal(f.sent.length, 1);
  current = f.tasks.get(routine.id);
  assert.equal(current.nextRunAt, local(2026, 0, 13, 3));
  // A routine's own limit.
  f.finish('workflow-1');
  f.tasks.update(routine.id, { ...onTime, schedule, lateLimitHours: 12 });
  f.time(local(2026, 0, 13, 14));
  await f.tasks.tick();
  assert.equal(f.sent.length, 2);
  assert.equal(routineSchema.safeParse({ ...input, lateLimitHours: 0 }).success, false);
  assert.equal(routineSchema.safeParse({ ...input, lateLimitHours: 169 }).success, false);
});

test('failed, blocked and interrupted runs reach the inbox; a later completed run clears it', async (t) => {
  const f = fixture(t);
  const blocked = f.tasks.create({ ...input, name: 'Blocked routine' });
  const first = await f.tasks.runNow(blocked.id);
  const id = first.history[0].workflowId;
  const workflow = f.workspace.store.get<Workflow>('workflow', id)!;
  f.workspace.store.save('workflow', id, workflow.conversationId, {
    ...workflow,
    status: 'blocked',
    error: 'Synthetic blocker.',
  });
  f.tasks.list();
  let notice = f.inbox.list().find((item) => item.key === blocked.id);
  assert.equal(notice?.title, '定时任务「Blocked routine」受阻');
  assert.equal(notice?.body, 'Synthetic blocker.');
  assert.equal(notice?.severity, 'warning');
  const next = await f.tasks.runNow(blocked.id);
  f.finish(next.history[1].workflowId);
  f.tasks.list();
  assert.equal(
    f.inbox.list().some((item) => item.key === blocked.id),
    false,
  );

  // A routine whose project was removed fails every time; now it says so.
  const removed = f.tasks.create({ ...input, name: 'Removed project', projectPath: source });
  f.finish((await f.tasks.runNow(removed.id)).history[0].workflowId);
  const projectId = f.tasks.get(removed.id).projectId!;
  f.workspace.store.db.prepare("DELETE FROM workspace_records WHERE kind='project' AND id=?").run(projectId);
  await f.tasks.runNow(removed.id);
  notice = f.inbox.list().find((item) => item.key === removed.id);
  assert.equal(notice?.title, '定时任务「Removed project」运行失败');
  assert.match(notice?.body ?? '', /重新选择项目/);
  f.tasks.remove(removed.id);
  assert.equal(
    f.inbox.list().some((item) => item.key === removed.id),
    false,
  );

  // Deleted while its launch was still under way, then the launch failed: no notice for a routine that is gone.
  const deleted = f.tasks.create({ ...input, name: 'Deleted routine', projectPath: otherSource });
  let reject!: (error: Error) => void;
  f.workspace.createProject = () => new Promise<Project>((_resolve, fail) => (reject = fail));
  const launch = f.tasks.runNow(deleted.id);
  f.tasks.remove(deleted.id);
  reject(new Error('Synthetic folder error.'));
  await launch;
  assert.equal(
    f.inbox.list().some((item) => item.key.startsWith(deleted.id)),
    false,
  );
});

test('a restart during a run, or during dispatch, is reported once and never replayed', async (t) => {
  const f = fixture(t);
  const running = f.tasks.create({ ...input, name: 'Interrupted routine' });
  const id = (await f.tasks.runNow(running.id)).history[0].workflowId;
  const workflow = f.workspace.store.get<Workflow>('workflow', id)!;
  // What WorkspaceStore recovery writes on the next start.
  f.workspace.store.save('workflow', id, workflow.conversationId, {
    ...workflow,
    status: 'interrupted',
    error: '应用重启，工作流已暂停；继续会先检查已有结果，不自动重放。',
  });
  const dispatching = f.tasks.create({ ...input, name: 'Dispatching routine' });
  f.workspace.store.save('routine', dispatching.id, dispatching.id, {
    ...f.tasks.get(dispatching.id),
    history: [{ at: '2026-01-05T12:00:00.000Z', workflowId: '', status: 'starting' }],
  });
  const restarted = f.restart();
  await restarted.tick();
  await restarted.tick();
  assert.equal(restarted.get(running.id).history[0].status, 'interrupted');
  assert.equal(restarted.get(dispatching.id).history[0].status, 'interrupted');
  const notice = f.inbox.list().find((item) => item.key === running.id);
  assert.equal(notice?.title, '定时任务「Interrupted routine」的运行被中断');
  assert.equal(
    notice?.body,
    '应用重启，工作流已暂停；继续会先检查已有结果，不自动重放。\n\n这次不会自动重跑。可以打开对话接着做，或在定时任务页点「立即运行」。',
  );
  assert.equal(notice?.count, 1);
  assert.ok(f.inbox.list().some((item) => item.key === dispatching.id));
  assert.equal(f.sent.length, 1);
  await restarted.close();
});

test('a digest delivery that never returns does not hold up due routines', async (t) => {
  const f = fixture(t);
  const routine = f.tasks.create(input);
  f.tasks.setEnabled(routine.id, true);
  f.tasks.backgroundTick = () => new Promise<void>(() => {});
  f.time('2026-03-01T20:00Z');
  void f.tasks.tick();
  for (let i = 0; i < 200 && !f.sent.length; i++) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.sent.length, 1);
});

test('history records the executor and model that actually ran', async (t) => {
  const f = fixture(t);
  const routine = f.tasks.create({ ...input, executor: 'claude', model: 'synthetic-model' });
  const id = (await f.tasks.runNow(routine.id)).history[0].workflowId;
  const workflow = f.workspace.store.get<Workflow>('workflow', id)!;
  f.runs.set('run-1', {
    id: 'run-1',
    stepId: 'step',
    route: { runtimeId: 'codex', model: 'other-model' },
  } as RunRecord);
  f.runs.set('run-2', { id: 'run-2', route: { runtimeId: 'judge', model: 'judge-model' } } as RunRecord);
  f.workspace.store.save('workflow', id, workflow.conversationId, {
    ...workflow,
    status: 'completed',
    runIds: ['run-1', 'run-2'],
  });
  const [run] = f.tasks.get(routine.id).history;
  assert.deepEqual([run.status, run.executor, run.model], ['completed', 'codex', 'other-model']);
});

test('a routine executor is a preference that may fail over everywhere; a composer pick stays strict', async (t) => {
  const { workspace, directory } = realFixture(t);
  const tasks = new ScheduledTasks(workspace, () => new Date('2026-01-05T12:00Z'));
  t.after(() => tasks.close());
  const routine = tasks.create({ ...input, projectPath: directory, executor: 'mock' });
  const run = await tasks.runNow(routine.id);
  const workflow = workspace.store.get<Workflow>('workflow', run.history[0].workflowId)!;
  assert.equal(workflow.input.routineId, routine.id);
  assert.notEqual(workflow.input.allowExecutorFallback, false);
  assert.equal(userPicked(workflow), false);
  const picked = await workspace.send(workflow.conversationId, {
    content: 'Synthetic follow-up.',
    mode: 'chat',
    permissionMode: 'read-only',
    executionPolicy: 'cli-first',
    runtimeId: 'mock',
    queue: true,
  });
  assert.equal(userPicked(picked.workflow), true);
});

test('a same-day conversation switched to another mode is not reused', async (t) => {
  const f = fixture(t);
  const routine = f.tasks.create(input);
  f.finish((await f.tasks.runNow(routine.id)).history[0].workflowId);
  const [first] = f.conversations;
  f.workspace.store.save('conversation', first.id, first.projectId, { ...first, workMode: 'hybrid' });
  const second = await f.tasks.runNow(routine.id);
  assert.equal(f.conversations.length, 2);
  assert.equal(second.history[1].conversationId, f.conversations[1].id);
  assert.equal(f.conversations[1].title, first.title);
});

test('stopping a routine ends its current run, started or not, over HTTP too', async (t) => {
  const f = fixture(t);
  const routine = f.tasks.create(input);
  f.tasks.setEnabled(routine.id, true);
  await f.tasks.runNow(routine.id);
  f.finish('workflow-1', 'running');
  const cancel = t.mock.method(f.workspace, 'cancel');
  const app = express();
  app.use(express.json());
  scheduledTaskRoutes(app, f.tasks);
  const server = await listenForFetch(app);
  t.after(
    () =>
      new Promise<void>((done) => {
        server.close(() => done());
        server.closeAllConnections();
      }),
  );
  const { port } = server.address() as { port: number };
  const response = await fetch(`http://127.0.0.1:${port}/api/scheduled-tasks/${routine.id}/stop`, { method: 'POST' });
  assert.equal(response.status, 200);
  assert.equal(((await response.json()) as Routine).history[0].status, 'cancelled');
  assert.deepEqual(
    cancel.mock.calls.map((call) => call.arguments[0]),
    ['workflow-1'],
  );
  // Nothing left to stop; the schedule stays on.
  const after = f.tasks.stop(routine.id);
  assert.equal(cancel.mock.calls.length, 1);
  assert.equal(after.enabled, true);
});

test('a calendar time follows a time zone change; an interval keeps elapsed hours', async (t) => {
  const previous = process.env.TZ;
  process.env.TZ = 'America/New_York';
  t.after(() => {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  });
  const f = fixture(t);
  f.time('2026-01-05T12:00Z');
  const daily = f.tasks.create(input);
  const interval = f.tasks.create({ ...input, schedule: { type: 'interval', hours: 4 } });
  assert.equal(daily.nextRunAt, '2026-01-05T14:00:00.000Z');
  assert.equal(daily.timeZone, 'America/New_York');
  process.env.TZ = 'Asia/Tokyo';
  await f.tasks.tick();
  const moved = f.tasks.get(daily.id);
  assert.equal(moved.nextRunAt, '2026-01-06T00:00:00.000Z');
  assert.equal(moved.timeZone, 'Asia/Tokyo');
  assert.equal(f.tasks.get(interval.id).nextRunAt, '2026-01-05T16:00:00.000Z');
  assert.equal(f.sent.length, 0);
});

test('a run interrupted by a restart and then late keeps both notices', async (t) => {
  const f = fixture(t);
  f.time(local(2026, 0, 5, 12));
  const routine = f.tasks.create(onTime);
  f.tasks.setEnabled(routine.id, true);
  f.time(local(2026, 0, 6, 9, 1));
  await f.tasks.tick();
  const workflow = f.workspace.store.get<Workflow>('workflow', 'workflow-1')!;
  f.workspace.store.save('workflow', workflow.id, workflow.conversationId, { ...workflow, status: 'interrupted' });
  // Reopened the next afternoon: the 09:00 time is eight hours late.
  f.time(local(2026, 0, 7, 17));
  await f.restart().tick();
  assert.deepEqual(
    f.tasks.get(routine.id).history.map((run) => run.status),
    ['interrupted', 'skipped'],
  );
  assert.deepEqual(
    f.inbox
      .list()
      .map((notice) => notice.title)
      .sort(),
    ['定时任务「Daily review」的运行被中断', '定时任务「Daily review」跳过了一次运行'],
  );
});

test('stop during dispatch cancels the run even when it has already started', async (t) => {
  const f = fixture(t);
  const routine = f.tasks.create(input);
  const send = f.workspace.send;
  let release: (() => void) | undefined;
  f.workspace.send = async (...args: Parameters<typeof send>) => {
    await new Promise<void>((resolve) => (release = resolve));
    const sent = await send(...args);
    const started = { ...sent.workflow, status: 'running' as const };
    f.workspace.store.save('workflow', started.id, started.conversationId, started);
    return { ...sent, workflow: started };
  };
  const cancel = t.mock.method(f.workspace, 'cancel');
  const launch = f.tasks.runNow(routine.id);
  for (let i = 0; i < 50 && !release; i++) await new Promise((resolve) => setImmediate(resolve));
  f.tasks.stop(routine.id);
  release!();
  release = undefined;
  const [run] = (await launch).history;
  assert.equal(run.status, 'cancelled');
  assert.deepEqual(
    cancel.mock.calls.map((call) => call.arguments[0]),
    ['workflow-1'],
  );
  // Pausing during dispatch still lets a started run finish.
  const paused = f.tasks.create(input);
  f.tasks.setEnabled(paused.id, true);
  const second = f.tasks.runNow(paused.id);
  for (let i = 0; i < 50 && !release; i++) await new Promise((resolve) => setImmediate(resolve));
  f.tasks.setEnabled(paused.id, false);
  release!();
  assert.equal((await second).history[0].status, 'running');
  assert.equal(cancel.mock.calls.length, 1);
});

test('a waiting run that cannot be cancelled keeps its approval notice; the due time is skipped', async (t) => {
  const f = fixture(t);
  f.time(local(2026, 0, 5, 12));
  const routine = f.tasks.create(onTime);
  f.tasks.setEnabled(routine.id, true);
  f.time(local(2026, 0, 6, 9, 1));
  await f.tasks.tick();
  f.finish('workflow-1', 'waiting-approval');
  await f.tasks.tick();
  t.mock.method(f.workspace, 'cancel', () => {
    throw new Error('Synthetic refusal.');
  });
  f.time(local(2026, 0, 7, 9, 1));
  await f.tasks.tick();
  assert.deepEqual(
    f.tasks.get(routine.id).history.map((run) => run.status),
    ['waiting-approval', 'skipped'],
  );
  assert.deepEqual(
    f.inbox
      .list()
      .map((notice) => notice.key)
      .sort(),
    [`${routine.id}:skipped`, `${routine.id}:waiting`],
  );
  assert.equal(f.sent.length, 1);
});

test('a stopped run clears the skip notice it caused', async (t) => {
  const f = fixture(t);
  f.time(local(2026, 0, 5, 12));
  const routine = f.tasks.create({ ...onTime, schedule: { type: 'interval', hours: 1 } });
  f.tasks.setEnabled(routine.id, true);
  f.time(local(2026, 0, 5, 13, 1));
  await f.tasks.tick();
  f.finish('workflow-1', 'running');
  f.time(local(2026, 0, 5, 14, 1));
  await f.tasks.tick();
  assert.equal(f.inbox.list().length, 1);
  f.tasks.stop(routine.id);
  assert.equal(f.tasks.get(routine.id).history[0].status, 'cancelled');
  assert.equal(f.inbox.list().length, 0);
});

test("Resend keeps a routine executor a preference; an executor picked on Continue is the user's", async (t) => {
  const { workspace, directory } = realFixture(t);
  const tasks = new ScheduledTasks(workspace, () => new Date('2026-01-05T12:00Z'));
  t.after(() => tasks.close());
  const routine = tasks.create({ ...input, projectPath: directory, executor: 'mock' });
  const first = workspace.store.get<Workflow>('workflow', (await tasks.runNow(routine.id)).history[0].workflowId)!;
  const failed = (workflow: Workflow) =>
    workspace.store.save('workflow', workflow.id, workflow.conversationId, { ...workflow, status: 'failed' });
  failed(first);
  const resent = await workspace.resendMessage(first.conversationId, first.userMessageId);
  assert.equal(resent.workflow.input.routineId, routine.id);
  assert.equal(userPicked(resent.workflow), false);
  failed(resent.workflow);
  const continued = await workspace.continue(resent.workflow.id);
  assert.equal(userPicked(continued.workflow), false);
  failed(continued.workflow);
  const picked = await workspace.continue(continued.workflow.id, undefined, {
    runtimeId: 'other',
    allowExecutorFallback: false,
  });
  assert.equal(picked.workflow.input.routineId, undefined);
  assert.equal(userPicked(picked.workflow), true);
});

test('a started run that waits in place to retry a limit is never cancelled; its due times are skipped', async (t) => {
  const f = fixture(t);
  f.time(local(2026, 0, 5, 12));
  const routine = f.tasks.create({ ...onTime, schedule: { type: 'interval', hours: 1 } });
  f.tasks.setEnabled(routine.id, true);
  f.time(local(2026, 0, 5, 13, 1));
  await f.tasks.tick();
  f.finish('workflow-1', 'running');
  await f.tasks.tick();
  // Forty minutes in, it hits a rate limit and waits in place to retry, with its work so far.
  const workflow = f.workspace.store.get<Workflow>('workflow', 'workflow-1')!;
  f.workspace.store.save('workflow', workflow.id, workflow.conversationId, {
    ...workflow,
    status: 'waiting-resource',
    runIds: ['run-1'],
  });
  f.time(local(2026, 0, 5, 13, 41));
  await f.tasks.tick();
  const cancel = t.mock.method(f.workspace, 'cancel');
  // The next hour, and more than the wait limit later.
  for (const at of [local(2026, 0, 5, 14, 1), local(2026, 0, 6, 2, 1)]) {
    f.time(at);
    await f.tasks.tick();
  }
  assert.equal(cancel.mock.calls.length, 0);
  assert.equal(f.workspace.store.get<Workflow>('workflow', 'workflow-1')?.status, 'waiting-resource');
  const history = f.tasks.get(routine.id).history;
  assert.deepEqual(
    history.map((run) => run.status),
    ['waiting-resource', 'skipped'],
  );
  assert.equal(history[1].reason, '上一次运行还没结束，这次跳过。');
  assert.equal(f.sent.length, 1);
});

test('the wait limit counts from when the wait began, not from the start of the run', async (t) => {
  const f = fixture(t);
  f.time(local(2026, 0, 5, 12));
  const routine = f.tasks.create({ ...onTime, schedule: { type: 'weekly', weekday: 1, time: '09:00' } });
  await f.tasks.runNow(routine.id);
  f.finish('workflow-1', 'running');
  f.time(local(2026, 0, 5, 12, 1));
  await f.tasks.tick();
  f.finish('workflow-1', 'waiting-approval');
  f.time(local(2026, 0, 5, 23));
  await f.tasks.tick();
  // Twelve hours after the start, one hour into the wait.
  f.time(local(2026, 0, 6, 0, 1));
  await f.tasks.tick();
  assert.equal(f.tasks.get(routine.id).history[0].status, 'waiting-approval');
  f.time(local(2026, 0, 6, 11));
  await f.tasks.tick();
  const [run] = f.tasks.get(routine.id).history;
  assert.equal(run.status, 'cancelled');
  assert.equal(run.reason, '一直没人批准，已取消；下次按时运行。');
});

test('deleting a routine ends a run waiting for approval; a run with work in progress still finishes', async (t) => {
  const f = fixture(t);
  const asking = f.tasks.create(input);
  const asked = (await f.tasks.runNow(asking.id)).history[0].workflowId;
  f.finish(asked, 'waiting-approval');
  f.tasks.remove(asking.id);
  assert.equal(f.workspace.store.get<Workflow>('workflow', asked)?.status, 'cancelled');
  const retrying = f.tasks.create(input);
  const started = (await f.tasks.runNow(retrying.id)).history[0].workflowId;
  const workflow = f.workspace.store.get<Workflow>('workflow', started)!;
  f.workspace.store.save('workflow', started, workflow.conversationId, {
    ...workflow,
    status: 'waiting-resource',
    runIds: ['run-1'],
  });
  f.tasks.remove(retrying.id);
  assert.equal(f.workspace.store.get<Workflow>('workflow', started)?.status, 'waiting-resource');
});

/** Records as PugPort 0.2 wrote them: a Bot, the tombstone of a deleted one, and the routine the Bot created. */
function savedByBots(f: ReturnType<typeof fixture>, changes: Record<string, unknown> = {}) {
  const store = f.workspace.store;
  const botId = 'bot:synthetic';
  const records = [
    ['bot', botId, { id: botId, name: 'Synthetic brief', trigger: 'schedule', enabled: true, avatar: 'planner' }],
    ['bot', 'bot:channel', { id: 'bot:channel', name: 'Synthetic Q&A', trigger: 'slack', enabled: true }],
    ['bot-tombstone', 'bot:deleted', { id: 'bot:deleted', deletedAt: '2026-01-01T00:00:00Z' }],
  ] as const;
  for (const [kind, id, value] of records) store.save(kind, id, id, value);
  const routine = {
    ...input,
    id: 'routine-of-bot',
    botId,
    agentPresetId: 'investigation',
    toolApprovalMode: 'ask',
    enabled: true,
    createdAt: '2026-01-01T00:00:00Z',
    nextRunAt: '2026-01-05T11:00:00Z',
    history: [{ at: '2026-01-04T09:00:00Z', workflowId: '', status: 'completed', request: 'One-off request' }],
    ...changes,
  };
  store.save('routine', routine.id, routine.id, routine);
  const untouched = () => {
    for (const [kind, id, value] of records) assert.deepEqual(store.get(kind, id), value);
  };
  return { id: routine.id, untouched };
}

test('a routine a Bot created keeps running where it can be seen, stopped, edited, paused and deleted', async (t) => {
  const f = fixture(t);
  const { id, untouched } = savedByBots(f);
  const app = express();
  app.use(express.json());
  scheduledTaskRoutes(app, f.tasks);
  const server = await listenForFetch(app);
  t.after(() => server.close());
  const { port } = server.address() as { port: number };
  const request = async (suffix = '', method = 'GET', body?: unknown) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/scheduled-tasks${suffix}`, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    assert.equal(response.status, 200, `${method} ${suffix}`);
    return response.json();
  };
  const listed = async () => (await request()) as Routine[];
  assert.deepEqual(
    (await listed()).map((routine) => [routine.id, routine.name, routine.enabled]),
    [[id, input.name, true]],
  );

  // It still runs on time, with the role and the confirmation its Bot had given it.
  await f.tasks.tick();
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0]!.input.agentPresetId, 'investigation');
  assert.equal(f.sent[0]!.input.toolApprovalMode, 'ask');
  assert.equal(f.sent[0]!.input.permissionMode, 'read-only');
  assert.deepEqual(f.sent[0]!.input.backgroundTrigger, { kind: 'schedule', id });
  assert.equal((await listed())[0]!.history.at(-1)!.status, 'queued');

  await request(`/${id}/stop`, 'POST', {});
  assert.equal((await listed())[0]!.history.at(-1)!.status, 'cancelled');

  await request(`/${id}`, 'PUT', { ...input, name: 'Renamed' });
  const edited = (await listed())[0]!;
  assert.equal(edited.name, 'Renamed');
  assert.equal(edited.agentPresetId, 'investigation');
  assert.equal(edited.toolApprovalMode, 'ask');

  await request(`/${id}`, 'PATCH', { enabled: false });
  f.time('2026-01-09T12:00:00Z');
  await f.tasks.tick();
  assert.equal(f.sent.length, 1);
  untouched();

  await request(`/${id}`, 'DELETE');
  assert.deepEqual(await listed(), []);
  untouched();
});

test('a routine whose custom role was deleted runs without it, read-only', async (t) => {
  const f = fixture(t);
  const { id } = savedByBots(f, {
    agentPresetId: 'custom:deleted-synthetic-role',
    permissionMode: 'workspace-write',
    projectPath: source,
  });
  await f.tasks.runNow(id);
  assert.equal(f.sent[0]!.input.agentPresetId, undefined);
  assert.equal(f.sent[0]!.input.permissionMode, 'read-only');
  assert.equal(f.sent[0]!.input.explicitWrite, false);
});

test('a routine made read-only while its run is being prepared is sent read-only', async (t) => {
  const f = fixture(t);
  const writable = { ...input, permissionMode: 'workspace-write' as const, projectPath: source };
  const routine = f.tasks.create(writable);
  const createProject = f.workspace.createProject.bind(f.workspace);
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  f.workspace.createProject = async (path: string) => {
    await held;
    return createProject(path);
  };
  const run = f.tasks.runNow(routine.id);
  f.tasks.update(routine.id, { ...writable, permissionMode: 'read-only' });
  release();
  await run;
  assert.equal(f.sent[0]!.input.permissionMode, 'read-only');
  assert.equal(f.sent[0]!.input.explicitWrite, false);
});
