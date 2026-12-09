import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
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
import { pugMemberTone, type PugPackDashboardProps, type PugPackFanOutResult, type PugPackTab } from './pug-pack-types';
import { PugPackOverview, PugPackTemplatePicker } from './PugPackOverview';
import { PugPackGraph } from './PugPackGraph';
import { PugPackBoard, buildPugBoardTimeline, type PugPackFailedRetry } from './PugPackBoard';
import { PugPackMembers } from './PugPackMembers';

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

const tabs: ReadonlyArray<{ id: PugPackTab; label: string }> = [
  { id: 'overview', label: '总览' },
  { id: 'board', label: '留言板' },
  { id: 'members', label: '成员' },
  { id: 'graph', label: '关系图' },
];

/** Members still working or waiting their turn (including `blocked && waitingOn`); finished/stopped do not count. */
export function pugPackActiveCount(members: readonly SwarmMemberView[]): number {
  return members.filter((member) => {
    const tone = pugMemberTone(member);
    return tone === 'running' || tone === 'waiting';
  }).length;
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
  /** Full current-root family (including archived members) so archived historical board messages remain visible. */
  historicalMembers?: SwarmMemberView[];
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
  boardTarget?: 'all' | string;
  onBoardTargetChange?: (target: 'all' | string) => void;
  boardFailedRetry?: PugPackFailedRetry;
  onBoardFailedRetryChange?: (next?: PugPackFailedRetry) => void;
  sending: boolean;
  boardDraft: string;
  onBoardDraft: (text: string) => void;
  memberDraft: string;
  onMemberDraft: (memberId: string, text: string) => void;
  delivery?: { memberId: string; text: string };
  onSendMember: (member: SwarmMemberView, text: string, submittedDraft?: string) => Promise<boolean>;
  onSendBoardMember?: (member: SwarmMemberView, text: string, submittedDraft: string) => Promise<boolean>;
  onSendAll: (
    text: string,
    submittedDraft?: string,
    subset?: readonly SwarmMemberView[],
  ) => Promise<PugPackFanOutResult | undefined>;
  onInspect: (runId: string) => void;
  onPickTemplate?: (template: PugPackTemplate) => void;
  templateDisabled?: boolean;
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
  const timeline = useMemo(
    () => buildPugBoardTimeline(members, props.memberMessages, props.communications, props.historicalMembers),
    [members, props.memberMessages, props.communications, props.historicalMembers],
  );
  const boardCount = useMemo(() => timeline.filter((entry) => entry.kind === 'message').length, [timeline]);
  const counts: Partial<Record<PugPackTab, number>> = { board: boardCount, members: members.length };
  const selected = members.find((member) => member.id === selectedId) ?? members[0];
  const openMember = useCallback(
    (id: string) => {
      onSelectMember(id);
      onTabChange('members');
    },
    [onSelectMember, onTabChange],
  );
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
              templateDisabled={props.templateDisabled}
            />
          ) : empty && props.onPickTemplate ? (
            <PugPackTemplatePicker
              projectScope={project?.scope}
              disabled={props.templateDisabled}
              onPickTemplate={props.onPickTemplate}
            />
          ) : tab === 'board' ? (
            <PugPackBoard
              members={members}
              roster={roster}
              timeline={timeline}
              memberMessages={props.memberMessages}
              communications={props.communications}
              loading={loading}
              sending={props.sending}
              draft={props.boardDraft}
              target={props.boardTarget}
              onTargetChange={props.onBoardTargetChange}
              failedRetry={props.boardFailedRetry}
              onFailedRetryChange={props.onBoardFailedRetryChange}
              onDraft={props.onBoardDraft}
              onSelectMember={openMember}
              onSendMember={(member, text, submittedDraft) =>
                props.onSendBoardMember
                  ? props.onSendBoardMember(member, text, submittedDraft)
                  : props.onSendMember(member, text, submittedDraft)
              }
              onSendAll={(text, submittedDraft, subset) => props.onSendAll(text, submittedDraft, subset)}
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

/** The pack dashboard connected to the conversation's live swarm records (scoped to the active/latest pack family). */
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
  const [boardTarget, setBoardTarget] = useState<'all' | string>();
  const [boardFailedRetry, setBoardFailedRetry] = useState<PugPackFailedRetry>();
  const [templatePending, setTemplatePending] = useState(false);
  const templateLockRef = useRef(false);
  const mountedRef = useRef(true);
  const conversationRef = useRef(conversation.id);
  conversationRef.current = conversation.id;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      templateLockRef.current = false;
    };
  }, []);

  const swarm = useSwarmWorkspaceState({ state, conversation, api, reload, notify });

  useEffect(() => {
    setBoardTarget(undefined);
    setBoardFailedRetry(undefined);
    templateLockRef.current = false;
    setTemplatePending(false);
  }, [conversation.id]);

  // Scope the dashboard strictly to the current root pack family; retain archived family members for Board history.
  const fullFamilyMembers = useMemo(
    () => (swarm.projectAllowed ? swarm.allFamilyMembers : []),
    [swarm.projectAllowed, swarm.allFamilyMembers],
  );
  const activeMembers = useMemo(
    () => (swarm.projectAllowed ? swarm.familyMembers : []),
    [swarm.projectAllowed, swarm.familyMembers],
  );
  const activeMemberIds = useMemo(() => new Set(activeMembers.map((member) => member.id)), [activeMembers]);
  const historyMemberIds = useMemo(() => new Set(fullFamilyMembers.map((member) => member.id)), [fullFamilyMembers]);
  const historyWorkflowIds = useMemo(
    () => new Set(fullFamilyMembers.flatMap((member) => member.workflowIds)),
    [fullFamilyMembers],
  );
  const activeWorkflowIds = useMemo(
    () => new Set(activeMembers.flatMap((member) => member.workflowIds)),
    [activeMembers],
  );
  const activeWorkflows = useMemo(
    () => (swarm.projectAllowed ? swarm.workflows.filter((task) => activeWorkflowIds.has(task.id)) : []),
    [swarm.projectAllowed, swarm.workflows, activeWorkflowIds],
  );
  const activeCommunications = useMemo(
    () =>
      swarm.projectAllowed
        ? swarm.communications.filter((item) => historyMemberIds.has(item.from) && historyMemberIds.has(item.to))
        : [],
    [swarm.projectAllowed, swarm.communications, historyMemberIds],
  );
  const activeMemberMessages = useMemo(
    () =>
      swarm.projectAllowed ? swarm.memberMessages.filter((item) => historyWorkflowIds.has(item.toWorkflowId)) : [],
    [swarm.projectAllowed, swarm.memberMessages, historyWorkflowIds],
  );
  const activeMessages = useMemo(
    () =>
      swarm.projectAllowed
        ? swarm.messages.filter((item) => !item.workflowId || historyWorkflowIds.has(item.workflowId))
        : [],
    [swarm.projectAllowed, swarm.messages, historyWorkflowIds],
  );

  // Pick the member the dashboard was opened for once it has loaded; later choices are the user's.
  const initialSelection = useRef(initialMemberId);
  const pendingInitial = Boolean(
    initialSelection.current && activeMembers.some((member) => member.id === initialSelection.current),
  );
  useEffect(() => {
    const id = initialSelection.current;
    if (!pendingInitial || !id) return;
    initialSelection.current = undefined;
    swarm.select(id);
  }, [pendingInitial]);

  useEffect(() => {
    if (boardTarget && boardTarget !== 'all' && !activeMemberIds.has(boardTarget)) {
      setBoardTarget(undefined);
    }
  }, [boardTarget, activeMemberIds]);

  const roster = useMemo(() => assignPugRoster(fullFamilyMembers), [fullFamilyMembers]);
  const selected = activeMembers.find((member) => member.id === swarm.selectionKey) ?? activeMembers[0];

  const hasTemplateHandler = Boolean((onPickTemplate || onPrefillComposer) && !conversation.incognito);
  const pickTemplate = hasTemplateHandler
    ? (template: PugPackTemplate) => {
        if (templateLockRef.current) return;
        const ownerId = conversation.id;
        templateLockRef.current = true;
        setTemplatePending(true);
        if (onPickTemplate) {
          void Promise.resolve(onPickTemplate(template))
            .catch((cause) => {
              if (mountedRef.current && conversationRef.current === ownerId)
                notify({ tone: 'error', message: errorText(cause) });
            })
            .finally(() => {
              if (mountedRef.current && conversationRef.current === ownerId) {
                templateLockRef.current = false;
                setTemplatePending(false);
              }
            });
          return;
        }
        if (!onPrefillComposer) {
          templateLockRef.current = false;
          setTemplatePending(false);
          return;
        }
        void activatePugPackTemplate({
          api,
          conversationId: ownerId,
          projectScope: swarm.project?.scope,
          childWorkspaceMode: conversation.childWorkspaceMode,
          template,
          onPrefill: onPrefillComposer,
          reload,
          isCurrent: () => mountedRef.current && conversationRef.current === ownerId,
        })
          .then((stillCurrent) => {
            if (stillCurrent && mountedRef.current && conversationRef.current === ownerId) onBackToChat?.();
          })
          .catch((cause) => {
            if (mountedRef.current && conversationRef.current === ownerId)
              notify({ tone: 'error', message: errorText(cause) });
          })
          .finally(() => {
            if (mountedRef.current && conversationRef.current === ownerId) {
              templateLockRef.current = false;
              setTemplatePending(false);
            }
          });
      }
    : undefined;

  const projectUsable = Boolean(
    swarm.project &&
    swarm.project.id === conversation.projectId &&
    !swarm.project.removedAt &&
    !conversation.deletedAt &&
    !conversation.closedAt,
  );
  const canShowOnboarding =
    projectUsable && swarm.project?.scope === 'chat' && !conversation.collaborationEnabled && !conversation.incognito;

  if (!swarm.projectAllowed && !canShowOnboarding) return null;
  return (
    <PugPackDashboardView
      conversation={conversation}
      project={swarm.project}
      state={{ ...state, runs: swarm.projectAllowed ? swarm.runs : [] }}
      runs={swarm.projectAllowed ? swarm.runs : []}
      workflows={activeWorkflows}
      members={activeMembers}
      historicalMembers={fullFamilyMembers}
      roster={roster}
      plan={swarm.projectAllowed ? swarm.plan : undefined}
      saved={swarm.projectAllowed ? swarm.saved : undefined}
      communications={activeCommunications}
      memberMessages={activeMemberMessages}
      messages={activeMessages}
      loading={swarm.projectAllowed ? swarm.loading : false}
      error={swarm.projectAllowed ? swarm.error : undefined}
      tab={tab}
      onTabChange={setTab}
      selectedId={selected?.id}
      onSelectMember={swarm.select}
      boardTarget={boardTarget}
      onBoardTargetChange={(next) => {
        setBoardTarget(next);
        setBoardFailedRetry(undefined);
      }}
      boardFailedRetry={boardFailedRetry}
      onBoardFailedRetryChange={setBoardFailedRetry}
      sending={swarm.sending}
      boardDraft={swarm.drafts[boardDraftKey] ?? ''}
      onBoardDraft={(text) => {
        swarm.setDraft(boardDraftKey, text);
        setBoardFailedRetry((current) => (current && current.draft !== text ? undefined : current));
      }}
      memberDraft={selected ? (swarm.drafts[selected.id] ?? '') : ''}
      onMemberDraft={swarm.setDraft}
      delivery={swarm.delivery}
      onSendMember={(member, text, submittedDraft) =>
        swarm.sendToMember(member, text, { draftSlot: member.id, submittedDraft: submittedDraft ?? text })
      }
      onSendBoardMember={(member, text, submittedDraft) =>
        swarm.sendToMember(member, text, { draftSlot: boardDraftKey, submittedDraft })
      }
      onSendAll={(text, submittedDraft, subset) =>
        swarm.fanOutAll(text, {
          draftSlot: boardDraftKey,
          submittedDraft: submittedDraft ?? text,
          ...(subset ? { targets: subset } : {}),
        })
      }
      onInspect={onInspect}
      onPickTemplate={pickTemplate}
      templateDisabled={templatePending || !hasTemplateHandler}
      onRefresh={swarm.refresh}
      onBackToChat={onBackToChat}
      headerExtra={headerExtra}
      onCreateChild={swarm.projectAllowed ? (member) => swarm.setChildParent(member.workflow) : undefined}
      onCancel={swarm.projectAllowed ? (member) => void swarm.cancel(member) : undefined}
      cancelling={swarm.cancelling}
      onContinue={swarm.projectAllowed ? (member) => void swarm.memberAction('continue', member) : undefined}
      onDeliver={swarm.projectAllowed ? (member) => void swarm.memberAction('delivery', member) : undefined}
      memberActionPending={swarm.memberActionPending}
      childDialog={
        swarm.projectAllowed &&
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
