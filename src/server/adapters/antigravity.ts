import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import type {
  Adapter,
  ExecuteContext,
  ExecuteResult,
  ModelInfo,
  QuotaWindow,
  RuntimeSnapshot,
  RuntimeTarget,
} from '../../shared/types.ts';
import { antigravityLaunchProblem } from './antigravity-policy.ts';
import { safeToolEventText } from '../../shared/tool-event-data.ts';
import { captureTarget, redactError, runtimeError, spawnTarget, terminateProcess } from './process.ts';
import { auditNativeProcess } from './execution-audit.ts';
import { providerTermsAllow } from '../../shared/provider-terms.ts';

export { antigravityLaunchProblem };

/*
 * Google's Antigravity CLI (`agy`), run as its FAQ allows (https://antigravity.google/docs/faq/): the unmodified CLI
 * in headless mode (`agy -p`), called as a sub-agent that does a whole task. The FAQ forbids, and this file refuses:
 * - reading, copying or passing agy's OAuth tokens or credentials: PugPort never opens ~/.gemini or the keyring and
 *   gives agy no key; the owner signs in inside agy itself;
 * - modifying or bypassing its runtime: only the `agy` binary, with no saved extra arguments and only the flags below;
 * - using it as a bare model behind another agent loop: no single completion (routing judge, summary, fact check,
 *   Mod `model.run`), see `wholeTasksOnly` in provider-registry.ts;
 * - sharing, pooling or reselling the entitlement: no second PugPort-made account, no remote agent or remote control,
 *   no other person's or device's work, see `personalOnly` in provider-registry.ts.
 */

type Row = Record<string, unknown>;
const object = (value: unknown): Row =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Row) : {};
const text = (value: unknown): string => (typeof value === 'string' ? value : '');
const now = () => new Date().toISOString();

const modelId = /^[a-z0-9][a-z0-9._:/-]{1,119}$/i;
/** agy 1.6 lists one model per effort, such as `gemini-4-neon-high`, and refuses any other effort beside that name. */
const effortInName = (id = '') => /-(none|minimal|low|medium|high|xhigh|max)$/i.exec(id)?.[1]?.toLowerCase();
/** `agy models` lists one model per line; the slug is the first word (bullets and markers ignored). */
export function antigravityModels(stdout: string): ModelInfo[] {
  const result: ModelInfo[] = [];
  let defaultModel: string | undefined;
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.replace(/^[\s*•·>-]+/, '').trim();
    const id = line.split(/\s+/)[0] ?? '';
    if (!modelId.test(id) || /:$/.test(id) || !/[\d-]/.test(id) || result.some((row) => row.id === id)) continue;
    const effort = effortInName(id);
    result.push({
      id,
      label: id,
      efforts: effort ? [effort] : ['low', 'medium', 'high', 'xhigh', 'max'],
      // A whole word: "gemini" ends in "mini".
      lightweight: /(?:^|[^a-z])(?:flash|lite|mini|nano)/i.test(id),
    });
    if (/\b(?:default|current)\b|\(\*\)|✓/i.test(line)) defaultModel ??= id;
  }
  if (defaultModel) result.forEach((row) => (row.defaultEffort = row.id === defaultModel ? 'medium' : undefined));
  return result;
}

/** Before agy is reached (not installed, signed out, no models): nothing about its quota is known yet. */
export const antigravityQuotaNotRead = 'Antigravity 尚未报告额度；额度用完时按 agy 的报错转给下一个执行器。';
/** agy answered `models` but is older than 1.5.28, or printed no version PugPort can compare. */
export const antigravityQuotaOldAgy =
  '本机 agy 低于 1.5.28 或版本无法识别：agy 1.5.28 起 agy usage 才能可靠报告额度，请更新 agy；额度用完时按 agy 的报错转给下一个执行器。';
/** A current agy whose `agy usage` gave no complete report this time (slow, offline, an error, a group left out). */
export const antigravityQuotaRetry =
  'agy usage 这次没有返回完整额度，下次刷新时重试；额度用完时按 agy 的报错转给下一个执行器。';

/**
 * Whether this agy's `agy usage --json` can be trusted. The command exists since 1.5.22, but until 1.5.28 a bucket
 * with missing data reported 0 remaining, which would read as an exhausted limit (agy's changelog, 1.5.28). An
 * unknown version is not trusted either.
 */
export function antigravityUsageReliable(version: string | undefined): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version ?? '');
  if (!match) return false;
  const [major, minor, patch] = match.slice(1).map(Number) as [number, number, number];
  return major > 1 || (major === 1 && (minor > 5 || (minor === 5 && patch >= 28)));
}

const groupNames = { gemini: 'Gemini', 'claude-gpt': 'Claude/GPT' } as const;
const windowMinutes = (window: string): number | null => {
  if (/^week(?:ly)?$/i.test(window)) return 10080;
  if (/^da(?:y|ily)$/i.test(window)) return 1440;
  const hours = /^(\d{1,3})\s*h(?:ours?)?$/i.exec(window)?.[1];
  if (hours && Number(hours) > 0) return Number(hours) * 60;
  const days = /^(\d{1,2})\s*d(?:ays?)?$/i.exec(window)?.[1];
  return days && Number(days) > 0 ? Number(days) * 1440 : null;
};
const periodLabel = (minutes: number | null, name: string): string =>
  minutes === 10080
    ? '每周额度'
    : minutes === 1440
      ? '每日额度'
      : minutes && minutes % 60 === 0
        ? `${minutes / 60} 小时额度`
        : name.replace(/[\x00-\x1f\x7f]/g, '').slice(0, 60) || '额度';

/**
 * agy's own quota report (`agy usage --json`, agy 1.5.28+): each model group (Gemini; Claude and GPT) has a weekly and
 * a 5-hour limit, as a remaining fraction with its reset time. Undefined when the output is not that report (an older
 * agy, an error, a sign-in prompt), so the caller keeps the quota unreported. Groups agy may add later are skipped
 * rather than guessed: a window without a group would hold back every model.
 *
 * Routing refuses a model whose group has a window of unknown share, or no window at all. So a bucket without a numeric
 * `remaining_fraction` (agy omits it for missing or count-based data) is left out, and a report that lacks either
 * group is no report: both groups stay unreported, exactly as before agy usage was read, rather than one being blocked.
 */
export function antigravityQuota(stdout: string, observedAt = now()): RuntimeSnapshot['quota'] | undefined {
  let payload: Row | undefined;
  for (const line of [stdout, ...stdout.split(/\r?\n/).reverse()]) {
    try {
      const parsed = object(JSON.parse(line));
      if (object(parsed.command).name === 'usage') {
        payload = parsed;
        break;
      }
    } catch {
      // Not JSON: an older agy's usage text or error, or one line of a longer output.
    }
  }
  if (!payload || (text(payload.status) && text(payload.status).toUpperCase() !== 'SUCCESS')) return undefined;
  const groups = object(object(payload.command).data).groups;
  if (!Array.isArray(groups)) return undefined;
  const windows: QuotaWindow[] = [];
  for (const group of groups.slice(0, 20).map(object)) {
    const name = text(group.name);
    const family: 'gemini' | 'claude-gpt' | undefined = /gemini/i.test(name)
      ? 'gemini'
      : /claude|gpt/i.test(name)
        ? 'claude-gpt'
        : undefined;
    if (!family || !Array.isArray(group.buckets)) continue;
    for (const bucket of group.buckets.slice(0, 20).map(object)) {
      const durationMinutes = windowMinutes(text(bucket.window).trim());
      const fraction = bucket.remaining_fraction;
      if (typeof fraction !== 'number' || !Number.isFinite(fraction)) continue;
      const remaining = Math.min(1, Math.max(0, fraction));
      const reset = text(bucket.reset_time);
      const resetsAt = reset && Number.isFinite(Date.parse(reset)) ? reset : null;
      const rawId = text(bucket.id);
      const id = `antigravity:${/^[\w.-]{1,64}$/.test(rawId) ? rawId : `${family}-${durationMinutes ?? windows.length}`}`;
      if (windows.some((window) => window.id === id)) continue;
      windows.push({
        id,
        label: `${groupNames[family]} · ${periodLabel(durationMinutes, text(bucket.name))}`,
        usedPercent: Math.round((1 - remaining) * 1000) / 10,
        resetsAt,
        durationMinutes,
        modelFamily: family,
        // agy leaves out reset_time on an unused window (100% left); there is nothing to wait for.
        ...(resetsAt ? {} : { resetNotReported: true }),
      });
    }
  }
  const reported = new Set(windows.map((window) => window.modelFamily));
  if (!reported.has('gemini') || !reported.has('claude-gpt')) return undefined;
  return {
    status: 'known',
    source: 'Antigravity CLI · agy usage',
    observedAt,
    windows,
    note: 'agy usage 报告的额度：Gemini 模型与 Claude/GPT 模型各有每周和 5 小时额度，按任务所用模型的那一组判断。',
  };
}

const authRequired =
  /authentication required|not (?:signed|logged) in|sign in (?:first|to continue)|please (?:sign|log) ?in|login required|unauthenticated|\b401\b/i;
/** Plan quota, weekly limit, spend cap, empty AI credits or prepaid balance, as agy words them (its changelog). */
const quotaExhausted =
  /exhausted your quota|quota (?:has been |was )?(?:exceeded|exhausted|reached|used up)|resource.?exhausted|usage limit|rate.?limit|weekly (?:quota|limit)|credits? balance is too low|out of (?:ai )?credits|prepaid balance is insufficient|prepaid wallet is empty|spend.?cap|billing cap|\b429\b/i;
const capacity = /model_capacity_exhausted|capacity|overloaded|\b503\b|unavailable right now/i;
const unknownModel = /unknown model|model .*not (?:found|available|supported)|invalid model/i;
/** agy 1.5.x: `conversation "<id>" not found` for a resumed conversation it no longer has. */
const lostConversation = /conversation\b.*\bnot found|unknown conversation|conversation .*expired/i;

/** Turn agy's error text into PugPort's runtime codes; a quota stop hands the task to the next executor. */
export function antigravityFailure(detail: string, ctx?: Pick<ExecuteContext, 'dataDir' | 'target' | 'input'>): Error {
  const failure = (code: string) =>
    runtimeError(detail, {
      provider: 'Antigravity',
      code,
      paths: [ctx?.dataDir, ctx?.target.agentDir],
      prompt: ctx?.input.prompt,
    });
  if (quotaExhausted.test(detail)) return failure('quota-or-rate-limit');
  if (authRequired.test(detail)) return failure('authentication-required');
  if (lostConversation.test(detail)) return failure('native-session-unavailable');
  if (unknownModel.test(detail)) return failure('runtime-model-unavailable');
  if (capacity.test(detail)) return failure('runtime-request-failed');
  return failure(redactError(new Error(detail || 'Antigravity run failed.')));
}

/**
 * Windows caps a command line near 32,767 characters after quoting (a `.cmd` launcher near 8,191), so a longer task
 * travels in a file agy may read. So does a task starting with `-`, which no flag parser can mistake for an option,
 * and a read-only one that names a slash command: agy would run it (see antigravityExecutionArgs).
 */
export function antigravityPromptInFile(prompt: string, command: string, readOnly = false): boolean {
  if (readOnly && /(?<![\w/.:~-])\/[a-z][\w:-]*(?![\w/.])/i.test(prompt)) return true;
  const quoted = prompt.length + (prompt.match(/["\\]/g)?.length ?? 0);
  return /^\s*-/.test(prompt) || quoted > (/\.(?:cmd|bat)$/i.test(command) ? 6_000 : 24_000);
}

export function antigravityExecutionArgs(ctx: ExecuteContext, prompt: string, extraDir?: string): string[] {
  const readOnly = ctx.input.permissionMode === 'read-only';
  // Since agy 1.6 plan mode is a slash command itself and has no effect with this flag.
  const args = ['--output-format', 'stream-json', ...(readOnly ? [] : ['--disable-slash-commands'])];
  if (ctx.route.model) args.push('--model', ctx.route.model);
  if (
    ctx.route.effort &&
    ['low', 'medium', 'high', 'xhigh', 'max'].includes(ctx.route.effort) &&
    !effortInName(ctx.route.model)
  )
    args.push('--effort', ctx.route.effort);
  if (ctx.nativeSessionId) args.push('--conversation', ctx.nativeSessionId);
  // Headless agy denies (and reports) any tool its mode does not allow; it never waits for a person. PugPort never
  // skips agy's permission checks: the only task that would (a paired device's) never reaches Antigravity.
  if (readOnly) args.push('--mode', 'plan');
  else if (ctx.approvalMode === 'auto' && ctx.input.prohibitCommands !== true) args.push('--mode', 'auto');
  else args.push('--mode', 'accept-edits');
  if (extraDir) args.push('--add-dir', extraDir);
  args.push('-p', prompt);
  return args;
}

/**
 * PugPort's environment without Google keys or credential paths, so agy runs on the owner's own agy login and never
 * on a key PugPort happens to hold.
 */
export function antigravityEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = { ...source };
  for (const key of Object.keys(env))
    if (/^(?:GEMINI|GOOGLE|VERTEX)_|^CLOUDSDK_|^ANTIGRAVITY_.*(?:KEY|TOKEN|SECRET)/i.test(key)) delete env[key];
  return env;
}

/** agy's tool states, in the words PugPort's hand-off checks know. */
function toolStatus(raw: string): string {
  if (/declin|denied|reject|blocked|permission/i.test(raw)) return 'declined';
  if (/cancel|interrupt|abort/i.test(raw)) return 'cancelled';
  if (/fail|error/i.test(raw)) return 'failed';
  if (/done|complete|success|finish/i.test(raw)) return 'completed';
  return 'inProgress';
}

type Dependencies = {
  spawn: typeof spawnTarget;
  capture: typeof captureTarget;
  terminate: typeof terminateProcess;
};
const defaults: Dependencies = { spawn: spawnTarget, capture: captureTarget, terminate: terminateProcess };

/** Text a stream-json step carries, whichever field this agy version uses. */
function stepText(step: Row): string {
  for (const key of ['text', 'content', 'response', 'message', 'delta'])
    if (typeof step[key] === 'string') return step[key] as string;
  const content = step.content ?? object(step.message).content;
  if (Array.isArray(content))
    return content
      .map((part) => text(object(part).text))
      .filter(Boolean)
      .join('');
  return '';
}
const toolName = (step: Row): string =>
  text(step.tool_name) || text(step.toolName) || text(object(step.tool).name) || text(step.tool) || text(step.name);

export function createAntigravityAdapter(overrides: Partial<Dependencies> = {}): Adapter {
  const deps = { ...defaults, ...overrides };
  /** `agy models` with its stderr, where agy says it needs a sign-in. Only the text is kept, never shown raw. */
  async function listModels(target: RuntimeTarget, env: NodeJS.ProcessEnv) {
    const child = await deps.spawn(target, ['models'], { env });
    try {
      return await new Promise<{ stdout: string; stderr: string; exitCode: number | null }>((resolve, reject) => {
        let stdout = '';
        let stderr = '';
        const timer = setTimeout(() => reject(new Error('runtime-timeout')), 20_000);
        child.stdout.setEncoding('utf8');
        child.stderr.setEncoding('utf8');
        child.stdout.on('data', (chunk: string) => {
          if (stdout.length < 256_000) stdout += chunk;
        });
        child.stderr.on('data', (chunk: string) => {
          if (stderr.length < 16_000) stderr += chunk;
        });
        child.once('error', (error) => {
          clearTimeout(timer);
          reject(error);
        });
        child.once('close', (code) => {
          clearTimeout(timer);
          resolve({ stdout, stderr, exitCode: code });
        });
        child.stdin.end();
      });
    } finally {
      await deps.terminate(child);
    }
  }
  return {
    async discover(target: RuntimeTarget): Promise<RuntimeSnapshot> {
      const snapshot: RuntimeSnapshot = {
        id: target.id,
        provider: 'antigravity',
        label: target.label,
        environment: target.environment,
        installed: false,
        status: 'missing',
        models: [],
        quota: {
          status: 'unknown',
          source: 'Antigravity CLI',
          observedAt: null,
          windows: [],
          note: antigravityQuotaNotRead,
        },
        accounting: {
          mode: 'subscription',
          source: 'Antigravity 登录',
          note: '只用你自己在本机 agy 里登录的账号；PugPort 不读取、不复制它的登录凭据。',
        },
        capabilities: { execute: true, resume: true, cancel: true, approvals: false, toolless: false },
        refreshedAt: now(),
      };
      const problem = antigravityLaunchProblem(target, ['--version']);
      if (problem) {
        snapshot.status = 'error';
        snapshot.note = problem;
        return snapshot;
      }
      try {
        const env = antigravityEnvironment();
        const version = await deps.capture(target, ['--version'], { timeoutMs: 10_000, env });
        snapshot.installed = true;
        snapshot.version = /\b\d+\.\d+\.\d+(?:[-+][a-zA-Z0-9.-]+)?\b/.exec(version.stdout)?.[0];
        // Listing models signs in with agy's own saved login, inside agy; it starts no model turn.
        const listing = await listModels(target, env);
        snapshot.models = antigravityModels(listing.stdout);
        snapshot.defaultModel = snapshot.models.find((row) => row.defaultEffort)?.id;
        for (const row of snapshot.models) delete row.defaultEffort;
        // agy 1.5.21 signed out: exit 1, empty stdout, stderr "Please sign in to view available models. …".
        if (authRequired.test(`${listing.stdout}\n${listing.stderr}`)) {
          snapshot.status = 'auth-required';
          snapshot.note = 'authentication-required';
          snapshot.quota.note = '本机 agy 还没登录或登录已过期：请在终端运行 agy 自己登录，再刷新连接。';
        } else if (listing.exitCode === 0 && snapshot.models.length) {
          snapshot.status = 'ready';
          snapshot.note = '以无头模式（agy -p）执行整件任务；不能自动放行的操作由 agy 拒绝，不弹确认窗口。';
          // agy's own quota report, read inside agy; it starts no model turn. It is asked only of an agy whose report
          // is reliable (1.5.28+); an older agy, a slow, failed or incomplete answer all leave the quota unreported
          // and never fail discovery.
          if (!antigravityUsageReliable(snapshot.version)) snapshot.quota.note = antigravityQuotaOldAgy;
          else {
            const usage = await deps
              .capture(target, ['usage', '--json'], { timeoutMs: 15_000, env })
              .catch(() => undefined);
            snapshot.quota = (usage && antigravityQuota(usage.stdout)) || {
              ...snapshot.quota,
              note: antigravityQuotaRetry,
            };
          }
        } else {
          snapshot.status = 'unknown';
          snapshot.note = 'agy models 没有列出模型。';
        }
      } catch (error) {
        snapshot.note = redactError(error);
        snapshot.status =
          snapshot.note === 'runtime-not-found'
            ? 'missing'
            : snapshot.note === 'authentication-required'
              ? 'auth-required'
              : 'error';
        snapshot.installed = snapshot.status !== 'missing';
      }
      return snapshot;
    },

    async execute(ctx: ExecuteContext): Promise<ExecuteResult> {
      if (ctx.signal.aborted) throw new Error('Run cancelled.');
      // Routing already keeps these away; this holds for any path that reaches the adapter another way.
      if (!providerTermsAllow('antigravity', ctx.input)) throw new Error('antigravity-whole-tasks-only');
      if (ctx.input.attachments?.some((attachment) => attachment.kind === 'image'))
        throw new Error('runtime-image-input-unavailable');
      let directory: string | undefined;
      let prompt = ctx.input.prompt;
      if (antigravityPromptInFile(prompt, ctx.target.command, ctx.input.permissionMode === 'read-only')) {
        directory = await mkdtemp(join(ctx.runTemp ?? tmpdir(), 'pugport-agy-'));
        const file = join(directory, 'task.md');
        await writeFile(file, prompt, { encoding: 'utf8', mode: 0o600 });
        prompt = `The full task is in the file ${file}. Read that file first, then carry out the task exactly as written there.`;
      }
      const args = antigravityExecutionArgs(ctx, prompt, directory);
      let child: ChildProcessWithoutNullStreams | undefined;
      let nativeSessionId = ctx.nativeSessionId;
      let output = '';
      let streamed = '';
      try {
        child = await deps.spawn(ctx.target, args, {
          signal: ctx.signal,
          runTemp: ctx.runTemp,
          cwd: ctx.input.projectPath,
          env: antigravityEnvironment(),
        });
        const process = child;
        auditNativeProcess(ctx, process, args, 'antigravity-stream-json');
        ctx.emit({
          at: now(),
          type: 'status',
          text:
            ctx.input.permissionMode === 'read-only'
              ? 'Antigravity 只读（plan 模式）：改文件和运行命令都会被 agy 拒绝。'
              : 'Antigravity 无头运行：由 agy 自己的模式判断操作，不能自动放行的会被拒绝，不等待人工确认。',
        });
        await new Promise<void>((resolve, reject) => {
          let buffer = '';
          let stderr = '';
          // Every failure report agy gives (AGY_ERROR line, error result); classified with stderr at the end.
          const failures: string[] = [];
          let done = false;
          const stepTexts = new Map<string, string>();
          const toolStatuses = new Map<string, string>();
          const complete = (error?: Error) => {
            if (done) return;
            done = true;
            ctx.signal.removeEventListener('abort', abort);
            if (error) reject(error);
            else resolve();
          };
          const remember = (id: string) => {
            if (id && id !== nativeSessionId && id.length <= 256 && /^[\w.:-]+$/.test(id)) {
              nativeSessionId = id;
              ctx.emit({ at: now(), type: 'session', data: { nativeSessionId } });
            }
          };
          const onLine = (line: string) => {
            if (/^AGY_ERROR\b/.test(line.trim())) {
              failures.push(line.trim().replace(/^AGY_ERROR:?\s*/, ''));
              return;
            }
            let packet: Row;
            try {
              packet = object(JSON.parse(line));
            } catch {
              return;
            }
            const type = text(packet.type) || text(packet.event);
            // agy 1.6 puts what an event says in a field of the event's own name.
            const nested = object(packet[type]);
            if (Object.keys(nested).length) packet = { conversation_id: packet.conversation_id, ...nested };
            remember(text(packet.conversation_id) || text(packet.conversationId));
            if (type === 'step_update' || type === 'step') {
              const step = object(packet.step ?? packet.data ?? packet);
              const id =
                text(step.id) ||
                text(step.step_id) ||
                (typeof step.index === 'number' ? String(step.index) : '') ||
                (typeof packet.index === 'number' ? String(packet.index) : '') ||
                (typeof packet.step_index === 'number' ? String(packet.step_index) : '') ||
                `step-${stepTexts.size}`;
              const name = toolName(step);
              if (name) {
                const failed = text(object(object(step.tool_info).error).message);
                const status = toolStatus(failed ? `error ${failed}` : text(step.status) || text(step.state));
                const key = `${id}:${name}`;
                if (toolStatuses.get(key) === status) return;
                if (toolStatuses.size < 4096) toolStatuses.set(key, status);
                ctx.emit({
                  at: now(),
                  type: 'tool',
                  text: safeToolEventText(name, 256),
                  data: {
                    ...(id ? { toolCallId: safeToolEventText(id, 256) } : {}),
                    kind: 'nativeToolCall',
                    tool: safeToolEventText(name, 256),
                    status,
                  },
                });
                return;
              }
              const value = text(step.text_delta) || stepText(step);
              if (!value) return;
              const before = stepTexts.get(id) ?? '';
              // A `delta` adds to the step; any other field resends the step's whole text so far, so only the new
              // part is streamed.
              const appended = !!step.text_delta || (typeof step.delta === 'string' && typeof step.text !== 'string');
              const whole = appended ? before + value : value;
              const delta = appended ? value : whole.startsWith(before) ? whole.slice(before.length) : '';
              if (stepTexts.size < 4096 || stepTexts.has(id)) stepTexts.set(id, whole);
              if (!delta) return;
              const reasoning = /thought|thinking|reasoning/i.test(
                text(step.type) || text(step.kind) || text(step.step_type),
              );
              if (!reasoning) streamed += delta;
              ctx.emit({ at: now(), type: reasoning ? 'reasoning' : 'text', text: delta });
              return;
            }
            if (type === 'result') {
              const status = text(packet.status).toUpperCase();
              output = text(packet.response) || text(packet.result) || output;
              if (packet.usage && typeof packet.usage === 'object')
                ctx.emit({
                  at: now(),
                  type: 'usage',
                  data: { source: 'Antigravity CLI result', ...object(packet.usage) },
                });
              const error = text(packet.error) || text(object(packet.error).message);
              // agy omits finished_reason on a normal finish; these mean the answer was cut short.
              const cut = ['print_timeout', 'interrupted', 'error'].includes(text(packet.finished_reason));
              if ((status && status !== 'SUCCESS') || error || cut)
                failures.push([error, status, text(packet.finished_reason)].filter(Boolean).join(' '));
            }
          };
          const abort = () => {
            complete(new Error('Run cancelled.'));
            void deps.terminate(process);
          };
          process.stdout.setEncoding('utf8');
          process.stdout.on('data', (chunk: string) => {
            if (done) return;
            buffer += chunk;
            if (buffer.length > 4 * 1024 * 1024) {
              complete(new Error('Antigravity protocol line exceeds the size limit.'));
              return;
            }
            let index: number;
            while ((index = buffer.indexOf('\n')) >= 0) {
              const line = buffer.slice(0, index);
              buffer = buffer.slice(index + 1);
              if (line.trim()) onLine(line);
            }
          });
          process.stderr.setEncoding('utf8');
          process.stderr.on('data', (chunk: string) => {
            if (stderr.length < 32_000) stderr += chunk;
          });
          process.on('error', (error) => complete(new Error(redactError(error))));
          process.on('close', (code) => {
            if (buffer.trim()) onLine(buffer);
            if (ctx.signal.aborted) return complete(new Error('Run cancelled.'));
            if (failures.length) return complete(antigravityFailure([...failures, stderr.trim()].join('\n'), ctx));
            if (code !== 0)
              return complete(antigravityFailure(stderr.trim() || `agy exited (${code ?? 'signal'}).`, ctx));
            if (!output.trim()) output = streamed;
            complete(output.trim() ? undefined : antigravityFailure(stderr.trim() || 'agy returned no answer.', ctx));
          });
          ctx.signal.addEventListener('abort', abort, { once: true });
          if (ctx.signal.aborted) abort();
          else process.stdin.end();
        });
        return { ...(nativeSessionId ? { nativeSessionId } : {}), output };
      } finally {
        if (child) await deps.terminate(child);
        if (directory) await rm(directory, { recursive: true, force: true }).catch(() => undefined);
      }
    },
  };
}

export const antigravityAdapter = createAntigravityAdapter();
