import type { Provider, RuntimeTarget } from '../shared/types';
import { isLoopbackUrl } from '../shared/api-providers';
import { PUG_BASE_GRID, PUG_BASE_PALETTE, compileSpriteRects } from './pug-pack/PugPixelAvatars';

export type ServiceId = 'claude' | 'codex' | 'grok' | 'cursor' | 'gemini' | 'local' | 'other';

const byProvider: Partial<Record<Provider, ServiceId>> = {
  claude: 'claude',
  codex: 'codex',
  grok: 'grok',
  cursor: 'cursor',
  gemini: 'gemini',
  antigravity: 'gemini',
};

/** Which service a card belongs to; a model server on this computer counts as its own. */
export function serviceOf(target: Pick<RuntimeTarget, 'provider'> & Partial<RuntimeTarget>): ServiceId {
  return isLoopbackUrl(target.apiBaseUrl) ? 'local' : (byProvider[target.provider] ?? 'other');
}

export const serviceColor = (service: ServiceId) => `var(--svc-${service})`;

const collarKey = 'C';
const rects = compileSpriteRects(PUG_BASE_GRID, { ...PUG_BASE_PALETTE, [collarKey]: 'collar' });

/** The product's own pixel Pug without a costume. Its collar is the only thing that says which service it is. */
export function ServicePug({ service, size = 32 }: { service: ServiceId; size?: number }) {
  return (
    <svg
      className="service-pug"
      viewBox="0 0 16 16"
      width={size}
      height={size}
      shapeRendering="crispEdges"
      aria-hidden="true"
      focusable="false"
      data-service={service}
    >
      {rects.map((rect) => (
        <rect
          key={`${rect.y}:${rect.x}`}
          x={rect.x}
          y={rect.y}
          width={rect.width}
          height={rect.height}
          style={{ fill: rect.fill === 'collar' ? serviceColor(service) : rect.fill }}
        />
      ))}
    </svg>
  );
}

/** Quota as pixels: filled cells are what is left. */
export function PixelMeter({
  value,
  cells = 10,
  service,
}: {
  value: number | undefined;
  cells?: number;
  service: ServiceId;
}) {
  const filled = value === undefined ? 0 : Math.ceil((Math.max(0, Math.min(100, value)) / 100) * cells);
  return (
    <span
      className={`pixel-meter ${value !== undefined && value < 10 ? 'low' : ''}`}
      style={{ ['--c' as string]: serviceColor(service) }}
      aria-hidden="true"
    >
      {Array.from({ length: cells }, (_, index) => (
        <i key={index} className={index < filled ? 'on' : ''} />
      ))}
    </span>
  );
}
