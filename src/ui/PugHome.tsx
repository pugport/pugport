import { useEffect, useState } from 'react';
import { ShieldHalf } from 'lucide-react';
import { quotaLines, quotaPlan, type QuotaLine } from '../shared/quota-summary';
import { automaticApiTarget } from '../shared/automatic-executors';
import { hasUsableAccount } from '../shared/runtime-readiness';
import { workflowAttention } from '../shared/conversation-activity';
import type { HybridRoute } from '../shared/hybrid';
import type { ConversationPack, PackExecutor } from '../shared/packs';
import type { AppState, Conversation, RouteDecision, RouteTier, RuntimeTarget, Workflow } from '../shared/types';
import { serviceOf, type ServiceId } from '../shared/service';
import { PixelMeter, ServicePug } from './ServicePug';
import { SideSheet } from './SideSheet';
import { compactResetLabel } from './UsageQuota';
import { isExecutingWorkflow } from './queue-utils';
import { shownName, shownTitle, translateInterfaceText, withNames } from './i18n';
import { PackPug, assignPugRoster, packServices, type PackService } from './pug-pack';
import type { Api } from './Workspace';

const leadPug = assignPugRoster([{ id: 'lead', depth: 0 }]).get('lead');
/** Enough for one calm row; the rest stay on the usage page. */
const rowLimit = 6;

export type HomePug = {
  target: RuntimeTarget;
  service: ServiceId;
  line?: QuotaLine;
  /** What is left, 0–100; absent when the service reports nothing. */
  left?: number;
  /** The service says this account has no limit. */
  unlimited?: true;
  resetsAt?: string;
  busy: boolean;
};

/** "Claude · 本机" reads as plain "Claude" here, unless another account would then have the same name. */
export function pugName(state: Pick<AppState, 'targets'>, label: string) {
  const short = (value: string) => value.replace(/\s*·\s*本机$/, '');
  return shownName(
    state.targets.filter((target) => short(target.label) === short(label)).length > 1 ? label : short(label),
  );
}

/** One Pug per account the user turned on: subscriptions first, then models on this computer, then API cards. */
export function homePugs(state: Pick<AppState, 'targets' | 'runtimes' | 'runs'>): HomePug[] {
  const lines = new Map(quotaLines(state.runtimes, state.targets).map((line) => [line.id, line]));
  const running = new Set(state.runs.filter((run) => run.status === 'running').map((run) => run.route.runtimeId));
  // A local model's server is off until it is needed; its card still lists the models on this Mac.
  const installed = new Set(
    state.runtimes
      // Not signed in yet: it cannot take work, and "pay as you go" would be a guess. The guide below offers the sign-in.
      .filter((item) => (item.local && item.models.length) || !['missing', 'auth-required'].includes(item.status))
      .map((item) => item.id),
  );
  const rank = (pug: HomePug) => (pug.line ? 0 : pug.service === 'local' ? 1 : 2);
  return state.targets
    .filter((target) => target.enabled && installed.has(target.id))
    .map((target) => {
      const line = lines.get(target.id);
      const left = line?.bars?.find((value) => value !== undefined) ?? line?.tightest;
      return {
        target,
        service: serviceOf(target),
        ...(line ? { line } : {}),
        ...(left !== undefined ? { left } : {}),
        ...(state.runtimes.find((item) => item.id === target.id)?.quota.unlimited ? { unlimited: true as const } : {}),
        resetsAt: line?.windows.find((window) => window.remaining === left)?.resetsAt,
        busy: running.has(target.id),
      };
    })
    .sort((a, b) => rank(a) - rank(b));
}

/** Which account would take this text right now. The real choice is made when the message is sent. */
export function useRoutePreview(
  api: Api,
  input: { prompt: string; projectPath: string; tier?: RouteTier } | undefined,
  delay = 450,
): RouteDecision | undefined {
  const [decision, setDecision] = useState<RouteDecision>();
  const prompt = input?.prompt.trim();
  const projectPath = input?.projectPath;
  const tier = input?.tier;
  useEffect(() => {
    if (!prompt || !projectPath) {
      setDecision(undefined);
      return;
    }
    let current = true;
    const timer = setTimeout(() => {
      // No account free, or none signed in: the send itself explains that, so the row just stays quiet.
      api<RouteDecision>('/api/route', { prompt: prompt.slice(0, 100_000), projectPath, tier })
        .then((value) => current && setDecision(value))
        .catch(() => current && setDecision(undefined));
    }, delay);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [api, prompt, projectPath, tier, delay]);
  return decision;
}

export function PugHome({
  state,
  projectName,
  picked,
  expected,
  hybrid,
  now,
  onPick,
  onAllAccounts,
}: {
  state: AppState;
  projectName?: string;
  /** The account the user chose for the next message. */
  picked?: string;
  /** The account automatic dispatch would choose for what is typed. */
  expected?: string;
  /** Set while this chat keeps files on this computer: the two cards that share the turn. */
  hybrid?: HybridRoute;
  now: number;
  onPick: (runtimeId: string) => void;
  onAllAccounts?: () => void;
}) {
  const [openId, setOpenId] = useState<string>();
  const every = homePugs(state);
  // An account whose limit cannot be read says nothing here; it still takes work and stays on the accounts page.
  const readable = every.filter((pug) => !pug.line || pug.line.pending || pug.left !== undefined || pug.unlimited);
  const all = readable.length ? readable : every;
  const chosen = hybrid ? [hybrid.cloud.runtimeId, hybrid.local.runtimeId] : [picked || expected || ''].filter(Boolean);
  const first = all.slice(0, rowLimit);
  // The account taking the message is always in the row, even when it is not one of the first few.
  const missing = every.filter((pug) => chosen.includes(pug.target.id) && !first.includes(pug));
  const shown = [...first.slice(0, rowLimit - missing.length), ...missing];
  const lit = shown.some((pug) => chosen.includes(pug.target.id));
  const open = every.find((pug) => pug.target.id === openId);
  const name = (id: string | undefined) =>
    pugName(state, state.targets.find((target) => target.id === id)?.label ?? id ?? '');
  return (
    <div className="pug-home">
      <h1 className={projectName ? 'pug-home-project' : 'sr-only'} data-names={projectName ? true : undefined}>
        {projectName ? withNames('在 {0} 里开始', [projectName]) : '新任务'}
      </h1>
      {shown.length > 0 && (
        <div className={`pug-row ${lit ? 'lit' : ''}`} role="list">
          {shown.map((pug) => {
            const on = chosen.includes(pug.target.id);
            const low = pug.left !== undefined && pug.left < 10;
            return (
              <div role="listitem" key={pug.target.id}>
                <button
                  type="button"
                  className={`pug-seat ${on ? 'on' : ''}`}
                  aria-expanded={openId === pug.target.id}
                  onClick={() => setOpenId(openId === pug.target.id ? undefined : pug.target.id)}
                >
                  {pug.busy ? (
                    <span className="pug-busy" role="img" aria-label="正在干活" data-service={pug.service}>
                      <i />
                      <i />
                      <i />
                    </span>
                  ) : (
                    low && (
                      <span className="pug-asleep" aria-hidden="true" translate="no">
                        zz
                      </span>
                    )
                  )}
                  <ServicePug service={pug.service} size={80} />
                  <span className="pug-name" translate="no">
                    {pugName(state, pug.target.label)}
                  </span>
                  {pug.left !== undefined ? (
                    <span className="pug-left" translate="no">
                      {pug.left}
                      <small>%</small>
                    </span>
                  ) : (
                    <span className="pug-left words">
                      {pug.service === 'local' || pug.unlimited ? '不限量' : '按量'}
                    </span>
                  )}
                  <PixelMeter value={pug.left ?? (pug.service === 'local' ? 100 : undefined)} service={pug.service} />
                  <span className="pug-reset">
                    {pug.resetsAt
                      ? compactResetLabel(pug.resetsAt, now)
                      : pug.service === 'local'
                        ? '留在这台电脑'
                        : (pug.line && pug.left === undefined && '还没读到额度') || ' '}
                  </span>
                </button>
              </div>
            );
          })}
        </div>
      )}
      {every.length > shown.length && onAllAccounts && (
        <button type="button" className="button quiet tiny pug-more" onClick={onAllAccounts}>
          {withNames('还有 {0} 个账号', [String(every.length - shown.length)])}
        </button>
      )}
      {open && (
        <SideSheet
          title={<span translate="no">{pugName(state, open.target.label)}</span>}
          label={pugName(state, open.target.label)}
          names
          onClose={() => setOpenId(undefined)}
        >
          <AccountDetail state={state} pug={open} now={now} />
          {!hybrid && (
            <button
              type="button"
              className="button primary pug-take"
              onClick={() => {
                onPick(picked === open.target.id ? '' : open.target.id);
                setOpenId(undefined);
              }}
            >
              {picked === open.target.id ? '改回自动派发' : '下一件交给它'}
            </button>
          )}
        </SideSheet>
      )}
      <p className="sr-only" role="status">
        {lit && !hybrid ? withNames(picked ? '下一件交给 {0}' : '预计交给 {0}', [name(chosen[0])]) : ''}
      </p>
    </div>
  );
}

/** The collar colours a pack knows; another service's pug keeps its own collar. */
const packService = (service: ServiceId) =>
  (packServices as readonly string[]).includes(service) ? (service as PackService) : undefined;

/** A new task a pack will do: its lead and members, and who does each part. */
export function PackHome({
  state,
  pack,
  lead,
}: {
  state: Pick<AppState, 'targets'>;
  pack: ConversationPack;
  lead?: PackExecutor;
}) {
  const roster = assignPugRoster(pack.members.map((member) => ({ id: member.name, depth: 1, role: member.name })));
  const seats = [
    { key: '\u0000lead', name: translateInterfaceText('领航员'), executor: lead, assignment: undefined },
    ...pack.members.map((member) => ({
      key: member.name,
      name: translateInterfaceText(member.name),
      executor: member.executor,
      assignment: roster.get(member.name),
    })),
  ];
  return (
    <div className="pug-home">
      <h1 className="pug-home-project" translate="no">
        {translateInterfaceText(pack.name)}
      </h1>
      <div className="pug-row pack-home-row" role="list">
        {seats.map(({ key, name, executor, assignment }) => {
          const target = state.targets.find((item) => item.id === executor?.runtimeId && item.enabled);
          return (
            <div role="listitem" key={key} className="pack-home-seat">
              <PackPug
                assignment={assignment ?? leadPug}
                service={target && packService(serviceOf(target))}
                scale={4}
              />
              <span className="pug-name" translate="no">
                {name}
              </span>
              <span className="pug-reset" translate="no">
                {target ? pugName(state, target.label) : translateInterfaceText('自动')}
              </span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

function AccountDetail({ state, pug, now }: { state: AppState; pug: HomePug; now: number }) {
  const plan = quotaPlan(state.runtimes.find((item) => item.id === pug.target.id))?.label;
  return (
    <div className="account-detail">
      <ServicePug service={pug.service} size={64} />
      {pug.left !== undefined && <PixelMeter value={pug.left} cells={20} service={pug.service} />}
      <dl>
        {(pug.line?.windows ?? []).map((window) => (
          <div key={window.name}>
            <dt>{window.name}</dt>
            <dd>
              {window.remaining === undefined ? '没有读数' : `剩余 ${window.remaining}%`}
              {window.resetsAt && <small>{compactResetLabel(window.resetsAt, now)}</small>}
            </dd>
          </div>
        ))}
        {plan && (
          <div>
            <dt>套餐</dt>
            <dd translate="no">{plan}</dd>
          </div>
        )}
        <div>
          <dt>现在</dt>
          <dd>{pug.busy ? '正在干活' : '空闲'}</dd>
        </div>
      </dl>
      {pug.line?.reference && <p>这是上一次成功读到的额度。</p>}
    </div>
  );
}

/** One line under the composer: who will do it, and what "this computer checks first" means when it is on. */
export function DispatchNote({
  state,
  picked,
  named,
  expected,
  hybrid,
  pack,
}: {
  state: AppState;
  picked?: string;
  /** The user called who answers, or a group or a lead does. */
  named?: boolean;
  expected?: string;
  hybrid?: HybridRoute;
  pack?: ConversationPack;
}) {
  const name = (id: string | undefined) =>
    pugName(state, state.targets.find((target) => target.id === id)?.label ?? id ?? '');
  const id = picked || expected;
  const left = id ? homePugs(state).find((pug) => pug.target.id === id)?.left : undefined;
  if (hybrid)
    return (
      <p className="dispatch-note" data-names>
        <ShieldHalf size={14} aria-hidden="true" />
        {withNames('{0} 先遮住隐私内容，{1} 只收到遮过的文字。用到时才打开本机模型，用完自动关。', [
          name(hybrid.local.runtimeId),
          name(hybrid.cloud.runtimeId),
        ])}
      </p>
    );
  if (pack)
    return (
      <p className="dispatch-note">
        {pack.confirmPlan ? '领航员先写计划给你看，你同意了再分给成员。' : '领航员先写计划，再分给成员，最后汇总给你。'}
      </p>
    );
  if (picked && state.apiProviders?.some((item) => item.targetId === picked && item.onThisComputer))
    return <p className="dispatch-note">全程只用这台电脑上的模型。发送时自动打开，用完自动关。</p>;
  const usable = homePugs(state).filter(
    ({ service, target }) =>
      service !== 'local' &&
      !state.settings?.excludedExecutors?.includes(target.id) &&
      hasUsableAccount({ targets: [target], runtimes: state.runtimes }),
  );
  const ready = usable.filter(({ target }) =>
    state.runtimes.some((card) => card.id === target.id && automaticApiTarget(card, Date.now())),
  );
  if (!id && !named && usable.length && !ready.length)
    return (
      <p className="dispatch-note" data-names>
        {withNames('{0} 按用量收费，“自动”不会用它。要用它，点发送键左边的按钮选它。', [
          pugName(state, usable[0]!.target.label),
        ])}
      </p>
    );
  if (!id && !named && ready.length)
    return (
      <p className="dispatch-note" data-names>
        {ready.length === 1
          ? withNames('已连上 {0}。再连一个账户，额度用完时能自动接着做。', [pugName(state, ready[0]!.target.label)])
          : state.settings?.accountStrategy === 'rotate'
            ? '新对话轮流交给各个账户，进行中的对话尽量不换。'
            : state.settings?.accountStrategy === 'fill'
              ? '按顺序用完一个账户再换下一个，进行中的对话尽量不换。'
              : '自动选账户：快重置的额度先用，进行中的对话尽量不换。'}
      </p>
    );
  return (
    <p className="dispatch-note" data-names>
      {id &&
        (left === undefined
          ? withNames(picked ? '下一件交给 {0}' : '预计交给 {0}', [name(id)])
          : withNames(picked ? '下一件交给 {0}，还剩 {1}%' : '预计交给 {0}，还剩 {1}%', [name(id), String(left)]))}
    </p>
  );
}

/** Chats that are working or waiting for the user, newest first. */
export function HomeTasks({
  state,
  conversations,
  now,
  onOpen,
}: {
  state: AppState;
  conversations: Conversation[];
  now: number;
  onOpen: (conversation: Conversation) => void;
}) {
  const runs = new Map(state.runs.map((run) => [run.id, run]));
  const chats = new Map(
    conversations
      .filter((item) => !item.archivedAt && !item.deletedAt && !item.sideChat && !item.incognito)
      .map((item) => [item.id, item]),
  );
  const seen = new Set<string>();
  const rows = [...(state.workflows ?? [])]
    .filter((workflow) => !workflow.deletedAt && !workflow.delegation)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
    .flatMap((workflow: Workflow) => {
      const chat = chats.get(workflow.conversationId);
      const run = runs.get(workflow.runIds?.at(-1) ?? '');
      const waiting = !!workflowAttention(workflow, run, now);
      if (!chat || seen.has(chat.id) || (!waiting && !isExecutingWorkflow(workflow))) return [];
      seen.add(chat.id);
      const target = state.targets.find((item) => item.id === run?.route.runtimeId);
      return [{ chat, waiting, target }];
    })
    .slice(0, 4);
  if (!rows.length) return null;
  return (
    <div className="home-tasks">
      {rows.map(({ chat, waiting, target }) => (
        <button type="button" key={chat.id} onClick={() => onOpen(chat)}>
          <ServicePug service={target ? serviceOf(target) : 'other'} />
          <span className="home-task-title">
            <b>{shownTitle(chat.title)}</b>
            <span className={waiting ? 'waiting' : ''}>{waiting ? '等你处理' : '正在做'}</span>
          </span>
          {target && <span translate="no">{pugName(state, target.label)}</span>}
        </button>
      ))}
    </div>
  );
}
