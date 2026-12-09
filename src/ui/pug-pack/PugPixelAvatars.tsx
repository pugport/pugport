import type { CSSProperties } from 'react';
import { PUG_ARCHETYPES, type PugArchetypeId } from './pug-roster';

/** Allowed integer pixel scales: 16px, 32px, 48px, 64px (strictly on the 8pt grid, zero subpixel blur). */
export type PugScale = 1 | 2 | 3 | 4;

export type PugStatusTone = 'running' | 'waiting' | 'done' | 'stopped';

export type SpriteRect = {
  x: number;
  y: number;
  width: number;
  height: 1;
  fill: string;
};

export const PUG_GRID_SIZE = 16 as const;

export const PUG_BASE_PALETTE = {
  F: '#E9C891', // fur
  S: '#CDA468', // fur shadow
  M: 'var(--pug-mask, #4A3A33)', // ears & muzzle (dark-mode aware)
  E: '#1F1A18', // eyes & nose
  W: '#FFFFFF', // specular highlight / crisp white
  B: '#F08A8A', // rosy cheeks
} as const;

/** Shared 16x16 chibi pug base sprite (rows 0-3 open for headwear, rows 5-10 core face, row 13 collar). */
export const PUG_BASE_GRID: readonly string[] = [
  '................',
  '................',
  '................',
  '................',
  '.MMFFFFFFFFFFMM.',
  '.MMMFFFFFFFFMMM.',
  '.MMFFFFFFFFFFMM.',
  '..MFWEFFFFWEFM..',
  '..FFEEFFFFEEFF..',
  '..FBBFMMMMFBBF..',
  '..FFFMMEEMMFFF..',
  '..SFFMEMMEMFFS..',
  '...SFFMMMMFFS...',
  '....CCCCCCCC....',
  '...FFFFFFFFFF...',
  '..FFFSFFFFSFFF..',
];

export type PugAccessoryLayer = {
  /** At most 3 extra colors per accessory (reusing base keys like 'W' or 'C' does not add extra palette entries). */
  colors: Readonly<Record<string, string>>;
  grid: readonly string[];
};

export const PUG_ACCESSORY_GRIDS: Record<PugArchetypeId, PugAccessoryLayer> = {
  lead: {
    // Tiny golden crown (rows 1-4, leaving floppy ears visible)
    colors: { '1': '#F5C542', '2': '#C98A1B', '3': '#E0445A' },
    grid: [
      '................',
      '....1..11..1....',
      '....11.11.11....',
      '....11311311....',
      '....22222222....',
      '................',
      '................',
      '................',
      '................',
      '................',
      '................',
      '................',
      '................',
      '................',
      '................',
      '................',
    ],
  },
  researcher: {
    // Graduation cap (mortarboard) with crisp top highlight for dark-mode clarity + dangling gold tassel
    colors: { '1': '#5C6784', '2': '#363E54', '3': '#F5C542' },
    grid: [
      '................',
      '.....111111.....',
      '..111111111111..',
      '....22222222.3..',
      '....22222222.3..',
      '................',
      '................',
      '................',
      '................',
      '................',
      '................',
      '................',
      '................',
      '................',
      '................',
      '................',
    ],
  },
  reviewer: {
    // Crisp suit lapels, white shirt collar, and tie (uses dynamic collar color 'C' so duplicate reviewers stay distinct)
    colors: { '1': '#465476', '2': '#2A344D' },
    grid: [
      '................',
      '................',
      '................',
      '................',
      '................',
      '................',
      '................',
      '................',
      '................',
      '................',
      '................',
      '................',
      '................',
      '....WWWCCWWW....',
      '...12WWCCWW21...',
      '..1112WCCW2111..',
    ],
  },
  builder: {
    // Studio headphones band over top + padded earcups hugging sides (slate silver reads cleanly in light & dark)
    colors: { '1': '#687082', '2': '#FF6B4A' },
    grid: [
      '................',
      '................',
      '....11111111....',
      '..111......111..',
      '.11..........11.',
      '11............11',
      '12............21',
      '12............21',
      '12............21',
      '11............11',
      '................',
      '................',
      '................',
      '................',
      '................',
      '................',
    ],
  },
  writer: {
    // Round glasses neatly framing both eyes without covering the white specular pixels
    colors: { '1': '#2B6CB0' },
    grid: [
      '................',
      '................',
      '................',
      '................',
      '................',
      '................',
      '....11....11....',
      '...1..1111..1...',
      '...1..1..1..1...',
      '....11....11....',
      '................',
      '................',
      '................',
      '................',
      '................',
      '................',
    ],
  },
  scout: {
    // White & navy sailor cap with gold emblem
    colors: { '1': '#24406E', '2': '#F5C542', '3': '#C9D3E0' },
    grid: [
      '................',
      '.....WWWWWW.....',
      '...WWWWWWWWWW...',
      '...3WWW22WWW3...',
      '...1111111111...',
      '................',
      '................',
      '................',
      '................',
      '................',
      '................',
      '................',
      '................',
      '................',
      '................',
      '................',
    ],
  },
  planner: {
    // Cozy knit scarf with dynamic collar stripe + trailing tail
    colors: { '1': '#D9534F', '2': '#A83A38' },
    grid: [
      '................',
      '................',
      '................',
      '................',
      '................',
      '................',
      '................',
      '................',
      '................',
      '................',
      '................',
      '................',
      '................',
      '...11C11C11C1...',
      '.........112....',
      '.........1C2....',
    ],
  },
  analyst: {
    // Symmetrical flared bow tie centered on collar/throat
    colors: { '1': '#4A7FE6', '2': '#1D3B82' },
    grid: [
      '................',
      '................',
      '................',
      '................',
      '................',
      '................',
      '................',
      '................',
      '................',
      '................',
      '................',
      '................',
      '................',
      '....11....11....',
      '....11122111....',
      '....11....11....',
    ],
  },
  designer: {
    // Tilted artistic beret with stem
    colors: { '1': '#E0567A', '2': '#B03A5B' },
    grid: [
      '.........1......',
      '....1111111.....',
      '..11111111111...',
      '.1111111111111..',
      '..11222222222...',
      '................',
      '................',
      '................',
      '................',
      '................',
      '................',
      '................',
      '................',
      '................',
      '................',
      '................',
    ],
  },
  helper: {
    // Polka-dot triangle bandana tied below collar
    colors: { '1': '#3FB28F', '2': '#2B8A6C' },
    grid: [
      '................',
      '................',
      '................',
      '................',
      '................',
      '................',
      '................',
      '................',
      '................',
      '................',
      '................',
      '................',
      '................',
      '................',
      '....11W11W11....',
      '......1221......',
    ],
  },
};

/** Bespoke 16x16 "All / Pack" cluster icon: 1 full front pug + 2 peeking pugs behind + 3 collar dots. */
export const PUG_PACK_ALL_SPRITE: PugAccessoryLayer = {
  colors: { '1': '#C2410C', '2': '#3758D6', '3': '#187A42' },
  grid: [
    '................',
    'MSSSSM....MSSSSM',
    'SEFFES....SEFFES',
    'SFMMFS....SFMMFS',
    '.1111......3333.',
    '..MMFFFFFFFFMM..',
    '..MMMFFFFFFMMM..',
    '..MMFFFFFFFFMM..',
    '...FWEFFFFWEF...',
    '...FEEFFFFEEF...',
    '...BBFMMMMFBB...',
    '...FFMMEEMMFF...',
    '....SFMMMMFS....',
    '.....222222.....',
    '....FFFFFFFF....',
    '...FFFSFFSFFF...',
  ],
};

function clampScale(scale: PugScale): PugScale {
  if (scale === 1 || scale === 2 || scale === 3 || scale === 4) return scale;
  return 2;
}

/** Composes the shared base pug with an archetype accessory overlay into a single 16x16 character grid. */
export function composePugGrid(archetype: PugArchetypeId): string[] {
  const overlay = PUG_ACCESSORY_GRIDS[archetype].grid;
  return PUG_BASE_GRID.map((baseRow, y) => {
    const overRow = overlay[y] ?? '................';
    let merged = '';
    for (let x = 0; x < PUG_GRID_SIZE; x++) {
      const top = overRow[x] ?? '.';
      merged += top !== '.' ? top : (baseRow[x] ?? '.');
    }
    return merged;
  });
}

/**
 * Compiles a 16x16 character matrix into horizontally run-length encoded `<rect>` runs.
 * Adjacent pixels on the same row that resolve to the exact same fill color are merged into one `<rect>`.
 */
export function compileSpriteRects(grid: readonly string[], palette: Readonly<Record<string, string>>): SpriteRect[] {
  const rects: SpriteRect[] = [];
  for (let y = 0; y < grid.length; y++) {
    const row = grid[y]!;
    let x = 0;
    while (x < row.length) {
      const ch = row[x]!;
      const fill = ch === '.' ? undefined : palette[ch];
      if (!fill) {
        x++;
        continue;
      }
      let end = x + 1;
      while (end < row.length) {
        const nextCh = row[end]!;
        const nextFill = nextCh === '.' ? undefined : palette[nextCh];
        if (nextFill !== fill) break;
        end++;
      }
      rects.push({ x, y, width: end - x, height: 1, fill });
      x = end;
    }
  }
  return rects;
}

/** Returns the horizontally RLE-merged `<rect>` list for a specific pug archetype and collar color. */
export function pugSpriteRects(archetype: PugArchetypeId, collar?: string): SpriteRect[] {
  const accessory = PUG_ACCESSORY_GRIDS[archetype];
  const palette: Record<string, string> = {
    ...PUG_BASE_PALETTE,
    C: collar ?? PUG_ARCHETYPES[archetype].collar,
    ...accessory.colors,
  };
  return compileSpriteRects(composePugGrid(archetype), palette);
}

/** Returns the horizontally RLE-merged `<rect>` list for the 3-pug "All" Pack cluster icon. */
export function pugPackAllRects(): SpriteRect[] {
  const palette: Record<string, string> = {
    ...PUG_BASE_PALETTE,
    ...PUG_PACK_ALL_SPRITE.colors,
  };
  return compileSpriteRects(PUG_PACK_ALL_SPRITE.grid, palette);
}

function PixelSvg({
  rects,
  scale,
  className,
  label,
  decorative,
  testId,
}: {
  rects: readonly SpriteRect[];
  scale: PugScale;
  className?: string;
  label?: string;
  decorative?: boolean;
  testId?: string;
}) {
  const safeScale = clampScale(scale);
  const px = safeScale * PUG_GRID_SIZE;
  return (
    <svg
      viewBox="0 0 16 16"
      width={px}
      height={px}
      shapeRendering="crispEdges"
      className={className ? `pug-pixel-svg ${className}` : 'pug-pixel-svg'}
      role={decorative ? undefined : 'img'}
      aria-hidden={decorative ? 'true' : undefined}
      aria-label={decorative ? undefined : label}
      data-pug-scale={safeScale}
      data-testid={testId}
      focusable="false"
    >
      {rects.map((rect) => (
        <rect
          key={`${rect.y}:${rect.x}`}
          x={rect.x}
          y={rect.y}
          width={rect.width}
          height={rect.height}
          fill={rect.fill}
        />
      ))}
    </svg>
  );
}

export function PugPixelSprite({
  archetype,
  collar,
  scale = 2,
  className,
  label,
  decorative = true,
}: {
  archetype: PugArchetypeId;
  collar?: string;
  scale?: PugScale;
  className?: string;
  label?: string;
  decorative?: boolean;
}) {
  const rects = pugSpriteRects(archetype, collar);
  return (
    <PixelSvg
      rects={rects}
      scale={scale}
      className={className}
      label={label ?? PUG_ARCHETYPES[archetype].label}
      decorative={decorative}
      testId={`pug-sprite-${archetype}`}
    />
  );
}

export function PugPackClusterSprite({
  scale = 1,
  className,
  label = '狗群',
  decorative = true,
}: {
  scale?: PugScale;
  className?: string;
  label?: string;
  decorative?: boolean;
}) {
  const rects = pugPackAllRects();
  return (
    <PixelSvg
      rects={rects}
      scale={scale}
      className={className}
      label={label}
      decorative={decorative}
      testId="pug-sprite-all"
    />
  );
}

/**
 * Soft rounded avatar tile (`sprite + 8px` -> 24 / 40 / 56 / 72px) with light/dark theme surface,
 * optional live status dot, and optional selected accent ring.
 */
export function PugAvatarTile({
  archetype,
  collar,
  tileLight,
  tileDark,
  packAll = false,
  scale = 2,
  status,
  selected = false,
  className = '',
  label,
}: {
  archetype?: PugArchetypeId;
  collar?: string;
  tileLight?: string;
  tileDark?: string;
  packAll?: boolean;
  scale?: PugScale;
  status?: PugStatusTone;
  selected?: boolean;
  className?: string;
  label?: string;
}) {
  const safeScale = clampScale(scale);
  const tileSize = safeScale * PUG_GRID_SIZE + 8;
  const spec = archetype ? PUG_ARCHETYPES[archetype] : PUG_ARCHETYPES.lead;
  const style = {
    '--pug-tile-size': `${tileSize}px`,
    '--pug-tile-light': tileLight ?? (packAll ? '#FBEFCF' : spec.tileLight),
    '--pug-tile-dark': tileDark ?? (packAll ? '#3D3216' : spec.tileDark),
  } as CSSProperties;

  return (
    <span
      className={[
        'pug-avatar-tile',
        `scale-${safeScale}`,
        status ? `status-${status}` : '',
        selected ? 'selected' : '',
        className,
      ]
        .filter(Boolean)
        .join(' ')}
      style={style}
      data-pug-archetype={packAll ? 'all' : (archetype ?? 'lead')}
    >
      {packAll ? (
        <PugPackClusterSprite scale={safeScale} label={label} decorative />
      ) : (
        <PugPixelSprite archetype={archetype ?? 'lead'} collar={collar} scale={safeScale} label={label} decorative />
      )}
      {status && <i className={`pug-avatar-dot ${status}`} aria-hidden="true" />}
    </span>
  );
}
