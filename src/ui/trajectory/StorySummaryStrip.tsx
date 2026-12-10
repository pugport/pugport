import { useMemo } from 'react';
import { ChevronRight, GitBranch } from 'lucide-react';
import { deriveStoryTrajectory, type StoryTrajectory } from '../../shared/story-trajectory';
import type { RunEvent, RunRecord, Workflow } from '../../shared/types';
import { translateInterfaceText, withNames } from '../i18n';

export type StorySummaryStripProps = {
  story?: StoryTrajectory;
  run?: RunRecord;
  workflow?: Workflow;
  auditEvents?: readonly RunEvent[];
  userInput?: string;
  executorLabel?: string;
  expanded?: boolean;
  onOpenStory?: (runId: string) => void;
};

/**
 * Compact clickable summary strip mounted beneath an assistant reply:
 *   "6 步 · 读了 3 个来源 · 改了 2 个文件 · 42 秒 · $0.03"
 */
export function StorySummaryStrip({
  story: providedStory,
  run,
  workflow,
  auditEvents,
  userInput,
  executorLabel,
  expanded = false,
  onOpenStory,
}: StorySummaryStripProps) {
  const story = useMemo(() => {
    if (providedStory) return providedStory;
    if (!run) return undefined;
    return deriveStoryTrajectory({ run, workflow, auditEvents, userInput, executorLabel });
  }, [providedStory, run, workflow, auditEvents, userInput, executorLabel]);

  if (!story || story.summary.stepCount === 0) return null;

  const tone =
    story.status === 'failed' || story.summary.failedStepCount > 0
      ? 'failed'
      : story.status === 'running' || story.status === 'queued'
        ? 'running'
        : 'completed';

  return (
    <button
      type="button"
      className="story-summary-strip"
      data-status={tone}
      aria-expanded={expanded}
      aria-label={withNames('查看执行故事轨迹：{0}', [translateInterfaceText(story.summary.compactText)])}
      data-names
      onClick={() => onOpenStory?.(story.runId)}
    >
      <GitBranch size={13} className="story-summary-strip-icon" aria-hidden="true" />
      <span className="story-summary-strip-dot" data-status={tone} aria-hidden="true" />
      <span className="story-summary-strip-text">{story.summary.compactText}</span>
      <ChevronRight size={13} className="story-summary-strip-chevron" aria-hidden="true" />
    </button>
  );
}
