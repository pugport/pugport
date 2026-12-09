import { useId, useMemo, useState } from 'react';
import type { SwarmCommunication, SwarmMemberView } from '../SwarmWorkspace';
import { translateInterfaceText, withNames } from '../i18n';
import { PugAvatarTile } from './PugPixelAvatars';
import { pugMemberTone } from './pug-pack-types';
import type { PugAssignment } from './pug-roster';

export const GRAPH_NODE_WIDTH = 160;
export const GRAPH_NODE_HEIGHT = 48;
export const GRAPH_MAX_DEPTH = 4;
export const GRAPH_SIBLING_LIMIT = 8;
export const GRAPH_OVERFLOW_WIDTH = 72;
export const GRAPH_COLUMN_GAP = 24;
export const GRAPH_ROW_GAP = 56;

export type PugGraphNode = {
  id: string;
  member: SwarmMemberView;
  depth: number;
  x: number;
  y: number;
  width: number;
  height: number;
};

/** The `+N` card standing in for a parent's children past the sibling limit; `expanded` turns it into a collapse card. */
export type PugGraphOverflow = {
  id: string;
  parentId: string;
  hiddenCount: number;
  expanded: boolean;
  depth: number;
  x: number;
  y: number;
  width: number;
  height: number;
};

export type PugGraphEdgeKind = 'delegation' | 'depends' | 'message';

export type PugGraphEdge = {
  id: string;
  kind: PugGraphEdgeKind;
  from: string;
  to: string;
  /** Message edges only: how many messages went from `from` to `to`. */
  count?: number;
  path: string;
  /** Midpoint of the curve, for a count label. */
  mid: { x: number; y: number };
};

export type PugGraphLayout = {
  width: number;
  height: number;
  nodes: PugGraphNode[];
  overflow: PugGraphOverflow[];
  edges: PugGraphEdge[];
};

type Box = { x: number; y: number; width: number; height: number };

const overflowId = (parentId: string) => `overflow:${parentId}`;
const rowY = (depth: number) => depth * (GRAPH_NODE_HEIGHT + GRAPH_ROW_GAP);

/** A cubic bezier between two boxes: bottom-to-top across rows, side-to-side within one row. */
function edgeGeometry(a: Box, b: Box, offset = 0) {
  const round = (value: number) => Math.round(value * 10) / 10;
  let sx: number, sy: number, ex: number, ey: number, c1x: number, c1y: number, c2x: number, c2y: number;
  if (b.y >= a.y + a.height) {
    sx = a.x + a.width / 2 + offset;
    sy = a.y + a.height;
    ex = b.x + b.width / 2 + offset;
    ey = b.y;
    const bend = (ey - sy) / 2;
    [c1x, c1y, c2x, c2y] = [sx, sy + bend, ex, ey - bend];
  } else if (b.y + b.height <= a.y) {
    sx = a.x + a.width / 2 + offset;
    sy = a.y;
    ex = b.x + b.width / 2 + offset;
    ey = b.y + b.height;
    const bend = (sy - ey) / 2;
    [c1x, c1y, c2x, c2y] = [sx, sy - bend, ex, ey + bend];
  } else {
    const forward = b.x >= a.x;
    const rawSx = forward ? a.x + a.width : a.x;
    const rawEx = forward ? b.x : b.x + b.width;
    const span = Math.abs(rawEx - rawSx);
    if (span > GRAPH_COLUMN_GAP + 8) {
      // Arc underneath intermediate cards when connecting non-adjacent siblings on the same depth row.
      sx = a.x + a.width / 2 + offset;
      sy = a.y + a.height;
      ex = b.x + b.width / 2 + offset;
      ey = b.y + b.height;
      const drop = Math.min(44, 24 + span * 0.05);
      [c1x, c1y, c2x, c2y] = [sx, sy + drop, ex, ey + drop];
    } else {
      sx = rawSx;
      sy = a.y + a.height / 2 + offset;
      ex = rawEx;
      ey = b.y + b.height / 2 + offset;
      const bend = Math.max(24, span / 2) * (forward ? 1 : -1);
      [c1x, c1y, c2x, c2y] = [sx + bend, sy, ex - bend, ey];
    }
  }
  const path = `M ${round(sx)} ${round(sy)} C ${round(c1x)} ${round(c1y)}, ${round(c2x)} ${round(c2y)}, ${round(ex)} ${round(ey)}`;
  // Point at t = 0.5 on the cubic.
  const mid = {
    x: round((sx + 3 * c1x + 3 * c2x + ex) / 8),
    y: round((sy + 3 * c1y + 3 * c2y + ey) / 8),
  };
  return { path, mid };
}

/**
 * Pure top-down tree layout. Rows follow each member's depth along its parent chain (cycles cut, clamped to
 * 0..GRAPH_MAX_DEPTH); anything deeper is placed beside its ancestor's other children on the last row. A parent with
 * more than GRAPH_SIBLING_LIMIT children shows the first ones plus a `+N` card unless it is in `expandedParents`.
 */
export function computePugGraphLayout(
  members: readonly SwarmMemberView[],
  communications: readonly SwarmCommunication[],
  expandedParents: ReadonlySet<string> = new Set(),
): PugGraphLayout {
  const byId = new Map(members.map((member) => [member.id, member]));

  // Real parent (present and not part of a cycle) and true depth for every member.
  const parentOf = new Map<string, string>();
  const depthOf = new Map<string, number>();
  for (const member of members) {
    const chain: string[] = [];
    const seen = new Set<string>([member.id]);
    let current = member.parentId;
    while (current && byId.has(current) && !seen.has(current)) {
      seen.add(current);
      chain.push(current);
      current = byId.get(current)!.parentId;
    }
    const cyclic = Boolean(current && seen.has(current));
    if (!cyclic && chain.length) parentOf.set(member.id, chain[0]!);
    depthOf.set(member.id, cyclic ? 0 : chain.length);
  }

  // Layout parent: members past the last row hang under their ancestor one row above it.
  const layoutParent = (id: string): string | undefined => {
    let parent = parentOf.get(id);
    while (parent && (depthOf.get(parent) ?? 0) >= GRAPH_MAX_DEPTH) parent = parentOf.get(parent);
    return parent;
  };
  const children = new Map<string, SwarmMemberView[]>();
  const roots: SwarmMemberView[] = [];
  for (const member of members) {
    const parent = layoutParent(member.id);
    if (parent) children.set(parent, [...(children.get(parent) ?? []), member]);
    else roots.push(member);
  }

  type Item = { kind: 'member'; member: SwarmMemberView } | { kind: 'overflow'; parentId: string; hidden: number };
  const visibleChildren = (id: string): Item[] => {
    const list = children.get(id) ?? [];
    if (list.length <= GRAPH_SIBLING_LIMIT) return list.map((member) => ({ kind: 'member', member }));
    const expanded = expandedParents.has(id);
    const shown = expanded ? list : list.slice(0, GRAPH_SIBLING_LIMIT);
    return [
      ...shown.map((member) => ({ kind: 'member' as const, member })),
      { kind: 'overflow' as const, parentId: id, hidden: list.length - GRAPH_SIBLING_LIMIT },
    ];
  };
  const rowOf = (member: SwarmMemberView) => Math.min(GRAPH_MAX_DEPTH, depthOf.get(member.id) ?? 0);

  const widths = new Map<string, number>();
  const itemWidth = (item: Item) => (item.kind === 'member' ? subtreeWidth(item.member) : GRAPH_OVERFLOW_WIDTH);
  const rowWidth = (items: readonly Item[]) =>
    items.reduce((sum, item) => sum + itemWidth(item), 0) + Math.max(0, items.length - 1) * GRAPH_COLUMN_GAP;
  const subtreeWidth = (member: SwarmMemberView): number => {
    const cached = widths.get(member.id);
    if (cached !== undefined) return cached;
    const width = Math.max(GRAPH_NODE_WIDTH, rowWidth(visibleChildren(member.id)));
    widths.set(member.id, width);
    return width;
  };

  const nodes: PugGraphNode[] = [];
  const overflow: PugGraphOverflow[] = [];
  const place = (member: SwarmMemberView, left: number) => {
    const width = subtreeWidth(member);
    const depth = rowOf(member);
    nodes.push({
      id: member.id,
      member,
      depth,
      x: left + (width - GRAPH_NODE_WIDTH) / 2,
      y: rowY(depth),
      width: GRAPH_NODE_WIDTH,
      height: GRAPH_NODE_HEIGHT,
    });
    const items = visibleChildren(member.id);
    let cursor = left + (width - rowWidth(items)) / 2;
    for (const item of items) {
      if (item.kind === 'member') {
        place(item.member, cursor);
        cursor += itemWidth(item) + GRAPH_COLUMN_GAP;
      } else {
        const childDepth = Math.min(GRAPH_MAX_DEPTH, depth + 1);
        overflow.push({
          id: overflowId(item.parentId),
          parentId: item.parentId,
          hiddenCount: item.hidden,
          expanded: expandedParents.has(item.parentId),
          depth: childDepth,
          x: cursor,
          y: rowY(childDepth),
          width: GRAPH_OVERFLOW_WIDTH,
          height: GRAPH_NODE_HEIGHT,
        });
        cursor += GRAPH_OVERFLOW_WIDTH + GRAPH_COLUMN_GAP;
      }
    }
  };
  let left = 0;
  for (const root of roots) {
    place(root, left);
    left += subtreeWidth(root) + GRAPH_COLUMN_GAP;
  }

  const boxes = new Map<string, Box>([...nodes, ...overflow].map((box) => [box.id, box]));
  const edges: PugGraphEdge[] = [];
  const addEdge = (kind: PugGraphEdgeKind, from: string, to: string, offset = 0, count?: number) => {
    const a = boxes.get(from),
      b = boxes.get(to);
    if (!a || !b || from === to) return;
    edges.push({
      id: `${kind}:${from}->${to}`,
      kind,
      from,
      to,
      ...(count !== undefined ? { count } : {}),
      ...edgeGeometry(a, b, offset),
    });
  };

  // Solid delegation edges; children folded into a `+N` card point at that card instead.
  for (const member of members) {
    const parent = parentOf.get(member.id);
    if (!parent) continue;
    if (boxes.has(member.id)) addEdge('delegation', parent, member.id);
  }
  for (const card of overflow) {
    if (!card.expanded) addEdge('delegation', card.parentId, card.id);
  }

  // Dashed dependency edges: workflow IDs resolve to members through every workflow each member has run as.
  const memberOfWorkflow = new Map(
    members.flatMap((member) => member.workflowIds.map((workflowId) => [workflowId, member.id] as const)),
  );
  const dependencyPairs = new Set<string>();
  for (const member of members) {
    for (const workflowId of member.workflow.delegation?.dependsOn ?? []) {
      const from = memberOfWorkflow.get(workflowId);
      if (!from || from === member.id) continue;
      const key = `${from}->${member.id}`;
      if (dependencyPairs.has(key)) continue;
      dependencyPairs.add(key);
      addEdge('depends', from, member.id, 12);
    }
  }

  // Message edges, one per direction with a count; reciprocal pairs offset opposite directions so curves & counts never collide.
  const messageCounts = new Map<string, { from: string; to: string; count: number }>();
  for (const message of communications) {
    if (message.from === message.to) continue;
    const key = `${message.from}->${message.to}`;
    const entry = messageCounts.get(key);
    if (entry) entry.count++;
    else messageCounts.set(key, { from: message.from, to: message.to, count: 1 });
  }
  for (const { from, to, count } of messageCounts.values()) {
    const hasReverse = messageCounts.has(`${to}->${from}`);
    const offset = hasReverse ? (from < to ? -16 : 16) : -12;
    addEdge('message', from, to, offset, count);
  }

  const all = [...nodes, ...overflow];
  const baseHeight = all.length ? Math.max(...all.map((box) => box.y + box.height)) : 0;
  const maxEdgeY = edges.length ? Math.max(...edges.map((edge) => edge.mid.y + 16)) : 0;
  return {
    width: all.length ? Math.max(...all.map((box) => box.x + box.width)) : 0,
    height: Math.max(baseHeight, Math.ceil(maxEdgeY)),
    nodes,
    overflow,
    edges,
  };
}

const edgeClass: Record<PugGraphEdgeKind, string> = {
  delegation: 'pug-graph-edge-delegation',
  depends: 'pug-graph-edge-depends',
  message: 'pug-graph-edge-message',
};
const arrowFill: Record<PugGraphEdgeKind, string> = {
  delegation: 'var(--faint)',
  depends: 'var(--warning)',
  message: 'var(--accent-text)',
};

export function PugPackGraph({
  members,
  roster,
  communications,
  selectedId,
  onSelectMember,
}: {
  members: readonly SwarmMemberView[];
  roster: ReadonlyMap<string, PugAssignment>;
  communications: readonly SwarmCommunication[];
  selectedId?: string;
  onSelectMember: (memberId: string) => void;
}) {
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const [showMessages, setShowMessages] = useState(false);
  const markerPrefix = useId().replace(/:/g, '');
  const layout = useMemo(
    () => computePugGraphLayout(members, communications, expanded),
    [members, communications, expanded],
  );
  const edges = showMessages ? layout.edges : layout.edges.filter((edge) => edge.kind !== 'message');
  const toggleParent = (parentId: string) =>
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(parentId)) next.delete(parentId);
      else next.add(parentId);
      return next;
    });
  const markerId = (kind: PugGraphEdgeKind) => `${markerPrefix}-arrow-${kind}`;

  const roleById = useMemo(() => new Map(members.map((member) => [member.id, member.role])), [members]);
  // Derive dependencies directly from `members` so prerequisites folded into a `+N` overflow card are still announced.
  const dependsByNode = useMemo(() => {
    const memberOfWorkflow = new Map(
      members.flatMap((member) => member.workflowIds.map((workflowId) => [workflowId, member.id] as const)),
    );
    const map = new Map<string, string[]>();
    for (const member of members) {
      const seen = new Set<string>();
      const roles: string[] = [];
      for (const workflowId of member.workflow.delegation?.dependsOn ?? []) {
        const fromId = memberOfWorkflow.get(workflowId);
        if (!fromId || fromId === member.id || seen.has(fromId)) continue;
        seen.add(fromId);
        const fromRole = roleById.get(fromId);
        if (fromRole) roles.push(fromRole);
      }
      if (roles.length) map.set(member.id, roles);
    }
    return map;
  }, [members, roleById]);
  const nodeAriaLabel = (node: PugGraphNode) => {
    const parts = [withNames('{0} · {1}', [node.member.role, translateInterfaceText(node.member.status)])];
    const parentRole = node.member.parentId ? roleById.get(node.member.parentId) : undefined;
    if (parentRole) parts.push(withNames('上级 {0}', [parentRole]));
    const deps = dependsByNode.get(node.id);
    if (deps?.length) parts.push(withNames('依赖 {0}', [deps.join('、')]));
    return parts.join(' · ');
  };

  if (!members.length) return <p className="pug-empty-note">狗群里还没有成员</p>;

  return (
    <section className="pug-graph-view" aria-label="关系图">
      <div className="pug-graph-toolbar">
        <div className="pug-graph-legend">
          <span className="pug-graph-legend-item">
            <i className="pug-graph-legend-line" aria-hidden="true" />
            委派关系
          </span>
          <span className="pug-graph-legend-item">
            <i className="pug-graph-legend-line depends" aria-hidden="true" />
            依赖关系
          </span>
        </div>
        <button
          type="button"
          className="pug-graph-toggle"
          aria-pressed={showMessages}
          onClick={() => setShowMessages((value) => !value)}
        >
          <i className="pug-graph-legend-line message" aria-hidden="true" />
          显示留言连线
        </button>
      </div>
      <div className="pug-graph-canvas-wrap">
        <div className="pug-graph-stage" style={{ width: layout.width, height: layout.height }}>
          <svg
            className="pug-graph-edges"
            width={layout.width}
            height={layout.height}
            viewBox={`0 0 ${layout.width} ${layout.height}`}
            overflow="visible"
            aria-hidden="true"
          >
            <defs>
              {(Object.keys(edgeClass) as PugGraphEdgeKind[]).map((kind) => (
                <marker
                  key={kind}
                  id={markerId(kind)}
                  viewBox="0 0 8 8"
                  refX="7"
                  refY="4"
                  markerWidth="7"
                  markerHeight="7"
                  markerUnits="userSpaceOnUse"
                  orient="auto"
                >
                  <path d="M 0 0 L 8 4 L 0 8 z" style={{ fill: arrowFill[kind] }} />
                </marker>
              ))}
            </defs>
            {edges.map((edge) => (
              <g key={edge.id} data-edge-kind={edge.kind}>
                <path className={edgeClass[edge.kind]} d={edge.path} markerEnd={`url(#${markerId(edge.kind)})`} />
                {edge.kind === 'message' && edge.count && edge.count > 1 ? (
                  <text
                    x={edge.mid.x}
                    y={edge.mid.y - 4}
                    textAnchor="middle"
                    fontSize={11}
                    style={{ fill: arrowFill.message }}
                  >
                    {`×${edge.count}`}
                  </text>
                ) : null}
              </g>
            ))}
          </svg>
          {layout.nodes.map((node) => {
            const assignment = roster.get(node.id);
            const selected = node.id === selectedId;
            return (
              <button
                key={node.id}
                type="button"
                className={selected ? 'pug-graph-node selected' : 'pug-graph-node'}
                style={{ left: node.x, top: node.y }}
                aria-pressed={selected}
                aria-label={nodeAriaLabel(node)}
                data-names
                onClick={() => onSelectMember(node.id)}
              >
                <PugAvatarTile
                  archetype={assignment?.archetype}
                  collar={assignment?.collar}
                  tileLight={assignment?.tileLight}
                  tileDark={assignment?.tileDark}
                  scale={2}
                  status={pugMemberTone(node.member)}
                />
                <span className="pug-graph-node-text">
                  <strong translate="no">{node.member.role}</strong>
                  <span>{node.member.status}</span>
                </span>
              </button>
            );
          })}
          {layout.overflow.map((card) => (
            <button
              key={card.id}
              type="button"
              className="pug-graph-overflow"
              style={{ left: card.x, top: card.y }}
              aria-expanded={card.expanded}
              title={card.expanded ? '收起多出的成员' : `展开其余 ${card.hiddenCount} 位成员`}
              onClick={() => toggleParent(card.parentId)}
            >
              {card.expanded ? '收起' : `+${card.hiddenCount}`}
            </button>
          ))}
        </div>
      </div>
    </section>
  );
}
