import type { ModelInfo } from '../shared/types';

export const newModelTitle = '供应商已列出此模型，但模型目录尚未收录。价格未知，仅供手动选择。';
export const modelOptionLabel = (model: ModelInfo) =>
  model.discovered ? `${model.label} · 新模型 · 价格未知` : model.label;

/** A model on a local card whose own server said it reads images. */
export const readsImagesTitle = '这台电脑上的模型服务说它能看图：拖入的图片直接交给它，不离开这台电脑。';
/** What a local card does with files dragged in: read into text on this computer. */
export const localDocumentsAll =
  '文字、代码、Word、PowerPoint、PDF、Excel 等文件在这台电脑上读成文字交给它；视频和音频不行。';
export const localDocumentsSome =
  '文字、代码、Word 和 PowerPoint 文件在这台电脑上读成文字交给它；PDF 和 Excel 要先在 Mod 页里装「读取本机办公文档」组件；视频和音频不行。';
