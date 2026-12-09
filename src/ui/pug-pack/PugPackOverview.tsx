import { useMemo } from 'react';
import type { Conversation, Project, RunRecord, Workflow } from '../../shared/types';
import { taskListProgress, taskListStateLabels, type TaskListItem, type TaskListState } from '../../shared/swarm';
import { delegationProgress } from '../DelegationProgress';
import type { SwarmMemberView, SwarmPlanView } from '../SwarmWorkspace';
import { WorkflowElapsed } from '../WorkflowElapsed';
import { PugAvatarTile, PugPackClusterSprite, PugPixelSprite } from './PugPixelAvatars';
import { pugMemberTone } from './pug-pack-types';
import { getPugPackTemplates, type PugPackTemplate } from './pug-pack-templates';
import type { PugAssignment } from './pug-roster';

const GOAL_PREVIEW_LIMIT = 320;
const RECENT_FINISHED_LIMIT = 5;

export function PugPackTemplatePicker({
  projectScope,
  onPickTemplate,
  disabled,
}: {
  projectScope?: Project['scope'];
  onPickTemplate: (template: PugPackTemplate) => void;
  disabled?: boolean;
}) {
  const templates = getPugPackTemplates(projectScope);
  return (
    <section className="pug-template-section" aria-label="狗群模式模板">
      <header className="pug-template-header">
        <PugPackClusterSprite scale={2} />
        <div>
          <h3>从模板开始</h3>
          <p>选一个模板会先填进输入框，补上你的具体需求后再发送。</p>
        </div>
      </header>
      <div className="pug-template-grid">
        {templates.map((template) => (
          <button
            key={template.id}
            type="button"
            className="pug-template-card"
            disabled={disabled}
            onClick={() => onPickTemplate(template)}
          >
            <span className="pug-template-pugs" aria-hidden="true">
              {template.archetypes.map((archetype, index) => (
                <PugPixelSprite key={`${archetype}:${index}`} archetype={archetype} scale={1} />
              ))}
            </span>
            <strong>{template.title}</strong>
            <span>{template.subtitle}</span>
          </button>
        ))}
      </div>
    </section>
  );
}

/** One public line about what a member is doing: its own checkpoint, then the tool it is using, then its report. */
function MemberActivity({ member, runs }: { member: SwarmMemberView; runs: readonly RunRecord[] }) {
  const progress = delegationProgress(member.workflow, runs);
  if (progress.progress)
    return (
      <span className="pug-running-activity" translate="no">
        {progress.progress}
      </span>
    );
  if (progress.tool && pugMemberTone(member) === 'running')
    return (
      <span className="pug-running-activity">
        正在使用 <code translate="no">{progress.tool}</code>
      </span>
    );
  if (progress.judgment)
    return (
      <span className="pug-running-activity" translate={progress.judgmentByAgent ? 'no' : undefined}>
        {progress.judgment}
      </span>
    );
  return <span className="pug-running-activity">{member.status}</span>;
}

function RunningRow({
  member,
  roster,
  runs,
  onOpenMember,
}: {
  member: SwarmMemberView;
  roster: ReadonlyMap<string, PugAssignment>;
  runs: RunRecord[];
  onOpenMember: (memberId: string) => void;
}) {
  const assignment = roster.get(member.id);
  return (
    <li>
      <button type="button" className="pug-running-row" onClick={() => onOpenMember(member.id)}>
        <PugAvatarTile
          archetype={assignment?.archetype}
          collar={assignment?.collar}
          tileLight={assignment?.tileLight}
          tileDark={assignment?.tileDark}
          scale={2}
          status={pugMemberTone(member)}
        />
        <span className="pug-running-info">
          <span className="pug-running-top">
            <strong translate="no">{member.role}</strong>
            <WorkflowElapsed workflow={member.workflow} runs={runs} />
          </span>
          <MemberActivity member={member} runs={runs} />
          <span className="pug-running-foot">
            <span translate="no">{member.executor}</span>
          </span>
        </span>
      </button>
    </li>
  );
}

type SubtaskRow = {
  id: string;
  title: string;
  kind?: TaskListItem['kind'];
  state: TaskListState;
  owner?: SwarmMemberView;
};

const memberTaskState = (member: SwarmMemberView): TaskListState => {
  const tone = pugMemberTone(member);
  return tone === 'running' ? 'running' : tone === 'waiting' ? 'queued' : tone === 'done' ? 'done' : 'failed';
};

/**
 * The coordinator's task list with the member working on each item; without one, the delegated members themselves.
 * Read-only scouts and reviewers are marked 只读; a worker that declared files is marked 改文件.
 */
function subtaskRows(
  root: SwarmMemberView | undefined,
  workflows: readonly Workflow[],
  members: readonly SwarmMemberView[],
  plan?: SwarmPlanView,
): SubtaskRow[] {
  const owner =
    root &&
    workflows
      .filter((task) => root.workflowIds.includes(task.id) && task.taskList?.items.length)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .at(-1);
  if (root && owner?.taskList) {
    const linked = members.filter((member) => member.parentId === root.id);
    return taskListProgress(owner.taskList.items, linked).map(({ id, title, kind, state, member }) => ({
      id,
      title,
      kind,
      state,
      ...(member ? { owner: member } : {}),
    }));
  }
  if (plan?.rows.length) return plan.rows.map(({ id, title, kind, state }) => ({ id, title, kind, state }));
  return members
    .filter((member) => member.depth > 0)
    .map((member) => {
      const delegation = member.workflow.delegation;
      const kind: TaskListItem['kind'] | undefined =
        delegation?.role === 'scout' || delegation?.role === 'reviewer'
          ? 'read'
          : delegation?.scope?.length
            ? 'write'
            : undefined;
      return {
        id: member.id,
        title: member.task.replace(/\s+/g, ' ').trim(),
        ...(kind ? { kind } : {}),
        state: memberTaskState(member),
        owner: member,
      };
    });
}

export function PugPackOverview({
  conversation,
  project,
  runs,
  workflows,
  members,
  roster,
  plan,
  saved,
  loading,
  onOpenMember,
  onInspect,
  onPickTemplate,
  templateDisabled = false,
}: {
  conversation: Conversation;
  project?: Project;
  runs: RunRecord[];
  workflows: Workflow[];
  members: SwarmMemberView[];
  roster: ReadonlyMap<string, PugAssignment>;
  plan?: SwarmPlanView;
  saved?: string;
  loading: boolean;
  onOpenMember: (memberId: string) => void;
  onInspect: (runId: string) => void;
  onPickTemplate?: (template: PugPackTemplate) => void;
  templateDisabled?: boolean;
}) {
  const root = members.find((member) => !member.parentId) ?? members[0];
  const active = members.filter((member) => {
    const tone = pugMemberTone(member);
    return tone === 'running' || tone === 'waiting';
  });
  const recent = useMemo(
    () =>
      active.length
        ? []
        : members
            .filter((member) => {
              const tone = pugMemberTone(member);
              return tone === 'done' || tone === 'stopped';
            })
            .sort((a, b) => b.workflow.updatedAt.localeCompare(a.workflow.updatedAt))
            .slice(0, RECENT_FINISHED_LIMIT),
    [active.length, members],
  );
  const subtasks = useMemo(() => subtaskRows(root, workflows, members, plan), [root, workflows, members, plan]);
  const subtasksDone = subtasks.filter((row) => row.state === 'done').length;

  if (members.length === 0) {
    if (!loading && onPickTemplate)
      return (
        <div className="pug-overview" data-conversation-id={conversation.id}>
          <PugPackTemplatePicker
            projectScope={project?.scope}
            disabled={templateDisabled}
            onPickTemplate={onPickTemplate}
          />
        </div>
      );
    return (
      <div className="pug-overview" data-conversation-id={conversation.id}>
        <p className="pug-empty-note">{loading ? '正在读取狗群成员…' : '狗群里还没有成员'}</p>
      </div>
    );
  }

  const rootAssignment = root && roster.get(root.id);
  const goal = root?.task.trim() ?? '';
  const longGoal = goal.length > GOAL_PREVIEW_LIMIT;

  return (
    <div className="pug-overview" data-conversation-id={conversation.id}>
      {root && (
        <section className="pug-goal-card" aria-label="当前目标">
          <div className="pug-goal-head">
            <PugAvatarTile
              archetype={rootAssignment?.archetype ?? 'lead'}
              collar={rootAssignment?.collar}
              tileLight={rootAssignment?.tileLight}
              tileDark={rootAssignment?.tileDark}
              scale={2}
              status={pugMemberTone(root)}
            />
            <div className="pug-goal-head-text">
              <span className="pug-goal-kicker">当前目标</span>
              {longGoal ? (
                <details>
                  <summary className="pug-goal-prompt" translate="no">
                    {`${goal.slice(0, GOAL_PREVIEW_LIMIT)}…`}
                  </summary>
                  <p className="pug-goal-prompt" translate="no">
                    {goal}
                  </p>
                </details>
              ) : (
                <p className="pug-goal-prompt" translate="no">
                  {goal}
                </p>
              )}
            </div>
          </div>
          <div className="pug-goal-meta">
            <span className="pug-goal-stat">{root.status}</span>
            <WorkflowElapsed workflow={root.workflow} runs={runs} className="pug-goal-stat" />
            <span className="pug-goal-stat">{members.length === 1 ? '1 位成员' : `${members.length} 位成员`}</span>
            {active.length > 0 && <span className="pug-goal-stat">{`${active.length} 位进行中`}</span>}
            {saved && <span className="pug-goal-stat saved">{saved}</span>}
          </div>
        </section>
      )}
      <div className="pug-overview-grid">
        <section className="pug-overview-section" aria-label="正在运行">
          <div className="pug-section-head">
            <h3>正在运行</h3>
            {active.length > 0 && <span>{`${active.length} 位进行中`}</span>}
          </div>
          {!active.length && <p className="pug-empty-note">目前没有成员在运行</p>}
          <ul className="pug-running-list">
            {(active.length ? active : recent).map((member) => (
              <RunningRow key={member.id} member={member} roster={roster} runs={runs} onOpenMember={onOpenMember} />
            ))}
          </ul>
        </section>
        <section className="pug-overview-section" aria-label="子任务进度">
          <div className="pug-section-head">
            <h3>子任务进度</h3>
            {subtasks.length > 0 && (
              <span>
                {subtasksDone}/{subtasks.length} 完成
              </span>
            )}
          </div>
          {!subtasks.length && <p className="pug-empty-note">还没有分出子任务</p>}
          <ul className="pug-subtask-list">
            {subtasks.map((row) => {
              const owner = row.owner;
              const assignment = owner && roster.get(owner.id);
              return (
                <li key={row.id} className={`pug-subtask-row ${row.state}`}>
                  <span
                    className={`pug-subtask-dot ${row.state}`}
                    role="img"
                    aria-label={taskListStateLabels[row.state]}
                    title={taskListStateLabels[row.state]}
                  />
                  <span className="pug-subtask-title" title={row.title} translate="no">
                    {row.title}
                  </span>
                  {row.kind && <span className="pug-subtask-kind">{row.kind === 'write' ? '改文件' : '只读'}</span>}
                  {owner && (
                    <button
                      type="button"
                      className="pug-subtask-owner"
                      title={owner.role}
                      data-names
                      onClick={() => onOpenMember(owner.id)}
                    >
                      <PugPixelSprite
                        archetype={assignment?.archetype ?? 'helper'}
                        collar={assignment?.collar}
                        scale={1}
                      />
                      <span translate="no">{owner.role}</span>
                    </button>
                  )}
                  {owner?.run && (
                    <button type="button" className="pug-subtask-link" onClick={() => onInspect(owner.run!.id)}>
                      查看轨迹
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      </div>
    </div>
  );
}
