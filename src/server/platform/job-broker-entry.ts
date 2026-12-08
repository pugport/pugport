// The Windows job broker process (job-broker.ts; started by process-jobs.ts). Win32 is reached through koffi, which
// is already shipped for the MXC sandbox helper and, like there, is loaded only outside the backend.
import koffi from 'koffi';
import { createJobBroker, type AssignRequest, type JobApi } from './job-broker.ts';

/** PROCESS_TERMINATE | PROCESS_SET_QUOTA | PROCESS_QUERY_LIMITED_INFORMATION: what assignment and the checks need. */
const PROCESS_ACCESS = 0x0001 | 0x0100 | 0x1000;
const TH32CS_SNAPPROCESS = 0x2;
const JOB_OBJECT_LIMIT_BREAKAWAY_OK = 0x800;
const JobObjectBasicAccountingInformation = 1;
const JobObjectBasicLimitInformation = 2;
/** 100 ns ticks between 1601-01-01 and 1970-01-01. */
const EPOCH_TICKS = 116_444_736_000_000_000n;

/** 64-bit layouts (the installer is x64; arm64 has the same layout). */
const PROCESSENTRY32W_SIZE = 568;
const BASIC_LIMIT_SIZE = 64;
const ACCOUNTING_SIZE = 48;

function win32(): JobApi {
  const kernel32 = koffi.load('kernel32.dll');
  const HANDLE = koffi.pointer('HANDLE', koffi.opaque());
  const fn = (prototype: string) => kernel32.func(prototype);
  void HANDLE;
  const OpenProcess = fn('HANDLE __stdcall OpenProcess(uint32_t access, int inherit, uint32_t pid)');
  const CloseHandle = fn('int __stdcall CloseHandle(HANDLE handle)');
  const GetProcessTimes = fn(
    'int __stdcall GetProcessTimes(HANDLE process, void *creation, void *exit, void *kernel, void *user)',
  );
  const QueryFullProcessImageNameW = fn(
    'int __stdcall QueryFullProcessImageNameW(HANDLE process, uint32_t flags, void *name, _Inout_ uint32_t *size)',
  );
  const CreateToolhelp32Snapshot = fn('HANDLE __stdcall CreateToolhelp32Snapshot(uint32_t flags, uint32_t pid)');
  const Process32FirstW = fn('int __stdcall Process32FirstW(HANDLE snapshot, void *entry)');
  const Process32NextW = fn('int __stdcall Process32NextW(HANDLE snapshot, void *entry)');
  const CreateJobObjectW = fn('HANDLE __stdcall CreateJobObjectW(void *attributes, void *name)');
  const SetInformationJobObject = fn(
    'int __stdcall SetInformationJobObject(HANDLE job, int kind, void *info, uint32_t size)',
  );
  const AssignProcessToJobObject = fn('int __stdcall AssignProcessToJobObject(HANDLE job, HANDLE process)');
  const IsProcessInJob = fn('int __stdcall IsProcessInJob(HANDLE process, HANDLE job, _Out_ int *result)');
  const TerminateJobObject = fn('int __stdcall TerminateJobObject(HANDLE job, uint32_t code)');
  const QueryInformationJobObject = fn(
    'int __stdcall QueryInformationJobObject(HANDLE job, int kind, void *info, uint32_t size, void *returned)',
  );
  // CreateToolhelp32Snapshot reports failure as INVALID_HANDLE_VALUE, not NULL.
  const valid = (handle: unknown) => handle !== null && koffi.address(handle) !== 0xffff_ffff_ffff_ffffn;

  return {
    openProcess: (pid) => OpenProcess(PROCESS_ACCESS, 0, pid) ?? undefined,
    creationTime(process) {
      const times = [8, 8, 8, 8].map((size) => Buffer.alloc(size));
      if (!GetProcessTimes(process, ...times)) return undefined;
      return Number((times[0]!.readBigUInt64LE(0) - EPOCH_TICKS) / 10_000n);
    },
    imageName(process) {
      const name = Buffer.alloc(32_768 * 2);
      const size = [32_768];
      if (!QueryFullProcessImageNameW(process, 0, name, size)) return undefined;
      return name.toString('utf16le', 0, size[0]! * 2);
    },
    processes() {
      const snapshot = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
      if (!valid(snapshot)) return [];
      try {
        const entry = Buffer.alloc(PROCESSENTRY32W_SIZE);
        entry.writeUInt32LE(PROCESSENTRY32W_SIZE, 0);
        const found: { pid: number; parent: number }[] = [];
        for (let more = Process32FirstW(snapshot, entry); more; more = Process32NextW(snapshot, entry))
          found.push({ pid: entry.readUInt32LE(8), parent: entry.readUInt32LE(32) });
        return found;
      } finally {
        CloseHandle(snapshot);
      }
    },
    createJob() {
      const job = CreateJobObjectW(null, null);
      if (!job) return undefined;
      const limits = Buffer.alloc(BASIC_LIMIT_SIZE);
      limits.writeUInt32LE(JOB_OBJECT_LIMIT_BREAKAWAY_OK, 16);
      if (SetInformationJobObject(job, JobObjectBasicLimitInformation, limits, BASIC_LIMIT_SIZE)) return job;
      CloseHandle(job);
      return undefined;
    },
    assign: (job, process) => !!AssignProcessToJobObject(job, process),
    inJob(process, job) {
      const result = [0];
      return !!IsProcessInJob(process, job, result) && !!result[0];
    },
    terminate: (job) => !!TerminateJobObject(job, 1),
    active(job) {
      const info = Buffer.alloc(ACCOUNTING_SIZE);
      if (!QueryInformationJobObject(job, JobObjectBasicAccountingInformation, info, ACCOUNTING_SIZE, null))
        return undefined;
      return info.readUInt32LE(40);
    },
    close: (handle) => void CloseHandle(handle),
  };
}

type Request =
  | ({ op: 'assign'; seq: number } & AssignRequest)
  | { op: 'stop'; seq: number; id: number; timeoutMs: number }
  | { op: 'release'; id: number };

function main() {
  const send = (message: unknown) => process.send?.(message);
  let broker: ReturnType<typeof createJobBroker>;
  try {
    broker = createJobBroker(win32());
  } catch (error) {
    send({ ready: false, reason: error instanceof Error ? error.message : String(error) });
    process.disconnect?.();
    return;
  }
  process.on('message', async (request: Request) => {
    try {
      if (request.op === 'assign') send({ seq: request.seq, ...broker.assign(request) });
      else if (request.op === 'stop') send({ seq: request.seq, ok: await broker.stop(request.id, request.timeoutMs) });
      else if (request.op === 'release') broker.release(request.id);
    } catch (error) {
      // One failed call leaves that process to the backend's old way of stopping it; the others keep their jobs.
      if (request.op !== 'release')
        send({ seq: request.seq, ok: false, reason: error instanceof Error ? error.message : String(error) });
    }
  });
  // The backend is gone: close the handles (nothing is killed by that) and leave.
  process.once('disconnect', () => {
    broker.releaseAll();
    process.exit(0);
  });
  send({ ready: true });
}

main();
