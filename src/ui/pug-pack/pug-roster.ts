import type { Workflow } from '../../shared/types';

export const PUG_ARCHETYPE_IDS = [
  'lead',
  'researcher',
  'reviewer',
  'builder',
  'writer',
  'scout',
  'planner',
  'analyst',
  'designer',
  'helper',
] as const;

export type PugArchetypeId = (typeof PUG_ARCHETYPE_IDS)[number];

export type PugArchetypeSpec = {
  id: PugArchetypeId;
  collar: string;
  tileLight: string;
  tileDark: string;
  label: string;
};

export const PUG_ARCHETYPES: Record<PugArchetypeId, PugArchetypeSpec> = {
  lead: {
    id: 'lead',
    collar: '#C2410C',
    tileLight: '#FBEFCF',
    tileDark: '#3D3216',
    label: '领队',
  },
  researcher: {
    id: 'researcher',
    collar: '#3758D6',
    tileLight: '#E3EAFD',
    tileDark: '#232B4A',
    label: '研究员',
  },
  reviewer: {
    id: 'reviewer',
    collar: '#187A42',
    tileLight: '#DDF1E7',
    tileDark: '#1C3329',
    label: '审校员',
  },
  builder: {
    id: 'builder',
    collar: '#7850C4',
    tileLight: '#ECE5FB',
    tileDark: '#2E2549',
    label: '执行员',
  },
  writer: {
    id: 'writer',
    collar: '#BE3A5E',
    tileLight: '#FBE4EA',
    tileDark: '#40222C',
    label: '撰稿员',
  },
  scout: {
    id: 'scout',
    collar: '#147D72',
    tileLight: '#D9F1F2',
    tileDark: '#173638',
    label: '侦察员',
  },
  planner: {
    id: 'planner',
    collar: '#A45A12',
    tileLight: '#FCE6D6',
    tileDark: '#40291A',
    label: '策划师',
  },
  analyst: {
    id: 'analyst',
    collar: '#5F6270',
    tileLight: '#E6E9EF',
    tileDark: '#2A2E38',
    label: '分析师',
  },
  designer: {
    id: 'designer',
    collar: '#A8409A',
    tileLight: '#F7E1F3',
    tileDark: '#3B2138',
    label: '设计师',
  },
  helper: {
    id: 'helper',
    collar: '#5B7A1E',
    tileLight: '#E8F3D6',
    tileDark: '#2A3518',
    label: '助手',
  },
};

/** Non-reserved pool for deterministic FNV-1a assignment; `lead` is reserved strictly for depth-0 coordinators. */
export const NON_RESERVED_PUG_POOL: readonly PugArchetypeId[] = [
  'researcher',
  'reviewer',
  'builder',
  'writer',
  'scout',
  'planner',
  'analyst',
  'designer',
  'helper',
];

/** Six distinct collar hues used to disambiguate multiple pack members sharing the same archetype. */
export const PUG_COLLAR_ROTATION = ['#3758D6', '#187A42', '#7850C4', '#BE3A5E', '#147D72', '#A45A12'] as const;

export type PugRosterInput = {
  id: string;
  depth?: number;
  parentId?: string;
  /** Immutable timestamp when this logical member first joined; prevents continuations from shifting collar order. */
  joinedAt?: string;
  role?: string;
  workflow?: Pick<Workflow, 'delegation' | 'agentPreset' | 'createdAt'>;
};

export type PugAssignment = {
  archetype: PugArchetypeId;
  collar: string;
  tileLight: string;
  tileDark: string;
  collisionIndex: number;
};

/** Standard 32-bit FNV-1a hash for stable cross-session avatar assignment. */
export function fnv1a32(value: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

const KEYWORD_MATCHERS: ReadonlyArray<readonly [PugArchetypeId, RegExp]> = [
  // Reviewer before scout so "审查"/"核查" never falls into "查" -> scout.
  ['reviewer', /\breview|\bverify|\bfact|审|核/i],
  // Researcher before scout so "research" never matches "search".
  ['researcher', /\bresearch|研究|调研|资料/i],
  ['designer', /\bdesign|\bvisual|设计|视觉/i],
  ['planner', /\bplan|\btravel|\bevent|行程|策划/i],
  ['analyst', /\bcompare|\bdata|\banaly|对比|分析/i],
  ['writer', /\bwrite|\bdraft|\bedit|写|文案/i],
  ['builder', /\bbuild|\bcode|\bdev|实现|开发/i],
  ['scout', /\bsearch|\bexplore|搜|查/i],
];

const GENERIC_DELEGATION_LABELS = new Set(['调查', '实现', '审查', '主 agent']);

function matchKeyword(text: string): PugArchetypeId | undefined {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  for (const [archetype, pattern] of KEYWORD_MATCHERS) {
    if (pattern.test(trimmed)) return archetype;
  }
  return undefined;
}

/**
 * Deterministic archetype selection:
 * 1. depth 0 (coordinator) -> `lead` (never hashed)
 * 2. `delegation.role === 'reviewer'` -> `reviewer`
 * 3. keyword match on preset name / agent label (or custom role when workflow metadata is absent)
 * 4. `delegation.role === 'scout'` -> `scout`
 * 5. FNV-1a hash of `id` over non-reserved pool (`helper` fallback when `id` is empty)
 */
export function resolvePugArchetype(input: PugRosterInput): PugArchetypeId {
  const isCoordinator =
    input.depth === 0 || (input.depth === undefined && !input.parentId && !input.workflow?.delegation);
  if (isCoordinator) return 'lead';

  const delegation = input.workflow?.delegation;
  if (delegation?.role === 'reviewer') return 'reviewer';

  const labelHints = [input.workflow?.agentPreset?.name, delegation?.agent?.label]
    .filter((value): value is string => Boolean(value && value.trim()))
    .join(' ');
  const hintMatch = matchKeyword(labelHints);
  if (hintMatch) return hintMatch;

  if (input.role && !GENERIC_DELEGATION_LABELS.has(input.role.trim())) {
    const roleMatch = matchKeyword(input.role);
    if (roleMatch) return roleMatch;
  }

  if (delegation?.role === 'scout') return 'scout';

  // A pack member keeps the pug its name has on the pack's page, whichever task it is on.
  const seed = delegation?.agent?.member ? delegation.agent.label : input.id;
  if (!seed) return 'helper';
  return NON_RESERVED_PUG_POOL[fnv1a32(seed) % NON_RESERVED_PUG_POOL.length] ?? 'helper';
}

/** Returns a 6-color collar ring starting with the archetype's canonical collar. */
export function collarRingForArchetype(archetype: PugArchetypeId): readonly string[] {
  const canonical = PUG_ARCHETYPES[archetype].collar;
  const others = PUG_COLLAR_ROTATION.filter((color) => color.toLowerCase() !== canonical.toLowerCase());
  return [canonical, ...others].slice(0, 6);
}

/**
 * Assigns archetypes, tile colors, and collision-rotated collars across a pack.
 * Sorting strictly by immutable `joinedAt` (falling back to `workflow.createdAt`) then `id` ensures existing members
 * keep their collar even when continuations run or new members join at another depth.
 */
export function assignPugRoster(members: readonly PugRosterInput[]): Map<string, PugAssignment> {
  const ordered = [...members].sort((a, b) => {
    const joinedA = a.joinedAt ?? a.workflow?.createdAt ?? '';
    const joinedB = b.joinedAt ?? b.workflow?.createdAt ?? '';
    return joinedA.localeCompare(joinedB) || a.id.localeCompare(b.id);
  });

  const counts = new Map<PugArchetypeId, number>();
  const roster = new Map<string, PugAssignment>();

  for (const member of ordered) {
    const archetype = resolvePugArchetype(member);
    const collisionIndex = counts.get(archetype) ?? 0;
    counts.set(archetype, collisionIndex + 1);
    const spec = PUG_ARCHETYPES[archetype];
    const ring = collarRingForArchetype(archetype);
    const collar = ring[collisionIndex % ring.length] ?? spec.collar;
    roster.set(member.id, {
      archetype,
      collar,
      tileLight: spec.tileLight,
      tileDark: spec.tileDark,
      collisionIndex,
    });
  }

  return roster;
}
