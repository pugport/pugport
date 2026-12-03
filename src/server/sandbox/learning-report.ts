import { createHash } from 'node:crypto';
import { lstat, readFile, readdir, unlink } from 'node:fs/promises';
import { dirname, extname, join, win32 } from 'node:path';
import type { ExecutionMetadata } from '@microsoft/mxc-sdk/v1';
import type { LearningAccess, LearningGroup, LearningProvider, LearningResult } from '../../shared/sandbox.ts';

export const learningLimit = 10_000;
export function parseLearningReport(
  value: unknown,
  cap = learningLimit,
): { entries: LearningAccess[]; truncated: boolean } {
  const document = value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  const rows = Array.isArray(document.denials) ? document.denials : [];
  const unique = new Map<string, LearningAccess>();
  const limit = Math.max(0, Math.min(learningLimit, cap));
  let truncated = false;
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const { resource, accessType, resourceType } = row;
    if (
      typeof resource !== 'string' ||
      typeof accessType !== 'string' ||
      resource.length > 8192 ||
      accessType.length > 256 ||
      /[\0\r\n]/.test(resource)
    )
      continue;
    const key = JSON.stringify([resource, accessType]);
    if (unique.has(key)) continue;
    if (unique.size >= limit) {
      truncated = true;
      continue;
    }
    unique.set(key, {
      id: createHash('sha256').update(key).digest('hex'),
      resource,
      accessType,
      resourceType: /network|tcp|udp|socket/i.test(String(resourceType))
        ? 'network'
        : /file|directory/i.test(String(resourceType))
          ? 'file'
          : 'other',
    });
  }
  const summary = document.summary as Record<string, unknown> | undefined;
  return {
    entries: [...unique.values()],
    truncated: truncated || summary?.deniedResourcesTruncated === true || summary?.truncated === true,
  };
}

export function groupLearningEntries(entries: LearningAccess[]): LearningGroup[] {
  const groups = new Map<string, LearningGroup>();
  for (const entry of entries) {
    const p = win32.normalize(entry.resource);
    const root = win32.parse(p).root;
    const label = entry.resourceType === 'file' ? root + p.slice(root.length).split('\\')[0] : entry.resource;
    const key = `${entry.resourceType}:${label}`;
    const group = groups.get(key) ?? { label, read: 0, write: 0, execute: 0, entries: [] };
    if (/read|list|enumerate/i.test(entry.accessType)) group.read++;
    if (/write|append|delete|create/i.test(entry.accessType)) group.write++;
    if (/execute/i.test(entry.accessType)) group.execute++;
    group.entries.push(entry);
    groups.set(key, group);
  }
  return [...groups.values()];
}

/** Paths come only from SDK metadata. Delete the individual ETL, never its parent or link target. */
export async function deleteRetainedEtl(metadata?: ExecutionMetadata) {
  for (const file of new Set([metadata?.captureDenials?.etlPath, metadata?.captureDenialsError?.etlPath])) {
    if (!file || extname(file).toLowerCase() !== '.etl') continue;
    await unlink(file).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
}

/** The requested denials.json, or exactly the denials.<pid>_<32 hex>.json name MXC SDK 1.1.0 writes in its place
 * (one per sandboxed process). Its .verbose.json sibling carries no denial rows and does not match. */
const reportName = /^denials(?:\.\d+_[0-9a-f]{32})?\.json$/i;
const reportBytes = 32 * 1024 * 1024;

/** `directory` is the run's host-only report folder (createRunTemp's reportDirectory), inside a root the policy denies
 * to every sandboxed run, so no agent can plant files here (issue #116). As defence in depth, a folder that is no longer
 * a real directory (it or its parent, the report root, replaced by a junction or link) is not read or cleaned at all,
 * and one bad file (a link, malformed or over the byte budget) is skipped and marks the result truncated instead of
 * discarding every real report; only no usable report fails. */
export async function readLearningReport(directory: string, provider: LearningProvider): Promise<LearningResult> {
  // Only these two levels are ours. Higher up the path may legitimately go through an OS alias (macOS /var ->
  // /private/var, a Windows 8.3 name such as RUNNER~1), so comparing the full real path would drop real reports.
  for (const folder of [directory, dirname(directory)]) {
    const info = await lstat(folder);
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error('unsafe-sandbox-report-directory');
  }
  try {
    const files = (await readdir(directory)).filter((name) => reportName.test(name)).sort();
    if (!files.length) throw new Error('missing-sandbox-report');
    const denials: unknown[] = [];
    let truncated = false;
    let read = 0;
    let bytes = 0;
    for (const name of files) {
      const file = join(directory, name);
      const info = await lstat(file);
      if (!info.isFile() || info.isSymbolicLink() || bytes + info.size > reportBytes) {
        truncated = true;
        continue;
      }
      let document;
      try {
        document = JSON.parse(await readFile(file, 'utf8'));
      } catch {
        truncated = true;
        continue;
      }
      bytes += info.size;
      read++;
      if (Array.isArray(document?.denials)) denials.push(...document.denials);
      const summary = document?.summary;
      truncated ||= summary?.deniedResourcesTruncated === true || summary?.truncated === true;
    }
    if (!read) throw new Error('invalid-sandbox-report');
    const report = parseLearningReport({ denials, summary: { truncated } });
    return { provider, observedAt: new Date().toISOString(), ...report, groups: groupLearningEntries(report.entries) };
  } finally {
    // Also clean traces left next to a report after an interrupted native finalisation.
    for (const entry of await readdir(directory, { withFileTypes: true }))
      if (extname(entry.name).toLowerCase() === '.etl' && !entry.isDirectory())
        await unlink(join(directory, entry.name));
  }
}
