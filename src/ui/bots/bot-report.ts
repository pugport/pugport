/** Reading aids for a Bot's Markdown result: section outline and the web sources it cites. */

export type ReportHeading = { level: 1 | 2 | 3; text: string; index: number };
export type ReportSource = { url: string; host: string; label: string };

const fence = /^\s*(```|~~~)/;

/**
 * Headings `#`–`###` outside code blocks, in order. The Markdown renderer shifts them to h2–h4, so `index` is the
 * position among the report's rendered h2–h4 elements and the outline can scroll to it.
 */
export function reportOutline(markdown: string): ReportHeading[] {
  const headings: ReportHeading[] = [];
  let rendered = 0;
  let inCode = false;
  for (const line of markdown.split(/\r?\n/)) {
    if (fence.test(line)) {
      inCode = !inCode;
      continue;
    }
    if (inCode) continue;
    const match = /^\s{0,3}(#{1,3})\s+(.+?)\s*#*\s*$/.exec(line);
    if (!match) continue;
    const text = match[2]!.replace(/[*_`]/g, '').trim();
    const index = rendered++;
    if (text) headings.push({ level: match[1]!.length as 1 | 2 | 3, text, index });
  }
  return headings;
}

function hostOf(url: string) {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return '';
  }
}

/** Distinct web links, Markdown links first with their text, then bare URLs; code blocks are skipped. */
export function reportSources(markdown: string): ReportSource[] {
  const found = new Map<string, ReportSource>();
  let inCode = false;
  const add = (raw: string, label: string) => {
    const url = raw.replace(/[).,;:!?。，；：）」』]+$/u, '');
    const host = hostOf(url);
    if (!host || found.has(url)) return;
    found.set(url, { url, host, label: label.trim() || host });
  };
  for (const line of markdown.split(/\r?\n/)) {
    if (fence.test(line)) {
      inCode = !inCode;
      continue;
    }
    if (inCode) continue;
    const linked = new Set<string>();
    for (const match of line.matchAll(/\[([^\]]*)\]\((https?:\/\/[^\s)]+)\)/g)) {
      add(match[2]!, match[1]!.replace(/[*_`]/g, ''));
      linked.add(match[2]!);
    }
    for (const match of line.matchAll(/https?:\/\/[^\s<>()\]]+/g)) if (!linked.has(match[0])) add(match[0], '');
  }
  return [...found.values()];
}

/** A safe Markdown file name from the Bot name and the run time. */
export function reportFileName(name: string, at: string) {
  const stamp = at.slice(0, 16).replace(/[:T]/g, '-');
  const base = name.replace(/[\\/:*?"<>|\s]+/g, '-').replace(/^-+|-+$/g, '') || 'report';
  return `${base}-${stamp}.md`;
}
