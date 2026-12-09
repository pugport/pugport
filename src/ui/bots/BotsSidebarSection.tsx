import './bots.css';
import {
  Bot,
  CalendarCheck,
  CalendarClock,
  FolderKanban,
  Globe,
  Mail,
  MessagesSquare,
  Plus,
  Radar,
  Sparkles,
  Sunrise,
  type LucideIcon,
} from 'lucide-react';
import type { KeyboardEvent, MouseEvent } from 'react';
import { botStatusLabels, findBotTemplate, type BotAvatarId, type BotStatus, type BotView } from '../../shared/bots';
import { translateInterfaceText, withNames } from '../i18n';

const avatarIcons: Record<BotAvatarId, LucideIcon> = {
  bot: Bot,
  sunrise: Sunrise,
  'folder-kanban': FolderKanban,
  radar: Radar,
  'messages-square': MessagesSquare,
  mail: Mail,
  'calendar-check': CalendarCheck,
  'calendar-clock': CalendarClock,
  sparkles: Sparkles,
  globe: Globe,
};

/** Lucide icon for a stored avatar id; unknown, absent, or prototype keys fall back to the generic Bot glyph. */
export function BotAvatarIcon({ avatar, size = 16 }: { avatar?: string; size?: number }) {
  const Icon =
    avatar && Object.prototype.hasOwnProperty.call(avatarIcons, avatar) ? avatarIcons[avatar as BotAvatarId] : Bot;
  return <Icon size={size} aria-hidden="true" />;
}

/** A built-in template's untouched name is interface text and translates; a name the user chose stays as written. */
export function shownBotName(bot: Pick<BotView, 'name' | 'templateId'>) {
  if (bot.templateId && bot.name === findBotTemplate(bot.templateId)?.name) return translateInterfaceText(bot.name);
  return bot.name;
}

/** The crisp 8px status dot shared by the sidebar and detail header. */
export function BotStatusDot({ status }: { status: BotStatus }) {
  return <span className={`bot-dot bot-dot-${status}`} aria-hidden="true" />;
}

/** Compact role="switch" toggle used across Bot surfaces. */
export function BotSwitch({
  checked,
  label,
  names,
  disabled,
  onChange,
}: {
  checked: boolean;
  /** Accessible name; when `names` is given, `label` is a withNames sentence with {0} slots. */
  label: string;
  names?: readonly string[];
  disabled?: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <button
      type="button"
      role="switch"
      className="bot-switch"
      aria-checked={checked}
      aria-label={names ? withNames(label, names) : label}
      data-names={names ? true : undefined}
      disabled={disabled}
      onClick={(event: MouseEvent) => {
        event.stopPropagation();
        onChange(!checked);
      }}
      onKeyDown={(event: KeyboardEvent) => event.stopPropagation()}
    >
      <span className="bot-switch-thumb" />
    </button>
  );
}

export type BotsSidebarSectionProps = {
  bots: readonly BotView[];
  selectedBotId?: string;
  loading?: boolean;
  busyBotId?: string | null;
  onSelect: (botId: string) => void;
  onCreate: () => void;
  onToggleEnabled?: (botId: string, enabled: boolean) => void;
};

export function BotsSidebarSection({
  bots,
  selectedBotId,
  loading,
  busyBotId,
  onSelect,
  onCreate,
  onToggleEnabled,
}: BotsSidebarSectionProps) {
  const needsYou = bots.filter((bot) => bot.status === 'needs-you').length;
  return (
    <section className="bots-section" aria-labelledby="bots-section-title">
      <div className="bots-section-heading">
        <h3 id="bots-section-title">Bots</h3>
        {needsYou > 0 && (
          <span className="bots-count" aria-label={`${needsYou} 个 Bot 需要你`}>
            {needsYou}
          </span>
        )}
        <button
          type="button"
          className="bot-icon-btn bots-add"
          aria-label="新建 Bot"
          title="新建 Bot"
          onClick={onCreate}
        >
          <Plus size={15} aria-hidden="true" />
        </button>
      </div>
      {!loading && bots.length === 0 ? (
        <button type="button" className="bots-empty" onClick={onCreate}>
          <Plus size={14} aria-hidden="true" />
          添加第一个 Bot
        </button>
      ) : (
        <ul className="bots-list" aria-busy={loading || undefined}>
          {bots.map((bot) => {
            const name = shownBotName(bot);
            const selected = bot.id === selectedBotId;
            const busy = busyBotId === bot.id;
            const showQuick = (bot.status === 'idle' || bot.status === 'paused') && !!onToggleEnabled;
            return (
              <li
                key={bot.id}
                className={`bot-row bot-row-${bot.status}${selected ? ' is-selected' : ''}${busy ? ' is-busy' : ''}${showQuick ? ' has-quick' : ''}`}
              >
                <button
                  type="button"
                  className="bot-row-main"
                  aria-current={selected ? 'page' : undefined}
                  title={
                    bot.statusReason ? withNames('{0} · {1}', [name, translateInterfaceText(bot.statusReason)]) : name
                  }
                  data-names
                  onClick={() => onSelect(bot.id)}
                >
                  <BotStatusDot status={bot.status} />
                  <span className="bot-row-name" translate="no">
                    {name}
                  </span>
                  {bot.status !== 'idle' && (
                    <span className={`bot-row-meta bot-row-meta-${bot.status}`}>{botStatusLabels[bot.status]}</span>
                  )}
                </button>
                {showQuick && (
                  <span className="bot-row-quick">
                    <BotSwitch
                      checked={bot.enabled}
                      label="启用 {0}"
                      names={[name]}
                      disabled={busy}
                      onChange={(enabled) => onToggleEnabled!(bot.id, enabled)}
                    />
                  </span>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
