import { existsSync } from 'node:fs';
import { promisify } from 'node:util';
import { currentHost, type Host } from './host.ts';
import { execFile } from './test-process.ts';

const run = promisify(execFile);
const osascript = '/usr/bin/osascript';
const textutil = '/usr/bin/textutil';

/** What macOS itself reads, with nothing to install: PDF text through PDFKit, word processor files through textutil. */
export type MacDocuments = {
  /** The text of a PDF's first `pages` pages, up to about `chars` characters. */
  pdf(path: string, limits: { pages: number; chars: number }, signal?: AbortSignal): Promise<PdfText>;
  /** RTF, .doc, .odt and similar files as plain text. */
  text(path: string, signal?: AbortSignal): Promise<string>;
};
export type PdfText = { pages: number; read: number; text: string; locked?: true };

/**
 * JavaScript for Automation over PDFKit: no app is scripted, only the framework is loaded. It prints JSON, so a page
 * text can never be mistaken for the script's own fields.
 */
export const pdfScript = `ObjC.import('PDFKit');
function run(argv) {
  var document = $.PDFDocument.alloc.initWithURL($.NSURL.fileURLWithPath(argv[0]));
  if (!document || document.isNil()) return JSON.stringify({ pages: 0, read: 0, text: '', unreadable: true });
  if (document.isLocked) return JSON.stringify({ pages: document.pageCount, read: 0, text: '', locked: true });
  var pages = Math.min(document.pageCount, Number(argv[1]));
  var limit = Number(argv[2]);
  var parts = [];
  var used = 0;
  var read = 0;
  for (; read < pages && used < limit; read++) {
    var text = document.pageAtIndex(read).string;
    var page = !text || text.isNil() ? '' : text.js;
    parts.push('## ' + (read + 1) + '\\n' + page);
    used += page.length;
  }
  return JSON.stringify({ pages: document.pageCount, read: read, text: parts.join('\\n\\n') });
}`;

export const pdfArguments = (path: string, pages: number, chars: number) => [
  '-l',
  'JavaScript',
  '-e',
  pdfScript,
  path,
  String(pages),
  String(chars),
];
export const textutilArguments = (path: string) => ['-convert', 'txt', '-stdout', path];

/** Parses what pdfScript printed; an unreadable or damaged PDF throws. */
export function pdfResult(stdout: string): PdfText {
  const value = JSON.parse(stdout.trim()) as PdfText & { unreadable?: true };
  if (value.unreadable) throw new Error('PDFKit could not open the file.');
  return {
    pages: Number(value.pages),
    read: Number(value.read),
    text: String(value.text ?? ''),
    ...(value.locked ? { locked: true } : {}),
  };
}

/** macOS's own readers; undefined on Windows and Linux, which keep needing the component. */
export function macDocuments(host: Host = currentHost(), exists = existsSync): MacDocuments | undefined {
  if (host.platform !== 'darwin' || !exists(osascript) || !exists(textutil)) return undefined;
  const options = (signal?: AbortSignal) => ({
    timeout: 120_000,
    maxBuffer: 32 * 1024 * 1024,
    encoding: 'utf8' as const,
    windowsHide: true,
    ...(signal ? { signal } : {}),
  });
  return {
    async pdf(path, { pages, chars }, signal) {
      const { stdout } = await run(osascript, pdfArguments(path, pages, chars), options(signal));
      return pdfResult(String(stdout));
    },
    async text(path, signal) {
      const { stdout } = await run(textutil, textutilArguments(path), options(signal));
      return String(stdout);
    },
  };
}
