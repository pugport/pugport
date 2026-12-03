import { mkdir, realpath, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DataLocationError, resolveDataLocation } from '../src/shared/data-location.ts';
import {
  defaultOutcomeKeys,
  outcomeKeys,
  readRoutingOutcomeInputs,
  routingOutcomeMarkdown,
  routingOutcomeReport,
  type OutcomeKey,
  type RoutingOutcomeReport,
} from '../src/server/routing-outcomes.ts';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const usage = `Usage: node --import tsx scripts/routing-outcome-report.mts [--data <dir>] [--out <dir>] [--min-n <n>] [--by <keys>]
  --data   PugPort data folder, opened read-only (default: the app's data folder)
  --out    new folder for routing-outcomes.md and .json (default: reports/routing-outcomes-<time>)
  --min-n  groups with fewer tasks are marked as small (default: 5)
  --by     comma-separated grouping keys from: ${outcomeKeys.join(', ')} (default: ${defaultOutcomeKeys.join(',')})
`;

class UsageError extends Error {}

export function parseArguments(args: string[]) {
  const options: { data?: string; out?: string; minN: number; keys: OutcomeKey[]; help?: boolean } = {
    minN: 5,
    keys: defaultOutcomeKeys,
  };
  const seen = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]!;
    if (flag === '--help') {
      options.help = true;
      continue;
    }
    const value = args[++i];
    if (!['--data', '--out', '--min-n', '--by'].includes(flag) || seen.has(flag) || !value || value.startsWith('--'))
      throw new UsageError('invalid_arguments');
    seen.add(flag);
    if (flag === '--data') options.data = value;
    else if (flag === '--out') options.out = value;
    else if (flag === '--min-n') {
      options.minN = Number(value);
      if (!Number.isSafeInteger(options.minN) || options.minN < 1) throw new UsageError('invalid_arguments');
    } else {
      const keys = value.split(',');
      if (new Set(keys).size !== keys.length || !keys.every((key) => (outcomeKeys as readonly string[]).includes(key)))
        throw new UsageError('invalid_arguments');
      options.keys = keys as OutcomeKey[];
    }
  }
  return options;
}

async function canonical(path: string): Promise<string> {
  const absolute = resolve(path);
  try {
    return await realpath(absolute);
  } catch {
    const parent = dirname(absolute);
    return parent === absolute ? absolute : join(await canonical(parent), basename(absolute));
  }
}

async function main() {
  const options = parseArguments(process.argv.slice(2));
  if (options.help) {
    process.stdout.write(usage);
    return;
  }
  const data = resolve(options.data ?? resolveDataLocation({ root }).dataDir);
  const out = resolve(
    options.out ?? join(root, 'reports', `routing-outcomes-${new Date().toISOString().replace(/[:.]/g, '-')}`),
  );
  const inside = relative(await canonical(data), await canonical(out));
  if (!inside || (inside !== '..' && !inside.startsWith(`..${sep}`) && !isAbsolute(inside)))
    throw new UsageError('output_inside_data');
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(join(data, 'studio.sqlite'), { readOnly: true });
  } catch {
    throw new UsageError('store_unreadable');
  }
  let report: RoutingOutcomeReport;
  try {
    report = routingOutcomeReport(readRoutingOutcomeInputs(db), { keys: options.keys, minN: options.minN });
  } finally {
    db.close();
  }
  await mkdir(out, { recursive: true });
  const markdown = join(out, 'routing-outcomes.md');
  const json = join(out, 'routing-outcomes.json');
  await writeFile(markdown, routingOutcomeMarkdown(report), { flag: 'wx' });
  await writeFile(json, JSON.stringify(report, null, 2) + '\n', { flag: 'wx' });
  process.stdout.write(`${report.coverage.tasks} finished tasks\n${markdown}\n${json}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error: unknown) => {
    // Fixed codes only: an unexpected error message could quote stored values.
    const known = error instanceof UsageError || error instanceof DataLocationError;
    process.stderr.write(`routing_outcome_error: ${known ? error.message : 'unexpected'}\n`);
    if (error instanceof UsageError && error.message === 'invalid_arguments') process.stderr.write(usage);
    process.exitCode = 1;
  });
}
