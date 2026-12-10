import type { CSSProperties, KeyboardEvent } from 'react';
import { botAvatarIds, resolveBotAvatar, type BotAvatarId } from '../../shared/bots';
import { PugAvatarTile, type PugScale } from '../pug-pack/PugPixelAvatars';
import { PUG_ARCHETYPES } from '../pug-pack/pug-roster';

/** Short everyday role shown under each pixel Pug in the picker. */
export const botAvatarLabels: Record<BotAvatarId, string> = {
  lead: PUG_ARCHETYPES.lead.label,
  researcher: PUG_ARCHETYPES.researcher.label,
  reviewer: PUG_ARCHETYPES.reviewer.label,
  builder: PUG_ARCHETYPES.builder.label,
  writer: PUG_ARCHETYPES.writer.label,
  scout: PUG_ARCHETYPES.scout.label,
  planner: PUG_ARCHETYPES.planner.label,
  analyst: PUG_ARCHETYPES.analyst.label,
  designer: PUG_ARCHETYPES.designer.label,
  helper: PUG_ARCHETYPES.helper.label,
};

/**
 * The outfitted 16×16 pixel Pug on its tinted rounded tile for a Bot.
 * Legacy or unknown stored avatar ids map deterministically onto one of the 10 archetypes.
 */
export function BotPugAvatar({
  avatar,
  templateId,
  scale = 2,
  selected,
  className,
}: {
  avatar?: string;
  templateId?: string;
  scale?: PugScale;
  selected?: boolean;
  className?: string;
}) {
  const archetype = resolveBotAvatar({ avatar, templateId });
  return (
    <PugAvatarTile
      archetype={archetype}
      scale={scale}
      selected={selected}
      className={className ? `bot-avatar ${className}` : 'bot-avatar'}
    />
  );
}

/** Pugs per picker row; the grid and the Up/Down arrow keys both follow it. */
export const BOT_AVATAR_PICKER_COLUMNS = 5;

/** How a Pug was picked: a click is final, arrow keys may still be passing through. */
export type BotAvatarPickSource = 'pointer' | 'keyboard';

/** Radio-group picker over the 10 pixel Pugs; arrow keys move between them. */
export function BotAvatarPicker({
  value,
  disabled,
  label = '头像',
  columns = BOT_AVATAR_PICKER_COLUMNS,
  onChange,
}: {
  value: BotAvatarId;
  disabled?: boolean;
  label?: string;
  columns?: number;
  onChange: (avatar: BotAvatarId, source: BotAvatarPickSource) => void;
}) {
  function onKeyDown(event: KeyboardEvent<HTMLButtonElement>) {
    if (disabled) return;
    const delta =
      event.key === 'ArrowRight'
        ? 1
        : event.key === 'ArrowLeft'
          ? -1
          : event.key === 'ArrowDown'
            ? columns
            : event.key === 'ArrowUp'
              ? -columns
              : 0;
    if (!delta) return;
    event.preventDefault();
    const count = botAvatarIds.length;
    const next = (botAvatarIds.indexOf(value) + delta + count) % count;
    onChange(botAvatarIds[next]!, 'keyboard');
    event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="radio"]')[next]?.focus();
  }

  return (
    <div
      className="bot-avatar-picker"
      role="radiogroup"
      aria-label={label}
      aria-disabled={disabled || undefined}
      style={{ '--bot-avatar-columns': columns } as CSSProperties}
    >
      {botAvatarIds.map((id) => {
        const checked = id === value;
        return (
          <button
            key={id}
            type="button"
            role="radio"
            className="bot-avatar-option"
            aria-checked={checked}
            aria-label={botAvatarLabels[id]}
            title={botAvatarLabels[id]}
            tabIndex={checked ? 0 : -1}
            disabled={disabled}
            data-avatar={id}
            onKeyDown={onKeyDown}
            onClick={() => onChange(id, 'pointer')}
          >
            <BotPugAvatar avatar={id} scale={2} selected={checked} />
            <span className="bot-avatar-option-label">{botAvatarLabels[id]}</span>
          </button>
        );
      })}
    </div>
  );
}
