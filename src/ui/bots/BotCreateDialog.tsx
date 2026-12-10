import { ArrowLeft, X } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent, type KeyboardEvent, type ReactNode } from 'react';
import { builtinAgentPresets, type AgentPreset } from '../../shared/agent-presets';
import {
  botLimits,
  builtinBotTemplates,
  type BotAvatarId,
  type BotCreateInput,
  type BotTemplate,
  type BotTemplateId,
  type BotTrigger,
} from '../../shared/bots';
import type { RoutineSchedule } from '../../shared/scheduled-tasks';
import { BotAvatarPicker, BotPugAvatar } from './BotAvatar';
import { BotSwitch } from './BotsSidebarSection';

export type BotCreateProjectOption = { id: string; name: string; path: string };
export type BotPresetOption = Pick<AgentPreset, 'id' | 'name' | 'permissionMode'>;

export type BotCreateDialogProps = {
  open: boolean;
  templates?: readonly BotTemplate[];
  presets?: readonly BotPresetOption[];
  projects?: readonly BotCreateProjectOption[];
  slackConnected?: boolean;
  /** A starter picked in the sidebar: shown selected and focused, so one more click creates it. */
  initialTemplateId?: BotTemplateId;
  busy?: boolean;
  error?: string;
  onCreate: (input: BotCreateInput) => Promise<void> | void;
  onClose: () => void;
};

const weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
const builtinPresetIds = new Set(builtinAgentPresets.map((preset) => preset.id));
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** Keyboard arrow-key navigation helper for roving-tabindex radio groups. */
export function moveSegmentedRadio<T extends string>(
  event: KeyboardEvent<HTMLButtonElement>,
  options: readonly T[],
  current: T,
  onSelect: (value: T) => void,
) {
  let delta = 0;
  if (event.key === 'ArrowRight' || event.key === 'ArrowDown') delta = 1;
  else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') delta = -1;
  else return;
  event.preventDefault();
  const nextIndex = (options.indexOf(current) + delta + options.length) % options.length;
  const nextValue = options[nextIndex]!;
  onSelect(nextValue);
  const buttons = event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="radio"]');
  buttons?.[nextIndex]?.focus();
}

/** The active template a sidebar starter asked for; unknown or unavailable ids open the dialog unselected. */
export function starterTemplate(list: readonly BotTemplate[], id: BotTemplateId | undefined) {
  return id ? list.find((template) => template.id === id && template.availability === 'active') : undefined;
}

/**
 * A held Enter keeps repeating after focus lands on the preselected card; only a fresh press may activate it,
 * so opening the dialog from the keyboard never creates a Bot by itself.
 */
export function ignoreRepeatedActivation(event: KeyboardEvent<HTMLButtonElement>) {
  if (event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault();
}

/** The one permission pill a template card shows. */
export function templateAccessLabel(template: Pick<BotTemplate, 'access' | 'requireConfirmation'>) {
  if (template.access === 'draft-only') return '仅草稿';
  if (template.access === 'read-only') return '只读';
  return template.requireConfirmation ? '写入需确认' : '可写入';
}

function connectorBadge(template: BotTemplate) {
  return template.connectorRequired === 'calendar' ? '需连接日历 · 仅草稿' : '需连接邮箱 · 仅草稿';
}

/** Schedule type plus its time, weekday or interval inputs; shared by the create dialog and the detail view. */
export function BotScheduleFields({
  value,
  disabled,
  onChange,
}: {
  value: RoutineSchedule;
  disabled?: boolean;
  onChange: (schedule: RoutineSchedule) => void;
}) {
  const time = value.type === 'interval' ? '09:00' : value.time;
  return (
    <div className="bot-field-row">
      <label className="bot-field">
        <span>重复频率</span>
        <select
          value={value.type}
          disabled={disabled}
          onChange={(event) => {
            const type = event.target.value as RoutineSchedule['type'];
            onChange(
              type === 'interval'
                ? { type, hours: value.type === 'interval' ? value.hours : 6 }
                : type === 'weekly'
                  ? { type, time, weekday: value.type === 'weekly' ? value.weekday : 1 }
                  : { type, time },
            );
          }}
        >
          <option value="daily">每天</option>
          <option value="weekdays">工作日</option>
          <option value="weekly">每周</option>
          <option value="interval">每隔几小时</option>
        </select>
      </label>
      {value.type === 'weekly' && (
        <label className="bot-field">
          <span>星期</span>
          <select
            value={value.weekday}
            disabled={disabled}
            onChange={(event) => onChange({ ...value, weekday: Number(event.target.value) })}
          >
            {weekdays.map((day, index) => (
              <option key={day} value={index}>
                {day}
              </option>
            ))}
          </select>
        </label>
      )}
      {value.type === 'interval' ? (
        <label className="bot-field">
          <span>间隔（小时）</span>
          <input
            type="number"
            min={1}
            max={8760}
            required
            value={value.hours}
            disabled={disabled}
            onChange={(event) =>
              onChange({ type: 'interval', hours: Math.max(1, Math.min(8760, Number(event.target.value) || 1)) })
            }
          />
        </label>
      ) : (
        <label className="bot-field">
          <span>时间</span>
          <input
            type="time"
            required
            value={value.time}
            disabled={disabled}
            onChange={(event) => onChange({ ...value, time: event.target.value })}
          />
        </label>
      )}
    </div>
  );
}

export type ProjectChoice = { projectId: string; path: string };
const emptyProject: ProjectChoice = { projectId: '', path: '' };

/** Existing project or an absolute folder path; the server checks the path itself. */
export function BotProjectPicker({
  projects,
  value,
  disabled,
  onChange,
}: {
  projects: readonly BotCreateProjectOption[];
  value: ProjectChoice;
  disabled?: boolean;
  onChange: (value: ProjectChoice) => void;
}) {
  const custom = !value.projectId;
  return (
    <div className="bot-field-stack">
      {projects.length > 0 && (
        <label className="bot-field">
          <span>项目</span>
          <select
            value={value.projectId}
            disabled={disabled}
            onChange={(event) => onChange({ projectId: event.target.value, path: '' })}
          >
            {projects.map((project) => (
              <option key={project.id} value={project.id} translate="no">
                {project.name}
              </option>
            ))}
            <option value="">其他文件夹…</option>
          </select>
        </label>
      )}
      {custom && (
        <label className="bot-field">
          <span>文件夹路径</span>
          <input
            required
            value={value.path}
            disabled={disabled}
            placeholder="例如 /Users/me/Downloads"
            spellCheck={false}
            onChange={(event) => onChange({ projectId: '', path: event.target.value })}
          />
        </label>
      )}
    </div>
  );
}

const projectInput = (choice: ProjectChoice): Pick<BotCreateInput, 'projectId' | 'projectPath'> =>
  choice.projectId ? { projectId: choice.projectId } : { projectPath: choice.path.trim() };

type CustomDraft = {
  name: string;
  avatar: BotAvatarId;
  trigger: Exclude<BotTrigger, 'external'>;
  schedule: RoutineSchedule;
  presetId: string;
  permissionMode: 'read-only' | 'workspace-write';
  project: ProjectChoice;
  requireConfirmation: boolean;
  slackChannel: string;
  prompt: string;
};

function makeCustomDraft(roles: readonly BotPresetOption[], initialProject: ProjectChoice): CustomDraft {
  return {
    name: '',
    avatar: 'helper',
    trigger: 'schedule',
    schedule: { type: 'daily', time: '09:00' },
    presetId: roles[0]?.id ?? 'standard',
    permissionMode: roles[0]?.permissionMode ?? 'read-only',
    project: initialProject,
    requireConfirmation: true,
    slackChannel: '',
    prompt: '',
  };
}

export function BotCreateDialog({
  open,
  templates,
  presets,
  projects = [],
  slackConnected,
  initialTemplateId,
  busy,
  error,
  onCreate,
  onClose,
}: BotCreateDialogProps) {
  const modal = useRef<HTMLDialogElement>(null);
  const list = templates ?? builtinBotTemplates;
  const roles = presets ?? builtinAgentPresets;
  const firstProjectId = projects[0]?.id ?? '';
  const initialProject = (): ProjectChoice => (firstProjectId ? { projectId: firstProjectId, path: '' } : emptyProject);
  const [view, setView] = useState<'templates' | 'custom'>('templates');
  const [selected, setSelected] = useState<BotTemplateId | null>(null);
  const [project, setProject] = useState<ProjectChoice>(initialProject);
  const [slackChannel, setSlackChannel] = useState('');
  const [custom, setCustom] = useState<CustomDraft>(() => makeCustomDraft(roles, initialProject()));
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const [localError, setLocalError] = useState('');
  const locked = !!busy || submitting;
  const lockedRef = useRef(locked);
  lockedRef.current = locked;

  useEffect(() => {
    const dialog = modal.current;
    if (!open || !dialog) return;
    const previous = document.activeElement as HTMLElement | null;
    const defaultProj = firstProjectId ? { projectId: firstProjectId, path: '' } : emptyProject;
    const starter = starterTemplate(list, initialTemplateId);
    setView('templates');
    setSelected(starter?.id ?? null);
    setProject(defaultProj);
    setSlackChannel('');
    setCustom(makeCustomDraft(roles, defaultProj));
    setLocalError('');
    if (!dialog.open) dialog.showModal();
    const frame = starter
      ? requestAnimationFrame(() => {
          const card = dialog.querySelector<HTMLButtonElement>(
            `.bot-template-card[data-template="${CSS.escape(starter.id)}"]`,
          );
          card?.focus();
          card?.scrollIntoView({ block: 'nearest' });
        })
      : 0;
    return () => {
      if (frame) cancelAnimationFrame(frame);
      if (dialog.open) dialog.close();
      previous?.focus();
    };
  }, [open]);

  // If projects arrive asynchronously after dialog opens, pre-select the first project while user hasn't typed a path.
  useEffect(() => {
    if (!open || !firstProjectId) return;
    setProject((old) => (!old.projectId && !old.path ? { projectId: firstProjectId, path: '' } : old));
    setCustom((old) =>
      !old.project.projectId && !old.project.path ? { ...old, project: { projectId: firstProjectId, path: '' } } : old,
    );
  }, [open, firstProjectId]);

  const close = () => {
    if (!lockedRef.current) onClose();
  };

  async function submit(input: BotCreateInput) {
    if (submittingRef.current || busy) return;
    submittingRef.current = true;
    setSubmitting(true);
    setLocalError('');
    try {
      await onCreate(input);
    } catch (failure) {
      setLocalError(errorText(failure));
    } finally {
      submittingRef.current = false;
      setSubmitting(false);
    }
  }

  const chosen = list.find((template) => template.id === selected);
  const needsPanel = (template: BotTemplate) => !!template.requiresProject || template.trigger === 'slack';

  function pickTemplate(template: BotTemplate) {
    if (template.availability !== 'active' || locked) return;
    setLocalError('');
    if (!needsPanel(template)) {
      setSelected(template.id);
      void submit({ templateId: template.id });
      return;
    }
    setSelected((old) => (old === template.id ? null : template.id));
  }

  function submitTemplatePanel(event: FormEvent) {
    event.preventDefault();
    if (!chosen) return;
    if (chosen.requiresProject) void submit({ templateId: chosen.id, ...projectInput(project) });
    else void submit({ templateId: chosen.id, slackChannel: slackChannel.trim() || undefined });
  }

  const role = roles.find((preset) => preset.id === custom.presetId);
  const readOnlyLocked = role?.permissionMode === 'read-only' || custom.trigger === 'slack';
  const writable = !readOnlyLocked && custom.permissionMode === 'workspace-write';
  const patchCustom = (patch: Partial<CustomDraft>) => setCustom((old) => ({ ...old, ...patch }));

  function submitCustom(event: FormEvent) {
    event.preventDefault();
    const input: BotCreateInput = {
      name: custom.name.trim(),
      avatar: custom.avatar,
      trigger: custom.trigger,
      presetId: custom.presetId,
      permissionMode: writable ? 'workspace-write' : 'read-only',
    };
    if (custom.trigger === 'schedule') {
      input.schedule = custom.schedule;
      input.prompt = custom.prompt.trim();
    }
    if (custom.trigger === 'slack') input.slackChannel = custom.slackChannel.trim() || undefined;
    if (writable) {
      Object.assign(input, projectInput(custom.project));
      input.requireConfirmation = custom.requireConfirmation;
    }
    void submit(input);
  }

  const shownError = localError || error;
  let panel: ReactNode = null;
  if (chosen?.requiresProject) {
    panel = (
      <form className="bot-template-panel" onSubmit={submitTemplatePanel}>
        <BotProjectPicker projects={projects} value={project} disabled={locked} onChange={setProject} />
        <p className="bot-note">每次写入都会先请你确认；清理的文件只会移入废纸篓或回收站，不会永久删除。</p>
        <div className="bot-panel-actions">
          <button type="submit" className="bot-btn bot-btn-primary" disabled={locked}>
            创建 Bot
          </button>
        </div>
      </form>
    );
  } else if (chosen?.trigger === 'slack') {
    panel = (
      <form className="bot-template-panel" onSubmit={submitTemplatePanel}>
        <label className="bot-field">
          <span>Slack 频道 ID（可选）</span>
          <input
            value={slackChannel}
            maxLength={botLimits.slackChannel}
            disabled={locked}
            placeholder="留空则响应所有已配对的 @提及"
            spellCheck={false}
            onChange={(event) => setSlackChannel(event.target.value)}
          />
        </label>
        <p className="bot-note">始终只读运行，并自动隔离第三方消息内容。</p>
        {slackConnected === false && <p className="bot-hint">Slack 尚未连接；创建后可在设置中连接，连接前不会响应。</p>}
        <div className="bot-panel-actions">
          <button type="submit" className="bot-btn bot-btn-primary" disabled={locked}>
            创建 Bot
          </button>
        </div>
      </form>
    );
  }

  return (
    <dialog
      ref={modal}
      className="bot-dialog"
      aria-labelledby="bot-dialog-title"
      aria-busy={locked || undefined}
      onCancel={(event) => {
        event.preventDefault();
        close();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) close();
      }}
    >
      {open && (
        <div className="bot-dialog-body">
          <header className="bot-dialog-header">
            {view === 'custom' && (
              <button
                type="button"
                className="bot-icon-btn"
                aria-label="返回模板"
                title="返回模板"
                disabled={locked}
                onClick={() => setView('templates')}
              >
                <ArrowLeft size={16} aria-hidden="true" />
              </button>
            )}
            <div className="bot-dialog-titles">
              <h2 id="bot-dialog-title">{view === 'templates' ? '新建 Bot' : '自定义 Bot'}</h2>
              <p>{view === 'templates' ? '从模板开始，几秒就能就绪。' : '自己设定触发方式、角色和权限。'}</p>
            </div>
            <button type="button" className="bot-icon-btn" aria-label="关闭" disabled={locked} onClick={close}>
              <X size={16} aria-hidden="true" />
            </button>
          </header>

          {shownError && (
            <div className="bot-alert" role="alert">
              {shownError}
            </div>
          )}

          {view === 'templates' ? (
            <>
              <div className="bot-template-grid" role="list">
                {list.map((template) => {
                  const active = template.availability === 'active';
                  const isSelected = selected === template.id;
                  return (
                    <div role="listitem" key={template.id} className="bot-template-cell">
                      <button
                        type="button"
                        className={`bot-template-card${isSelected ? ' is-selected' : ''}${active ? '' : ' is-stub'}`}
                        aria-disabled={active ? undefined : true}
                        aria-pressed={active && needsPanel(template) ? isSelected : undefined}
                        aria-busy={isSelected && submitting && !needsPanel(template) ? true : undefined}
                        tabIndex={active ? undefined : -1}
                        data-template={template.id}
                        disabled={active && locked}
                        onKeyDown={ignoreRepeatedActivation}
                        onClick={() => pickTemplate(template)}
                      >
                        <BotPugAvatar avatar={template.avatar} scale={2} />
                        <span className="bot-template-name">{template.name}</span>
                        <span className="bot-template-desc">{template.description}</span>
                        <span className={`bot-pill${active ? '' : ' bot-pill-muted'}`}>
                          {active ? templateAccessLabel(template) : connectorBadge(template)}
                        </span>
                      </button>
                    </div>
                  );
                })}
              </div>
              {panel}
              <footer className="bot-dialog-footer">
                <button
                  type="button"
                  className="bot-btn bot-btn-ghost"
                  disabled={locked}
                  onClick={() => {
                    setSelected(null);
                    setLocalError('');
                    setView('custom');
                  }}
                >
                  自定义 Bot
                </button>
              </footer>
            </>
          ) : (
            <form className="bot-custom-form" onSubmit={submitCustom}>
              <fieldset disabled={locked}>
                <label className="bot-field">
                  <span>名称</span>
                  <input
                    autoFocus
                    required
                    maxLength={botLimits.name}
                    value={custom.name}
                    onChange={(event) => patchCustom({ name: event.target.value })}
                  />
                </label>
                <div className="bot-field">
                  <span>头像</span>
                  <BotAvatarPicker value={custom.avatar} onChange={(avatar) => patchCustom({ avatar })} />
                </div>
                <div className="bot-field-row">
                  <label className="bot-field">
                    <span>触发方式</span>
                    <select
                      value={custom.trigger}
                      onChange={(event) => patchCustom({ trigger: event.target.value as CustomDraft['trigger'] })}
                    >
                      <option value="schedule">定时</option>
                      <option value="slack">Slack 提及</option>
                    </select>
                  </label>
                  <label className="bot-field">
                    <span>角色</span>
                    <select
                      value={custom.presetId}
                      onChange={(event) => {
                        const next = roles.find((preset) => preset.id === event.target.value);
                        patchCustom({
                          presetId: event.target.value,
                          permissionMode: next?.permissionMode === 'read-only' ? 'read-only' : custom.permissionMode,
                        });
                      }}
                    >
                      {roles.map((preset) => (
                        <option
                          key={preset.id}
                          value={preset.id}
                          translate={builtinPresetIds.has(preset.id) ? undefined : 'no'}
                        >
                          {preset.name}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>
                {custom.trigger === 'schedule' && (
                  <BotScheduleFields value={custom.schedule} onChange={(schedule) => patchCustom({ schedule })} />
                )}
                {custom.trigger === 'slack' && (
                  <label className="bot-field">
                    <span>Slack 频道 ID（可选）</span>
                    <input
                      value={custom.slackChannel}
                      maxLength={botLimits.slackChannel}
                      placeholder="留空则响应所有已配对的 @提及"
                      spellCheck={false}
                      onChange={(event) => patchCustom({ slackChannel: event.target.value })}
                    />
                  </label>
                )}
                <div className="bot-field">
                  <span>权限</span>
                  {readOnlyLocked ? (
                    <p className="bot-locked">
                      <span className="bot-pill">只读</span>
                      <span className="bot-note">
                        {custom.trigger === 'slack' ? 'Slack 触发始终只读运行。' : '所选角色只能只读运行。'}
                      </span>
                    </p>
                  ) : (
                    <div className="bot-segmented" role="radiogroup" aria-label="权限">
                      {(['read-only', 'workspace-write'] as const).map((mode) => (
                        <button
                          key={mode}
                          type="button"
                          role="radio"
                          tabIndex={custom.permissionMode === mode ? 0 : -1}
                          aria-checked={custom.permissionMode === mode}
                          onKeyDown={(event) =>
                            moveSegmentedRadio(
                              event,
                              ['read-only', 'workspace-write'] as const,
                              custom.permissionMode,
                              (next) => patchCustom({ permissionMode: next }),
                            )
                          }
                          onClick={() => patchCustom({ permissionMode: mode })}
                        >
                          {mode === 'read-only' ? '只读' : '可写入'}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
                {writable && (
                  <>
                    <BotProjectPicker
                      projects={projects}
                      value={custom.project}
                      onChange={(value) => patchCustom({ project: value })}
                    />
                    <div className="bot-switch-row">
                      <span>写入前每次确认</span>
                      <BotSwitch
                        checked={custom.requireConfirmation}
                        label="写入前每次确认"
                        onChange={(requireConfirmation) => patchCustom({ requireConfirmation })}
                      />
                    </div>
                  </>
                )}
                {custom.trigger === 'schedule' ? (
                  <label className="bot-field">
                    <span>任务说明</span>
                    <textarea
                      required
                      rows={5}
                      maxLength={botLimits.prompt}
                      value={custom.prompt}
                      onChange={(event) => patchCustom({ prompt: event.target.value })}
                    />
                  </label>
                ) : (
                  <p className="bot-note">始终只读运行，并自动隔离第三方消息内容。</p>
                )}
              </fieldset>
              <footer className="bot-dialog-footer">
                <button type="button" className="bot-btn bot-btn-secondary" disabled={locked} onClick={close}>
                  取消
                </button>
                <button type="submit" className="bot-btn bot-btn-primary" disabled={locked}>
                  创建 Bot
                </button>
              </footer>
            </form>
          )}
        </div>
      )}
    </dialog>
  );
}
