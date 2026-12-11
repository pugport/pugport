import { appendFileSync } from 'node:fs';
import { githubClient, isBotComment, isMain, readEvent, setLabel } from './github-metadata.mjs';

export const LIMIT = 500;
const REPORT = '<!-- pugport-pr-size-v1 -->';

// Keep this exact policy in sync with CONTRIBUTING.md.
export function excludedPath(path) {
  return (
    /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?)$/.test(path) ||
    /^(dist|release|coverage|node_modules|\.runtime)\//.test(path) ||
    /(^|\/)[^/]*\.generated\.[^/]+$/.test(path) ||
    /\.(min\.js|min\.css|map)$/.test(path) ||
    /^src\/shared\/i18n\/[^/]+\.json$/.test(path)
  );
}

export function countLines(files) {
  let total = 0;
  let excluded = 0;
  const excludedFiles = [];
  for (const file of files) {
    const lines = file.additions + file.deletions;
    if (!Number.isSafeInteger(lines) || lines < 0) throw new Error('Invalid PR line count.');
    total += lines;
    if (excludedPath(file.filename) && (!file.previous_filename || excludedPath(file.previous_filename))) {
      excluded += lines;
      excludedFiles.push(file.filename);
    }
  }
  return { total, excluded, counted: total - excluded, excludedFiles };
}

const LARGE_NOTE = 'Above the advisory threshold.';

function findReport(comments) {
  return [...comments]
    .sort((a, b) => a.id - b.id)
    .find((comment) => isBotComment(comment) && comment.body?.includes(REPORT));
}

function hasLargeLabel(labels = []) {
  return labels.some((label) => (typeof label === 'string' ? label : label.name) === 'size:large');
}

// A report is current when it names this head and the label still matches it.
function currentReport(pr, comments) {
  const body = findReport(comments)?.body ?? '';
  return body.includes(`Head: \`${pr.head.sha}\``) && body.includes(LARGE_NOTE) === hasLargeLabel(pr.labels);
}

async function sizePr(api, number, summaryPath, comments) {
  const pr = await api.request('GET', `/pulls/${number}`);
  if (pr.state !== 'open') return { number, large: false, skipped: true };
  const files = await api.list(`/pulls/${number}/files`);
  // GitHub caps this endpoint at 3,000 files. Never report a partial count.
  if (files.length !== pr.changed_files) throw new Error('Incomplete PR file list; cannot verify size.');
  const counts = countLines(files);
  comments ??= await api.list(`/issues/${number}/comments`);
  // Re-read before writing: a commit pushed during counting must not inherit this report.
  const latest = await api.request('GET', `/pulls/${number}`);
  if (latest.head.sha !== pr.head.sha) throw new Error('PR head changed during counting; rerun for the current head.');
  const large = counts.counted > LIMIT;
  await setLabel(api, number, latest.labels, 'size:large', large);
  const body = `## PR size\n\nHead: \`${pr.head.sha}\`\n\nCounted: **${counts.counted}** added + removed lines (advisory threshold: ${LIMIT}). Total: ${counts.total}; excluded: ${counts.excluded}.\n\nExcluded files: ${counts.excludedFiles.length}. See [exact exclusions](https://github.com/${api.repo}/blob/main/.github/CONTRIBUTING.md#pr-size).\n\n${large ? `${LARGE_NOTE} Explain why the larger diff is cohesive and how to review it.` : 'Within the advisory threshold.'} Size alone does not fail this check or require an owner waiver.\n\n${REPORT}`;
  const report = findReport(comments);
  if (report && report.body !== body) await api.request('PATCH', `/issues/comments/${report.id}`, { body });
  if (!report) await api.request('POST', `/issues/${number}/comments`, { body });
  if (summaryPath) appendFileSync(summaryPath, `${body}\n`);
  console.log(`PR #${number}: ${counts.counted} counted lines; large=${large}; advisory only`);
  return { number, large, skipped: false };
}

// A manual run with a PR number recounts that PR. Otherwise reconcile every open PR,
// skipping those whose bot report already matches the current head.
export async function runSize(api, event, summaryPath = process.env.GITHUB_STEP_SUMMARY) {
  if (event.repository?.full_name !== api.repo) throw new Error('Unexpected repository.');
  const input = String(event.inputs?.pr ?? '').trim();
  if (input) {
    if (!/^[1-9]\d{0,9}$/.test(input)) throw new Error('The pr input must be a PR number.');
    return [await sizePr(api, Number(input), summaryPath)];
  }
  const results = [];
  const errors = [];
  for (const pr of await api.list('/pulls?state=open')) {
    try {
      const comments = await api.list(`/issues/${pr.number}/comments`);
      results.push(
        currentReport(pr, comments)
          ? { number: pr.number, large: hasLargeLabel(pr.labels), skipped: true }
          : await sizePr(api, pr.number, summaryPath, comments),
      );
    } catch (error) {
      errors.push(`PR #${pr.number}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  if (errors.length) throw new Error(errors.join('\n'));
  return results;
}

if (isMain(import.meta.url)) {
  runSize(githubClient(), readEvent()).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
