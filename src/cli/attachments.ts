import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { Attachment } from '../shared/types.ts';
import { attachmentLimits } from '../shared/attachments.ts';
import type { PugPortClient } from './client.ts';
import type { Host } from '../server/platform/host.ts';
import { localModelSources } from '../server/platform/local-models.ts';
import { execFile } from '../server/platform/test-process.ts';

/**
 * Files from the terminal are a macOS addition, like the local model cards they are mostly for; Windows and Linux keep
 * the terminal as it was.
 */
export const terminalFiles = (host?: Host) => localModelSources(host);

/** A file the user dropped into the terminal, waiting to go with the next message; `typed` is how it arrived. */
export type PendingFile = { path: string; name: string; size: number; typed?: string };

// What a terminal types when a file is dropped in: Terminal escapes spaces and symbols with backslashes, iTerm2 and
// others may quote the path, and some paste a file:// URL.
const token = /'([^'\n]+)'|"([^"\n]+)"|((?:\\.|[^\s'"\\])+)/g;
const looksLikePath = (value: string) => /^(?:\/|~\/|\.\.?\/|file:\/\/)/.test(value);

/**
 * The paths in one paste or drop, when that is all it holds: each with the text it arrived as. Anything else in it
 * (a command, a sentence, a path in backticks) makes it ordinary text, and typed characters never come here.
 */
export function pastedPaths(text: string): { value: string; typed: string }[] | undefined {
  const found: { value: string; typed: string }[] = [];
  let rest = text;
  for (const match of text.matchAll(token)) {
    const value = match[1] ?? match[2] ?? match[3]!.replace(/\\(.)/g, '$1');
    if (!looksLikePath(value)) return undefined;
    found.push({ value, typed: match[0] });
    rest = rest.replace(match[0], '');
  }
  return found.length && !rest.trim() ? found : undefined;
}

const resolved = (value: string, cwd: string, home: string) =>
  value.startsWith('file://')
    ? fileURLToPath(value)
    : value.startsWith('~/')
      ? resolve(home, value.slice(2))
      : resolve(cwd, value);

/**
 * One dropped path as an existing file, or nothing: a folder is never read, nor anything inside it. A path on a mount
 * that does not answer in time counts as nothing, so the terminal never freezes on it.
 */
export async function droppedFile(
  value: string,
  typed: string,
  cwd: string,
  options: { home?: string; timeoutMs?: number } = {},
): Promise<PendingFile | undefined> {
  try {
    const path = resolved(value, cwd, options.home ?? homedir());
    const info = await Promise.race([stat(path), delay(options.timeoutMs ?? 2000, undefined, { ref: false })]);
    return info?.isFile() ? { path, name: basename(path), size: info.size, typed } : undefined;
  } catch {
    return undefined;
  }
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

/** Makes a JPEG of the picture at `from`, at most `longEdge` pixels on its long side, at `to`. */
export type Shrink = (from: string, to: string, longEdge: number) => Promise<void>;
const run = promisify(execFile);
/** macOS's own sips, as the desktop window's canvas does it; only the terminal on macOS takes files at all. */
export const sipsShrink: Shrink = async (from, to, longEdge) => {
  await run(
    '/usr/bin/sips',
    ['-s', 'format', 'jpeg', '-s', 'formatOptions', '85', '-Z', String(longEdge), from, '--out', to],
    { timeout: 60_000 },
  );
};

const picture = (bytes: Uint8Array) =>
  (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) ||
  (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) ||
  Buffer.from(bytes.subarray(8, 12)).toString('ascii') === 'WEBP';

/**
 * The smaller copy the desktop window uploads beside a large picture (over 3.5 MB), so executors with a lower picture
 * limit still see it; none when the picture is small, not a PNG, JPEG or WebP, or cannot be shrunk enough.
 */
async function fittedCopy(file: PendingFile, bytes: Uint8Array, shrink: Shrink): Promise<Uint8Array | undefined> {
  if (bytes.length <= attachmentLimits.fittedBytes || !picture(bytes)) return undefined;
  const folder = await mkdtemp(join(tmpdir(), 'pugport-fitted-'));
  try {
    const out = join(folder, 'fitted.jpg');
    await shrink(file.path, out, attachmentLimits.fittedLongEdge);
    const fitted = await readFile(out);
    return fitted.length && fitted.length <= attachmentLimits.fittedBytes ? fitted : undefined;
  } catch {
    // The executor says so when a picture is too large for it and has no smaller copy.
    return undefined;
  } finally {
    await rm(folder, { recursive: true, force: true, maxRetries: 3 });
  }
}

/** Uploads each file to the conversation, as the desktop composer does, and returns their attachment ids. */
export async function uploadFiles(
  client: Pick<PugPortClient, 'upload'>,
  conversationId: string,
  files: readonly PendingFile[],
  signal?: AbortSignal,
  shrink: Shrink = sipsShrink,
): Promise<string[]> {
  // Read now, not when it was named: the file may have changed since, so its size is checked again first.
  const current: PendingFile[] = [];
  for (const file of files) {
    const info = await stat(file.path);
    if (!info.isFile()) throw new Error(`${file.name} 已不是一个文件。`);
    current.push({ ...file, size: info.size });
  }
  const problem = attachmentProblem(current);
  if (problem) throw new Error(problem);
  const ids: string[] = [];
  for (const file of current) {
    const bytes = await readFile(file.path);
    const attachment = await client.upload<Attachment>(conversationId, file.name, bytes, { signal });
    const fitted = attachment.kind === 'image' ? await fittedCopy(file, bytes, shrink) : undefined;
    if (fitted)
      await client
        .upload<Attachment>(conversationId, 'fitted.jpg', fitted, { signal, original: attachment.id })
        .catch(() => undefined);
    ids.push(attachment.id);
  }
  return ids;
}

/** `ask --file`: each named path must be an existing file; a folder or a missing path is an error, never scanned. */
export function askFiles(paths: readonly string[], cwd: string, home = homedir()): PendingFile[] {
  const files: PendingFile[] = [];
  for (const value of paths) {
    let file: PendingFile | undefined;
    try {
      const path = resolved(value, cwd, home);
      const info = statSync(path);
      if (info.isFile()) file = { path, name: basename(path), size: info.size };
    } catch {
      /* Missing: said below. */
    }
    if (!file) throw new Error(`找不到文件：${value}（--file 只收单个文件，不收文件夹）。`);
    if (!files.some((item) => item.path === file!.path)) files.push(file);
  }
  const problem = attachmentProblem(files);
  if (problem) throw new Error(problem);
  return files;
}
