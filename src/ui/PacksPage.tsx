import { Copy, Loader2, Pencil, Plus, Trash2, X } from 'lucide-react';
import { useId, useMemo, useState, type ReactNode } from 'react';
import {
  builtinPacks,
  normalizePackName,
  packLimits,
  type Pack,
  type PackExecutor,
  type PackMember,
} from '../shared/packs';
import type { AppState, Conversation, Project, Workflow } from '../shared/types';
import { ChipSelect } from './ChipSelect';
import { confirmDialog } from './confirm-dialog';
import { shownTitle, translateInterfaceText, withNames } from './i18n';
import { PugPixelSprite, pugPackPresence, resolvePugArchetype } from './pug-pack';
import { SideSheet } from './SideSheet';
import { SeatFields, type Api, type Notify } from './Workspace';

type Draft = Pick<Pack, 'name' | 'goal' | 'lead' | 'confirmPlan'> & {
  id?: string;
  members: (PackMember & { key: number })[];
};

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));
let lastKey = 0;
const withKey = (member: PackMember) => ({ ...member, key: ++lastKey });
const blank = (): Draft => ({ name: '', goal: '', members: [withKey({ name: '', job: '' })] });
const draftOf = (pack: Pack, own: boolean): Draft => {
  // A ready-made pack is copied in the language it is shown in; the user's own words stay as they are.
  const shown = own ? (text: string) => text : translateInterfaceText;
  return {
    ...(own ? { id: pack.id } : {}),
    name: shown(pack.name),
    goal: shown(pack.goal),
    lead: pack.lead,
    confirmPlan: pack.confirmPlan,
    members: pack.members.map((member) => withKey({ ...member, name: shown(member.name), job: shown(member.job) })),
  };
};

/** The pug a member gets on the timeline too: its name decides. */
function MemberPug({ name, scale = 2 }: { name: string; scale?: 1 | 2 | 3 | 4 }) {
  return <PugPixelSprite archetype={resolvePugArchetype({ id: name, depth: 1, role: name })} scale={scale} />;
}

/** Chats whose pack is at work right now, with how many members are busy. */
export function runningPacks(state: Pick<AppState, 'conversations' | 'workflows'>, now: number) {
  const byChat = new Map<string, Workflow[]>();
  for (const workflow of state.workflows ?? [])
    byChat.set(workflow.conversationId, [...(byChat.get(workflow.conversationId) ?? []), workflow]);
  return (state.conversations ?? []).flatMap((conversation) => {
    if (conversation.incognito || conversation.deletedAt) return [];
    const { activeCount } = pugPackPresence(byChat.get(conversation.id) ?? [], now);
    return activeCount ? [{ conversation, activeCount }] : [];
  });
}

/** 狗群: what is running, the user's own packs, and ready-made ones. Choosing one opens a new task with it. */
export function PacksPage({
  state,
  api,
  reload,
  notify,
  projects,
  projectId,
  running,
  onStart,
  onOpenRunning,
}: {
  state: AppState;
  api: Api;
  reload: () => Promise<void>;
  notify: Notify;
  projects: readonly Project[];
  /** The project the user was in: where a pack starts unless another place is chosen. */
  projectId?: string;
  running: ReturnType<typeof runningPacks>;
  onStart: (packId: string, projectId?: string) => Promise<void>;
  onOpenRunning: (conversation: Conversation) => void;
}) {
  const [place, setPlace] = useState(() => (projects.some((item) => item.id === projectId) ? projectId! : ''));
  const [editing, setEditing] = useState<Draft>();
  const [starting, setStarting] = useState<string>();
  const own = state.settings.packs ?? [];
  const full = own.length >= packLimits.count;
  const inProject = projects.some((item) => item.id === place);
  const start = async (id: string) => {
    if (starting) return;
    setStarting(id);
    try {
      await onStart(id, inProject ? place : undefined);
    } finally {
      setStarting(undefined);
    }
  };
  const row = (pack: Pack & { projectOnly?: true }, mine: boolean) => {
    const blocked = !!pack.projectOnly && !inProject;
    const shown = mine ? { translate: 'no' as const } : {};
    return (
      <li key={pack.id} className="pack-row">
        <button
          type="button"
          className="pack-row-main"
          disabled={blocked || !!starting}
          onClick={() => void start(pack.id)}
        >
          <span className="pack-row-pugs" aria-hidden="true">
            {pack.members.map((member) => (
              <MemberPug key={member.name} name={member.name} />
            ))}
          </span>
          <span className="pack-row-text">
            <strong {...shown}>{pack.name}</strong>
            <span {...(blocked ? {} : shown)}>{blocked ? '要在项目里用，先在上面选一个项目。' : pack.goal}</span>
          </span>
          {starting === pack.id && <Loader2 size={15} className="spinning" aria-hidden="true" />}
        </button>
        <button
          type="button"
          className="icon-button"
          data-names
          aria-label={withNames(mine ? '编辑「{0}」' : '把「{0}」改成我的', [
            mine ? pack.name : translateInterfaceText(pack.name),
          ])}
          title={translateInterfaceText(mine ? '编辑' : '改成我的')}
          disabled={!mine && full}
          onClick={() => setEditing(draftOf(pack, mine))}
        >
          {mine ? <Pencil size={15} /> : <Copy size={15} />}
        </button>
      </li>
    );
  };
  return (
    <div className="packs-page">
      <header className="packs-head">
        <div>
          <h1>狗群</h1>
          <p>选一支，说要做什么。领航员先写计划，再把活分给成员，最后汇总给你。</p>
        </div>
        <button type="button" className="button" disabled={full} onClick={() => setEditing(blank())}>
          <Plus size={15} aria-hidden="true" />
          新建狗群
        </button>
      </header>
      {projects.length > 0 && (
        <div className="packs-place composer-chips">
          <ChipSelect label="在哪里做" ariaLabel="在哪里做" value={place} onChange={setPlace}>
            <option value="">日常对话</option>
            {projects.map((project) => (
              <option key={project.id} value={project.id}>
                {project.name}
              </option>
            ))}
          </ChipSelect>
        </div>
      )}
      {running.length > 0 && (
        <section aria-labelledby="packs-running">
          <h2 id="packs-running">正在跑</h2>
          <ul>
            {running.map(({ conversation, activeCount }) => (
              <li key={conversation.id} className="pack-row">
                <button type="button" className="pack-row-main" onClick={() => onOpenRunning(conversation)}>
                  <span className="pack-row-text">
                    <strong translate="no">{shownTitle(conversation.title)}</strong>
                    <span translate="no">
                      {[conversation.pack?.name, withNames('{0} 只在干活', [String(activeCount)])]
                        .filter(Boolean)
                        .join('，')}
                    </span>
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
      <section aria-labelledby="packs-own">
        <h2 id="packs-own">我的狗群</h2>
        {own.length ? (
          <ul>{own.map((pack) => row(pack, true))}</ul>
        ) : (
          <p className="packs-empty">还没有。新建一支，或把下面现成的改成自己的。</p>
        )}
      </section>
      <section aria-labelledby="packs-ready">
        <h2 id="packs-ready">现成的</h2>
        <ul>{builtinPacks.map((pack) => row(pack, false))}</ul>
      </section>
      {editing && (
        <PackEditor
          key={editing.members[0]?.key}
          state={state}
          initial={editing}
          onClose={() => setEditing(undefined)}
          onSave={async ({ id, ...pack }) => {
            await api(id ? `/api/packs/${id}` : '/api/packs', pack, id ? 'PUT' : 'POST');
            await reload();
            setEditing(undefined);
            notify({ tone: 'success', message: '狗群已保存。' });
          }}
          onDelete={
            editing.id
              ? async () => {
                  if (
                    !(await confirmDialog({
                      title: '删除这支狗群？',
                      summary: '已经用它开始的对话不受影响。',
                      action: '删除',
                      tone: 'danger',
                    }))
                  )
                    return;
                  await api(`/api/packs/${editing.id}`, {}, 'DELETE');
                  await reload();
                  setEditing(undefined);
                }
              : undefined
          }
        />
      )}
    </div>
  );
}

/** What stops this pack from being saved, in the user's terms; empty when it can be. */
export function packDraftProblem(draft: Pick<Draft, 'name' | 'members'>): string {
  if (!draft.name.trim()) return '给狗群起个名字。';
  if (draft.members.some((member) => !member.name.trim())) return '每位成员都要有名字。';
  const names = draft.members.map((member) => normalizePackName(member.name));
  if (new Set(names).size < names.length) return '成员的名字不能重复。';
  return '';
}

function PackEditor({
  state,
  initial,
  onClose,
  onSave,
  onDelete,
}: {
  state: AppState;
  initial: Draft;
  onClose: () => void;
  onSave: (pack: Omit<Draft, 'members'> & { members: PackMember[] }) => Promise<void>;
  onDelete?: () => Promise<void>;
}) {
  const [draft, setDraft] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const ids = useId();
  const problem = useMemo(() => packDraftProblem(draft), [draft]);
  const change = (next: Partial<Draft>) => {
    setDraft((current) => ({ ...current, ...next }));
    setError('');
  };
  const changeMember = (key: number, next: Partial<PackMember>) =>
    change({ members: draft.members.map((member) => (member.key === key ? { ...member, ...next } : member)) });
  const run = async (work: () => Promise<void>) => {
    setBusy(true);
    setError('');
    try {
      await work();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  };
  const seat = (value: PackExecutor | undefined, onChange: (value: PackExecutor | undefined) => void): ReactNode => (
    <div className="pack-seat composer-chips">
      <SeatFields state={state} route={value} onChange={(next) => onChange(next ?? undefined)} />
    </div>
  );
  return (
    <SideSheet
      title={initial.id ? '编辑狗群' : '新建狗群'}
      label={initial.id ? '编辑狗群' : '新建狗群'}
      className="pack-sheet pack-editor-sheet"
      onClose={onClose}
    >
      <form
        className="pack-editor"
        onSubmit={(event) => {
          event.preventDefault();
          if (problem) return setError(problem);
          void run(() => onSave({ ...draft, members: draft.members.map(({ key: _key, ...member }) => member) }));
        }}
      >
        <label className="field">
          <span>名字</span>
          <input
            autoFocus
            value={draft.name}
            maxLength={packLimits.name}
            placeholder="例如：选题小队"
            onChange={(event) => change({ name: event.target.value })}
          />
        </label>
        <label className="field">
          <span>这支狗群做什么</span>
          <textarea
            rows={3}
            value={draft.goal}
            maxLength={packLimits.goal}
            placeholder="例如：每周找三个选题，各写一段提要，附上来源。"
            onChange={(event) => change({ goal: event.target.value })}
          />
        </label>
        <section aria-labelledby={`${ids}-lead`}>
          <h3 id={`${ids}-lead`}>领航员</h3>
          <div className="pack-member">
            <PugPixelSprite archetype="lead" scale={2} />
            <div>
              <p>写计划、分活、检查、汇总，自己不改文件。</p>
              {seat(draft.lead, (lead) => change({ lead }))}
            </div>
          </div>
          <div className="pack-confirm">
            <span id={`${ids}-confirm`}>先给我看计划，我同意了再动手</span>
            <label className="switch">
              <input
                type="checkbox"
                aria-labelledby={`${ids}-confirm`}
                checked={!!draft.confirmPlan}
                onChange={(event) => change({ confirmPlan: event.target.checked || undefined })}
              />
              <span />
            </label>
          </div>
        </section>
        <section aria-labelledby={`${ids}-members`}>
          <h3 id={`${ids}-members`}>成员</h3>
          <ul>
            {draft.members.map((member) => (
              <li key={member.key} className="pack-member">
                <MemberPug name={member.name} />
                <div>
                  <div className="pack-member-name">
                    <input
                      aria-label="成员名字"
                      value={member.name}
                      maxLength={packLimits.memberName}
                      placeholder="名字，如 研究员"
                      onChange={(event) => changeMember(member.key, { name: event.target.value })}
                    />
                    <button
                      type="button"
                      className="icon-button"
                      aria-label="去掉这位成员"
                      title="去掉这位成员"
                      disabled={draft.members.length === 1}
                      onClick={() => change({ members: draft.members.filter((item) => item.key !== member.key) })}
                    >
                      <X size={15} />
                    </button>
                  </div>
                  <textarea
                    rows={2}
                    aria-label="成员分工"
                    value={member.job}
                    maxLength={packLimits.job}
                    placeholder="负责什么"
                    onChange={(event) => changeMember(member.key, { job: event.target.value })}
                  />
                  {seat(member.executor, (executor) => changeMember(member.key, { executor }))}
                </div>
              </li>
            ))}
          </ul>
          {draft.members.length < packLimits.members && (
            <button
              type="button"
              className="button quiet"
              onClick={() => change({ members: [...draft.members, withKey({ name: '', job: '' })] })}
            >
              <Plus size={14} aria-hidden="true" />
              加一位成员
            </button>
          )}
          <p className="pack-editor-note">选「自动」就按额度和擅长的事派。指定的账号用不了时，也会自动换别家接着做。</p>
        </section>
        {error && (
          <p className="pack-error" role="alert">
            {error}
          </p>
        )}
        <footer>
          <button type="submit" className="button primary" disabled={busy}>
            {busy && <Loader2 size={14} className="spinning" aria-hidden="true" />}
            保存
          </button>
          {onDelete && (
            <button type="button" className="button quiet" disabled={busy} onClick={() => void run(onDelete)}>
              <Trash2 size={14} aria-hidden="true" />
              删除
            </button>
          )}
        </footer>
      </form>
    </SideSheet>
  );
}
