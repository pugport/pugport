/** /model: fix the executor and model for the following messages, or go back to fully automatic routing. */
import { automaticApiTarget } from '../shared/automatic-executors.ts';
import { splitOlderModels } from '../shared/model-groups.ts';
import type { AppState } from '../shared/types.ts';
import { availableCoreTargets } from '../ui/core-runtime.ts';
import { executorName } from './mentions.ts';
import {
  fuzzyFilter,
  getKeybindings,
  Input,
  SelectList,
  truncateToWidth,
  visibleWidth,
  type Component,
  type Focusable,
} from './pi-tui.ts';
import type { Theme } from './theme.ts';

/** An executor without a model runs its own default model, as the desktop composer's 自动 model does. */
export type FixedPick = { runtimeId: string; model?: string; label: string; image?: true; local?: true };
export type PickChoice = { pick?: FixedPick; label: string; description: string; search: string };

const maxVisible = 10;
const listKeys = [
  'tui.select.up',
  'tui.select.down',
  'tui.select.pageUp',
  'tui.select.pageDown',
  'tui.select.confirm',
  'tui.select.cancel',
] as const;

export const pickLabel = (pick: FixedPick | undefined) => (pick ? `固定：${pick.label}` : '全自动');
const samePick = (a: FixedPick | undefined, b: FixedPick | undefined) =>
  a?.runtimeId === b?.runtimeId && a?.model === b?.model;

/** The executors the desktop picker lists, each with its own default, its models and its image models. */
export function pickChoices(
  state: Pick<AppState, 'targets' | 'runtimes' | 'apiProviders'>,
  now = Date.now(),
): PickChoice[] {
  const choices: PickChoice[] = [
    { label: '全自动', description: '每条消息由 PugPort 按剩余额度挑选执行器和模型', search: '全自动 auto' },
  ];
  for (const target of availableCoreTargets(state.targets ?? [])) {
    const runtime = state.runtimes?.find((item) => item.id === target.id);
    // Not installed on this computer: the desktop still lists it, but a pin could only fail.
    if (runtime?.status === 'missing') continue;
    const name = executorName(target);
    // The state's runtimes leave the API budget out; the card's provider entry carries it, as on the usage page.
    const budget =
      runtime?.apiBudgetState ?? state.apiProviders?.find((provider) => provider.targetId === target.id)?.budget;
    const paid =
      runtime && !automaticApiTarget({ ...runtime, ...(budget ? { apiBudgetState: budget } : {}) }, now)
        ? '按次计费，钉选后可用'
        : '';
    const add = (model: { id: string; label: string } | undefined, notes: string[], image?: true) => {
      const label = model ? `${name} · ${model.label}` : name;
      const description = [...notes, paid].filter(Boolean).join(' · ');
      choices.push({
        pick: { runtimeId: target.id, ...(model ? { model: model.id } : {}), label, ...(image ? { image } : {}) },
        label,
        description,
        search: [label, model?.id, description, image && 'image'].filter(Boolean).join(' '),
      });
    };
    add(undefined, ['执行器自己的默认模型']);
    // As in the desktop picker: newest first, with older generations and dated snapshots after the current models.
    const { current, older } = splitOlderModels(runtime?.models ?? []);
    for (const model of current) add(model, []);
    for (const model of older) add(model, ['更早的型号']);
    for (const model of runtime?.mediaModels ?? [])
      if (model.modality === 'image' && !model.unsupported) add(model, ['生图'], true);
  }
  return choices;
}

export class ModelPicker implements Component, Focusable {
  readonly capturesViewportInput = true;
  private readonly search = new Input({ placeholder: '输入名字筛选' });
  private shown: PickChoice[] = [];
  private list!: SelectList;

  constructor(
    private readonly theme: Theme,
    private readonly choices: readonly PickChoice[],
    private readonly current: FixedPick | undefined,
    private readonly done: (choice: PickChoice | undefined) => void,
  ) {
    this.filter();
  }

  get focused() {
    return this.search.focused;
  }
  set focused(value: boolean) {
    this.search.focused = value;
  }

  private filter() {
    const query = this.search.getValue().trim();
    this.shown = query ? fuzzyFilter([...this.choices], query, (choice) => choice.search) : [...this.choices];
    this.list = new SelectList(
      this.shown.map((choice, index) => ({
        value: String(index),
        label: `${samePick(choice.pick, this.current) ? '✓' : ' '} ${choice.label}`,
        description: choice.description,
      })),
      maxVisible,
      this.theme.selectList(),
      { minPrimaryColumnWidth: 24, maxPrimaryColumnWidth: 48 },
    );
    this.list.onSelect = (item) => this.done(this.shown[Number(item.value)]);
    this.list.onCancel = () => this.done(undefined);
    const current = this.shown.findIndex((choice) => samePick(choice.pick, this.current));
    this.list.setSelectedIndex(query || current < 0 ? 0 : current);
  }

  handleInput(data: string) {
    const keys = getKeybindings();
    if (listKeys.some((key) => keys.matches(data, key))) return this.list.handleInput(data);
    const before = this.search.getValue();
    this.search.handleInput(data);
    if (this.search.getValue() !== before) this.filter();
  }

  invalidate() {
    this.search.invalidate();
    this.list.invalidate();
  }

  render(width: number): string[] {
    const { theme } = this;
    const title = truncateToWidth(theme.fg('accent', '选执行器和模型'), Math.max(1, width - 4), '…');
    return [
      `${theme.fg('border', '── ')}${title}${theme.fg('border', ` ${'─'.repeat(Math.max(0, width - 4 - visibleWidth(title)))}`)}`,
      ...this.search.render(width),
      ...(this.shown.length ? this.list.render(width) : [theme.fg('dim', '  没有匹配的执行器或模型')]),
      truncateToWidth(theme.fg('dim', '  ↑↓ 选择 · Enter 确定 · Esc 取消'), width, '…'),
      theme.fg('border', '─'.repeat(Math.max(0, width))),
    ];
  }
}
