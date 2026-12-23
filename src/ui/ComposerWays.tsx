import { useState, type RefObject } from 'react';
import { Check, Search, Settings2, Waypoints } from 'lucide-react';
import type { LocalModelsView } from '../shared/local-models';
import { builtinPacks, type Pack } from '../shared/packs';
import { translateInterfaceText, withNames } from './i18n';
import { PugPixelSprite, resolvePugArchetype } from './pug-pack';

const lastPackKey = 'pugport-last-pack';
type ListedPack = Pack & { projectOnly?: true };

export const packChoices = (own: readonly Pack[] | undefined, inProject: boolean): ListedPack[] =>
  [...(own ?? []), ...builtinPacks].filter((pack: ListedPack) => inProject || !pack.projectOnly);

/** The pack one click turns on: the one used last where it can still be used, else the first the user made or was given. */
export function defaultPack(own: readonly Pack[] | undefined, inProject: boolean): ListedPack | undefined {
  const packs = packChoices(own, inProject);
  let last: string | null = null;
  try {
    last = localStorage.getItem(lastPackKey);
  } catch {
    // Storage can be blocked; the first pack is used then.
  }
  return packs.find((pack) => pack.id === last) ?? packs[0];
}
export function rememberPack(id: string) {
  try {
    localStorage.setItem(lastPackKey, id);
  } catch {
    // Only the shortcut is lost.
  }
}

/** Pug Pack under the composer: on or off for this chat, and which pack. */
export function PackToggle({
  pack,
  busy,
  open,
  onToggle,
  onChoose,
}: {
  pack?: { id: string; name: string };
  busy: boolean;
  open: boolean;
  onToggle: () => void;
  onChoose: () => void;
}) {
  return (
    <>
      <button
        type="button"
        aria-pressed={!!pack}
        aria-label="狗群"
        disabled={busy}
        title="领航员先写计划，再分给几个成员一起做"
        onClick={onToggle}
      >
        <Waypoints size={14} aria-hidden="true" />
        <span className="home-ways-label">狗群</span>
      </button>
      {pack && (
        <button
          type="button"
          className="home-ways-pair"
          aria-haspopup="dialog"
          aria-expanded={open}
          title="换一支狗群"
          disabled={busy}
          onMouseDown={(event) => event.stopPropagation()}
          onClick={onChoose}
        >
          <span translate="no">{translateInterfaceText(pack.name)}</span>
        </button>
      )}
    </>
  );
}

export function PackPicker({
  own,
  inProject,
  value,
  onPick,
  onManage,
  popoverRef,
}: {
  own: readonly Pack[] | undefined;
  inProject: boolean;
  value?: string;
  onPick: (id: string) => void;
  onManage?: () => void;
  popoverRef?: RefObject<HTMLDivElement | null>;
}) {
  return (
    <div className="composer-popover ways-popover pack-picker" ref={popoverRef} role="dialog" aria-label="换一支狗群">
      <ul>
        {packChoices(own, inProject).map((pack) => (
          <li key={pack.id}>
            <button type="button" aria-pressed={pack.id === value} onClick={() => onPick(pack.id)}>
              <span className="pack-row-pugs" aria-hidden="true">
                {pack.members.slice(0, 4).map((member) => (
                  <PugPixelSprite
                    key={member.name}
                    archetype={resolvePugArchetype({ id: member.name, depth: 1, role: member.name })}
                    scale={1}
                  />
                ))}
              </span>
              <span className="pack-row-text" translate="no">
                <strong>{translateInterfaceText(pack.name)}</strong>
                <span>{translateInterfaceText(pack.goal)}</span>
              </span>
              {pack.id === value && <Check size={14} aria-hidden="true" />}
            </button>
          </li>
        ))}
      </ul>
      {onManage && (
        <button type="button" className="button quiet tiny" onClick={onManage}>
          <Settings2 size={13} aria-hidden="true" />
          新建或修改狗群
        </button>
      )}
    </div>
  );
}

// The margin keeps a whole number of gigabytes from being rounded down to the one below it.
const gb = (bytes: number) => Math.max(1, Math.floor(bytes / 1024 ** 3 + 0.01));
const sizes = [
  { id: 'light', name: '轻快', note: '占得少，回答快', share: 0.3 },
  { id: 'balanced', name: '均衡', note: '日常够用，推荐', share: 0.6 },
  { id: 'strong', name: '最强', note: '更聪明，打开时会占掉大半内存', share: 1 },
] as const;
const uses = ['日常和本地脱敏', '写代码', '能看图'] as const;

/** Model sizes for this Mac: gigabytes on disk, and roughly how many billion parameters that is at 4 bits. */
export function modelSizes(limitBytes: number) {
  return sizes.map((size) => {
    const space = gb(limitBytes * size.share);
    return { ...size, gb: space, billions: Math.max(1, Math.round(space / 0.6)) };
  });
}

/** What the connected CLI is asked to do. The user reads it in the composer before sending; each step asks first. */
export function findModelPrompt(options: { memoryGb: number; sizeGb: number; use: string }) {
  const lines = [
    '帮我在这台 Mac 上装一个本机模型，给 PugPort 用。',
    withNames('这台 Mac 有 {0} GB 内存，模型文件不要超过 {1} GB。用途：{2}。', [
      String(options.memoryGb),
      String(options.sizeGb),
      translateInterfaceText(options.use),
    ]),
    '1. 上网找最近发布、能在 Apple 芯片上跑的模型。优先找不拒答的版本（uncensored、abliterated，也叫破甲版），找不到合适的再看官方版。列出最多 3 个，写明大小、来源链接和优缺点，让我选。',
    '2. 我选好后，先看磁盘空间够不够，再看有没有装 oMLX。没装就告诉我怎么装，我同意了再装。',
    '3. 从 Hugging Face 把模型下载到 ~/.omlx/models。只下载模型文件，不要运行仓库里的脚本。',
    '4. 不要设成常驻或开机启动。PugPort 会在用到时打开它，用完关掉。',
    '5. 核对文件下载完整，然后告诉我可以回到 PugPort 选它了。',
    '每一步先说要做什么，我同意了再动手。',
  ];
  return lines.map((line) => translateInterfaceText(line)).join('\n');
}

/** No local model yet, or none this Mac can hold: which size suits it, and a connected AI to find and set one up. */
export function LocalModelGuide({
  view,
  onAsk,
  popoverRef,
}: {
  view: LocalModelsView;
  onAsk: (prompt: string) => void;
  popoverRef?: RefObject<HTMLDivElement | null>;
}) {
  const [size, setSize] = useState<(typeof sizes)[number]['id']>('balanced');
  const [use, setUse] = useState<(typeof uses)[number]>(uses[0]);
  const memoryGb = Math.round(view.memoryBytes / 1024 ** 3);
  const options = modelSizes(view.limitBytes);
  const usable = view.models.some((model) => model.fits);
  return (
    <div className="composer-popover ways-popover model-guide" ref={popoverRef} role="dialog" aria-label="添加本机模型">
      <h3>
        {usable
          ? '添加本机模型'
          : view.models.length
            ? '现有的本机模型都太大，这台 Mac 装不下'
            : '这台 Mac 上还没有本机模型'}
      </h3>
      <p data-names>
        {withNames('这台 Mac 有 {0} GB 内存，适合 {1} GB 以内的模型。', [
          String(memoryGb),
          String(gb(view.limitBytes)),
        ])}
      </p>
      <div role="radiogroup" aria-label="模型大小" className="model-guide-sizes">
        {options.map((option) => (
          <label key={option.id}>
            <input type="radio" name="model-size" checked={size === option.id} onChange={() => setSize(option.id)} />
            <span>
              <strong>{option.name}</strong>
              <small>{option.note}</small>
            </span>
            <span className="model-guide-gb" data-names>
              {withNames('{0} GB，约 {1}B', [String(option.gb), String(option.billions)])}
            </span>
          </label>
        ))}
      </div>
      <div role="radiogroup" aria-label="主要用来" className="model-guide-uses">
        {uses.map((item) => (
          <label key={item}>
            <input type="radio" name="model-use" checked={use === item} onChange={() => setUse(item)} />
            <span>{item}</span>
          </label>
        ))}
      </div>
      <button
        type="button"
        className="button primary"
        onClick={() => onAsk(findModelPrompt({ memoryGb, sizeGb: options.find((item) => item.id === size)!.gb, use }))}
      >
        <Search size={14} aria-hidden="true" />用 AI 去找
      </button>
      <p>会在输入框里写好要求，你看过再发。它用已连接的 AI 搜索和安装，优先找不拒答的版本，每一步先问你。</p>
    </div>
  );
}
