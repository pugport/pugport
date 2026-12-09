import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  deriveStoryTrajectory,
  exportStoryMarkdown,
  exportStoryShareGPT,
  formatStorySummaryStrip,
  redactExportText,
} from '../src/shared/story-trajectory.ts';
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
