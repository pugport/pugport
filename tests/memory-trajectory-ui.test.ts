import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  USER_MEMORY_AGENT_CAP,
  GENERAL_MEMORY_CAP,
  type MemoryOverview,
  type MemoryWriteNotice,
} from '../src/shared/memory.ts';
import { deriveStoryTrajectory } from '../src/shared/story-trajectory.ts';
import type { AppState, RunRecord, Workflow } from '../src/shared/types.ts';
import { MemoryWriteToast } from '../src/ui/memory/MemoryWriteToast.tsx';
import { CuratedMemoryPanel } from '../src/ui/memory/CuratedMemoryPanel.tsx';
import { RecallResultsCard } from '../src/ui/MemoryEvidence.tsx';
import { StorySummaryStrip } from '../src/ui/trajectory/StorySummaryStrip.tsx';
import { StoryTrajectoryView } from '../src/ui/trajectory/StoryTrajectoryView.tsx';
import { findNode, nextTurn, text, uiBundle, uiHarness } from './helpers/ui-harness.ts';

const stamp = '2026-12-09T10:00:00.000Z';

function sampleRunWithEdit(withCheckpoint: boolean): { run: RunRecord; workflow: Workflow } {
  const workflow: Workflow = {
    id: 'wf-ui',
    conversationId: 'chat-ui',
    projectId: 'proj-ui',
    userMessageId: 'msg-ui',
    input: {
      content: 'Update README and check tests',
      mode: 'auto',
      permissionMode: 'workspace-write',
      executionPolicy: 'cli-first',
      routeDecision: { handling: 'task', writes: true, web: false, plan: false },
    },
    handlingSource: 'laya',
    status: 'completed',
    phase: 'summarize',
    plan: [],
    runIds: ['run-ui'],
    memoryRevision: 1,
    memoryExcerpt: '',
    createdAt: stamp,
    startedAt: stamp,
    updatedAt: '2026-12-09T10:00:30.000Z',
  };
  const run: RunRecord = {
    id: 'run-ui',
    workflowId: 'wf-ui',
    userInput: 'Update README and check tests',
    prompt: 'Prompt',
    projectPath: '/Users/alice/repo',
    kind: 'routine',
    status: 'completed',
    startedAt: stamp,
    endedAt: '2026-12-09T10:00:30.000Z',
    output: 'README updated and tests pass.',
    route: { runtimeId: 'codex', model: 'gpt-5', kind: 'routine', reasons: ['Auto route'], warnings: [] },
    events: [
      {
        seq: 1,
        at: '2026-12-09T10:00:05.000Z',
        type: 'tool',
        data: {
          source: 'pugport',
          tool: 'edit_file',
          toolCallId: 'call-edit-1',
          status: 'completed',
          arguments: { path: '/Users/alice/repo/README.md' },
          result: withCheckpoint ? { status: 'ok', checkpointId: 'cp-readme' } : { status: 'ok' },
        },
      },
      {
        seq: 2,
        at: '2026-12-09T10:00:25.000Z',
        type: 'usage',
        data: { estimatedCostUsd: 0.02 },
      },
    ],
  };
  return { run, workflow };
}

test('MemoryWriteToast renders inline 已记住 + 撤销 action and transitions cleanly when undone', async () => {
  const notice: MemoryWriteNotice = {
    rollbackId: 'rb-1',
    target: 'user',
    action: 'add',
    summary: '偏好简洁中文回答',
    at: stamp,
    webTainted: true,
  };
  const html = renderToStaticMarkup(createElement(MemoryWriteToast, { notice, onUndo() {} }));
  assert.match(html, /已记住：/);
  assert.match(html, /偏好简洁中文回答/);
  assert.match(html, /撤销/);
  assert.match(html, /联网轮次/);

  const undoneHtml = renderToStaticMarkup(
    createElement(MemoryWriteToast, { notice: { ...notice, undoneAt: stamp }, onUndo() {} }),
  );
  assert.match(undoneHtml, /已撤销：/);
  assert.doesNotMatch(undoneHtml, /memory-write-toast-undo/);

  const undoneIds: string[] = [];
  const bundle = await uiBundle('src/ui/memory/MemoryWriteToast.tsx');
  const h = uiHarness(bundle);
  const tree = h.render('MemoryWriteToast', {
    notice,
    onUndo: (id: string) => undoneIds.push(id),
  });
  findNode(tree, (node) => node.type === 'button' && text(node).includes('撤销'))!.props.onClick();
  await nextTurn();
  assert.deepEqual(undoneIds, ['rb-1']);
  h.unmount();
});

test('CuratedMemoryPanel displays meters, rollback log, and incognito notice', () => {
  const overview: MemoryOverview = {
    user: {
      target: 'user',
      ownerBlock: 'Always reply in concise Chinese.',
      agentBlock: '- [u1] Prefers metric units',
      entries: [{ id: 'u1', text: 'Prefers metric units' }],
      agentChars: 27,
      agentCap: USER_MEMORY_AGENT_CAP,
      raw: '',
    },
    memory: {
      target: 'memory',
      ownerBlock: '',
      agentBlock: '- [m1] Uses PugPort daily',
      entries: [{ id: 'm1', text: 'Uses PugPort daily' }],
      agentChars: 25,
      agentCap: GENERAL_MEMORY_CAP,
      raw: '',
    },
    rollbackLog: [
      {
        id: 'rb-1',
        at: stamp,
        target: 'memory',
        action: 'add',
        entryId: 'm1',
        summary: 'Uses PugPort daily',
      },
    ],
    migratedFromGlobalInstructions: true,
    memoryDir: '/tmp/memory',
  };
  const html = renderToStaticMarkup(
    createElement(CuratedMemoryPanel, {
      overview,
      incognito: true,
      onSaveOwnerInstructions() {},
      onUndoRollback() {},
    }),
  );
  assert.match(html, /当前处于隐身对话/);
  assert.match(html, /Always reply in concise Chinese/);
  assert.match(html, /27 \/ 1400/);
  assert.match(html, /25 \/ 2200/);
  assert.match(html, /最近记忆变更（最多保留 50 条）/);
  assert.match(html, /Uses PugPort daily/);
});

test('RecallResultsCard renders source chats and hides empty/blocked recall results', () => {
  assert.equal(
    renderToStaticMarkup(
      createElement(RecallResultsCard, {
        result: { ok: false, code: 'incognito_blocked', message: 'blocked', hits: [] },
      }),
    ),
    '',
  );
  const html = renderToStaticMarkup(
    createElement(RecallResultsCard, {
      result: {
        ok: true,
        query: '猫粮',
        totalChars: 80,
        capped: false,
        hits: [
          {
            conversationId: 'c1',
            conversationTitle: '养宠清单',
            messageId: 'm1',
            role: 'user',
            date: '2026-11-10',
            createdAt: '2026-11-10T00:00:00Z',
            excerpt: '三款猫粮对比结果',
            score: 2,
          },
        ],
      },
    }),
  );
  assert.match(html, /已按需检索历史记忆/);
  assert.match(html, /养宠清单/);
  assert.match(html, /2026-11-10/);
  assert.match(html, /三款猫粮对比结果/);
});

test('StorySummaryStrip and StoryTrajectoryView show Undo ONLY when checkpointId exists and support Teaching Level stepping', async () => {
  const withCp = sampleRunWithEdit(true);
  const withoutCp = sampleRunWithEdit(false);

  const stripHtml = renderToStaticMarkup(
    createElement(StorySummaryStrip, { run: withCp.run, workflow: withCp.workflow }),
  );
  assert.match(stripHtml, /2 步 · 改了 1 个文件 · 30 秒 · \$0\.02/);

  // Undo button rendered when checkpointId exists
  const storyWithCp = deriveStoryTrajectory(withCp);
  const htmlWithCp = renderToStaticMarkup(
    createElement(StoryTrajectoryView, {
      story: storyWithCp,
      onUndoCheckpoint() {},
      onLocateInAudit() {},
      onBranchAndReplay() {},
    }),
  );
  assert.match(htmlWithCp, /story-undo-file/);
  assert.match(htmlWithCp, /执行阶段流程/);
  assert.match(htmlWithCp, /从此步分支重放/);
  assert.match(htmlWithCp, /在审计视图中定位/);

  // Undo button MUST NOT render when checkpointId is absent
  const storyWithoutCp = deriveStoryTrajectory(withoutCp);
  const htmlWithoutCp = renderToStaticMarkup(
    createElement(StoryTrajectoryView, {
      story: storyWithoutCp,
      onUndoCheckpoint() {},
    }),
  );
  assert.doesNotMatch(htmlWithoutCp, /story-undo-file/);

  // Interactive stepping & export opt-in check
  const exported: Array<{ format: string; includeRawToolPayloads: boolean; content: string }> = [];
  const bundle = await uiBundle('src/ui/trajectory/StoryTrajectoryView.tsx');
  const h = uiHarness(bundle);
  let tree = h.render('StoryTrajectoryView', {
    story: storyWithCp,
    conversationTitle: 'README Update',
    onExport: (payload: { format: string; includeRawToolPayloads: boolean; content: string }) => exported.push(payload),
  });
  // Step forward using Next button
  findNode(tree, (node) => node.type === 'button' && node.props['aria-label'] === '下一步')!.props.onClick();
  tree = h.render('StoryTrajectoryView', {
    story: storyWithCp,
    conversationTitle: 'README Update',
    onExport: (payload: { format: string; includeRawToolPayloads: boolean; content: string }) => exported.push(payload),
  });
  assert.match(text(tree), /整理并输出最终回复/);

  // Open export panel & export ShareGPT with default (raw payloads OFF)
  findNode(tree, (node) => node.type === 'button' && text(node).includes('导出故事'))!.props.onClick();
  tree = h.render('StoryTrajectoryView', {
    story: storyWithCp,
    conversationTitle: 'README Update',
    onExport: (payload: { format: string; includeRawToolPayloads: boolean; content: string }) => exported.push(payload),
  });
  findNode(tree, (node) => node.type === 'button' && text(node) === '导出 ShareGPT JSON')!.props.onClick();
  await nextTurn();
  assert.equal(exported.length, 1);
  assert.equal(exported[0]!.format, 'sharegpt');
  assert.equal(exported[0]!.includeRawToolPayloads, false);
  h.unmount();
});

test('ConversationTrace defaults to Story View and "Locate in Audit View" anchors straight into TrajectoryPanel', async () => {
  const { run, workflow } = sampleRunWithEdit(true);
  const code = await uiBundle('src/ui/ConversationTrace.tsx');
  const h = uiHarness(code);
  const props = {
    conversation: { id: 'chat-ui', title: 'Story anchor test' },
    workflows: [workflow],
    messages: [],
    state: { runs: [run], targets: [], runtimes: [] } as unknown as AppState,
    api: async <T>() => ({ workflow, runs: [run], relatedRuns: [] }) as T,
    notify() {},
    onClose() {},
    onInspect() {},
  };
  h.render('ConversationTrace', props);
  await nextTurn();
  let tree = h.render('ConversationTrace', props);
  // Default tab is Story
  const storyTab = findNode(tree, (node) => node.props.role === 'tab' && text(node) === '故事')!;
  assert.equal(storyTab.props['aria-selected'], true);

  // Trigger "Locate in Audit View" from StoryTrajectoryView
  const storyView = findNode(tree, (node) => node.type?.name === 'StoryTrajectoryView')!;
  const editStep = storyView.props.story.steps[0];
  assert.ok(editStep.auditRowKey);
  storyView.props.onLocateInAudit({ auditRowKey: editStep.auditRowKey, stepId: editStep.id });

  tree = h.render('ConversationTrace', props);
  const callsTab = findNode(tree, (node) => node.props.role === 'tab' && text(node) === '过程')!;
  assert.equal(callsTab.props['aria-selected'], true);

  const panel = findNode(tree, (node) => node.type?.name === 'TrajectoryPanel')!;
  assert.equal(panel.props.focusRowRequest?.key, editStep.auditRowKey);
  // Returning to Story View works cleanly
  panel.props.onBackToStory();
  tree = h.render('ConversationTrace', props);
  assert.equal(
    findNode(tree, (node) => node.props.role === 'tab' && text(node) === '故事')!.props['aria-selected'],
    true,
  );
  h.unmount();
});
