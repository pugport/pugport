import { readFile, stat } from 'node:fs/promises';
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Attachment } from '../shared/types.ts';
import { attachmentLimits } from '../shared/attachments.ts';
import type { PugPortClient } from './client.ts';
import type { Host } from '../server/platform/host.ts';
import { localModelSources } from '../server/platform/local-models.ts';

/**
 * Files from the terminal are a macOS addition, like the local model cards they are mostly for; Windows and Linux keep
 * the terminal as it was.
 */
export const terminalFiles = (host?: Host) => localModelSources(host);

/** A file the user named in the terminal, waiting to go with the next message. */
export type PendingFile = { path: string; name: string; size: number };

// What a terminal types when a file is dragged in: Terminal escapes spaces and symbols with backslashes, iTerm2 and
// others may quote the path, and some paste a file:// URL. Plain words are left alone.
const token = /'([^'\n]+)'|"([^"\n]+)"|((?:\\.|[^\s'"\\])+)/g;
const looksLikePath = (value: string) => /^(?:\/|~\/|\.\.?\/|file:\/\/)/.test(value);

/** One named path as an existing file, or nothing: a folder is never read, nor anything inside it. */
function existingFile(value: string, cwd: string, home: string): PendingFile | undefined {
  try {
    const path = value.startsWith('file://')
      ? fileURLToPath(value)
      : value.startsWith('~/')
        ? resolve(home, value.slice(2))
        : resolve(cwd, value);
    const info = statSync(path);
    return info.isFile() ? { path, name: basename(path), size: info.size } : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The files dragged or pasted into a message, by path, and the message without them. Only existing files the text
 * names count; a path that names nothing, or a folder, stays part of the message. With `complete`, only paths
 * followed by a space or a line break count: a terminal adds one after a dragged path, and a path still being
 * typed has none.
 */
export function namedFiles(
  text: string,
  cwd: string,
  options: { home?: string; complete?: boolean } = {},
): { text: string; files: PendingFile[] } {
  const files: PendingFile[] = [];
  const rest = text.replace(token, (whole, single?: string, double?: string, bare?: string, at?: number) => {
    if (options.complete && !/\s/.test(text[at! + whole.length] ?? '')) return whole;
    const value = single ?? double ?? bare!.replace(/\\(.)/g, '$1');
    if (!looksLikePath(value)) return whole;
    const file = existingFile(value, cwd, options.home ?? homedir());
    if (!file) return whole;
    if (!files.some((item) => item.path === file.path)) files.push(file);
    return '\0';
  });
  if (!files.length) return { text, files };
  // Each path goes with the space after it, so the rest of the message reads as typed.
  const cleaned = rest.replace(/\0[ \t]?/g, '');
  return { text: options.complete ? cleaned : cleaned.replace(/[ \t]{2,}/g, ' ').trim(), files };
}

/** 「附件：a.png、b.pdf」, numbered when there is more than one so /remove can name one. */
export function attachmentLine(files: readonly PendingFile[]) {
  return `附件：${files.map((file, index) => (files.length > 1 ? `${index + 1}. ${file.name}` : file.name)).join('、')}`;
}

/** Why a set of files cannot go with one message, in the desktop's own limits; undefined when it can. */
export function attachmentProblem(files: readonly PendingFile[]): string | undefined {
  if (files.length > attachmentLimits.count) return `一条消息最多带 ${attachmentLimits.count} 个文件。`;
  const big = files.find((file) => file.size > attachmentLimits.fileBytes);
  if (big) return `${big.name} 超过 ${attachmentLimits.fileBytes / 1024 / 1024} MB，不能发送。`;
  const empty = files.find((file) => !file.size);
  if (empty) return `${empty.name} 是空文件。`;
  if (files.reduce((sum, file) => sum + file.size, 0) > attachmentLimits.totalBytes)
    return `这些文件加起来超过 ${attachmentLimits.totalBytes / 1024 / 1024} MB。`;
  return undefined;
}

/** Uploads each file to the conversation, as the desktop composer does, and returns their attachment ids. */
export async function uploadFiles(
  client: Pick<PugPortClient, 'upload'>,
  conversationId: string,
  files: readonly PendingFile[],
  signal?: AbortSignal,
): Promise<string[]> {
  const problem = attachmentProblem(files);
  if (problem) throw new Error(problem);
  const ids: string[] = [];
  for (const file of files) {
    // Read now, not when it was named: the user may have changed the file since.
    const info = await stat(file.path);
    if (!info.isFile()) throw new Error(`${file.name} 已不是一个文件。`);
    const bytes = await readFile(file.path);
    ids.push((await client.upload<Attachment>(conversationId, file.name, bytes, { signal })).id);
  }
  return ids;
}

/** `ask --file`: each named path must be an existing file; a folder or a missing path is an error, never scanned. */
export function askFiles(paths: readonly string[], cwd: string, home = homedir()): PendingFile[] {
  const files: PendingFile[] = [];
  for (const value of paths) {
    const file = existingFile(
      value.startsWith('~/') || value.startsWith('file://') ? value : resolve(cwd, value),
      cwd,
      home,
    );
    if (!file) throw new Error(`找不到文件：${value}（--file 只收单个文件，不收文件夹）。`);
    if (!files.some((item) => item.path === file.path)) files.push(file);
  }
  const problem = attachmentProblem(files);
  if (problem) throw new Error(problem);
  return files;
}
