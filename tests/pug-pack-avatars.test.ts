import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  NON_RESERVED_PUG_POOL,
  PUG_ARCHETYPE_IDS,
  PUG_ARCHETYPES,
  assignPugRoster,
  collarRingForArchetype,
  fnv1a32,
  resolvePugArchetype,
  type PugRosterInput,
} from '../src/ui/pug-pack/pug-roster.ts';
import {
  PUG_ACCESSORY_GRIDS,
  PUG_BASE_GRID,
  PUG_GRID_SIZE,
  PUG_PACK_ALL_SPRITE,
  PugAvatarTile,
  PugPackClusterSprite,
  PugPixelSprite,
  pugPackAllRects,
  pugSpriteRects,
  type PugScale,
} from '../src/ui/pug-pack/PugPixelAvatars.tsx';

const luminance = (hex: string) => {
  const rgb = hex.match(/[\da-f]{2}/gi)!.map((part) => {
    const channel = parseInt(part, 16) / 255;
    return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return rgb[0]! * 0.2126 + rgb[1]! * 0.7152 + rgb[2]! * 0.0722;
};

const contrast = (a: string, b: string) => {
  const x = luminance(a);
  const y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
};

test('pug-roster: depth 0 always resolves to lead and non-root workers never hash to lead', () => {
  assert.equal(resolvePugArchetype({ id: 'root-1', depth: 0, role: '主 agent' }), 'lead');
  assert.equal(
    resolvePugArchetype({
      id: 'root-2',
      depth: 0,
      workflow: {
        createdAt: '2026-12-09T00:00:00Z',
        agentPreset: {
          id: 'p',
          name: '设计',
          description: '',
          instructions: '',
          mode: 'chat',
          permissionMode: 'read-only',
          updatedAt: '',
        },
      },
    }),
    'lead',
  );
  assert.ok(!NON_RESERVED_PUG_POOL.includes('lead'));
  for (let i = 0; i < 1000; i++) {
    const picked = resolvePugArchetype({
      id: `worker-${i}`,
      depth: 1,
      parentId: 'root-1',
      workflow: {
        createdAt: '2026-12-09T00:00:00Z',
        delegation: { parentId: 'root-1', requestId: `r-${i}`, role: 'worker' },
      },
    });
    assert.notEqual(picked, 'lead', `worker-${i} hashed to reserved lead`);
  }
  assert.equal(resolvePugArchetype({ id: '', depth: 1, parentId: 'root-1' }), 'helper');
  assert.equal(fnv1a32('stable-id'), fnv1a32('stable-id'));
});

test('pug-roster: deterministic keyword and delegation role matching respects precedence', () => {
  const cases: Array<[PugRosterInput, string]> = [
    [
      {
        id: 'w-rev-role',
        depth: 1,
        parentId: 'root',
        workflow: {
          createdAt: '2026-12-09T00:00:01Z',
          delegation: { parentId: 'root', requestId: '1', role: 'reviewer' },
        },
      },
      'reviewer',
    ],
    [{ id: 'w-res-en', depth: 1, parentId: 'root', role: 'Deep Research' }, 'researcher'],
    [{ id: 'w-res-zh', depth: 1, parentId: 'root', role: '资料调研员' }, 'researcher'],
    [{ id: 'w-rev-zh', depth: 1, parentId: 'root', role: '事实核查' }, 'reviewer'],
    [{ id: 'w-rev-en', depth: 1, parentId: 'root', role: 'Fact Verify' }, 'reviewer'],
    [{ id: 'w-bld-en', depth: 1, parentId: 'root', role: 'Code Builder' }, 'builder'],
    [{ id: 'w-bld-zh', depth: 1, parentId: 'root', role: '前端开发' }, 'builder'],
    [{ id: 'w-wrt-zh', depth: 1, parentId: 'root', role: '长文文案' }, 'writer'],
    [{ id: 'w-sct-en', depth: 1, parentId: 'root', role: 'Web Search' }, 'scout'],
    [
      {
        id: 'w-sct-role',
        depth: 1,
        parentId: 'root',
        workflow: {
          createdAt: '2026-12-09T00:00:02Z',
          delegation: { parentId: 'root', requestId: '2', role: 'scout' },
        },
      },
      'scout',
    ],
    [{ id: 'w-pln-zh', depth: 1, parentId: 'root', role: '旅行行程策划' }, 'planner'],
    [{ id: 'w-anl-zh', depth: 1, parentId: 'root', role: '预算对比分析' }, 'analyst'],
    [{ id: 'w-dsn-zh', depth: 1, parentId: 'root', role: '视觉设计' }, 'designer'],
  ];
  for (const [input, expected] of cases) {
    assert.equal(resolvePugArchetype(input), expected, input.id);
  }
});

test('pug-roster: same-archetype collisions rotate through 6 distinct collars stably', () => {
  const ring = collarRingForArchetype('researcher');
  assert.equal(ring.length, 6);
  assert.equal(new Set(ring).size, 6);
  assert.equal(ring[0], PUG_ARCHETYPES.researcher.collar);

  const members: PugRosterInput[] = Array.from({ length: 6 }, (_, index) => ({
    id: `res-${index}`,
    depth: 1,
    parentId: 'root',
    role: `调研员 ${index + 1}`,
    workflow: { createdAt: `2026-12-09T00:00:0${index}Z` },
  }));
  const roster = assignPugRoster(members);
  const collars = members.map((member) => roster.get(member.id)!.collar);
  assert.equal(new Set(collars).size, 6, 'all 6 same-archetype pugs receive distinct collars');
  assert.equal(collars[0], PUG_ARCHETYPES.researcher.collar, 'first member keeps canonical collar');

  // Adding a 7th member later does not shift earlier members' collars.
  const expanded = assignPugRoster([
    ...members,
    { id: 'res-6', depth: 1, parentId: 'root', role: '调研员 7', workflow: { createdAt: '2026-12-09T00:00:09Z' } },
  ]);
  for (const member of members) {
    assert.equal(expanded.get(member.id)!.collar, roster.get(member.id)!.collar);
  }

  // Continuations (newer workflow.createdAt) and newly joined depth-1 members never shift an earlier depth-2 member's collar.
  const depthTwoEarlier: PugRosterInput = {
    id: 'deep-early',
    depth: 2,
    parentId: 'c1',
    joinedAt: '2026-12-09T00:01:00Z',
    role: '调研员 A',
    workflow: { createdAt: '2026-12-09T00:10:00Z' },
  };
  const depthOneLater: PugRosterInput = {
    id: 'shallow-late',
    depth: 1,
    parentId: 'root',
    joinedAt: '2026-12-09T00:05:00Z',
    role: '调研员 B',
    workflow: { createdAt: '2026-12-09T00:05:00Z' },
  };
  const beforeLate = assignPugRoster([depthTwoEarlier]);
  const afterLate = assignPugRoster([depthTwoEarlier, depthOneLater]);
  assert.equal(afterLate.get('deep-early')!.collar, beforeLate.get('deep-early')!.collar);
  assert.notEqual(afterLate.get('shallow-late')!.collar, afterLate.get('deep-early')!.collar);
});

test('pixel SVG invariants: strict 16x16 grids, crispEdges pure rects, RLE merged, <=12 colors, dark-mode mask', () => {
  assert.equal(PUG_BASE_GRID.length, PUG_GRID_SIZE);
  for (const row of PUG_BASE_GRID) assert.equal(row.length, PUG_GRID_SIZE);

  for (const archetype of PUG_ARCHETYPE_IDS) {
    const accessory = PUG_ACCESSORY_GRIDS[archetype];
    assert.equal(accessory.grid.length, PUG_GRID_SIZE, `${archetype} row count`);
    for (const row of accessory.grid) assert.equal(row.length, PUG_GRID_SIZE, `${archetype} col count`);
    assert.ok(Object.keys(accessory.colors).length <= 3, `${archetype} accessory colors <= 3`);

    const rects = pugSpriteRects(archetype);
    assert.ok(rects.length > 0);
    const distinctColors = new Set(rects.map((rect) => rect.fill));
    assert.ok(distinctColors.size <= 12, `${archetype} palette (${distinctColors.size}) <= 12`);
    assert.ok(distinctColors.has('var(--pug-mask, #4A3A33)'), `${archetype} uses dark-mode --pug-mask`);

    // Verify horizontal RLE optimality: no adjacent same-fill rects and no overlaps per row.
    const byRow = new Map<number, typeof rects>();
    for (const rect of rects) {
      assert.equal(rect.height, 1);
      assert.ok(rect.x >= 0 && rect.x + rect.width <= PUG_GRID_SIZE);
      assert.ok(rect.y >= 0 && rect.y < PUG_GRID_SIZE);
      byRow.set(rect.y, [...(byRow.get(rect.y) ?? []), rect]);
    }
    for (const [y, rowRects] of byRow) {
      for (let i = 1; i < rowRects.length; i++) {
        const prev = rowRects[i - 1]!;
        const curr = rowRects[i]!;
        assert.ok(prev.x + prev.width <= curr.x, `${archetype} row ${y} overlap`);
        assert.notEqual(
          prev.x + prev.width === curr.x && prev.fill === curr.fill,
          true,
          `${archetype} row ${y} failed horizontal RLE merge`,
        );
      }
    }

    // Verify rendered SVG markup invariants across all allowed integer scales (1..4).
    for (const scale of [1, 2, 3, 4] as const satisfies readonly PugScale[]) {
      const html = renderToStaticMarkup(createElement(PugPixelSprite, { archetype, scale }));
      const px = scale * 16;
      assert.match(html, new RegExp(`viewBox="0 0 16 16" width="${px}" height="${px}"`));
      assert.match(html, /shape-rendering="crispEdges"/);
      assert.doesNotMatch(html, /<(?:path|circle|ellipse|polygon|defs|linearGradient|radialGradient|filter)\b/i);
      assert.doesNotMatch(html, /\b(?:fill-)?opacity=/i);
    }
  }

  // Verify 3-pug "All" Pack cluster icon too.
  assert.equal(PUG_PACK_ALL_SPRITE.grid.length, PUG_GRID_SIZE);
  for (const row of PUG_PACK_ALL_SPRITE.grid) assert.equal(row.length, PUG_GRID_SIZE);
  const allRects = pugPackAllRects();
  assert.ok(new Set(allRects.map((rect) => rect.fill)).size <= 12);
  const clusterHtml = renderToStaticMarkup(createElement(PugPackClusterSprite, { scale: 2 }));
  assert.match(clusterHtml, /viewBox="0 0 16 16" width="32" height="32"/);
  assert.match(clusterHtml, /shape-rendering="crispEdges"/);
  assert.doesNotMatch(clusterHtml, /<(?:path|circle|ellipse|polygon|defs|linearGradient|radialGradient|filter)\b/i);

  // Verify tile sizes follow strict `sprite + 8px` (24 / 40 / 56 / 72px).
  for (const scale of [1, 2, 3, 4] as const) {
    const tileHtml = renderToStaticMarkup(
      createElement(PugAvatarTile, { archetype: 'lead', scale, status: 'running' }),
    );
    assert.match(tileHtml, new RegExp(`--pug-tile-size:${scale * 16 + 8}px`));
    assert.match(tileHtml, /pug-avatar-dot running/);
  }
});

test('all 10 archetype light and dark tiles meet WCAG AA (>= 4.5:1) with theme text colors', () => {
  for (const archetype of PUG_ARCHETYPE_IDS) {
    const spec = PUG_ARCHETYPES[archetype];
    assert.ok(
      contrast('#1b1c20', spec.tileLight) >= 4.5,
      `${archetype} light tile contrast ${contrast('#1b1c20', spec.tileLight).toFixed(2)}`,
    );
    assert.ok(
      contrast('#e6e7eb', spec.tileDark) >= 4.5,
      `${archetype} dark tile contrast ${contrast('#e6e7eb', spec.tileDark).toFixed(2)}`,
    );
  }
});

test('brand asset lock: src/ui/pug-pack never imports or alters pug-head.png', () => {
  const dir = resolve('src/ui/pug-pack');
  for (const file of readdirSync(dir)) {
    const source = readFileSync(resolve(dir, file), 'utf8');
    assert.doesNotMatch(source, /pug-head\.png/, `${file} must never reference pug-head.png`);
  }
});
