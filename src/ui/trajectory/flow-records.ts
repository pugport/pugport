import type { ExecutionRecordRequestState } from '../execution-records';

type Loaded = NonNullable<ExecutionRecordRequestState['record']>;
export type FlowRecordState = {
  status: 'loading' | 'ready' | 'failed';
  /** Kept while a newer copy loads, and after one fails. */
  record?: Loaded;
  error?: string;
};
export type FlowRecordRequest = {
  id: string;
  /** Changes when the saved record does, so a finished run is read again. */
  version: string;
  load: () => Promise<Loaded>;
};

export type FlowRecordLoader = ReturnType<typeof flowRecordLoader>;

/** Reads execution records one turn at a time, a few at once, and only for turns somebody is looking at. */
export function flowRecordLoader(changed: (id: string, state: FlowRecordState) => void, limit = 3) {
  const waiting = new Map<string, FlowRecordRequest>();
  const running = new Set<string>();
  const tried = new Map<string, string>();
  const states = new Map<string, FlowRecordState>();
  let closed = false;
  const set = (id: string, state: FlowRecordState) => {
    states.set(id, state);
    changed(id, state);
  };
  const next = () => {
    for (const request of waiting.values()) {
      if (closed || running.size >= limit) return;
      if (running.has(request.id)) continue;
      waiting.delete(request.id);
      running.add(request.id);
      tried.set(request.id, request.version);
      const record = states.get(request.id)?.record;
      set(request.id, { status: 'loading', record });
      void request
        .load()
        .then(
          (loaded) => !closed && set(request.id, { status: 'ready', record: loaded }),
          (error: unknown) =>
            !closed &&
            set(request.id, {
              status: 'failed',
              record,
              error: error instanceof Error ? error.message : String(error),
            }),
        )
        .finally(() => {
          running.delete(request.id);
          next();
        });
    }
  };
  return {
    want(request: FlowRecordRequest) {
      if (tried.get(request.id) === request.version) return;
      waiting.set(request.id, request);
      next();
    },
    /** Scrolled past before its turn came. */
    skip(id: string) {
      waiting.delete(id);
    },
    retry(request: FlowRecordRequest) {
      tried.delete(request.id);
      this.want(request);
    },
    /** Undoes `close`: React may take a view down and put it back up. */
    open() {
      closed = false;
      next();
    },
    close() {
      closed = true;
      waiting.clear();
      tried.clear();
    },
  };
}
