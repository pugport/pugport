import { readFile } from 'node:fs/promises';
import { parentPort, workerData } from 'node:worker_threads';
import { OfficeTooLarge, sheetText, slidesText, wordText } from './office-text.ts';

/** Reads one Word, PowerPoint or Excel file to text off the server's thread; see office-text.ts. */
const { path, extension, limit } = workerData as { path: string; extension: string; limit: number };
try {
  const bytes = await readFile(path);
  const read = extension === '.docx' ? wordText : extension === '.pptx' ? slidesText : sheetText;
  parentPort!.postMessage({ ok: true, ...read(bytes, limit) });
} catch (error) {
  parentPort!.postMessage({ ok: false, tooLarge: error instanceof OfficeTooLarge });
}
