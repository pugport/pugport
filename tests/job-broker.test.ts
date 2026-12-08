import assert from 'node:assert/strict';
import test from 'node:test';
import { createJobBroker, type JobApi } from '../src/server/platform/job-broker.ts';

type Fake = { parent: number; created: number; image: string; alive: boolean };
const BACKEND = 100;
const LEADER = 200;
const T0 = 1_000_000;

/**
 * A Windows in memory: processes with an id, a parent, a creation time and an executable; jobs that processes join.
 * `exitAfterPolls` makes terminated processes go away only after that many accounting queries, as they do on Windows.
 */
function windows(
  processes: Record<number, Partial<Fake>>,
  options: { exitAfterPolls?: number; reuseOnOpen?: Record<number, Partial<Fake>> } = {},
) {
  const table = new Map<number, Fake>();
  for (const [pid, value] of Object.entries(processes))
    table.set(Number(pid), { parent: BACKEND, created: T0, image: 'C:\\Tools\\cli.exe', alive: true, ...value });
  const jobs: { members: Set<number>; terminatedAt?: number; polls: number; closed: boolean }[] = [];
  const open = new Set<object>();
  const api: JobApi = {
    openProcess(pid) {
      // The process listed under this id exits, and Windows gives the id to another program just before the open.
      const reuse = options.reuseOnOpen?.[pid];
      if (reuse) {
        delete options.reuseOnOpen![pid];
        table.set(pid, { parent: BACKEND, created: T0, image: 'C:\\Tools\\cli.exe', alive: true, ...reuse });
      }
      if (!table.get(pid)?.alive) return undefined;
      const handle = { pid };
      open.add(handle);
      return handle;
    },
    creationTime: (handle) => table.get((handle as { pid: number }).pid)?.created,
    imageName: (handle) => table.get((handle as { pid: number }).pid)?.image,
    processes: () =>
      [...table].filter(([, value]) => value.alive).map(([pid, value]) => ({ pid, parent: value.parent })),
    createJob() {
      jobs.push({ members: new Set(), polls: 0, closed: false });
      const handle = { job: jobs.length - 1 };
      open.add(handle);
      return handle;
    },
    assign(job, handle) {
      jobs[(job as { job: number }).job]!.members.add((handle as { pid: number }).pid);
      return true;
    },
    inJob: (handle, job) => jobs[(job as { job: number }).job]!.members.has((handle as { pid: number }).pid),
    terminate(job) {
      jobs[(job as { job: number }).job]!.terminatedAt = 0;
      return true;
    },
    active(job) {
      const entry = jobs[(job as { job: number }).job]!;
      if (entry.terminatedAt !== undefined && ++entry.polls > (options.exitAfterPolls ?? 0))
        for (const pid of entry.members) table.get(pid)!.alive = false;
      return [...entry.members].filter((pid) => table.get(pid)!.alive).length;
    },
    close(handle) {
      assert.ok(open.delete(handle as object), 'each handle is closed once');
      if ('job' in (handle as object)) jobs[(handle as { job: number }).job]!.closed = true;
    },
  };
  return { api, table, jobs, open };
}

const request = (extra: Partial<Parameters<ReturnType<typeof createJobBroker>['assign']>[0]> = {}) => ({
  id: 1,
  pid: LEADER,
  parent: BACKEND,
  created: [T0 - 5, T0 + 5] as const,
  command: 'C:\\Tools\\CLI.EXE',
  ...extra,
});

test('the CLI the backend just created goes into a job of its own; only the job handle stays open', () => {
  const machine = windows({ [LEADER]: {} });
  const broker = createJobBroker(machine.api);
  assert.deepEqual(broker.assign(request()), { ok: true });
  assert.deepEqual([...machine.jobs[0]!.members], [LEADER]);
  assert.equal(machine.open.size, 1, 'process handles are closed, the job handle is kept');
  assert.deepEqual(broker.assign(request()), { ok: false, reason: 'duplicate' });
});

test('a process id that now names another process is never taken', () => {
  for (const [label, process, extra, reason] of [
    // Started after the backend's creation window closed: the CLI exited and Windows gave its id to a new process.
    ['created later', { created: T0 + 500 }, {}, 'created'],
    ['created earlier', { created: T0 - 500 }, {}, 'created'],
    ['another parent', { parent: 999 }, {}, 'parent'],
    ['another program', { image: 'C:\\Windows\\explorer.exe' }, {}, 'image'],
    ['gone', { alive: false }, {}, 'open'],
    [
      'a .cmd shim is cmd.exe',
      { image: 'C:\\Windows\\System32\\cmd.exe' },
      { command: 'C:\\Windows\\System32\\cmd.exe' },
      'ok',
    ],
  ] as const) {
    const machine = windows({ [LEADER]: process });
    const result = createJobBroker(machine.api).assign(request(extra));
    if (reason === 'ok') assert.deepEqual(result, { ok: true }, label);
    else {
      assert.deepEqual(result, { ok: false, reason }, label);
      assert.equal(machine.jobs.length, 0, `${label}: checked before any job is made`);
      assert.equal(machine.open.size, 0, `${label}: nothing stays open`);
    }
  }
  // The creation clock may lag the backend's Date.now() by a timer tick.
  const machine = windows({ [LEADER]: { created: T0 - 20 } });
  assert.deepEqual(createJobBroker(machine.api).assign(request()), { ok: true });
});

test('children the CLI started before the assignment are adopted, never an older process naming its id', () => {
  const machine = windows({
    [LEADER]: {},
    // Started by the CLI in its first moment, and that child's own child.
    300: { parent: LEADER, created: T0 + 3 },
    301: { parent: 300, created: T0 + 4 },
    // An older process whose recorded parent id happens to equal the CLI's (an earlier owner of that id).
    400: { parent: LEADER, created: T0 - 1000 },
    500: { parent: BACKEND, created: T0 + 3 },
  });
  assert.deepEqual(createJobBroker(machine.api).assign(request()), { ok: true });
  assert.deepEqual([...machine.jobs[0]!.members].sort(), [LEADER, 300, 301]);
  assert.equal(machine.open.size, 1);
});

test('a child id that changes owner between the snapshot and the open is never adopted', () => {
  const machine = windows(
    { [LEADER]: {}, 300: { parent: LEADER, created: T0 + 3 } },
    { reuseOnOpen: { 300: { parent: 999, created: T0 + 50, image: 'C:\\Program Files\\Other\\other.exe' } } },
  );
  assert.deepEqual(createJobBroker(machine.api).assign(request()), { ok: true });
  assert.deepEqual([...machine.jobs[0]!.members], [LEADER], 'the program that took the id stays out of the job');
  assert.equal(machine.open.size, 1);
});

test('stop ends the whole job, even with the leader gone, and waits until it is empty', async () => {
  const machine = windows({ [LEADER]: {}, 300: { parent: LEADER, created: T0 + 3 } }, { exitAfterPolls: 2 });
  const sleeps: number[] = [];
  const broker = createJobBroker(machine.api, async (ms) => void sleeps.push(ms));
  assert.deepEqual(broker.assign(request()), { ok: true });
  // The leader exited on its own; its helper still runs.
  machine.table.get(LEADER)!.alive = false;
  assert.equal(await broker.stop(1, 3000), true);
  assert.equal(machine.table.get(300)!.alive, false);
  assert.ok(sleeps.length >= 2, 'TerminateJobObject returns before the processes are gone');
  assert.equal(await broker.stop(2, 3000), false, 'no such job');
});

test('stop reports a job that does not empty in time; release only closes the handle', async () => {
  const machine = windows({ [LEADER]: {} }, { exitAfterPolls: Infinity });
  const broker = createJobBroker(machine.api, () => new Promise((done) => setTimeout(done, 5)));
  assert.deepEqual(broker.assign(request()), { ok: true });
  assert.equal(await broker.stop(1, 30), false);
  const other = windows({ [LEADER]: {} });
  const releasing = createJobBroker(other.api);
  releasing.assign(request());
  releasing.release(1);
  assert.equal(other.jobs[0]!.closed, true);
  assert.equal(other.jobs[0]!.terminatedAt, undefined, 'closing the handle stops nothing');
  assert.equal(other.table.get(LEADER)!.alive, true);
  assert.equal(releasing.size(), 0);
});
