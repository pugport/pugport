/**
 * The Windows job broker's logic (#127), in its own process (job-broker-entry.ts) because it calls Win32 through native
 * FFI, which stays out of the backend. A CLI the backend starts is put in a job of its own right after it is created;
 * later processes it starts join the same job, so stopping the task ends them through the job, even after the leader
 * exited while a helper still holds its output, and never by a process id Windows may have given to another program.
 *
 * Jobs allow explicit breakaway (a CLI asking for CREATE_BREAKAWAY_FROM_JOB still gets it), never silent breakaway,
 * and do not kill on close: when a task ends normally its job handle is only closed and anything it left keeps running,
 * as before.
 */

export type Handle = unknown;

/** The Win32 calls the broker needs; job-broker-entry.ts binds them with koffi, tests with fakes. */
export type JobApi = {
  /** OpenProcess with the rights a job assignment, termination and the checks below need; undefined when refused. */
  openProcess(pid: number): Handle | undefined;
  /** Process creation time, epoch milliseconds. */
  creationTime(process: Handle): number | undefined;
  /** The executable's full path. */
  imageName(process: Handle): string | undefined;
  /** A snapshot of every running process (Toolhelp). */
  processes(): { pid: number; parent: number }[];
  /** A new job with only JOB_OBJECT_LIMIT_BREAKAWAY_OK set. */
  createJob(): Handle | undefined;
  assign(job: Handle, process: Handle): boolean;
  inJob(process: Handle, job: Handle): boolean;
  terminate(job: Handle): boolean;
  /** JobObjectBasicAccountingInformation.ActiveProcesses. */
  active(job: Handle): number | undefined;
  close(handle: Handle): void;
};

export type AssignRequest = {
  id: number;
  pid: number;
  /** The backend's own process id: the CLI's parent. */
  parent: number;
  /** creationWindow() of the CLI (spawn-lock.ts). */
  created: readonly [number, number];
  /** The executable the backend asked for. */
  command: string;
};

/**
 * Creation times come from a clock that may lag the backend's Date.now() by one timer tick (about 16 ms). The window
 * is widened by this much; the parent and executable checks keep a process the backend created just before or after
 * from passing as this one.
 */
const CLOCK_SLACK_MS = 32;
/** Children created before the assignment are adopted generation by generation, up to this depth. */
const ADOPT_ROUNDS = 8;

const executable = (path: string) =>
  path
    .replace(/^.*[\\/]/, '')
    .replace(/\.exe$/i, '')
    .toLowerCase();

export function createJobBroker(api: JobApi, sleep = (ms: number) => new Promise((done) => setTimeout(done, ms))) {
  const jobs = new Map<number, Handle>();

  /** Puts the process in a new job, or explains why not; the backend then keeps its old way of stopping it. */
  function assign(request: AssignRequest): { ok: true } | { ok: false; reason: string } {
    if (jobs.has(request.id)) return { ok: false, reason: 'duplicate' };
    const leader = api.openProcess(request.pid);
    if (leader === undefined) return { ok: false, reason: 'open' };
    // Handles held while checking and adopting: an id cannot be given to another process while a handle to it is open.
    const members = new Map<number, { handle: Handle; created: number }>();
    let job: Handle | undefined;
    try {
      const created = api.creationTime(leader);
      const [after, before] = request.created;
      if (created === undefined || created < after - CLOCK_SLACK_MS || created > before + CLOCK_SLACK_MS)
        return { ok: false, reason: 'created' };
      const snapshot = api.processes();
      if (snapshot.find((entry) => entry.pid === request.pid)?.parent !== request.parent)
        return { ok: false, reason: 'parent' };
      const image = api.imageName(leader);
      if (!image || executable(image) !== executable(request.command)) return { ok: false, reason: 'image' };
      job = api.createJob();
      if (job === undefined) return { ok: false, reason: 'job' };
      if (!api.assign(job, leader)) return { ok: false, reason: 'assign' };
      members.set(request.pid, { handle: leader, created });
      // The CLI ran for a moment before the assignment: children it started meanwhile are not in the job yet.
      const refused = new Set<number>();
      for (let round = 0; round < ADOPT_ROUNDS; round++) {
        // Opened first, then checked: between a snapshot and an open, a child may exit and its id go to another
        // program. Once a handle is held the id cannot change owner, so a snapshot taken after opening tells whose
        // child the opened process really is.
        const candidates = new Map<number, Handle>();
        for (const entry of api.processes()) {
          if (!members.has(entry.parent) || members.has(entry.pid) || refused.has(entry.pid)) continue;
          const child = api.openProcess(entry.pid);
          if (child !== undefined) candidates.set(entry.pid, child);
          else refused.add(entry.pid);
        }
        if (!candidates.size) break;
        const parents = new Map(api.processes().map((entry) => [entry.pid, entry.parent]));
        for (const [pid, child] of candidates) {
          // Members' handles are held too, so a parent id here still names that member.
          const parent = members.get(parents.get(pid) ?? 0);
          const born = api.creationTime(child);
          // Started after its parent: really its child, not an older process that happens to name that id as parent.
          if (
            !parent ||
            born === undefined ||
            born < parent.created ||
            !(api.inJob(child, job) || api.assign(job, child))
          ) {
            api.close(child);
            refused.add(pid);
            continue;
          }
          members.set(pid, { handle: child, created: born });
        }
      }
      jobs.set(request.id, job);
      job = undefined;
      return { ok: true };
    } finally {
      if (job !== undefined) api.close(job);
      if (!members.has(request.pid)) api.close(leader);
      for (const member of members.values()) api.close(member.handle);
    }
  }

  /** Ends every process in the job and waits until none is left. True when the job is empty before the deadline. */
  async function stop(id: number, timeoutMs: number): Promise<boolean> {
    const job = jobs.get(id);
    if (job === undefined) return false;
    api.terminate(job);
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      // TerminateJobObject returns before the processes are gone.
      if (api.active(job) === 0) return true;
      if (Date.now() >= deadline) return false;
      await sleep(20);
    }
  }

  /** The task is over: only the handle is closed, so whatever it left keeps running as it did before jobs. */
  function release(id: number): void {
    const job = jobs.get(id);
    if (job === undefined) return;
    jobs.delete(id);
    api.close(job);
  }

  function releaseAll(): void {
    for (const id of [...jobs.keys()]) release(id);
  }

  return { assign, stop, release, releaseAll, size: () => jobs.size };
}
