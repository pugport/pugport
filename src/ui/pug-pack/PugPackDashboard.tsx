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
import { SideSheet } from '../SideSheet';
import { formatElapsedDuration } from '../WorkflowElapsed';
import { withNames } from '../i18n';
import { PugPackClusterSprite } from './PugPixelAvatars';
import { assignPugRoster, type PugAssignment } from './pug-roster';
import { activatePugPackTemplate, type PugPackTemplate } from './pug-pack-templates';
import {
  pugMemberTone,
  type PugMemberPanel,
  type PugPackDashboardProps,
  type PugPackFanOutResult,
} from './pug-pack-types';
import {
  PackPug,
  PackTimeline,
  packLaneButtonId,
  packMemberNames,
  packSourceName,
  packStatusText,
  usePackTimeline,
} from './PackTimeline';
import { packLocalTargets } from './pack-timeline';
import { PugPackBoard, buildPugBoardTimeline, type PugPackFailedRetry } from './PugPackBoard';
import { PugPackTemplatePicker } from './PugPackTemplates';
import { PugMemberDetail } from './PugMemberDetail';

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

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
  /** The member whose details are open. */
  selectedId?: string;
  /** Undefined closes the details. */
  onSelectMember: (id?: string) => void;
  /** See PugPackDashboardProps. */
  renderMemberPanel?: (panel: PugMemberPanel) => ReactNode;
  /** Fixed clock for previews and tests. */
  now?: number;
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
  onCreateChild?: (member: SwarmMemberView) => void;
  onCancel?: (member: SwarmMemberView) => void;
  cancelling?: boolean;
  onContinue?: (member: SwarmMemberView) => void;
  onDeliver?: (member: SwarmMemberView) => void;
  memberActionPending?: boolean;
  childDialog?: ReactNode;
};

const GOAL_LIMIT = 90;

/** The whole pack on one page, from data alone; `PugPackDashboard` connects it to the live swarm records. */
export function PugPackDashboardView(props: PugPackDashboardViewProps) {
  const { project, state, members, roster, loading, error, selectedId, onSelectMember, onBackToChat } = props;
  const localTargetIds = useMemo(() => packLocalTargets(state), [state?.apiProviders]);
  const data = usePackTimeline({
    members,
    runs: props.runs,
    workflows: props.workflows,
    targets: state?.targets,
    localTargetIds,
    now: props.now,
  });
  const messages = useMemo(
    () => buildPugBoardTimeline(members, props.memberMessages, props.communications, props.historicalMembers),
    [members, props.memberMessages, props.communications, props.historicalMembers],
  );
  const serviceKey = data.lanes.map((lane) => `${lane.id}:${lane.service ?? ''}`).join('|');
  const services = useMemo(() => new Map(data.lanes.map((lane) => [lane.id, lane.service])), [serviceKey]);
  const names = useMemo(() => packMemberNames(members), [members]);
  const choose = useCallback((member: SwarmMemberView) => onSelectMember(member.id), [onSelectMember]);
  const panelRef = useRef<HTMLDivElement>(null);

  const selected = members.find((member) => member.id === selectedId);
  const lane = selected && data.lanes.find((item) => item.id === selected.id);
  const empty = !members.length;
  const goal = (members.find((member) => !member.parentId) ?? members[0])?.task.replace(/\s+/g, ' ').trim() ?? '';
  const handoff = data.lanes
    .flatMap((item) => item.bars.flatMap((bar) => (bar.handoff?.from ? [{ item, bar, from: bar.handoff.from }] : [])))
    .sort((a, b) => a.bar.start - b.bar.start)
    .at(-1);

  const close = () => {
    // Focus inside the closing panel would be lost; give it back to the member it came from.
    const back = selected && panelRef.current?.contains(document.activeElement) ? selected.id : undefined;
    onSelectMember(undefined);
    if (back) document.getElementById(packLaneButtonId(back))?.focus();
  };
  const panel: PugMemberPanel | undefined = selected &&
    lane && {
      member: selected,
      title: names.get(selected.id)!,
      status: packStatusText(lane, names),
      avatar: <PackPug assignment={roster.get(selected.id)} service={lane.service} />,
      onClose: close,
      content: (
        <PugMemberDetail
          key={selected.id}
          member={selected}
          lane={lane}
          plan={props.plan}
          members={members}
          roster={roster}
          state={state}
          runs={props.runs}
          messages={props.messages}
          memberMessages={props.memberMessages}
          communications={props.communications}
          loading={loading}
          sending={props.sending}
          draft={props.memberDraft}
          delivery={props.delivery && props.delivery.memberId === selected.id ? props.delivery.text : undefined}
          cancelling={props.cancelling}
          memberActionPending={props.memberActionPending}
          onSelect={onSelectMember}
          onDraft={(text) => props.onMemberDraft(selected.id, text)}
          onSendMember={(member, text) => void props.onSendMember(member, text)}
          onInspect={props.onInspect}
          onCreateChild={props.onCreateChild}
          onCancel={props.onCancel}
          onContinue={props.onContinue}
          onDeliver={props.onDeliver}
        />
      ),
    };
  const templates = props.onPickTemplate && (
    <PugPackTemplatePicker
      projectScope={project?.scope}
      disabled={props.templateDisabled}
      onPickTemplate={props.onPickTemplate}
    />
  );

  return (
    <section className="pug-pack-dashboard" aria-label="狗群看板">
      {props.childDialog}
      <div className="pack-page-scroll">
        <div className="pack-page">
          <header className="pack-head">
            <div>
              {goal ? (
                <h2 translate="no" title={goal}>
                  {goal.length > GOAL_LIMIT ? `${goal.slice(0, GOAL_LIMIT)}…` : goal}
                </h2>
              ) : (
                <h2>狗群</h2>
              )}
              {empty ? (
                !loading && <p>几只一起干活：一只分工，其他的各做一块，最后汇总给你。</p>
              ) : (
                <p className="pack-facts">
                  <span>{memberCountText(members.length)}</span>
                  {data.elapsedMs !== undefined && (
                    <span>
                      {data.axis?.now !== undefined ? '已经干了' : '一共用了'}{' '}
                      <span>{formatElapsedDuration(data.elapsedMs)}</span>
                    </span>
                  )}
                  {props.plan && <span>{`任务清单做完 ${props.plan.done}/${props.plan.rows.length}`}</span>}
                  {props.saved && <span>{props.saved}</span>}
                </p>
              )}
              {handoff && (
                <p translate="no">
                  {withNames('{0} 中途从 {1} 换成了 {2}。', [
                    names.get(handoff.item.id)!,
                    packSourceName(handoff.from),
                    packSourceName(handoff.bar),
                  ])}
                </p>
              )}
            </div>
            <div className="pack-head-actions">
              <button
                type="button"
                className="icon-button"
                aria-label="刷新狗群"
                title="刷新"
                onClick={props.onRefresh}
              >
                <RefreshCw size={15} aria-hidden="true" />
              </button>
              {onBackToChat && (
                <button type="button" className="pack-button" onClick={onBackToChat}>
                  返回对话
                </button>
              )}
            </div>
          </header>
          {error && (
            <p className="pack-error" role="alert">
              {error}
            </p>
          )}
          {empty ? (
            loading ? (
              <p className="pack-empty">正在读取狗群成员…</p>
            ) : (
              (templates ?? <p className="pack-empty">狗群里还没有成员</p>)
            )
          ) : (
            <>
              <PackTimeline data={data} roster={roster} selectedId={selected?.id} onSelectMember={choose} />
              <div className={templates ? 'pack-below' : undefined}>
                <PugPackBoard
                  members={members}
                  roster={roster}
                  services={services}
                  timeline={messages}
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
                  onSelectMember={onSelectMember}
                  onSendMember={(member, text, submittedDraft) =>
                    props.onSendBoardMember
                      ? props.onSendBoardMember(member, text, submittedDraft)
                      : props.onSendMember(member, text, submittedDraft)
                  }
                  onSendAll={(text, submittedDraft, subset) => props.onSendAll(text, submittedDraft, subset)}
                />
                {templates}
              </div>
            </>
          )}
        </div>
      </div>
      {panel &&
        (props.renderMemberPanel?.(panel) ?? (
          <div ref={panelRef}>
            <SideSheet
              title={<span translate="no">{panel.title}</span>}
              label={panel.title}
              names
              subtitle={<span translate="no">{panel.status}</span>}
              leading={panel.avatar}
              className="pack-sheet"
              onClose={panel.onClose}
            >
              {panel.content}
            </SideSheet>
          </div>
        ))}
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
  initialMemberId,
  renderMemberPanel,
}: PugPackDashboardProps) {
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

  // Open the member the dashboard was opened for once it has loaded; later choices are the user's.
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
  const selected = activeMembers.find((member) => member.id === swarm.selectionKey);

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
      renderMemberPanel={renderMemberPanel}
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
