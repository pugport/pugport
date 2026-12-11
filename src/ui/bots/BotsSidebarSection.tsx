import './bots.css';
import { ChevronDown, Plus } from 'lucide-react';
import { useState, type KeyboardEvent, type MouseEvent } from 'react';
import {
  botStatusLabels,
  builtinBotTemplates,
  findBotTemplate,
  type BotStatus,
  type BotTemplate,
  type BotTemplateId,
  type BotView,
} from '../../shared/bots';
import { translateInterfaceText, withNames } from '../i18n';
import { BotPugAvatar } from './BotAvatar';

export { BotAvatarPicker, BotPugAvatar } from './BotAvatar';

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

/** Everyday templates offered while no Bot exists yet; one click creates the Bot and opens its workspace. */
export const BOT_STARTER_TEMPLATE_IDS: readonly BotTemplateId[] = [
  'deep-research',
  'writing-studio',
  'english-coach',
  'morning-brief',
];
const COLLAPSED_KEY = 'pugport-bots-collapsed';

function readCollapsed() {
  try {
    return localStorage.getItem(COLLAPSED_KEY) === '1';
  } catch {
    return false;
  }
}

export type BotsSidebarSectionProps = {
  bots: readonly BotView[];
  templates?: readonly BotTemplate[];
  selectedBotId?: string;
  loading?: boolean;
  busyBotId?: string | null;
  /** The starter template whose Bot is being created. */
  busyTemplateId?: BotTemplateId;
  onSelect: (botId: string) => void;
  /** Opens the create dialog, preselecting a template when given. */
  onCreate: (templateId?: BotTemplateId) => void;
  /** A starter Pug: creates that Bot and opens its workspace in one click; without it, starters open the dialog. */
  onStart?: (templateId: BotTemplateId) => void;
  onToggleEnabled?: (botId: string, enabled: boolean) => void;
};

export function BotsSidebarSection({
  bots,
  templates = builtinBotTemplates,
  selectedBotId,
  loading,
  busyBotId,
  busyTemplateId,
  onSelect,
  onCreate,
  onStart,
  onToggleEnabled,
}: BotsSidebarSectionProps) {
  const needsYou = bots.filter((bot) => bot.status === 'needs-you').length;
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const toggleCollapsed = () =>
    setCollapsed((old) => {
      try {
        localStorage.setItem(COLLAPSED_KEY, old ? '0' : '1');
      } catch {
        // Private windows may refuse storage; the section still toggles for this session.
      }
      return !old;
    });
  const starters = BOT_STARTER_TEMPLATE_IDS.map((id) => templates.find((template) => template.id === id)).filter(
    (template): template is BotTemplate => !!template && template.availability === 'active',
  );
  return (
    <section className={`bots-section${collapsed ? ' is-collapsed' : ''}`} aria-labelledby="bots-section-title">
      <div className="bots-section-heading">
        <h3 id="bots-section-title" className="bots-section-title">
          <button
            type="button"
            className="bots-section-toggle"
            aria-expanded={!collapsed}
            aria-controls="bots-section-body"
            onClick={toggleCollapsed}
          >
            <ChevronDown size={13} className="bots-section-chevron" aria-hidden="true" />
            <span>Bots</span>
            {bots.length > 0 && (
              <span className="bots-total" aria-hidden="true">
                {bots.length}
              </span>
            )}
          </button>
        </h3>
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
          onClick={() => onCreate()}
        >
          <Plus size={15} aria-hidden="true" />
        </button>
      </div>
      <div id="bots-section-body" className="bots-section-body" hidden={collapsed}>
        {!loading && bots.length === 0 ? (
          <div className="bots-starters">
            <p className="bots-starters-hint">挑一只巴哥，一键开工</p>
            <ul className="bots-list">
              {starters.map((template) => (
                <li key={template.id} className="bot-row bot-row-starter">
                  <button
                    type="button"
                    className="bot-row-main bot-starter"
                    data-template={template.id}
                    title={translateInterfaceText(template.description)}
                    aria-busy={busyTemplateId === template.id || undefined}
                    disabled={!!busyTemplateId}
                    onClick={() => (onStart ? onStart(template.id) : onCreate(template.id))}
                  >
                    <span className="bot-row-avatar">
                      <BotPugAvatar avatar={template.avatar} templateId={template.id} scale={1} />
                    </span>
                    <span className="bot-row-name">{template.name}</span>
                    <Plus size={13} className="bot-starter-plus" aria-hidden="true" />
                  </button>
                </li>
              ))}
            </ul>
            <button type="button" className="bots-empty" onClick={() => onCreate()}>
              <Plus size={14} aria-hidden="true" />
              {`全部 ${templates.length} 个模板`}
            </button>
          </div>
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
                    <span className="bot-row-avatar">
                      <BotPugAvatar avatar={bot.avatar} templateId={bot.templateId} scale={1} />
                      <BotStatusDot status={bot.status} />
                    </span>
                    <span className="bot-row-name" translate="no">
                      {name}
                    </span>
                    {bot.status !== 'idle' &&
                      !(bot.status === 'paused' && findBotTemplate(bot.templateId)?.onDemand) && (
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
      </div>
    </section>
  );
}
