import { inflateRawSync } from 'node:zlib';
import { posix } from 'node:path';
import AdmZip from 'adm-zip';

/*
 * Word, PowerPoint and Excel as plain text, for reading only. The Office connectors' editing limits (4 MB a part,
 * 100,000 nodes) are right for rewriting a file but turn down ordinary large spreadsheets; reading streams through the
 * XML instead and stops at the character budget. The zip-bomb guards stay: the package size, the number of entries and
 * the inflated size of every part read, enforced while inflating rather than trusted from the header.
 */
export const officeReadLimits = {
  packageBytes: 50 * 1024 * 1024,
  entries: 10_000,
  partBytes: 128 * 1024 * 1024,
  totalBytes: 256 * 1024 * 1024,
} as const;

/** A package beyond what the built-in reader reads; `kind` says which document it was. */
export class OfficeTooLarge extends Error {}

export type OfficeText = { text: string; read: number; total: number; truncated: boolean };

type Limits = Record<keyof typeof officeReadLimits, number>;

function openPackage(bytes: Uint8Array, limits: Limits = officeReadLimits) {
  if (bytes.byteLength > limits.packageBytes) throw new OfficeTooLarge('package');
  const zip = new AdmZip(Buffer.from(bytes));
  const entries = zip.getEntries();
  if (entries.length > limits.entries) throw new OfficeTooLarge('entries');
  let inflated = 0;
  return (name: string): string | undefined => {
    const entry = zip.getEntry(name);
    if (!entry || entry.isDirectory) return undefined;
    const left = Math.min(limits.partBytes, limits.totalBytes - inflated);
    if (left <= 0) throw new OfficeTooLarge('total');
    let data: Buffer;
    try {
      const raw = entry.getCompressedData();
      data =
        entry.header.method === 0
          ? raw
          : entry.header.method === 8
            ? inflateRawSync(raw, { maxOutputLength: left })
            : (() => {
                throw new Error('Unsupported compression.');
              })();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE') throw new OfficeTooLarge('part');
      throw error;
    }
    if (data.length > left) throw new OfficeTooLarge('part');
    inflated += data.length;
    return data.toString('utf8');
  };
}

const entities: Record<string, string> = { lt: '<', gt: '>', amp: '&', quot: '"', apos: "'" };
/** XML character data as text. */
export function xmlText(value: string) {
  return value.replace(/&(#x[0-9a-f]+|#\d+|lt|gt|amp|quot|apos);/gi, (whole, name: string) => {
    if (name[0] !== '#') return entities[name.toLowerCase()] ?? whole;
    const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : Number(name.slice(1));
    return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
  });
}
/** The text of every `<prefix:t>` run in a piece of XML, joined. */
const runs = (xml: string, tab = false) =>
  [...xml.matchAll(/<(?:\w+:)?(t|tab|br)\b[^>]*?(?:\/>|>([\s\S]*?)<\/(?:\w+:)?t>)/g)]
    .map(([, tag, value]) =>
      tag === 't' ? xmlText(value ?? '') : tab && tag === 'tab' ? '\t' : tag === 'br' ? '\n' : '',
    )
    .join('');
const attribute = (attributes: string, name: string) => new RegExp(`(?:^|\\s)${name}="([^"]*)"`).exec(attributes)?.[1];
const relationships = (xml: string | undefined, base: string) =>
  new Map(
    [...(xml ?? '').matchAll(/<(?:\w+:)?Relationship\b([^>]*)>/g)].map(([, attributes]) => {
      const target = xmlText(attribute(attributes!, 'Target') ?? '');
      return [
        attribute(attributes!, 'Id') ?? '',
        target.startsWith('/') ? target.slice(1) : posix.normalize(posix.join(base, target)),
      ];
    }),
  );

/** A .docx: one line per paragraph of the body and its tables, up to `limit` characters. */
export function wordText(bytes: Uint8Array, limit: number, limits?: Limits): OfficeText {
  const part = openPackage(bytes, limits)('word/document.xml');
  if (part === undefined) throw new Error('Not a Word document.');
  const lines: string[] = [];
  let used = 0;
  let total = 0;
  let truncated = false;
  for (const [, body] of part.matchAll(/<(?:\w+:)?p\b[^>]*?(?:\/>|>([\s\S]*?)<\/(?:\w+:)?p>)/g)) {
    total++;
    if (truncated) continue;
    const line = runs(body ?? '', true);
    if (used + line.length > limit) {
      truncated = true;
      continue;
    }
    used += line.length + 1;
    lines.push(line);
  }
  return { text: lines.join('\n'), read: lines.length, total, truncated };
}

/** A .pptx: each slide's text in presentation order, up to `limit` characters. */
export function slidesText(bytes: Uint8Array, limit: number, limits?: Limits): OfficeText {
  const read = openPackage(bytes, limits);
  const presentation = read('ppt/presentation.xml');
  if (presentation === undefined) throw new Error('Not a PowerPoint presentation.');
  const targets = relationships(read('ppt/_rels/presentation.xml.rels'), 'ppt');
  const order = [...presentation.matchAll(/<(?:\w+:)?sldId\b([^>]*)>/g)].map(
    ([, attributes]) => targets.get(attribute(attributes!, 'r:id') ?? '') ?? '',
  );
  const slides: string[] = [];
  let used = 0;
  let truncated = false;
  for (const path of order) {
    if (!path.startsWith('ppt/slides/')) continue;
    const xml = read(path);
    if (xml === undefined) continue;
    const text = [...xml.matchAll(/<(?:\w+:)?p\b[^>]*?(?:\/>|>([\s\S]*?)<\/(?:\w+:)?p>)/g)]
      .map(([, body]) => runs(body ?? ''))
      .join('\n');
    const slide = `## ${slides.length + 1}\n${text}`;
    if (used + slide.length > limit) {
      truncated = true;
      break;
    }
    used += slide.length + 2;
    slides.push(slide);
  }
  return { text: slides.join('\n\n'), read: slides.length, total: order.length, truncated };
}

/** "AB12" → 27, the zero-based column of a cell reference. */
function columnOf(reference: string) {
  let column = 0;
  for (const letter of /^[A-Z]+/.exec(reference)?.[0] ?? '') column = column * 26 + letter.charCodeAt(0) - 64;
  return column - 1;
}

/**
 * An .xlsx: each sheet's stored cell values, one tab-separated line per row, up to `limit` characters. No formula is
 * evaluated and no number format applied. `read` and `total` count rows.
 */
export function sheetText(bytes: Uint8Array, limit: number, limits?: Limits): OfficeText {
  const read = openPackage(bytes, limits);
  const workbook = read('xl/workbook.xml');
  if (workbook === undefined) throw new Error('Not an Excel workbook.');
  const targets = relationships(read('xl/_rels/workbook.xml.rels'), 'xl');
  const shared = [
    ...(read('xl/sharedStrings.xml') ?? '').matchAll(/<(?:\w+:)?si\b[^>]*>([\s\S]*?)<\/(?:\w+:)?si>/g),
  ].map(([, item]) => runs(item ?? ''));
  const sections: string[] = [];
  let used = 0;
  let rowsRead = 0;
  let rowsTotal = 0;
  let truncated = false;
  for (const [, attributes] of workbook.matchAll(/<(?:\w+:)?sheet\b([^>]*)>/g)) {
    const path = targets.get(attribute(attributes!, 'r:id') ?? '') ?? '';
    if (!path.startsWith('xl/worksheets/')) continue;
    const xml = truncated ? undefined : read(path);
    const lines: string[] = [];
    for (const [, row] of (xml ?? '').matchAll(/<(?:\w+:)?row\b[^>]*?(?:\/>|>([\s\S]*?)<\/(?:\w+:)?row>)/g)) {
      rowsTotal++;
      if (truncated) continue;
      const cells: string[] = [];
      for (const [, cellAttributes, body] of (row ?? '').matchAll(
        /<(?:\w+:)?c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:\w+:)?c>)/g,
      )) {
        const type = attribute(cellAttributes!, 't');
        const value = xmlText(/<(?:\w+:)?v\b[^>]*>([\s\S]*?)<\/(?:\w+:)?v>/.exec(body ?? '')?.[1] ?? '');
        const text =
          type === 's'
            ? (shared[Number(value)] ?? '')
            : type === 'inlineStr'
              ? runs(body ?? '')
              : type === 'b'
                ? value === '1'
                  ? 'TRUE'
                  : 'FALSE'
                : value;
        const column = columnOf(attribute(cellAttributes!, 'r') ?? '');
        // A crafted sparse row cannot make one line enormous: columns past the 16,384 Excel has are appended.
        cells[column >= 0 && column < 16_384 && column - cells.length < 1_000 ? column : cells.length] = text.replace(
          /[\t\r\n]+/g,
          ' ',
        );
      }
      const line = Array.from(cells, (text) => text ?? '').join('\t');
      if (!line.trim()) continue;
      if (used + line.length > limit) {
        truncated = true;
        continue;
      }
      used += line.length + 1;
      rowsRead++;
      lines.push(line);
    }
    const name = xmlText(attribute(attributes!, 'name') ?? `Sheet${sections.length + 1}`);
    if (lines.length || !truncated) sections.push(`## ${name}\n${lines.join('\n')}`);
  }
  return { text: sections.join('\n\n'), read: rowsRead, total: rowsTotal, truncated };
}
