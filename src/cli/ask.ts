/**
 * `pugport ask "<task>"`: hand one task to PugPort through its external task API, show who took it and how it
 * is going (on stderr), print the answer (on stdout) and exit; non-zero when it did not finish.
 */
import { BackendError, type PugPortClient } from './client.ts';
import { askFiles, attachmentLine, terminalFiles, uploadFiles, type Shrink } from './attachments.ts';
import { pugFace } from './pug-logo.ts';
import {
  askCallerContext,
  askRequest,
  localModelNotice,
  localModelTimeoutMs,
  withLocalServerStart,
} from './routing.ts';
import type { LocalModelPick } from '../server/platform/local-models.ts';
import type { Host } from '../server/platform/host.ts';
import { probeCaller } from '../mcp/caller-probe.ts';
import type { Theme } from './theme.ts';
import type { TaskQuota, TaskUsage } from '../server/external-tasks.ts';

type TaskStatus = {
  taskId: string;
  status: string;
  phase?: string;
  planReview?: 'pending' | 'approved';
  executor?: string;
  model?: string;
  note?: string;
  error?: string;
};
type TaskResult = {
  status: string;
  result?: string;
  error?: string;
  images?: Array<{ path: string; mimeType: string }>;
  usage?: TaskUsage;
  quota?: TaskQuota;
  budgetExhausted?: true;
};
export type Output = { write(text: string): unknown; isTTY?: boolean };

const settled = new Set(['completed', 'blocked', 'failed', 'cancelled', 'interrupted']);
const waiting: Record<string, string> = {
  queued: '排队中',
  'waiting-resource': '在等有额度的账号',
  'waiting-confirmation': '等你在 PugPort 桌面应用里确认用哪个账号',
  'waiting-approval': '等你在 PugPort 桌面应用里批准一个操作',
  planning: '正在规划',
};
const phases: Record<string, string> = {
  route: '正在挑选账号',
  plan: '正在规划',
  verify: '正在检查结果',
  summarize: '正在整理答复',
};
const endings: Record<string, string> = {
  failed: '没有完成',
  blocked: '暂停了，可以在 PugPort 里继续',
  cancelled: '已取消',
  interrupted: '中断了，可以在 PugPort 里继续',
};

const usd = (value: number) => `$${value.toFixed(2)}`;
/** A run's cost is often a fraction of a cent: two places from a dollar up, else enough digits to show it. */
const cost = (value: number) =>
  value >= 0.995 ? usd(value) : value >= 0.01 ? `$${value.toFixed(3)}` : value > 0 ? `$${value.toPrecision(1)}` : '$0';

/**
 * "1,240 tok · $0.004 · 余额 $199.87 / $200.00": what the task used and what its card has left, for the end line on
 * stderr. Empty when PugPort reported neither.
 */
export function accountingText(result: Pick<TaskResult, 'usage' | 'quota' | 'budgetExhausted'>) {
  const usage = result.usage ?? {};
  const parts: string[] = [];
  const counted = [usage.inputTokens, usage.outputTokens, usage.cacheReadTokens, usage.cacheWriteTokens].filter(
    (value): value is number => value !== undefined,
  );
  const tokens = usage.totalTokens ?? (counted.length ? counted.reduce((sum, value) => sum + value, 0) : undefined);
  if (tokens !== undefined) parts.push(`${tokens.toLocaleString('en-US')} tok`);
  if (usage.costUsd !== undefined) parts.push(cost(usage.costUsd));
  const quota = result.quota;
  if (quota?.kind === 'api-budget' && quota.remainingUsd !== undefined && quota.limitUsd !== undefined) {
    const balance = `${usd(quota.remainingUsd)} / ${usd(quota.limitUsd)}`;
    parts.push(
      quota.phase === 'expired'
        ? `额度已过期 ${balance}`
        : quota.phase === 'exhausted' || result.budgetExhausted
          ? `余额已达上限 ${balance}`
          : `余额 ${balance}`,
    );
  } else if (quota?.kind === 'subscription') {
    const known = quota.windows.flatMap((window) => (window.remaining === undefined ? [] : [window.remaining]));
    if (known.length) parts.push(`剩余 ${Math.min(...known)}%`);
  }
  return parts.join(' · ');
}

/** One short line about where the task is. */
export function progressText(status: TaskStatus) {
  if (status.status === 'waiting-confirmation' && status.planReview === 'pending')
    return '等你在 PugPort 桌面应用里批准计划';
  const who = status.executor ? `${status.executor}${status.model ? ` · ${status.model}` : ''}` : '';
  if (waiting[status.status]) return `${waiting[status.status]}${status.note ? `：${status.note}` : ''}`;
  if (status.phase && phases[status.phase] && !(status.phase === 'route' && who)) return phases[status.phase]!;
  return who ? `${who} 正在处理` : '正在处理';
}

export async function runAsk(
  command: {
    task: string;
    write: boolean;
    agent?: string;
    model?: string;
    local?: boolean;
    json?: boolean;
    resumeId?: string;
    files?: string[];
    lean?: boolean;
  },
  deps: {
    client: PugPortClient;
    cwd: string;
    theme: Theme;
    stdout: Output;
    stderr: Output;
    /** Aborted on Ctrl+C: the task is cancelled in PugPort too. */
    signal?: AbortSignal;
    waitSeconds?: number;
    probe?: typeof probeCaller;
    /** --file is macOS only; tests set it. */
    host?: Host;
    /** How a large picture gets its smaller copy; tests pass a fake. */
    shrink?: Shrink;
  },
): Promise<number> {
  const { client, theme, stderr, stdout } = deps;
  const live = !!stderr.isTTY;
  let shown = '';
  const show = (text: string) => {
    if (text === shown) return;
    shown = text;
    if (live) stderr.write(`\r\x1b[2K${theme.fg('accent', '…')} ${theme.fg('muted', text)}`);
    else stderr.write(`… ${text}\n`);
  };
  const clear = () => {
    if (live && shown) stderr.write('\r\x1b[2K');
  };
  // Only files the user named, each an existing file; checked before anything is created.
  let files;
  if (command.files?.length && !terminalFiles(deps.host)) {
    stderr.write('--file 目前只在 macOS 上可用。\n');
    return 2;
  }
  try {
    files = command.files?.length ? askFiles(command.files, deps.cwd) : [];
  } catch (error) {
    stderr.write(`${(error as Error).message}\n`);
    return 2;
  }
  const callerContext = command.write ? await askCallerContext(deps.cwd, deps.probe ?? probeCaller) : undefined;
  // Named files go up first, into this folder's conversation, as a drop into the desktop composer does; the task is
  // then that conversation's next message, so a local card reads them on this computer.
  const attached = files.length
    ? await (async () => {
        const conversationId =
          command.resumeId ??
          (
            await client.post<{ id: string }>('/api/conversations', {
              projectId: (await client.post<{ id: string }>('/api/projects', { path: deps.cwd })).id,
              title: command.task.replace(/\s+/g, ' ').trim().slice(0, 60),
            })
          ).id;
        show(`正在上传 ${files.length} 个文件`);
        let attachmentIds: string[];
        try {
          attachmentIds = await uploadFiles(client, conversationId, files, deps.signal, deps.shrink);
        } catch (error) {
          // A conversation made for this task alone is not left behind empty (it can be restored, like any deletion).
          if (!command.resumeId)
            await client.delete(`/api/conversations/${encodeURIComponent(conversationId)}`).catch(() => undefined);
          throw error;
        } finally {
          clear();
        }
        stderr.write(`${attachmentLine(files)}\n`);
        return { conversationId, attachmentIds };
      })()
    : undefined;
  const [url, body] = attached
    ? [
        `/api/external/conversations/${encodeURIComponent(attached.conversationId)}/messages`,
        {
          message: command.task,
          write: command.write,
          ...(callerContext ? { callerContext } : {}),
          ...(command.agent ? { executors: [command.agent] } : {}),
          ...(command.model ? { model: command.model } : {}),
          ...(command.local ? { local: true } : {}),
          ...(command.lean ? { lean: true } : {}),
          attachmentIds: attached.attachmentIds,
        },
      ]
    : command.resumeId
      ? [
          `/api/external/conversations/${encodeURIComponent(command.resumeId)}/messages`,
          {
            message: command.task,
            write: command.write,
            ...(callerContext ? { callerContext } : {}),
            ...(command.agent ? { executors: [command.agent] } : {}),
            ...(command.model ? { model: command.model } : {}),
            ...(command.lean ? { lean: true } : {}),
          },
        ]
      : [
          '/api/external/tasks',
          askRequest({
            task: command.task,
            projectPath: deps.cwd,
            write: command.write,
            agent: command.agent,
            model: command.model,
            local: command.local,
            lean: command.lean,
            callerContext,
          }),
        ];
  // No taskId: handed to a device or outside agent, or queued.
  const create = () =>
    client.post<{
      taskId?: string;
      conversationId?: string;
      title?: string;
      note?: string;
      queued?: boolean;
      handedTo?: string;
      local?: LocalModelPick;
    }>(url, body, { timeoutMs: command.local ? localModelTimeoutMs : 60_000 });
  let created: Awaited<ReturnType<typeof create>>;
  try {
    created = await (command.local ? withLocalServerStart(client, show, create) : create()).finally(clear);
  } catch (error) {
    // The pinned API card's PugPort balance is spent (or its credit ended): nothing was started.
    if (!(error instanceof BackendError) || error.data?.budgetExhausted !== true) throw error;
    const quota = error.data.quota as TaskQuota | undefined;
    if (command.json)
      stdout.write(
        `${JSON.stringify({ status: 'failed', error: error.message, budgetExhausted: true, ...(quota ? { quota } : {}) })}\n`,
      );
    stderr.write(`${theme.fg('error', '✗')} ${endings.failed}：${error.message}\n`);
    return 1;
  }
  const notice = created.local && localModelNotice(created.local);
  if (notice) stderr.write(`${notice}\n`);
  const conversationId = created.conversationId ?? command.resumeId;
  if (conversationId) stderr.write(`对话 ${conversationId}\n`);
  if (!created.taskId) {
    if (created.note) stderr.write(`${created.note}\n`);
    if (command.json)
      stdout.write(
        `${JSON.stringify({ conversationId, note: created.note, queued: created.queued, handedTo: created.handedTo })}\n`,
      );
    return 0;
  }
  stderr.write(`任务 ${created.taskId}\n`);

  stderr.write(`${theme.fg('accent', pugFace)} 已交给 PugPort${created.title ? `：${created.title}` : ''}\n`);
  const path = `/api/external/tasks/${encodeURIComponent(created.taskId)}`;
  let executor = '';
  try {
    for (;;) {
      if (deps.signal?.aborted) throw deps.signal.reason;
      const status = await client.get<TaskStatus>(path, { signal: deps.signal });
      if (status.executor) executor = `${status.executor}${status.model ? ` · ${status.model}` : ''}`;
      if (!settled.has(status.status)) show(progressText(status));
      const wait = deps.waitSeconds ?? 5;
      const result = await client.get<TaskResult>(`${path}/result?wait=${wait}`, {
        signal: deps.signal,
        timeoutMs: (wait + 30) * 1000,
      });
      if (!settled.has(result.status)) continue;
      clear();
      if (command.json) {
        const finalStatus = await client.get<TaskStatus>(path, { signal: deps.signal });
        stdout.write(
          `${JSON.stringify({ taskId: created.taskId, conversationId, status: result.status, executor: finalStatus.executor, model: finalStatus.model, result: result.result, error: result.error, images: (result.images ?? []).map(({ path, mimeType }) => ({ path, mimeType })), ...(result.usage ? { usage: result.usage } : {}), ...(result.quota ? { quota: result.quota } : {}), ...(result.budgetExhausted ? { budgetExhausted: true } : {}) })}\n`,
        );
      }
      const accounting = accountingText(result);
      if (result.status === 'completed') {
        stderr.write(
          `${theme.fg('success', '✓')} 完成${
            executor || accounting
              ? theme.fg(
                  'dim',
                  [executor, accounting]
                    .filter(Boolean)
                    .map((part) => ` · ${part}`)
                    .join(''),
                )
              : ''
          }\n`,
        );
        const answer = result.result ?? '';
        if (!command.json) {
          stdout.write(answer.endsWith('\n') ? answer : `${answer}\n`);
          for (const image of result.images ?? []) stdout.write(`${image.path}\n`);
        }
        return 0;
      }
      // A run stopped at the card's USD cap is kept resumable in PugPort, but for the caller it did not finish.
      const ending = result.budgetExhausted ? endings.failed : (endings[result.status] ?? result.status);
      stderr.write(
        `${theme.fg('error', '✗')} ${ending}${result.error ? `：${result.error}` : ''}${accounting ? theme.fg('dim', ` · ${accounting}`) : ''}\n`,
      );
      return !result.budgetExhausted && (result.status === 'blocked' || result.status === 'interrupted') ? 3 : 1;
    }
  } catch (error) {
    if (!deps.signal?.aborted) throw error;
    clear();
    // The user pressed Ctrl+C: stop the task too, so no account keeps working on it.
    await client
      .post(`/api/external/tasks/${encodeURIComponent(created.taskId)}/cancel`, {}, { timeoutMs: 5000 })
      .catch(() => undefined);
    stderr.write(`${theme.fg('muted', '已取消。')}\n`);
    return 130;
  }
}
