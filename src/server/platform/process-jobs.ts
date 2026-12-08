import type { ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { currentHost, type Host } from './host.ts';
import type { AssignRequest } from './job-broker.ts';
import { creationWindow } from './spawn-lock.ts';
import { fork } from './test-process.ts';

/*
 * Windows: each CLI the backend starts goes into a job of its own, kept by the job broker process (job-broker.ts), so
 * stopping a task ends every process it started without a taskkill by process id (#127). Elsewhere, and whenever the
 * broker is missing, refused or gone, nothing changes: the caller keeps its existing way of stopping the process.
 */

type Reply = { seq: number; ok: boolean; reason?: string };
type Broker = { child: ChildProcess; pending: Map<number, (reply: Reply) => void>; lost: boolean };
type Job = { id: number; assigned: Promise<boolean> };

/** The broker loads in well under a second; a slower start only leaves the first launches without a job. */
const START_MS = 5000;
/** One answer never takes long; a broker that stops answering must not hold a launch or a stop. */
const ANSWER_MS = 10_000;

let broker: Promise<Broker | undefined> | undefined;
let nextId = 1;
let nextSeq = 1;
const jobs = new WeakMap<object, Job>();

/** The broker's entry: the source next to this module, or the bundle scripts/build.mjs writes beside the server's. */
export function brokerEntry(moduleUrl = import.meta.url, exists: (file: string) => boolean = existsSync) {
  const file = fileURLToPath(
    new URL(moduleUrl.endsWith('.ts') ? './job-broker-entry.ts' : './job-broker.js', moduleUrl),
  );
  return exists(file) ? file : undefined;
}

function launch(): ChildProcess {
  const source = import.meta.url.endsWith('.ts');
  const entry = brokerEntry();
  if (!entry) throw new Error('job-broker.js not found next to the server bundle');
  return fork(entry, [], {
    execPath: process.execPath,
    execArgv: source ? ['--import', 'tsx'] : [],
    // Only what it needs: Win32 and Node, never the backend's environment with its keys and tokens.
    env: {
      ...Object.fromEntries(
        ['SystemRoot', 'TEMP', 'TMP'].flatMap((name) => (process.env[name] ? [[name, process.env[name]]] : [])),
      ),
      ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}),
    },
    stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    windowsHide: true,
    serialization: 'json',
  });
}

/** Keeps this process alive only while an answer is awaited, so an idle broker never holds a CLI or a test open. */
function hold(child: ChildProcess, held: boolean) {
  const channel = (child as ChildProcess & { channel?: { ref(): void; unref(): void } }).channel;
  if (held) {
    child.ref();
    channel?.ref();
  } else {
    child.unref();
    channel?.unref();
  }
}

/** One line, once: without the broker every CLI is stopped the previous way, which should not go unnoticed. */
const unavailable = (reason: string) =>
  console.warn(`Windows job broker unavailable (${reason.slice(0, 300)}); CLI helpers are stopped the previous way.`);

/** One line per kind of refusal or failure, so a broker that never takes a CLI does not stay unnoticed either. */
const reported = new Set<string>();
const notTaken = (what: string, reason = 'unknown') => {
  const key = `${what}:${reason}`;
  if (reported.has(key)) return;
  reported.add(key);
  console.warn(`Windows job broker ${what} (${reason.slice(0, 300)}); that CLI is stopped the previous way.`);
};

async function start(): Promise<Broker | undefined> {
  let child: ChildProcess;
  try {
    child = launch();
  } catch (error) {
    unavailable(error instanceof Error ? error.message : String(error));
    return undefined;
  }
  const failure = await new Promise<string | undefined>((resolve) => {
    const timer = setTimeout(() => resolve(`not ready within ${START_MS} ms`), START_MS);
    const done = (reason: string | undefined) => {
      clearTimeout(timer);
      resolve(reason);
    };
    child.once('message', (message) => {
      const { ready, reason } = (message ?? {}) as { ready?: unknown; reason?: unknown };
      done(ready === true ? undefined : String(reason ?? 'not ready'));
    });
    child.once('exit', (code, signal) => done(`exited (${signal ?? code})`));
    child.once('error', (error) => done(error.message));
  });
  if (failure) {
    unavailable(failure);
    try {
      child.kill();
    } catch {}
    return undefined;
  }
  const state: Broker = { child, pending: new Map(), lost: false };
  child.on('message', (reply: Reply) => {
    state.pending.get(reply.seq)?.(reply);
  });
  const lose = () => {
    state.lost = true;
    for (const answer of [...state.pending.values()]) answer({ seq: 0, ok: false, reason: 'broker' });
  };
  child.once('exit', lose);
  child.once('disconnect', lose);
  child.on('error', () => {});
  hold(child, false);
  return state;
}

function ask(state: Broker, message: { op: 'assign' | 'stop' } & Record<string, unknown>): Promise<Reply> {
  if (state.lost) return Promise.resolve({ seq: 0, ok: false, reason: 'broker' });
  const seq = nextSeq++;
  return new Promise((resolve) => {
    const answer = (reply: Reply) => {
      clearTimeout(timer);
      state.pending.delete(seq);
      if (!state.pending.size && !state.lost) hold(state.child, false);
      resolve(reply);
    };
    const timer = setTimeout(() => answer({ seq, ok: false, reason: 'timeout' }), ANSWER_MS);
    state.pending.set(seq, answer);
    hold(state.child, true);
    try {
      state.child.send({ ...message, seq });
    } catch {
      answer({ seq, ok: false, reason: 'broker' });
    }
  });
}

/**
 * The backend turns jobs on at start (main.ts), on Windows: the broker starts once. Other processes that launch CLIs
 * (the native discovery helper, the terminal command) do not: what they start is already inside the job the backend
 * made for them.
 */
export function useProcessJobs(host: Pick<Host, 'platform'> = currentHost()): void {
  if (host.platform === 'win32') broker ??= start();
}

/** Whether the broker can take jobs: awaited before a launch, so the first CLI does not run before its job can be made. */
export function processJobsReady(): Promise<boolean> {
  return broker ? broker.then((state) => !!state && !state.lost) : Promise.resolve(false);
}

/**
 * Puts a CLI that was just created in a job of its own, when the broker runs. The broker checks that the process with
 * this id is the one the backend created (its creation time within the window spawn-lock.ts measured, its parent and
 * its executable) before taking it, so an id that already went to another program is never put in a job.
 */
export function trackProcessJob(child: ChildProcess, command: string): void {
  const pending = broker;
  if (!pending) return;
  const id = nextId++;
  const assigned = new Promise<boolean>((resolve) => {
    const assign = async () => {
      const state = await pending;
      const created = creationWindow(child);
      // An exited process's id may already belong to another program.
      if (!state || !created || child.pid === undefined || child.exitCode !== null || child.signalCode !== null)
        return resolve(false);
      const request: Omit<AssignRequest, 'id'> = { pid: child.pid, parent: process.pid, created, command };
      const reply = await ask(state, { op: 'assign', id, ...request });
      if (!reply.ok) notTaken('did not take a CLI', reply.reason);
      resolve(reply.ok);
    };
    if (child.pid !== undefined) void assign();
    else {
      child.once('spawn', () => void assign());
      child.once('error', () => resolve(false));
    }
  });
  jobs.set(child, { id, assigned });
}

/**
 * Ends every process in the child's job (the CLI and what it started, even after the CLI itself exited) and waits
 * until they are gone. False when the child has no job or the job did not empty in time: the caller then stops it the
 * way it did before.
 */
export async function stopProcessJob(child: ChildProcess, timeoutMs = 3000): Promise<boolean> {
  const job = jobs.get(child);
  if (!job || !(await job.assigned)) return false;
  const state = await broker;
  if (!state) return false;
  const reply = await ask(state, { op: 'stop', id: job.id, timeoutMs });
  if (!reply.ok) notTaken('did not end a job in time', reply.reason);
  return reply.ok;
}

/** The task is over (its process closed): the job's handle is closed and nothing is stopped by that. */
export function releaseProcessJob(child: ChildProcess): void {
  const job = jobs.get(child);
  if (!job) return;
  jobs.delete(child);
  void job.assigned.then(async (assigned) => {
    const state = assigned ? await broker : undefined;
    if (!state || state.lost) return;
    try {
      state.child.send({ op: 'release', id: job.id });
    } catch {}
  });
}

/** Application shutdown, after the owned processes were stopped: the broker closes its handles and exits. */
export async function closeProcessJobs(): Promise<void> {
  const state = await broker;
  if (!state || state.lost) return;
  // Held until it leaves: an idle broker is unreferenced, and nothing else may keep a shutting-down process alive.
  hold(state.child, true);
  const exited = new Promise<void>((resolve) => state.child.once('exit', () => resolve()));
  try {
    state.child.disconnect();
  } catch {}
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([exited, new Promise((resolve) => (timer = setTimeout(resolve, 2000)))]);
  clearTimeout(timer);
  if (!state.lost)
    try {
      state.child.kill();
    } catch {}
}
