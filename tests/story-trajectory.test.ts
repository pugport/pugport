import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  deriveStoryTrajectory,
  exportStoryMarkdown,
  exportStoryShareGPT,
  formatStorySummaryStrip,
  redactExportText,
} from '../src/shared/story-trajectory.ts';
import { createTranslator } from '../src/shared/i18n/index.ts';
import en from '../src/shared/i18n/en.json' with { type: 'json' };
import { deriveTrajectory } from '../src/shared/trajectory.ts';
import type { RunRecord, Workflow } from '../src/shared/types.ts';

const at = (sec: number) => new Date(Date.UTC(2026, 11, 9, 10, 0, 0) + sec * 1000).toISOString();

function sampleRun(): { run: RunRecord; workflow: Workflow } {
  const workflow: Workflow = {
    id: 'wf-1',
    conversationId: 'conv-1',
    projectId: 'proj-1',
    userMessageId: 'msg-1',
    input: {
      content: 'Read /Users/alice/work/app.ts, search docs, and update config.',
      mode: 'auto',
      permissionMode: 'workspace-write',
      executionPolicy: 'cli-first',
      routeDecision: { handling: 'task', writes: true, web: true, plan: false },
    },
    handlingSource: 'laya',
    status: 'completed',
    phase: 'summarize',
    plan: [],
    runIds: ['run-1'],
    memoryRevision: 1,
    memoryExcerpt: '',
    createdAt: at(0),
    startedAt: at(0),
    updatedAt: at(42),
  };

  const run: RunRecord = {
    id: 'run-1',
    workflowId: 'wf-1',
    userInput: 'Read /Users/alice/work/app.ts, search docs, and update config.',
    prompt: 'Execution prompt',
    projectPath: '/Users/alice/work',
    kind: 'routine',
    status: 'completed',
    startedAt: at(0),
    endedAt: at(42),
    output: 'Updated /Users/alice/work/config.json and verified with tests. token=sk-live1234567890abcdef',
    route: {
      runtimeId: 'claude-1',
      model: 'claude-sonnet-4-5',
      kind: 'routine',
      targetTier: 'standard',
      reasons: ['Laya detected file edit + web lookup'],
      warnings: [],
    },
    account: { id: 'acc-1', label: 'Claude Work', provider: 'claude' },
    measuredFileChanges: { source: 'pugport-scope-snapshot', paths: ['/Users/alice/work/config.json'] },
    events: [
      {
        seq: 1,
        at: at(2),
        type: 'tool',
        data: {
          tool: 'read_file',
          toolCallId: 'call-read',
          status: 'started',
          arguments: { path: '/Users/alice/work/app.ts' },
        },
      },
      {
        seq: 2,
        at: at(4),
        type: 'tool',
        data: {
          tool: 'read_file',
          toolCallId: 'call-read',
          status: 'completed',
          result: 'const secret = "password=topsecret123";',
        },
      },
      {
        seq: 3,
        at: at(6),
        type: 'tool',
        data: {
          tool: 'web_search',
          toolCallId: 'call-search',
          status: 'started',
          arguments: { query: 'SQLite FTS5 unicode61' },
        },
      },
      {
        seq: 4,
        at: at(10),
        type: 'tool',
        data: {
          tool: 'web_search',
          toolCallId: 'call-search',
          status: 'completed',
          result: { urls: ['https://sqlite.org/fts5.html', 'https://example.org/guide'] },
        },
      },
      {
        seq: 5,
        at: at(14),
        type: 'tool',
        data: {
          source: 'pugport',
          tool: 'edit_file',
          toolCallId: 'call-edit',
          status: 'started',
          arguments: { file_path: '/Users/alice/work/config.json' },
        },
      },
      {
        seq: 6,
        at: at(18),
        type: 'tool',
        data: {
          source: 'pugport',
          tool: 'edit_file',
          toolCallId: 'call-edit',
          status: 'completed',
          result: { status: 'ok', checkpointId: 'cp-config-1', diff: 'RAW_TOOL_DIFF_PAYLOAD' },
        },
      },
      {
        seq: 7,
        at: at(20),
        type: 'tool',
        data: {
          tool: 'Bash',
          toolCallId: 'call-run',
          status: 'completed',
          arguments: { command: 'npm test' },
          result: { exitCode: 0, output: 'RAW_BASH_STDOUT_DETAIL' },
        },
      },
      {
        seq: 8,
        at: at(24),
        type: 'tool',
        data: {
          tool: 'delegate',
          toolCallId: 'call-del',
          status: 'completed',
          arguments: { agent: 'Reviewer', task: 'Verify config schema' },
          result: 'Approved',
        },
      },
      {
        seq: 9,
        at: at(40),
        type: 'usage',
        data: { estimatedCostUsd: 0.03, inputTokens: 1200, outputTokens: 400 },
      },
    ],
  };

  return { run, workflow };
}

test('deriveStoryTrajectory deterministically builds steps, sources, file changes, checkpoints, and routing reason', () => {
  const { run, workflow } = sampleRun();
  const story = deriveStoryTrajectory({ run, workflow });
  const rawTraj = deriveTrajectory(run, workflow.input.content);

  // 5 tools + 1 final answer = 6 steps
  assert.equal(story.steps.length, 6);
  assert.deepEqual(
    story.steps.map((s) => s.kind),
    ['read', 'search', 'edit', 'run', 'delegate', 'answer'],
  );

  // Every tool step's auditRowKey matches an actual row in deriveTrajectory
  const rawKeys = new Set(rawTraj.rows.map((r) => r.key));
  for (const step of story.steps.filter((s) => s.kind !== 'answer')) {
    assert.ok(
      step.auditRowKey && rawKeys.has(step.auditRowKey),
      `auditRowKey must match TrajectoryRow: ${step.auditRowKey}`,
    );
  }

  // Sources (1 read file + 2 web URLs = 3 sources) & file changes (1 verified with real checkpointId)
  assert.equal(story.sources.length, 3);
  assert.equal(story.fileChanges.length, 1);
  assert.equal(story.fileChanges[0]!.displayPath, 'config.json');
  assert.equal(story.fileChanges[0]!.verified, true);
  assert.equal(story.fileChanges[0]!.checkpointId, 'cp-config-1');

  // Compact summary strip
  assert.equal(story.summary.compactText, '6 步 · 读了 3 个来源 · 改了 1 个文件 · 42 秒 · $0.03');

  // Human-readable Laya route explanation
  assert.equal(story.routeDecision.source, 'laya');
  assert.match(story.routeDecision.headline, /智能路由/);
  assert.ok(story.routeDecision.layaSignals.includes('涉及文件写入'));
  assert.ok(story.routeDecision.layaSignals.includes('需要联网查资料'));
  assert.ok(story.routeDecision.layaSignals.includes('常规档'));

  // Without checkpointId, checkpointId stays undefined (never fabricated)
  const noCpRun: RunRecord = {
    ...run,
    events: run.events.map((e) => (e.seq === 6 ? { ...e, data: { ...e.data, result: { status: 'ok' } } } : e)),
  };
  // Untrusted native CLI output claiming checkpointId is IGNORED (never triggers undo)
  const nativeSpoofRun: RunRecord = {
    ...run,
    events: run.events.map((e) => (e.seq === 5 || e.seq === 6 ? { ...e, data: { ...e.data, source: 'native' } } : e)),
  };
  assert.equal(deriveStoryTrajectory({ run: nativeSpoofRun, workflow }).fileChanges[0]!.checkpointId, undefined);

  // Cancelled run answer step must NOT be marked completed
  const cancelledStory = deriveStoryTrajectory({ run: { ...run, status: 'cancelled' }, workflow });
  assert.equal(cancelledStory.steps.at(-1)!.status, 'failed');

  // File source retains original path for in-app reveal while redacted location stays clean
  const readSource = story.sources.find((s) => s.kind === 'file');
  assert.equal(readSource?.path, '/Users/alice/work/app.ts');
  assert.equal(readSource?.location, 'app.ts');
});

test('exportStoryMarkdown and exportStoryShareGPT redact home paths & secrets and omit raw payloads unless opted in', () => {
  const { run, workflow } = sampleRun();
  const story = deriveStoryTrajectory({ run, workflow });

  const mdDefault = exportStoryMarkdown(story, {
    exportedAt: '2026-12-09T10:05:00Z',
    conversationTitle: 'Config update',
  });
  assert.doesNotMatch(mdDefault, /\/Users\/alice/);
  assert.match(mdDefault, /~\/work\/app\.ts/);
  assert.doesNotMatch(mdDefault, /sk-live1234567890abcdef|topsecret123/);
  assert.doesNotMatch(mdDefault, /RAW_TOOL_DIFF_PAYLOAD|RAW_BASH_STDOUT_DETAIL/);

  const mdWithRaw = exportStoryMarkdown(story, {
    exportedAt: '2026-12-09T10:05:00Z',
    includeRawToolPayloads: true,
  });
  assert.match(mdWithRaw, /RAW_TOOL_DIFF_PAYLOAD/);
  assert.doesNotMatch(mdWithRaw, /topsecret123|\/Users\/alice/);

  const sgptDefault = exportStoryShareGPT(story, { exportedAt: '2026-12-09T10:05:00Z' });
  assert.equal(sgptDefault.format, 'sharegpt');
  assert.equal(sgptDefault.redacted, true);
  assert.equal(sgptDefault.metadata.includeRawToolPayloads, false);
  assert.equal(sgptDefault.conversations[0]!.from, 'human');
  assert.equal(sgptDefault.conversations.at(-1)!.from, 'gpt');
  const defaultJson = JSON.stringify(sgptDefault);
  assert.doesNotMatch(
    defaultJson,
    /\/Users\/alice|sk-live1234567890abcdef|RAW_TOOL_DIFF_PAYLOAD|RAW_BASH_STDOUT_DETAIL/,
  );

  const sgptRaw = exportStoryShareGPT(story, {
    exportedAt: '2026-12-09T10:05:00Z',
    includeRawToolPayloads: true,
  });
  assert.equal(sgptRaw.metadata.includeRawToolPayloads, true);
  const rawJson = JSON.stringify(sgptRaw);
  assert.match(rawJson, /RAW_TOOL_DIFF_PAYLOAD/);
  assert.doesNotMatch(rawJson, /\/Users\/alice|topsecret123|sk-live1234567890abcdef/);

  // Redaction handles Windows, Linux, macOS (including non-ASCII usernames) and AWS/Bearer secrets
  const redacted = redactExportText(
    'Mac /Users/jane/doc.txt Cjk /Users/张三 Linux /home/bob/a.py Win C:\\Users\\carol\\file.txt AKIA1234567890ABCDEF Bearer abcdef123456',
  );
  assert.equal(redacted.includes('jane'), false);
  assert.equal(redacted.includes('张三'), false);
  assert.equal(redacted.includes('bob'), false);
  assert.equal(redacted.includes('carol'), false);
  assert.equal(redacted.includes('AKIA1234567890ABCDEF'), false);
  assert.equal(redacted.includes('abcdef123456'), false);
  assert.match(redacted, /~\/doc\.txt/);
  assert.match(redacted, /Cjk ~/);
  assert.match(redacted, /~\/a\.py/);
  assert.match(redacted, /~\\file\.txt/);

  // Honest summary formatting omits zero counts and unreported cost
  assert.equal(formatStorySummaryStrip({ stepCount: 1, sourceCount: 0, fileChangeCount: 0 }), '1 步');
});

test('Findings #6 & #7: default exports omit raw tool outcomes, URL creds & JSON Windows paths are redacted, distinct home files never share checkpoints, failed edits excluded, host operationIds honored', () => {
  const run: RunRecord = {
    id: 'run-reg-67',
    workflowId: 'wf-reg-67',
    userInput: 'Search docs and edit files',
    prompt: 'Prompt',
    projectPath: '/work/repo',
    kind: 'routine',
    status: 'completed',
    startedAt: at(0),
    endedAt: at(20),
    output: 'Done.',
    route: { runtimeId: 'claude', model: 'sonnet', kind: 'routine', reasons: [], warnings: [] },
    events: [
      {
        seq: 1,
        at: at(1),
        type: 'tool',
        data: {
          tool: 'read_file',
          toolCallId: 'call-r1',
          status: 'completed',
          arguments: { path: 'C:\\Users\\alice\\secret-file.txt' },
          result: 'RAW_OUTCOME_LEAK_SENTINEL_12345 private file text',
        },
      },
      {
        seq: 2,
        at: at(2),
        type: 'tool',
        data: {
          tool: 'web_search',
          toolCallId: 'call-s1',
          status: 'completed',
          arguments: { query: 'auth docs' },
          result: { urls: ['https://alice:hunter2@docs.example.com/private/guide'] },
        },
      },
      // Two distinct home-directory files that both redact to ~/notes.md
      {
        seq: 3,
        at: at(4),
        type: 'tool',
        data: {
          source: 'pugport',
          tool: 'edit_file',
          toolCallId: 'call-e-alice',
          status: 'completed',
          arguments: { path: '/Users/alice/notes.md' },
          result: { status: 'ok', checkpointId: 'cp-alice-only' },
        },
      },
      {
        seq: 4,
        at: at(5),
        type: 'tool',
        data: {
          source: 'pugport',
          tool: 'edit_file',
          toolCallId: 'call-e-bob',
          status: 'completed',
          arguments: { path: '/Users/bob/notes.md' },
          result: { status: 'ok' },
        },
      },
      // Failed edit must NOT appear in fileChanges
      {
        seq: 5,
        at: at(6),
        type: 'tool',
        data: {
          source: 'pugport',
          tool: 'edit_file',
          toolCallId: 'call-e-failed',
          status: 'failed',
          arguments: { path: '/work/repo/failed-edit.ts' },
          result: { error: 'permission denied' },
        },
      },
      // PugPort recycle_files emits non-undoable receipt UUID -> must NOT be treated as undoable checkpointId
      {
        seq: 6,
        at: at(8),
        type: 'tool',
        data: {
          source: 'pugport',
          tool: 'recycle_files',
          toolCallId: 'call-recycle',
          status: 'completed',
          arguments: { paths: ['/work/repo/old-draft.md'] },
          result: {
            structuredContent: { status: 'completed', operationIds: ['op-recycle-99'] },
          },
        },
      },
      // PugPort organize_files with actual moves + operationIds IS undoable
      {
        seq: 7,
        at: at(9),
        type: 'tool',
        data: {
          source: 'pugport',
          tool: 'organize_files',
          toolCallId: 'call-org',
          status: 'completed',
          arguments: { moves: [{ from: '/work/repo/inbox/a.pdf', to: '/work/repo/docs/a.pdf' }] },
          result: {
            structuredContent: {
              status: 'completed',
              succeeded: 1,
              operationIds: ['op-org-77'],
              moves: [{ from: '/work/repo/inbox/a.pdf', to: '/work/repo/docs/a.pdf' }],
            },
          },
        },
      },
      // Running edit must NOT appear in fileChanges yet and must report running status in default export
      {
        seq: 8,
        at: at(10),
        type: 'tool',
        data: {
          source: 'pugport',
          tool: 'edit_file',
          toolCallId: 'call-running-edit',
          status: 'started',
          arguments: { path: './in-progress.ts' },
        },
      },
      // Relative ./merged.ts should merge cleanly with host-measured merged.ts
      {
        seq: 9,
        at: at(11),
        type: 'tool',
        data: {
          source: 'pugport',
          tool: 'edit_file',
          toolCallId: 'call-rel-edit',
          status: 'completed',
          arguments: { path: './merged.ts' },
          result: { status: 'ok', checkpointId: 'cp-merged' },
        },
      },
    ],
    measuredFileChanges: { source: 'pugport-scope-snapshot', paths: ['merged.ts'] },
  };

  const story = deriveStoryTrajectory({ run });

  // #6(a): Default exports MUST NOT leak raw row.outcome text
  const mdDefault = exportStoryMarkdown(story, { exportedAt: '2026-12-09T10:10:00Z' });
  const sgptDefault = JSON.stringify(exportStoryShareGPT(story, { exportedAt: '2026-12-09T10:10:00Z' }));
  assert.doesNotMatch(mdDefault, /RAW_OUTCOME_LEAK_SENTINEL_12345/);
  assert.doesNotMatch(sgptDefault, /RAW_OUTCOME_LEAK_SENTINEL_12345/);

  // #6(b): URL credentials redacted BEFORE stripping scheme for source.label
  const webSource = story.sources.find((s) => s.kind === 'web');
  assert.ok(webSource);
  assert.doesNotMatch(webSource.label, /alice|hunter2/);
  assert.doesNotMatch(webSource.location, /alice|hunter2/);
  assert.doesNotMatch(mdDefault, /hunter2/);

  // #6(c): JSON-escaped Windows paths redacted in rawAuditDetail
  const readStep = story.steps[0]!;
  assert.ok(readStep.rawAuditDetail);
  assert.doesNotMatch(readStep.rawAuditDetail, /alice/i);
  assert.match(readStep.rawAuditDetail, /~\\\\secret-file\.txt|~\//);

  // #7(a): Distinct /Users/alice/notes.md and /Users/bob/notes.md do not collide or share checkpointId
  const aliceChange = story.fileChanges.find((c) => c.path === '/Users/alice/notes.md');
  const bobChange = story.fileChanges.find((c) => c.path === '/Users/bob/notes.md');
  assert.ok(aliceChange && bobChange);
  assert.equal(aliceChange.checkpointId, 'cp-alice-only');
  assert.equal(bobChange.checkpointId, undefined);

  // #7(b) & #4b: Failed AND uncompleted edits are excluded from fileChanges and report accurate non-completed status
  assert.equal(
    story.fileChanges.some((c) => c.path.includes('failed-edit.ts') || c.path.includes('in-progress.ts')),
    false,
  );
  const uncompletedStep = story.steps.find((s) => s.title.includes('in-progress.ts'));
  assert.ok(uncompletedStep);
  assert.equal(uncompletedStep.exportOutputSummary, '步骤状态未确认');

  // Actively running run with a started edit also excludes it from fileChanges and reports 步骤执行中
  const activeRun: RunRecord = {
    ...run,
    id: 'run-live-edit',
    status: 'running',
    endedAt: undefined,
    output: '',
    measuredFileChanges: undefined,
    events: [
      {
        seq: 1,
        at: at(1),
        type: 'tool',
        data: {
          source: 'pugport',
          tool: 'edit_file',
          toolCallId: 'call-live-1',
          status: 'started',
          arguments: { path: './live-edit.ts' },
        },
      },
    ],
  };
  const liveStory = deriveStoryTrajectory({ run: activeRun });
  assert.equal(liveStory.fileChanges.length, 0);
  assert.equal(liveStory.steps[0]!.exportOutputSummary, '步骤执行中');

  // #4a: recycle_files receipt UUID is NOT undoable; organize_files operationId IS undoable
  const recycleChange = story.fileChanges.find((c) => c.path === '/work/repo/old-draft.md');
  assert.ok(recycleChange);
  assert.equal(recycleChange.checkpointId, undefined);
  const orgChange = story.fileChanges.find((c) => c.path === '/work/repo/docs/a.pdf');
  assert.ok(orgChange);
  assert.equal(orgChange.checkpointId, 'op-org-77');

  // #4c: ./merged.ts merges cleanly with host-measured merged.ts into one verified entry
  const mergedMatches = story.fileChanges.filter((c) => c.displayPath === 'merged.ts');
  assert.equal(mergedMatches.length, 1);
  assert.equal(mergedMatches[0]!.verified, true);
  assert.equal(mergedMatches[0]!.checkpointId, 'cp-merged');

  // #3a: Redaction runs BEFORE truncation so long URL credentials & token-only auth never leak
  const longSecretUrl = `https://alice:${'s'.repeat(180)}@docs.example.com/guide`;
  const truncatedUrl = redactExportText(longSecretUrl, { limit: 120 });
  assert.doesNotMatch(truncatedUrl, /alice|sssss/);
  assert.match(truncatedUrl, /^https:\/\/\[redacted\]@docs\.example\.com\/guide/);
  assert.equal(redactExportText('https://ghp_tokenonly@example.com/repo'), 'https://[redacted]@example.com/repo');
  assert.equal(redactExportText('https://:passonly@example.com/repo'), 'https://[redacted]@example.com/repo');

  // #3b: Windows usernames with spaces (plain + JSON-escaped) are fully redacted
  const winSpace = redactExportText(
    'C:\\Users\\Jane Doe\\docs\\a.txt {"p":"C:\\\\Users\\\\Jane Doe\\\\docs\\\\b.txt"}',
  );
  assert.doesNotMatch(winSpace, /Jane|Doe/);
  assert.match(winSpace, /~\\docs\\a\.txt/);
  assert.match(winSpace, /~\\\\docs\\\\b\.txt/);

  // #3c: Failed run with raw run.error and empty finalAnswer omits raw run.error in default ShareGPT export
  const failedRun: RunRecord = {
    ...run,
    id: 'run-failed-err',
    status: 'failed',
    output: '',
    error: 'RAW_INTERNAL_STACK_SECRET_DIAGNOSTIC',
    events: [],
  };
  const failedStory = deriveStoryTrajectory({ run: failedRun });
  const failedSgpt = exportStoryShareGPT(failedStory, { exportedAt: '2026-12-09T10:15:00Z' });
  assert.doesNotMatch(JSON.stringify(failedSgpt), /RAW_INTERNAL_STACK_SECRET_DIAGNOSTIC/);
  assert.equal(failedSgpt.conversations.at(-1)!.value, '任务未完成');
});

test('a story names Codex file changes and PugPort bookkeeping in words, and an empty failure by its exit code', () => {
  const { run, workflow } = sampleRun();
  const step = (id: string, data: Record<string, unknown>) => ({
    at: at(3),
    type: 'tool' as const,
    text: `${String(data.kind ?? '')}: started`,
    data: { itemId: id, status: 'completed', ...data },
  });
  const { steps, routeDecision } = deriveStoryTrajectory({
    run: {
      ...run,
      events: [
        step('a', { kind: 'fileChange', arguments: { changes: [{ path: '/Users/alice/work/src/date.ts' }] } }),
        step('b', { tool: 'mcp__pugport__report_outcome', arguments: { status: 'completed' } }),
        step('c', { kind: 'commandExecution', command: 'npm test', exitCode: 1 }),
        step('d', { kind: 'commandExecution', command: 'npm test', output: 'not ok 1 leap year', exitCode: 1 }),
        step('e', { kind: 'commandExecution', command: 'npm test', exitCode: 0 }),
        step('f', { tool: 'use_skill', arguments: { name: 'demo' } }),
      ],
    },
    workflow,
  });
  assert.deepEqual(
    steps.slice(0, 3).map((item) => [item.kind, item.title]),
    [
      ['edit', '修改 src/date.ts'],
      ['run', '登记任务结果'],
      ['run', '运行 npm test'],
    ],
  );
  assert.equal(steps[2]!.outputSummary, '命令失败，没有输出（退出码 1）');
  assert.equal(steps[2]!.outputIsRaw, false);
  assert.match(steps[3]!.outputSummary, /not ok 1 leap year/);
  assert.equal(steps[4]!.outputSummary, '执行完成');
  assert.equal(steps[5]!.title, '打开技能说明');
  assert.doesNotMatch(
    JSON.stringify(steps.map((item) => [item.title, item.actionSummary, item.outputSummary])),
    /exitCode|commandExecution|fileChange|use_skill/,
  );
  const english = createTranslator(en);
  const shown = english(routeDecision!.headline!);
  assert.ok(shown);
  assert.doesNotMatch(shown, /[\u4e00-\u9fff]/);
});

test('a PugPort tool call that Codex and PugPort both report is one step', () => {
  const { run, workflow } = sampleRun();
  const call = (sec: number, id: string, source: string, status: string, args: Record<string, unknown>) => ({
    at: at(sec),
    type: 'tool' as const,
    text: 'report_outcome',
    data: { tool: 'report_outcome', toolCallId: id, source, status, arguments: args },
  });
  const steps = (host: Record<string, unknown>) =>
    deriveStoryTrajectory({
      run: {
        ...run,
        output: '',
        events: [
          call(1, 'exec-1', 'native', 'inProgress', { status: 'completed' }),
          call(2, 'bridge-1', 'pugport', 'inProgress', host),
          call(3, 'bridge-1', 'pugport', 'completed', host),
          call(4, 'exec-1', 'native', 'completed', { status: 'completed' }),
        ],
      },
      workflow,
    }).steps.filter((item) => item.title === '登记任务结果').length;
  assert.equal(steps({ status: 'completed' }), 1);
  assert.equal(steps({ status: 'blocked' }), 2, 'a different call stays a step of its own');
});
