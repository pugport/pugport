import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import {
  ArrowRight,
  ChevronLeft,
  ChevronRight,
  Compass,
  Download,
  ExternalLink,
  FileCode2,
  FileText,
  GitBranch,
  HelpCircle,
  MessageSquareText,
  Pencil,
  RotateCcw,
  Search,
  Terminal,
  Users,
} from 'lucide-react';
import {
  exportStoryMarkdown,
  exportStoryShareGPT,
  formatStoryDuration,
  redactExportText,
  type StoryFileChange,
  type StoryStep,
  type StoryStepKind,
  type StoryTrajectory,
} from '../../shared/story-trajectory';
import { withNames } from '../i18n';

export type StoryExportPayload = {
  format: 'md' | 'sharegpt';
  fileName: string;
  mimeType: string;
  content: string;
  includeRawToolPayloads: boolean;
};

export type StoryTrajectoryViewProps = {
  story: StoryTrajectory;
  conversationTitle?: string;
  /** Jump into TrajectoryPanel audit view anchored at the selected step's audit row key. */
  onLocateInAudit?: (target: { auditRowKey?: string; stepId?: string }) => void;
  /** Branch conversation & replay from this step (wired by Wave 2B to /api/conversations/:id/fork). */
  onBranchAndReplay?: (target: { runId: string; workflowId?: string; stepId?: string }) => void;
  /** Undo a file change ONLY when a real checkpointId exists. */
  onUndoCheckpoint?: (checkpointId: string, change: StoryFileChange) => void | Promise<void>;
  /** Reveal a local source/file path in Finder/Explorer. */
  onRevealPath?: (path: string) => void;
  /** Custom local file export handler; falls back to browser Blob download if omitted. */
  onExport?: (payload: StoryExportPayload) => void | Promise<void>;
};

const kindLabels: Record<StoryStepKind, string> = {
  read: '读取',
  search: '搜索',
  edit: '修改',
  run: '运行',
  ask: '询问',
  delegate: '委派',
  answer: '回复',
};

const fileActionLabels: Record<StoryFileChange['action'], string> = {
  created: '新建',
  modified: '修改',
  deleted: '删除',
  moved: '移动',
};

const statusLabels: Record<StoryStep['status'], string> = {
  pending: '等待中',
  running: '执行中',
  completed: '已完成',
  failed: '失败',
};

const routeSourceLabels: Record<StoryTrajectory['routeDecision']['source'], string> = {
  pinned: '用户固定',
  laya: '智能路由',
  rule: '对话规则',
  relay: '自动接力',
  auto: '自动选择',
};

function StepKindIcon({ kind }: { kind: StoryStepKind }) {
  switch (kind) {
    case 'read':
      return <FileText size={14} aria-hidden="true" />;
    case 'search':
      return <Search size={14} aria-hidden="true" />;
    case 'edit':
      return <Pencil size={14} aria-hidden="true" />;
    case 'run':
      return <Terminal size={14} aria-hidden="true" />;
    case 'ask':
      return <HelpCircle size={14} aria-hidden="true" />;
    case 'delegate':
      return <Users size={14} aria-hidden="true" />;
    case 'answer':
      return <MessageSquareText size={14} aria-hidden="true" />;
  }
}

function safeFileSlug(title: string | undefined, runId: string): string {
  const base = (title || runId)
    .replace(/[\/\\:*?"<>|\u0000-\u001f\u007f-\u009f]/g, '')
    .trim()
    .slice(0, 48);
  return base || 'story-trajectory';
}

function triggerDownload(payload: StoryExportPayload): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined' || typeof Blob === 'undefined') return;
  const blob = new Blob([payload.content], { type: payload.mimeType });
  const href = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = href;
  link.download = payload.fileName;
  link.click();
  setTimeout(() => URL.revokeObjectURL(href), 1000);
}

/**
 * Dual-layer Story Trajectory View ("Teaching Level / Monitor View"):
 * - Clean 4-stage visual overview (Input → Routing → Steps → Output)
 * - Scannable step-selectable flow rail + Prev/Next stepper
 * - Progressive disclosure inspector showing crisp Input → Decision/Action → Output
 * - Raw Audit JSON tucked behind secondary toggle + direct "Locate in Audit View" anchor
 */
export function StoryTrajectoryView({
  story,
  conversationTitle,
  onLocateInAudit,
  onBranchAndReplay,
  onUndoCheckpoint,
  onRevealPath,
  onExport,
}: StoryTrajectoryViewProps) {
  // 'routing' represents the initial decision/routing checkpoint before step 1.
  const [selectedNode, setSelectedNode] = useState<string>(() => story.steps[0]?.id ?? 'routing');
  const [exportOpen, setExportOpen] = useState(false);
  const [includeRawPayloads, setIncludeRawPayloads] = useState(false);
  const [exportStatus, setExportStatus] = useState('');
  const [undoingCheckpoint, setUndoingCheckpoint] = useState<string>();

  const nodeRefs = useRef<Map<string, HTMLButtonElement>>(new Map());

  useEffect(() => {
    setSelectedNode(story.steps[0]?.id ?? 'routing');
    setIncludeRawPayloads(false);
    setExportStatus('');
  }, [story.runId]);

  const orderedNodeIds = useMemo(() => ['input', 'routing', ...story.steps.map((s) => s.id)], [story.steps]);
  const effectiveSelectedNode = orderedNodeIds.includes(selectedNode) ? selectedNode : (orderedNodeIds[0] ?? 'input');
  const activeIndex = Math.max(0, orderedNodeIds.indexOf(effectiveSelectedNode));
  const selectedStep =
    effectiveSelectedNode === 'input' || effectiveSelectedNode === 'routing'
      ? undefined
      : story.steps.find((s) => s.id === effectiveSelectedNode);
  const answerStep = story.steps.find((s) => s.kind === 'answer');
  const toolSteps = story.steps.filter((s) => s.kind !== 'answer');

  const goRelative = (delta: -1 | 1) => {
    const next = orderedNodeIds[activeIndex + delta];
    if (next) setSelectedNode(next);
  };

  const selectAndFocusNode = (nodeId: string) => {
    setSelectedNode(nodeId);
    nodeRefs.current.get(nodeId)?.focus();
  };

  const handleListboxKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!orderedNodeIds.length) return;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      const next = orderedNodeIds[Math.min(orderedNodeIds.length - 1, activeIndex + 1)];
      if (next) selectAndFocusNode(next);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      const prev = orderedNodeIds[Math.max(0, activeIndex - 1)];
      if (prev) selectAndFocusNode(prev);
    } else if (event.key === 'Home') {
      event.preventDefault();
      const first = orderedNodeIds[0];
      if (first) selectAndFocusNode(first);
    } else if (event.key === 'End') {
      event.preventDefault();
      const last = orderedNodeIds[orderedNodeIds.length - 1];
      if (last) selectAndFocusNode(last);
    }
  };

  const setNodeRef = (id: string) => (el: HTMLButtonElement | null) => {
    if (el) nodeRefs.current.set(id, el);
    else nodeRefs.current.delete(id);
  };

  const handleExport = async (format: 'md' | 'sharegpt') => {
    const exportedAt = new Date().toISOString();
    const dateStamp = exportedAt.slice(0, 10);
    const safeTitle = conversationTitle ? redactExportText(conversationTitle, { limit: 120 }) : undefined;
    const slug = safeFileSlug(safeTitle, story.runId);
    const payload: StoryExportPayload =
      format === 'md'
        ? {
            format: 'md',
            fileName: `${slug}-story-${dateStamp}.md`,
            mimeType: 'text/markdown;charset=utf-8',
            content: exportStoryMarkdown(story, {
              exportedAt,
              conversationTitle,
              includeRawToolPayloads: includeRawPayloads,
            }),
            includeRawToolPayloads: includeRawPayloads,
          }
        : {
            format: 'sharegpt',
            fileName: `${slug}-sharegpt-${dateStamp}.json`,
            mimeType: 'application/json;charset=utf-8',
            content:
              JSON.stringify(
                exportStoryShareGPT(story, {
                  exportedAt,
                  conversationTitle,
                  includeRawToolPayloads: includeRawPayloads,
                }),
                null,
                2,
              ) + '\n',
            includeRawToolPayloads: includeRawPayloads,
          };
    try {
      if (onExport) await onExport(payload);
      else triggerDownload(payload);
      setExportStatus(format === 'md' ? '已导出脱敏 Markdown 故事。' : '已导出脱敏 ShareGPT JSON。');
    } catch {
      setExportStatus('导出失败，请重试。');
    }
  };

  const handleUndo = async (change: StoryFileChange) => {
    if (!change.checkpointId || !onUndoCheckpoint || undoingCheckpoint) return;
    setUndoingCheckpoint(change.checkpointId);
    try {
      await onUndoCheckpoint(change.checkpointId, change);
    } finally {
      setUndoingCheckpoint(undefined);
    }
  };

  const activeStage: 'input' | 'routing' | 'steps' | 'output' =
    effectiveSelectedNode === 'input'
      ? 'input'
      : effectiveSelectedNode === 'routing'
        ? 'routing'
        : selectedStep?.kind === 'answer'
          ? 'output'
          : 'steps';

  return (
    <section className="story-trajectory" aria-label="故事轨迹视图">
      {/* Top 4-stage visual teaching/monitor overview strip */}
      <div className="story-stage-rail" role="group" aria-label="执行阶段流程">
        <button
          type="button"
          className={`story-stage-chip${activeStage === 'input' ? ' is-active' : ''}`}
          aria-pressed={effectiveSelectedNode === 'input'}
          onClick={() => setSelectedNode('input')}
        >
          <span className="story-stage-index">1</span>
          <span className="story-stage-label">输入</span>
        </button>
        <ArrowRight size={13} className="story-stage-arrow" aria-hidden="true" />
        <button
          type="button"
          className={`story-stage-chip${activeStage === 'routing' ? ' is-active' : ''}`}
          aria-pressed={effectiveSelectedNode === 'routing'}
          onClick={() => setSelectedNode('routing')}
        >
          <span className="story-stage-index">2</span>
          <span className="story-stage-label">决策路由</span>
        </button>
        <ArrowRight size={13} className="story-stage-arrow" aria-hidden="true" />
        <button
          type="button"
          className={`story-stage-chip${activeStage === 'steps' ? ' is-active' : ''}`}
          aria-pressed={activeStage === 'steps'}
          disabled={!toolSteps.length}
          onClick={() => toolSteps[0] && setSelectedNode(toolSteps[0].id)}
        >
          <span className="story-stage-index">3</span>
          <span className="story-stage-label">{withNames('工具执行（{0}）', [String(toolSteps.length)])}</span>
        </button>
        <ArrowRight size={13} className="story-stage-arrow" aria-hidden="true" />
        <button
          type="button"
          className={`story-stage-chip${activeStage === 'output' ? ' is-active' : ''}`}
          aria-pressed={activeStage === 'output'}
          disabled={!answerStep}
          onClick={() => answerStep && setSelectedNode(answerStep.id)}
        >
          <span className="story-stage-index">4</span>
          <span className="story-stage-label">最终输出</span>
        </button>
      </div>

      {/* Calm summary metrics + action bar */}
      <header className="story-header">
        <div className="story-metrics">
          <strong className="story-compact-summary">{story.summary.compactText}</strong>
          {story.incomplete && <span className="story-pill is-warning">记录可能不完整</span>}
        </div>
        <div className="story-actions">
          {onBranchAndReplay && (
            <button
              type="button"
              className="button subtle tiny"
              onClick={() =>
                onBranchAndReplay({
                  runId: story.runId,
                  workflowId: story.workflowId,
                  stepId: selectedStep?.id,
                })
              }
            >
              <GitBranch size={13} aria-hidden="true" />
              从此步分支重放
            </button>
          )}
          <button
            type="button"
            className="button subtle tiny"
            aria-expanded={exportOpen}
            onClick={() => setExportOpen((value) => !value)}
          >
            <Download size={13} aria-hidden="true" />
            导出故事
          </button>
          {onLocateInAudit && (
            <button
              type="button"
              className="button quiet tiny"
              onClick={() => onLocateInAudit({ auditRowKey: selectedStep?.auditRowKey, stepId: selectedStep?.id })}
            >
              在审计视图中定位
            </button>
          )}
        </div>
      </header>

      {exportOpen && (
        <div className="story-export-panel" role="region" aria-label="导出故事轨迹">
          <p className="quiet-text">
            导出文件会自动将主目录路径替换为 <code>~</code> 并脱敏凭据；默认省略原始工具参数与输出。
          </p>
          <label className="story-export-optin">
            <input
              type="checkbox"
              checked={includeRawPayloads}
              onChange={(event) => setIncludeRawPayloads(event.target.checked)}
            />
            <span>包含脱敏后的原始工具参数与输出（默认省略）</span>
          </label>
          <div className="story-export-buttons">
            <button type="button" className="button secondary tiny" onClick={() => void handleExport('md')}>
              导出 Markdown 故事
            </button>
            <button type="button" className="button secondary tiny" onClick={() => void handleExport('sharegpt')}>
              导出 ShareGPT JSON
            </button>
          </div>
          {exportStatus && (
            <p className="quiet-text" role="status">
              {exportStatus}
            </p>
          )}
        </div>
      )}

      {/* Teaching Level / Monitor Split: Left step flow rail + Right selected-node Input→Decision→Output inspector */}
      <div className="story-workspace">
        <nav className="story-step-rail" aria-label="步骤节点列表">
          <div className="story-stepper-bar">
            <span className="story-stepper-label">
              {withNames('节点 {0} / {1}', [String(activeIndex + 1), String(orderedNodeIds.length)])}
            </span>
            <div className="story-stepper-buttons">
              <button
                type="button"
                className="icon-button tiny"
                aria-label="上一步"
                disabled={activeIndex <= 0}
                onClick={() => goRelative(-1)}
              >
                <ChevronLeft size={14} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="icon-button tiny"
                aria-label="下一步"
                disabled={activeIndex >= orderedNodeIds.length - 1}
                onClick={() => goRelative(1)}
              >
                <ChevronRight size={14} aria-hidden="true" />
              </button>
            </div>
          </div>

          <div role="listbox" aria-label="轨迹步骤" onKeyDown={handleListboxKeyDown}>
            <button
              ref={setNodeRef('input')}
              type="button"
              role="option"
              tabIndex={effectiveSelectedNode === 'input' ? 0 : -1}
              className="story-node-item"
              data-kind="input"
              aria-selected={effectiveSelectedNode === 'input'}
              onClick={() => setSelectedNode('input')}
            >
              <span className="story-node-badge">
                <MessageSquareText size={14} aria-hidden="true" />
              </span>
              <span className="story-node-copy">
                <span className="story-node-title">任务输入</span>
                {story.userPrompt ? (
                  <span className="story-node-sub" translate="no">
                    {story.userPrompt.slice(0, 48)}
                  </span>
                ) : (
                  <span className="story-node-sub">当前对话请求</span>
                )}
              </span>
            </button>

            <button
              ref={setNodeRef('routing')}
              type="button"
              role="option"
              tabIndex={effectiveSelectedNode === 'routing' ? 0 : -1}
              className="story-node-item"
              data-kind="routing"
              aria-selected={effectiveSelectedNode === 'routing'}
              onClick={() => setSelectedNode('routing')}
            >
              <span className="story-node-badge">
                <Compass size={14} aria-hidden="true" />
              </span>
              <span className="story-node-copy">
                <span className="story-node-title">路由决策</span>
                <span className="story-node-sub" translate="no">
                  {story.routeDecision.executorLabel} · {story.routeDecision.model}
                </span>
              </span>
              <span className="story-node-pill">{routeSourceLabels[story.routeDecision.source]}</span>
            </button>

            {story.steps.map((step) => {
              const dur = formatStoryDuration(step.durationMs);
              return (
                <button
                  ref={setNodeRef(step.id)}
                  type="button"
                  role="option"
                  key={step.id}
                  tabIndex={effectiveSelectedNode === step.id ? 0 : -1}
                  className="story-node-item"
                  data-kind={step.kind}
                  data-status={step.status}
                  aria-selected={effectiveSelectedNode === step.id}
                  onClick={() => setSelectedNode(step.id)}
                >
                  <span className="story-node-badge">
                    <StepKindIcon kind={step.kind} />
                  </span>
                  <span className="story-node-copy">
                    <span className="story-node-title">
                      <span translate="no">{step.index}.</span> <span>{step.title}</span>
                    </span>
                    <span className="story-node-sub">
                      <span>{kindLabels[step.kind]}</span>
                      <span> · {statusLabels[step.status]}</span>
                      {dur ? <span> · {dur}</span> : null}
                    </span>
                  </span>
                  <span className="story-node-dot" data-status={step.status} aria-hidden="true" />
                </button>
              );
            })}
          </div>
        </nav>

        <article className="story-inspector" aria-label="当前节点详情">
          {effectiveSelectedNode === 'input' ? (
            <div className="story-inspector-body">
              <div className="story-inspector-head">
                <span className="story-kind-tag">任务输入</span>
                <h4>你发出的原始请求</h4>
              </div>
              <div className="story-io-grid">
                <section className="story-io-block">
                  <h5>输入内容</h5>
                  {story.userPrompt ? <p translate="no">{story.userPrompt}</p> : <p>当前对话消息</p>}
                </section>
                <section className="story-io-block">
                  <h5>下一步流转</h5>
                  <p>{story.routeDecision.headline}</p>
                </section>
              </div>
            </div>
          ) : effectiveSelectedNode === 'routing' ? (
            <div className="story-inspector-body">
              <div className="story-inspector-head">
                <span className="story-kind-tag">决策路由</span>
                <h4>{story.routeDecision.headline}</h4>
              </div>
              <div className="story-io-grid">
                <section className="story-io-block">
                  <h5>输入</h5>
                  {story.userPrompt ? <p translate="no">{story.userPrompt}</p> : <p>当前对话消息</p>}
                </section>
                <section className="story-io-block">
                  <h5>路由判断</h5>
                  <div className="story-route-tags">
                    <span className="story-pill">{routeSourceLabels[story.routeDecision.source]}</span>
                    {story.routeDecision.layaSignals.map((signal) => (
                      <span key={signal} className="story-pill">
                        {signal}
                      </span>
                    ))}
                  </div>
                  {story.routeDecision.reasons.length > 0 && (
                    <ul className="story-reason-list">
                      {story.routeDecision.reasons.map((reason, idx) => (
                        <li key={idx}>{reason}</li>
                      ))}
                    </ul>
                  )}
                  {story.routeDecision.warnings.length > 0 && (
                    <ul className="story-warning-list">
                      {story.routeDecision.warnings.map((warning, idx) => (
                        <li key={idx}>{warning}</li>
                      ))}
                    </ul>
                  )}
                </section>
                <section className="story-io-block">
                  <h5>选定执行器</h5>
                  <p translate="no">
                    {story.routeDecision.executorLabel} · <code>{story.routeDecision.model}</code>
                    {story.routeDecision.effort ? ` · ${story.routeDecision.effort}` : ''}
                  </p>
                </section>
              </div>
            </div>
          ) : selectedStep ? (
            <div className="story-inspector-body">
              <div className="story-inspector-head">
                <span className="story-kind-tag" data-kind={selectedStep.kind}>
                  {kindLabels[selectedStep.kind]}
                </span>
                <h4>
                  <span translate="no">{selectedStep.index}.</span> <span>{selectedStep.title}</span>
                </h4>
                <span className="story-status-tag" data-status={selectedStep.status}>
                  {statusLabels[selectedStep.status]}
                </span>
              </div>

              <div className="story-io-grid">
                <section className="story-io-block">
                  <h5>输入</h5>
                  <p>{selectedStep.inputSummary}</p>
                </section>
                <section className="story-io-block">
                  <h5>执行动作</h5>
                  <p>{selectedStep.actionSummary}</p>
                </section>
                <section className="story-io-block">
                  <h5>输出</h5>
                  <p translate={selectedStep.outputIsRaw ? 'no' : undefined}>{selectedStep.outputSummary}</p>
                </section>
              </div>

              <div className="story-inspector-actions">
                {onLocateInAudit && selectedStep.auditRowKey && (
                  <button
                    type="button"
                    className="button secondary tiny"
                    onClick={() => onLocateInAudit({ auditRowKey: selectedStep.auditRowKey, stepId: selectedStep.id })}
                  >
                    在审计视图中定位
                  </button>
                )}
                {onBranchAndReplay && (
                  <button
                    type="button"
                    className="button subtle tiny"
                    onClick={() =>
                      onBranchAndReplay({
                        runId: story.runId,
                        workflowId: story.workflowId,
                        stepId: selectedStep.id,
                      })
                    }
                  >
                    <GitBranch size={13} aria-hidden="true" />
                    从此步分支重放
                  </button>
                )}
              </div>

              {selectedStep.rawAuditDetail && (
                <details className="story-raw-audit">
                  <summary>底层审计记录（已脱敏）</summary>
                  <pre translate="no">{selectedStep.rawAuditDetail}</pre>
                </details>
              )}
            </div>
          ) : (
            <p className="quiet-text">请选择左侧任意步骤节点以查看详情。</p>
          )}
        </article>
      </div>

      {/* Collapsible Sources & File Changes Cards */}
      {(story.sources.length > 0 || story.fileChanges.length > 0) && (
        <div className="story-artifacts-grid">
          {story.sources.length > 0 && (
            <section className="story-artifact-card" aria-label="参考来源">
              <h4>{withNames('参考来源（{0}）', [String(story.sources.length)])}</h4>
              <ul className="story-source-list">
                {story.sources.map((source) => (
                  <li key={source.id}>
                    {source.kind === 'web' && /^https?:\/\//i.test(source.location) ? (
                      <a
                        href={source.location}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="story-source-link"
                        translate="no"
                      >
                        <ExternalLink size={12} aria-hidden="true" />
                        {source.label}
                      </a>
                    ) : (source.kind === 'file' || source.kind === 'doc') && onRevealPath ? (
                      <button
                        type="button"
                        className="text-button story-source-link"
                        translate="no"
                        onClick={() => onRevealPath(source.path ?? source.location)}
                      >
                        <FileText size={12} aria-hidden="true" />
                        {source.location}
                      </button>
                    ) : (
                      <span className="story-source-link" translate={source.kind === 'memory' ? undefined : 'no'}>
                        {source.label}
                      </span>
                    )}
                  </li>
                ))}
              </ul>
            </section>
          )}

          {story.fileChanges.length > 0 && (
            <section className="story-artifact-card" aria-label="文件变更">
              <h4>{withNames('文件变更（{0}）', [String(story.fileChanges.length)])}</h4>
              <ul className="story-file-list">
                {story.fileChanges.map((change) => (
                  <li key={change.path} className="story-file-row">
                    <FileCode2 size={13} aria-hidden="true" />
                    <span className="story-file-path" translate="no">
                      {change.displayPath}
                    </span>
                    <span className="story-pill">{fileActionLabels[change.action]}</span>
                    {change.verified && <span className="story-pill is-verified">已核验</span>}
                    {change.checkpointId && onUndoCheckpoint && (
                      <button
                        type="button"
                        className="button quiet tiny story-undo-file"
                        disabled={undoingCheckpoint === change.checkpointId}
                        aria-label={withNames('撤销文件变更：{0}', [change.displayPath])}
                        data-names
                        onClick={() => void handleUndo(change)}
                      >
                        <RotateCcw size={12} aria-hidden="true" />
                        {undoingCheckpoint === change.checkpointId ? '撤销中…' : '撤销'}
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
      )}
    </section>
  );
}
