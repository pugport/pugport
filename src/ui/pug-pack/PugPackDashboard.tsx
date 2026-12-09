import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { RefreshCw } from 'lucide-react';
import type { AppState, Conversation, ConversationMessage, Project, RunRecord, Workflow } from '../../shared/types';
import type { SwarmMessage } from '../../shared/swarm';
import {
  useSwarmWorkspaceState,
  type SwarmCommunication,
  type SwarmMemberView,
  type SwarmPlanView,
} from '../SwarmWorkspace';
import { CreateChildDialog } from '../CreateChildDialog';
import { PugAvatarTile, PugPackClusterSprite } from './PugPixelAvatars';
import { assignPugRoster, type PugAssignment } from './pug-roster';
import { activatePugPackTemplate, type PugPackTemplate } from './pug-pack-templates';
import {
  PUG_ACTIVE_STATUSES,
  type PugPackDashboardProps,
  type PugPackFanOutResult,
  type PugPackTab,
} from './pug-pack-types';
import { PugPackOverview, PugPackTemplatePicker } from './PugPackOverview';
import { PugPackGraph } from './PugPackGraph';
import { PugPackBoard, buildPugBoardTimeline } from './PugPackBoard';
import { PugPackMembers } from './PugPackMembers';

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

const tabs: ReadonlyArray<{ id: PugPackTab; label: string }> = [
  { id: 'overview', label: '总览' },
  { id: 'board', label: '留言板' },
  { id: 'members', label: '成员' },
  { id: 'graph', label: '关系图' },
];

/** Members still working or waiting their turn; finished, stopped and archived ones do not count. */
export function pugPackActiveCount(members: readonly SwarmMemberView[]): number {
  return members.filter((member) => PUG_ACTIVE_STATUSES.includes(member.workflow.status)).length;
}

const memberCountText = (count: number) => (count === 1 ? '1 位成员' : `${count} 位成员`);

/**
 * Wave 2B: one compact pill in the left sidebar for a chat that has a pack. It stands for the whole pack and never
 * lists workers as fake chats; nothing shows until the pack has someone in it.
 */
export function PugPackSidebarPill({
  activeCount,
  memberCount,
  isOpen,
  onOpen,
}: {
  activeCount: number;
  memberCount: number;
  isOpen: boolean;
  onOpen: () => void;
}) {
  if (memberCount === 0 && activeCount === 0) return null;
  return (
    <button
      type="button"
      className={['pug-pack-sidebar-pill', isOpen ? 'active' : '', activeCount > 0 ? 'running' : '']
        .filter(Boolean)
        .join(' ')}
      aria-pressed={isOpen}
      onClick={onOpen}
    >
      <PugPackClusterSprite scale={1} />
      <span>狗群</span>
      <span className="pug-pack-sidebar-pill-meta">
        {activeCount > 0 ? `${activeCount} 位进行中` : memberCountText(memberCount)}
      </span>
    </button>
  );
}

/** Wave 2B: the toolbar button that swaps the chat for the pack dashboard and back. */
export function PugPackOpenButton({
  open,
  activeCount,
  onClick,
}: {
  open: boolean;
  activeCount: number;
  onClick: () => void;
}) {
  return (
    <button type="button" className={`pug-pack-open-btn${open ? ' open' : ''}`} aria-pressed={open} onClick={onClick}>
      <PugPackClusterSprite scale={1} />
      <span>{open ? '返回对话' : '打开狗群看板'}</span>
      {activeCount > 0 && <i className="pug-pack-open-dot" aria-hidden="true" />}
    </button>
  );
}

export type PugPackDashboardViewProps = {
  conversation: Conversation;
  project?: Project;
  state?: AppState;
  runs: RunRecord[];
  workflows: Workflow[];
  members: SwarmMemberView[];
  roster: ReadonlyMap<string, PugAssignment>;
  plan?: SwarmPlanView;
  saved?: string;
  communications: SwarmCommunication[];
  memberMessages: SwarmMessage[];
  messages: ConversationMessage[];
  loading: boolean;
  error?: string;
  tab: PugPackTab;
  onTabChange: (tab: PugPackTab) => void;
  selectedId?: string;
  onSelectMember: (id: string) => void;
  sending: boolean;
  boardDraft: string;
  onBoardDraft: (text: string) => void;
  memberDraft: string;
  onMemberDraft: (memberId: string, text: string) => void;
  delivery?: { memberId: string; text: string };
  onSendMember: (member: SwarmMemberView, text: string) => Promise<boolean>;
  onSendAll: (text: string) => Promise<PugPackFanOutResult | undefined>;
  onInspect: (runId: string) => void;
  onPickTemplate: (template: PugPackTemplate) => void;
  onRefresh: () => void;
  onBackToChat?: () => void;
  headerExtra?: ReactNode;
  onCreateChild?: (member: SwarmMemberView) => void;
  onCancel?: (member: SwarmMemberView) => void;
  cancelling?: boolean;
  onContinue?: (member: SwarmMemberView) => void;
  onDeliver?: (member: SwarmMemberView) => void;
  memberActionPending?: boolean;
  childDialog?: ReactNode;
};

/** The 4-tab pack dashboard, from data alone; `PugPackDashboard` connects it to the live swarm records. */
export function PugPackDashboardView(props: PugPackDashboardViewProps) {
  const {
    conversation,
    project,
    members,
    roster,
    loading,
    error,
    tab,
    onTabChange,
    selectedId,
    onSelectMember,
    onBackToChat,
    headerExtra,
  } = props;
  const activeCount = pugPackActiveCount(members);
  const boardCount = buildPugBoardTimeline(members, props.memberMessages, props.communications).filter(
    (entry) => entry.kind === 'message',
  ).length;
  const counts: Partial<Record<PugPackTab, number>> = { board: boardCount, members: members.length };
  const selected = members.find((member) => member.id === selectedId) ?? members[0];
  const openMember = (id: string) => {
    onSelectMember(id);
    onTabChange('members');
  };
  const tabId = (id: PugPackTab) => `pug-pack-tab-${conversation.id}-${id}`;
  const panelId = `pug-pack-panel-${conversation.id}`;
  const empty = !members.length && !loading;

  return (
    <section className="pug-pack-dashboard" aria-label="狗群看板">
      {props.childDialog}
      <header className="pug-pack-header">
        <div className="pug-pack-header-left">
          <PugAvatarTile packAll scale={1} />
          <div className="pug-pack-title-group">
            <h2>狗群看板</h2>
            <span className="pug-pack-summary-chip">
              {[memberCountText(members.length), activeCount ? `${activeCount} 位进行中` : '', props.saved ?? '']
                .filter(Boolean)
                .join(' · ')}
            </span>
          </div>
        </div>
        <div className="pug-pack-tabs" role="tablist" aria-label="狗群看板页签">
          {tabs.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              id={tabId(item.id)}
              className="pug-pack-tab"
              aria-selected={tab === item.id}
              aria-controls={panelId}
              tabIndex={tab === item.id ? 0 : -1}
              onClick={() => onTabChange(item.id)}
              onKeyDown={(event) => {
                if (event.key !== 'ArrowRight' && event.key !== 'ArrowLeft') return;
                event.preventDefault();
                const index = tabs.findIndex((entry) => entry.id === tab);
                const next = tabs[(index + (event.key === 'ArrowRight' ? 1 : tabs.length - 1)) % tabs.length]!;
                onTabChange(next.id);
                document.getElementById(tabId(next.id))?.focus();
              }}
            >
              {item.label}
              {Boolean(counts[item.id]) && <span className="pug-pack-tab-count">{counts[item.id]}</span>}
            </button>
          ))}
        </div>
        <div className="pug-pack-header-actions">
          {headerExtra}
          <button type="button" className="icon-button" aria-label="刷新狗群" title="刷新" onClick={props.onRefresh}>
            <RefreshCw size={14} aria-hidden="true" />
          </button>
          {onBackToChat && (
            <button type="button" className="pug-pack-open-btn" onClick={onBackToChat}>
              <PugPackClusterSprite scale={1} />
              <span>返回对话</span>
            </button>
          )}
        </div>
      </header>
      <div className="pug-pack-body" role="tabpanel" id={panelId} aria-labelledby={tabId(tab)}>
        <div className="pug-pack-container">
          {error && (
            <p className="pug-pack-error-banner" role="alert">
              {error}
            </p>
          )}
          {tab === 'overview' ? (
            <PugPackOverview
              conversation={conversation}
              project={project}
              runs={props.runs}
              workflows={props.workflows}
              members={members}
              roster={roster}
              plan={props.plan}
              saved={props.saved}
              loading={loading}
              onOpenMember={openMember}
              onInspect={props.onInspect}
              onPickTemplate={props.onPickTemplate}
            />
          ) : empty ? (
            <PugPackTemplatePicker projectScope={project?.scope} onPickTemplate={props.onPickTemplate} />
          ) : tab === 'board' ? (
            <PugPackBoard
              members={members}
              roster={roster}
              memberMessages={props.memberMessages}
              communications={props.communications}
              loading={loading}
              sending={props.sending}
              draft={props.boardDraft}
              onDraft={props.onBoardDraft}
              onSelectMember={openMember}
              onSendMember={props.onSendMember}
              onSendAll={props.onSendAll}
            />
          ) : tab === 'members' ? (
            <PugPackMembers
              members={members}
              roster={roster}
              selectedId={selected?.id}
              state={props.state}
              runs={props.runs}
              messages={props.messages}
              memberMessages={props.memberMessages}
              communications={props.communications}
              loading={loading}
              sending={props.sending}
              draft={props.memberDraft}
              delivery={props.delivery && props.delivery.memberId === selected?.id ? props.delivery.text : undefined}
              cancelling={props.cancelling}
              memberActionPending={props.memberActionPending}
              onSelect={onSelectMember}
              onDraft={(text) => {
                if (selected) props.onMemberDraft(selected.id, text);
              }}
              onSendMember={(member, text) => void props.onSendMember(member, text)}
              onInspect={props.onInspect}
              onCreateChild={props.onCreateChild}
              onCancel={props.onCancel}
              onContinue={props.onContinue}
              onDeliver={props.onDeliver}
            />
          ) : (
            <PugPackGraph
              members={members}
              roster={roster}
              communications={props.communications}
              selectedId={selected?.id}
              onSelectMember={openMember}
            />
          )}
        </div>
      </div>
    </section>
  );
}

/** Key for the board composer's draft in the shared draft store, so an unsent board message also holds UI updates. */
const boardDraftKey = '\u0000pug-board';

/** The pack dashboard connected to the conversation's live swarm records. */
export function PugPackDashboard({
  state,
  conversation,
  api,
  reload,
  notify,
  onInspect,
  onBackToChat,
  onPrefillComposer,
  onPickTemplate,
  initialTab = 'overview',
  initialMemberId,
  headerExtra,
}: PugPackDashboardProps) {
  const [tab, setTab] = useState<PugPackTab>(initialTab);
  const swarm = useSwarmWorkspaceState({ state, conversation, api, reload, notify });
  // Pick the member the dashboard was opened for once it has loaded; later choices are the user's.
  const initialSelection = useRef(initialMemberId);
  const pendingInitial = Boolean(
    initialSelection.current && swarm.members.some((member) => member.id === initialSelection.current),
  );
  useEffect(() => {
    const id = initialSelection.current;
    if (!pendingInitial || !id) return;
    initialSelection.current = undefined;
    swarm.select(id);
  }, [pendingInitial]);
  const roster = useMemo(() => assignPugRoster(swarm.members), [swarm.members]);
  const selected = swarm.selected ?? swarm.members[0];

  const pickTemplate = (template: PugPackTemplate) => {
    if (onPickTemplate) return onPickTemplate(template);
    if (!onPrefillComposer) return;
    void activatePugPackTemplate({
      api,
      conversationId: conversation.id,
      template,
      onPrefill: onPrefillComposer,
      reload,
    })
      .then(() => onBackToChat?.())
      .catch((cause) => notify({ tone: 'error', message: errorText(cause) }));
  };

  const projectUsable = Boolean(
    swarm.project &&
    swarm.project.id === conversation.projectId &&
    !swarm.project.removedAt &&
    !conversation.deletedAt &&
    !conversation.closedAt,
  );
  const canShowOnboarding = projectUsable && swarm.project?.scope === 'chat' && !conversation.collaborationEnabled;
  if (!swarm.projectAllowed && !canShowOnboarding) return null;
  return (
    <PugPackDashboardView
      conversation={conversation}
      project={swarm.project}
      state={{ ...state, runs: swarm.runs }}
      runs={swarm.runs}
      workflows={swarm.workflows}
      members={swarm.members}
      roster={roster}
      plan={swarm.plan}
      saved={swarm.saved}
      communications={swarm.communications}
      memberMessages={swarm.memberMessages}
      messages={swarm.messages}
      loading={swarm.projectAllowed ? swarm.loading : false}
      error={swarm.error}
      tab={tab}
      onTabChange={setTab}
      selectedId={selected?.id}
      onSelectMember={swarm.select}
      sending={swarm.sending}
      boardDraft={swarm.drafts[boardDraftKey] ?? ''}
      onBoardDraft={(text) => swarm.setDraft(boardDraftKey, text)}
      memberDraft={selected ? (swarm.drafts[selected.id] ?? '') : ''}
      onMemberDraft={swarm.setDraft}
      delivery={swarm.delivery}
      onSendMember={swarm.sendToMember}
      onSendAll={swarm.fanOutAll}
      onInspect={onInspect}
      onPickTemplate={pickTemplate}
      onRefresh={swarm.refresh}
      onBackToChat={onBackToChat}
      headerExtra={headerExtra}
      onCreateChild={(member) => swarm.setChildParent(member.workflow)}
      onCancel={(member) => void swarm.cancel(member)}
      cancelling={swarm.cancelling}
      onContinue={(member) => void swarm.memberAction('continue', member)}
      onDeliver={(member) => void swarm.memberAction('delivery', member)}
      memberActionPending={swarm.memberActionPending}
      childDialog={
        swarm.childParent?.conversationId === conversation.id && (
          <CreateChildDialog
            parent={swarm.childParent}
            api={api}
            notify={notify}
            onClose={() => swarm.setChildParent(undefined)}
            onCreated={(workflow) => {
              swarm.refresh();
              swarm.select(workflow.id);
              setTab('members');
              void reload().catch((cause) =>
                notify({ tone: 'error', message: `子任务已创建，但列表刷新失败：${errorText(cause)}` }),
              );
            }}
          />
        )
      }
    />
  );
}
