import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import type { RunRecord, RuntimeTarget, Workflow } from '../../shared/types';
import { providerNames } from '../../shared/delegation';
import type { SwarmMemberView } from '../SwarmWorkspace';
import { currentLocale, translateInterfaceText, withNames } from '../i18n';
import { PugPixelSprite, type PugScale } from './PugPixelAvatars';
import type { PugAssignment } from './pug-roster';
import {
  buildPackTimeline,
  packSourceKey,
  packTicks,
  placePackBars,
  type PackBar,
  type PackBarSource,
  type PackLane,
  type PackLaneStatus,
  type PackService,
  type PackTimelineData,
} from './pack-timeline';

const statusText: Record<PackLaneStatus, string> = {
  working: '正在做',
  'needs-you': '等你确认',
  'waiting-on': '等前面做完',
  queued: '排队中',
  background: '等后台比对',
  done: '做完了',
  failed: '失败',
  blocked: '需要处理',
  interrupted: '已中断',
  stopped: '已停止',
};
const troubled: ReadonlySet<PackLaneStatus> = new Set(['failed', 'blocked', 'interrupted', 'needs-you']);

/** The service's name as shown; empty when the records do not say who it was. */
export function packSourceName(source: PackBarSource): string {
  if (source.service === 'local') return translateInterfaceText('本机模型');
  if (source.service === 'api') return 'API';
  return source.service ? providerNames[source.service] : source.provider ? providerNames[source.provider] : '';
}

/** Names to show: several members with the same role get a number so they can be told apart. */
export function packMemberNames(members: readonly SwarmMemberView[]): Map<string, string> {
  const total = new Map<string, number>();
  for (const member of members) total.set(member.role, (total.get(member.role) ?? 0) + 1);
  const used = new Map<string, number>();
  return new Map(
    members.map((member) => {
      const at = (used.get(member.role) ?? 0) + 1;
      used.set(member.role, at);
      return [member.id, total.get(member.role)! > 1 ? `${member.role} ${at}` : member.role];
    }),
  );
}

/** What a member is doing in plain words, naming the one it waits for. Ready to show as written. */
export function packStatusText(lane: PackLane, names: ReadonlyMap<string, string>): string {
  const only = lane.waitsOn.length === 1 ? names.get(lane.waitsOn[0]!) : undefined;
  return only ? withNames('等 {0} 做完', [only]) : translateInterfaceText(statusText[lane.status]);
}

/** The member's own pug, wearing the colour of the service that works for it now. */
export function PackPug({
  assignment,
  service,
  scale = 2,
}: {
  assignment?: PugAssignment;
  service?: PackService;
  scale?: PugScale;
}) {
  return (
    <span className={`pack-pug${service ? ` svc-${service}` : ''}`}>
      <PugPixelSprite
        archetype={assignment?.archetype ?? 'helper'}
        collar={service ? 'currentColor' : assignment?.collar}
        scale={scale}
      />
    </span>
  );
}

const dayOf = (at: number) => new Date(at).toDateString();
const clock = (at: number, seconds = false) =>
  new Date(at).toLocaleTimeString(currentLocale(), {
    hour: 'numeric',
    minute: '2-digit',
    ...(seconds ? { second: '2-digit' } : {}),
  });
const date = (at: number) => new Date(at).toLocaleDateString(currentLocale(), { month: 'numeric', day: 'numeric' });

function tickText(at: number, index: number, ticks: readonly number[], step: number) {
  if (step >= 86_400_000 && index) return date(at);
  const newDay = index ? dayOf(at) !== dayOf(ticks[index - 1]!) : dayOf(at) !== dayOf(ticks.at(-1)!);
  return `${newDay ? `${date(at)} ` : ''}${clock(at, step < 60_000)}`;
}

/** "14:00 – 14:12", "14:12 开始，还在做": only what was recorded. Ready to show as written. */
export function packBarTime(bar: PackBar): string {
  const seconds = bar.state !== 'running' && bar.end !== undefined && bar.end - bar.start < 60_000;
  const from = clock(bar.start, seconds);
  if (bar.state === 'running') return withNames('{0} 开始，还在做', [from]);
  if (bar.end === undefined) return withNames('{0} 开始，没有记录结束时间', [from]);
  const to = clock(bar.end, seconds);
  return `${from} – ${dayOf(bar.start) === dayOf(bar.end) ? to : `${date(bar.end)} ${to}`}`;
}

/** What a stretch was about: its plan step, the service taking over, or the member's task. */
function barText(lane: PackLane, bar: PackBar): string {
  const source = packSourceName(bar);
  if (bar.step) return bar.step;
  if (bar.handoff && source) return withNames('{0} 接着做', [source]);
  return lane.member.parentId ? lane.member.task.replace(/\s+/g, ' ').trim().slice(0, 80) : source;
}

/** The live timeline of the pack; redraws by itself while someone is working. */
export function usePackTimeline({
  members,
  runs,
  workflows,
  targets,
  localTargetIds,
  now: fixed,
}: {
  members: readonly SwarmMemberView[];
  runs: readonly RunRecord[];
  workflows?: readonly Workflow[];
  targets?: readonly RuntimeTarget[];
  localTargetIds?: ReadonlySet<string>;
  /** Fixed clock for previews and tests. */
  now?: number;
}): PackTimelineData {
  const [tick, setTick] = useState(() => fixed ?? Date.now());
  const data = useMemo(
    () =>
      buildPackTimeline({
        members,
        runs,
        workflows,
        targets,
        localTargetIds,
        now: fixed ?? Math.max(tick, Date.now()),
      }),
    [members, runs, workflows, targets, localTargetIds, fixed, tick],
  );
  // One redraw per visible change: about a second at first, half a minute once the pack has run for hours.
  const every =
    fixed === undefined && data.axis?.now !== undefined
      ? Math.min(30_000, Math.max(1_000, Math.round((data.elapsedMs ?? 0) / 400_000) * 1_000))
      : 0;
  useEffect(() => {
    if (!every) return;
    const timer = setInterval(() => setTick(Date.now()), every);
    return () => clearInterval(timer);
  }, [every]);
  return data;
}

export const packLaneButtonId = (memberId: string) => `pack-lane-${memberId}`;

/**
 * The pack on one clock: a lane per member, a bar per stretch of work in the colour of the service doing it.
 * Choosing a member or a bar only reports the member; its details open wherever the caller shows them.
 */
export function PackTimeline({
  data,
  roster,
  selectedId,
  onSelectMember,
}: {
  data: PackTimelineData;
  roster: ReadonlyMap<string, PugAssignment>;
  selectedId?: string;
  onSelectMember: (member: SwarmMemberView) => void;
}) {
  const { lanes, axis, sources } = data;
  const names = useMemo(() => packMemberNames(lanes.map((lane) => lane.member)), [lanes]);
  const at = (value: number) => (axis ? ((value - axis.start) / (axis.end - axis.start)) * 100 : 0);
  const { step, ticks } = axis ? packTicks(axis) : { step: 0, ticks: [] };
  const scroller = useRef<HTMLDivElement>(null);
  const live = axis?.now !== undefined;
  // In a narrow pane open on "now", not on how the pack began.
  useEffect(() => {
    if (live && scroller.current) scroller.current.scrollLeft = scroller.current.scrollWidth;
  }, [live]);
  return (
    <div className="pack-chart">
      <div className="pack-scroll" ref={scroller}>
        <div className="pack-lanes">
          {axis && (
            <div className="pack-clock" aria-hidden="true" translate="no">
              {ticks.map((tick, index) => (
                <span key={tick} style={{ left: `${at(tick)}%` }}>
                  {tickText(tick, index, ticks, step)}
                </span>
              ))}
            </div>
          )}
          <ul>
            {lanes.map((lane) => {
              const name = names.get(lane.id)!;
              const selected = lane.id === selectedId;
              const status = packStatusText(lane, names);
              return (
                <li key={lane.id} className="pack-lane" data-member={lane.id} data-status={lane.status}>
                  <div className="pack-who-cell">
                    <button
                      type="button"
                      id={packLaneButtonId(lane.id)}
                      className="pack-who"
                      aria-pressed={selected}
                      title={`${name}\n${status}`}
                      data-names
                      onClick={() => onSelectMember(lane.member)}
                    >
                      <PackPug assignment={roster.get(lane.id)} service={lane.service} />
                      <span className="pack-who-text" translate="no">
                        <span>{name}</span>
                        <small className={troubled.has(lane.status) ? 'attention' : undefined}>{status}</small>
                      </span>
                    </button>
                  </div>
                  <div className="pack-track">
                    {axis &&
                      placePackBars(lane.bars, axis).map(({ bar, left, width }) => {
                        const label = barText(lane, bar);
                        const about = [name, packSourceName(bar), packBarTime(bar)].filter(Boolean).join('\n');
                        return (
                          <button
                            key={bar.id}
                            type="button"
                            className={`pack-bar ${bar.state}${bar.service ? ` svc-${bar.service}` : ''}`}
                            style={{ left: `${left}%`, width: `${width}%` } as CSSProperties}
                            aria-pressed={selected}
                            aria-label={[label, ...about.split('\n')].filter(Boolean).join(' · ')}
                            title={about}
                            data-names
                            onClick={() => onSelectMember(lane.member)}
                          >
                            <span translate="no">{label}</span>
                            {bar.state === 'running' && <i aria-hidden="true" />}
                          </button>
                        );
                      })}
                  </div>
                </li>
              );
            })}
          </ul>
          {axis?.now !== undefined && (
            <div className="pack-now-layer" aria-hidden="true">
              <i className="pack-now" style={{ left: `${at(axis.now)}%` }}>
                <span>现在</span>
              </i>
            </div>
          )}
        </div>
      </div>
      {sources.length > 1 && (
        <p className="pack-services" translate="no">
          {sources.map((source) => (
            <PackSource key={packSourceKey(source)} source={source} />
          ))}
        </p>
      )}
    </div>
  );
}

export function PackSource({ source }: { source: PackBarSource }) {
  return (
    <span className={`pack-source${source.service ? ` svc-${source.service}` : ''}`} translate="no">
      {packSourceName(source)}
    </span>
  );
}
