import { PugAvatarTile, type PugArchetypeId } from './pug-pack';
import { translateInterfaceText } from './i18n';

type QuickStart = {
  id: 'research' | 'organize' | 'pack' | 'bot';
  title: string;
  hint: string;
  archetype?: PugArchetypeId;
  packAll?: boolean;
};

const quickStarts: readonly QuickStart[] = [
  { id: 'research', title: '查新闻 · 深度调研', hint: '选好深度和格式，一键出带来源的报告', archetype: 'researcher' },
  { id: 'organize', title: '整理文件夹', hint: '按类型归档，先给方案再动手', archetype: 'helper' },
  { id: 'pack', title: '开启狗群协作', hint: '几只巴哥分工，一起完成大任务', packAll: true },
  { id: 'bot', title: '创建一个日常 Bot', hint: '定时帮你跑晨报、复盘等小事', archetype: 'scout' },
];

/** Starter text placed in the composer; the user finishes the sentence and sends it themselves. */
const prefills: Record<'research' | 'organize', string> = {
  research: '帮我调研一下：',
  organize: '帮我整理这个文件夹：',
};

/** A starter fills only an empty composer; text the user already typed is never replaced. */
export function prefillDraft<T extends { content: string }>(draft: T, text: string): T {
  return draft.content.trim() ? draft : { ...draft, content: text };
}

/**
 * The calm hero shown above the empty conversation's first-run cards: a brand Pug, one line of guidance and
 * four everyday starters. Nothing here sends a message: research opens the Deep Research Bot's workspace, the other
 * chat starter only prefills and focuses the composer.
 */
export function WorkspaceWelcome({
  onPrefill,
  onOpenPack,
  onCreateBot,
  onOpenResearch,
}: {
  onPrefill: (text: string) => void;
  /** Absent when this conversation cannot use Pug Pack (incognito, side chat or removed project). */
  onOpenPack?: () => void;
  onCreateBot?: () => void;
  /** Opens the Deep Research Bot's own workspace; without it the research starter only prefills the composer. */
  onOpenResearch?: () => void;
}) {
  const shown = quickStarts.filter(
    (item) => (item.id !== 'pack' || !!onOpenPack) && (item.id !== 'bot' || !!onCreateBot),
  );
  const run = (id: QuickStart['id']) => {
    if (id === 'pack') onOpenPack?.();
    else if (id === 'bot') onCreateBot?.();
    else if (id === 'research' && onOpenResearch) onOpenResearch();
    else onPrefill(translateInterfaceText(prefills[id]));
  };
  return (
    <div className="workspace-welcome">
      <p className="workspace-welcome-subtitle">提问、调研、整理文件，或者让一群巴哥替你分工完成。</p>
      <div className="workspace-quick-starts" role="list">
        {shown.map((item) => (
          <div role="listitem" key={item.id}>
            <button
              type="button"
              className="workspace-quick-start"
              data-quick-start={item.id}
              onClick={() => run(item.id)}
            >
              <PugAvatarTile archetype={item.archetype} packAll={item.packAll} scale={2} />
              <span className="workspace-quick-start-text">
                <strong>{item.title}</strong>
                <small>{item.hint}</small>
              </span>
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}

/** The small pixel Pug badge above the empty-state headline. */
export function WorkspaceWelcomeBadge() {
  return (
    <span className="workspace-welcome-badge" aria-hidden="true">
      <PugAvatarTile archetype="lead" scale={2} />
    </span>
  );
}
