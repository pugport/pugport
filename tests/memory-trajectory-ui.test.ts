import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { createTranslator } from '../src/shared/i18n/index.ts';
import enTable from '../src/shared/i18n/en.json' with { type: 'json' };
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

test('CuratedMemoryPanel displays meters & rollback log normally, hides stored memory in incognito, and syncs ownerDraft safely', async () => {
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
  const normalHtml = renderToStaticMarkup(
    createElement(CuratedMemoryPanel, {
      overview,
      incognito: false,
      onSaveOwnerInstructions() {},
      onUndoRollback() {},
    }),
  );
  assert.match(normalHtml, /Always reply in concise Chinese/);
  assert.match(normalHtml, /27 \/ 1400/);
  assert.match(normalHtml, /25 \/ 2200/);
  assert.match(normalHtml, /最近记忆变更（最多保留 50 条）/);
  assert.match(normalHtml, /Uses PugPort daily/);

  // #8c: In incognito mode, stored personal instructions/entries/rollback log are NOT rendered
  const incogHtml = renderToStaticMarkup(
    createElement(CuratedMemoryPanel, {
      overview,
      incognito: true,
      onSaveOwnerInstructions() {},
      onUndoRollback() {},
    }),
  );
  assert.match(incogHtml, /当前处于隐身对话/);
  assert.doesNotMatch(incogHtml, /Always reply in concise Chinese/);
  assert.doesNotMatch(incogHtml, /Prefers metric units/);
  assert.doesNotMatch(incogHtml, /Uses PugPort daily/);

  // #8b: ownerDraft syncs when server updates ownerBlock while clean, but preserves user edits when dirty
  const bundle = await uiBundle('src/ui/memory/CuratedMemoryPanel.tsx');
  const h = uiHarness(bundle);
  let tree = h.render('CuratedMemoryPanel', { overview, onSaveOwnerInstructions() {} });
  assert.equal(findNode(tree, (n) => n.type === 'textarea')!.props.value, 'Always reply in concise Chinese.');

  const updatedOverview: MemoryOverview = {
    ...overview,
    user: { ...overview.user, ownerBlock: 'Server refreshed instructions.' },
  };
  h.render('CuratedMemoryPanel', { overview: updatedOverview, onSaveOwnerInstructions() {} });
  await nextTurn();
  tree = h.render('CuratedMemoryPanel', { overview: updatedOverview, onSaveOwnerInstructions() {} });
  assert.equal(findNode(tree, (n) => n.type === 'textarea')!.props.value, 'Server refreshed instructions.');

  // User types a dirty edit; subsequent server refresh must NOT clobber the unsaved draft
  findNode(tree, (n) => n.type === 'textarea')!.props.onChange({ target: { value: 'Unsaved local draft' } });
  const anotherUpdate: MemoryOverview = {
    ...overview,
    user: { ...overview.user, ownerBlock: 'Another server update.' },
  };
  h.render('CuratedMemoryPanel', { overview: anotherUpdate, onSaveOwnerInstructions() {} });
  await nextTurn();
  tree = h.render('CuratedMemoryPanel', { overview: anotherUpdate, onSaveOwnerInstructions() {} });
  assert.equal(findNode(tree, (n) => n.type === 'textarea')!.props.value, 'Unsaved local draft');
  h.unmount();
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

test('one task of ConversationTrace opens on Story View and "Locate in Audit View" anchors straight into TrajectoryPanel', async () => {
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
    initialTab: 'story',
  };
  h.render('ConversationTrace', props);
  await nextTurn();
  let tree = h.render('ConversationTrace', props);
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

test('Findings #6a/d & #9b/d: Story i18n translates without translate=no, raw toggle resets on run switch, filename is redacted, and listbox supports arrow/Home/End keys', async () => {
  const withCp = sampleRunWithEdit(true);
  const storyA = deriveStoryTrajectory(withCp);
  const storyB = deriveStoryTrajectory({
    run: { ...withCp.run, id: 'run-ui-2' },
    workflow: withCp.workflow,
  });

  // #9b: StorySummaryStrip & StoryTrajectoryView do not block i18n with translate="no" on Chinese summary/step text
  const stripHtml = renderToStaticMarkup(createElement(StorySummaryStrip, { story: storyA }));
  assert.doesNotMatch(stripHtml, /story-summary-strip-text"[^>]*translate="no"/);
  const translateEn = createTranslator(enTable as Record<string, string>);
  const translatedSummary = translateEn(storyA.summary.compactText);
  assert.ok(
    translatedSummary && !/[\u4e00-\u9fff]/.test(translatedSummary),
    `expected English summary, got ${translatedSummary}`,
  );

  const exported: Array<{ format: string; fileName: string; includeRawToolPayloads: boolean }> = [];
  const bundle = await uiBundle('src/ui/trajectory/StoryTrajectoryView.tsx');
  const h = uiHarness(bundle);
  let tree = h.render('StoryTrajectoryView', {
    story: storyA,
    conversationTitle: 'Fix /Users/alice/secret token=sk-live1234567890abcdef',
    onExport: (payload: { format: string; fileName: string; includeRawToolPayloads: boolean }) =>
      exported.push(payload),
  });

  // #9d: Keyboard navigation on role="listbox" (Home -> End -> ArrowUp -> ArrowDown)
  const listbox = findNode(tree, (n) => n.props.role === 'listbox')!;
  listbox.props.onKeyDown({ key: 'Home', preventDefault() {} });
  tree = h.render('StoryTrajectoryView', {
    story: storyA,
    conversationTitle: 'Fix /Users/alice/secret token=sk-live1234567890abcdef',
    onExport: (payload: { format: string; fileName: string; includeRawToolPayloads: boolean }) =>
      exported.push(payload),
  });
  assert.equal(
    findNode(tree, (n) => n.props.role === 'option' && n.props['data-kind'] === 'input')!.props['aria-selected'],
    true,
  );

  findNode(tree, (n) => n.props.role === 'listbox')!.props.onKeyDown({ key: 'End', preventDefault() {} });
  tree = h.render('StoryTrajectoryView', {
    story: storyA,
    conversationTitle: 'Fix /Users/alice/secret token=sk-live1234567890abcdef',
    onExport: (payload: { format: string; fileName: string; includeRawToolPayloads: boolean }) =>
      exported.push(payload),
  });
  assert.equal(
    findNode(tree, (n) => n.props.role === 'option' && n.props['data-kind'] === 'answer')!.props['aria-selected'],
    true,
  );

  findNode(tree, (n) => n.props.role === 'listbox')!.props.onKeyDown({ key: 'ArrowUp', preventDefault() {} });
  tree = h.render('StoryTrajectoryView', {
    story: storyA,
    conversationTitle: 'Fix /Users/alice/secret token=sk-live1234567890abcdef',
    onExport: (payload: { format: string; fileName: string; includeRawToolPayloads: boolean }) =>
      exported.push(payload),
  });
  assert.equal(
    findNode(tree, (n) => n.props.role === 'option' && n.props['data-kind'] === 'edit')!.props['aria-selected'],
    true,
  );

  // #6a & #6d: Opt in to raw payloads, switch to storyB -> includeRawPayloads resets to false, and filename is redacted
  findNode(tree, (n) => n.type === 'button' && text(n).includes('导出故事'))!.props.onClick();
  tree = h.render('StoryTrajectoryView', {
    story: storyA,
    conversationTitle: 'Fix /Users/alice/secret token=sk-live1234567890abcdef',
    onExport: (payload: { format: string; fileName: string; includeRawToolPayloads: boolean }) =>
      exported.push(payload),
  });
  findNode(tree, (n) => n.type === 'input' && n.props.type === 'checkbox')!.props.onChange({
    target: { checked: true },
  });
  tree = h.render('StoryTrajectoryView', {
    story: storyA,
    conversationTitle: 'Fix /Users/alice/secret token=sk-live1234567890abcdef',
    onExport: (payload: { format: string; fileName: string; includeRawToolPayloads: boolean }) =>
      exported.push(payload),
  });
  assert.equal(findNode(tree, (n) => n.type === 'input' && n.props.type === 'checkbox')!.props.checked, true);

  // Switch runId to storyB
  h.render('StoryTrajectoryView', {
    story: storyB,
    conversationTitle: 'Fix /Users/alice/secret token=sk-live1234567890abcdef',
    onExport: (payload: { format: string; fileName: string; includeRawToolPayloads: boolean }) =>
      exported.push(payload),
  });
  await nextTurn();
  tree = h.render('StoryTrajectoryView', {
    story: storyB,
    conversationTitle: 'Fix /Users/alice/secret token=sk-live1234567890abcdef',
    onExport: (payload: { format: string; fileName: string; includeRawToolPayloads: boolean }) =>
      exported.push(payload),
  });
  assert.equal(findNode(tree, (n) => n.type === 'input' && n.props.type === 'checkbox')!.props.checked, false);

  findNode(tree, (n) => n.type === 'button' && text(n) === '导出 Markdown 故事')!.props.onClick();
  await nextTurn();
  assert.equal(exported.length, 1);
  assert.equal(exported[0]!.includeRawToolPayloads, false);
  assert.doesNotMatch(exported[0]!.fileName, /alice|sk-live1234567890abcdef/);

  // #5c: When live story drops the previously selected step, a valid option retains tabIndex=0
  const trimmedStory = { ...storyB, steps: [] };
  tree = h.render('StoryTrajectoryView', {
    story: trimmedStory,
    conversationTitle: 'Trimmed',
  });
  const inputOption = findNode(tree, (n) => n.props.role === 'option' && n.props['data-kind'] === 'input')!;
  assert.equal(inputOption.props.tabIndex, 0);
  assert.equal(inputOption.props['aria-selected'], true);
  h.unmount();

  // #5a: Literal tool output (e.g. "保存") stays translate="no" while routeDecision.reasons is translatable
  const rawOutcomeStory = deriveStoryTrajectory({
    run: {
      ...withCp.run,
      events: [
        {
          seq: 1,
          at: stamp,
          type: 'tool',
          data: {
            tool: 'read_file',
            toolCallId: 'c1',
            status: 'completed',
            arguments: { path: 'a.txt' },
            result: '保存',
          },
        },
      ],
    },
    workflow: withCp.workflow,
  });
  const rawOutcomeHtml = renderToStaticMarkup(createElement(StoryTrajectoryView, { story: rawOutcomeStory }));
  assert.match(rawOutcomeHtml, /<p translate="no">保存<\/p>/);
  const routingOnlyStory = { ...rawOutcomeStory, steps: [] };
  const routingHtml = renderToStaticMarkup(createElement(StoryTrajectoryView, { story: routingOnlyStory }));
  assert.match(routingHtml, /<li>Auto route<\/li>/);

  // #5b & #9c: TrajectoryPanel raises protocolLimit past 100 on real protocol rows AND resolves live-arriving anchors
  const protocolEvents = Array.from({ length: 115 }, (_, idx) => ({
    seq: idx + 1,
    at: new Date(Date.parse(stamp) + idx * 100).toISOString(),
    type: 'status' as const,
    text: `Protocol tick ${idx + 1}`,
    data: { source: 'native', kind: 'protocol-observation', executor: 'codex' },
  }));
  const protoRun: RunRecord = { ...withCp.run, id: 'run-proto-115', events: protocolEvents };
  const trajBundle = await uiBundle('src/ui/Trajectory.tsx');
  const th = uiHarness(trajBundle);
  const { deriveTrajectory, isProtocolTrajectoryRow } = await import('../src/shared/trajectory.ts');
  const protoRows = deriveTrajectory(protoRun).rows.filter(isProtocolTrajectoryRow);
  assert.ok(protoRows.length > 100, `expected > 100 real protocol rows, got ${protoRows.length}`);
  const deepTarget = protoRows.at(-1)!;
  assert.equal(isProtocolTrajectoryRow(deepTarget), true);

  // First render before deepTarget exists (live arrival race) -> anchorMissing, NOT permanently dropped
  const partialRun: RunRecord = { ...protoRun, events: protocolEvents.slice(0, 5) };
  th.render('TrajectoryPanel', {
    run: partialRun,
    focusRowRequest: { key: deepTarget.key, nonce: 7 },
  });
  await nextTurn();
  // Next render delivers all 115 protocol events with same nonce=7 -> resolves, raises protocolLimit, and highlights!
  th.render('TrajectoryPanel', {
    run: protoRun,
    focusRowRequest: { key: deepTarget.key, nonce: 7 },
  });
  await nextTurn();
  const trajTree = th.render('TrajectoryPanel', {
    run: protoRun,
    focusRowRequest: { key: deepTarget.key, nonce: 7 },
  });
  const highlighted = findNode(trajTree, (n) => n.props['data-trajectory-row-key'] === deepTarget.key);
  assert.ok(highlighted, 'deep protocol row past 100 must render & resolve after live arrival');
  assert.match(String(highlighted!.props.className), /trajectory-row-highlighted/);
  th.unmount();
});
