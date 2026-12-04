import { lstat, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';

export function executionEnvironment(source: NodeJS.ProcessEnv, temporary?: string, bridgeToken?: string) {
  const env = { ...source };
  if (temporary) {
    for (const key of Object.keys(env)) if (/^(?:TEMP|TMP|TMPDIR)$/i.test(key)) delete env[key];
    env.TEMP = env.TMP = env.TMPDIR = temporary;
  }
  if (bridgeToken !== undefined) env.COMBORUNNER_AGENT_TOKEN = bridgeToken;
  return env;
}

/** Fixed parent of every run's report folder. Every sandbox request denies all of it, not just its own run's folder:
 * in learning mode a concurrent run can write anywhere that is not denied. */
export const reportRootName = 'pugport-sandbox-reports';

/**
 * Two folders per run: `directory` is the sandbox's writable temp folder and `reportDirectory` is a host-only folder
 * for the native denial report inside the shared `reportRoot`. The policy builder denies `reportRoot` to every
 * sandboxed run, so neither this run's agent nor a concurrent one can plant files among those `readLearningReport`
 * reads (issue #116).
 */
export async function createRunTemp(provider: string) {
  if (!/^[a-z]+$/.test(provider)) throw new Error('invalid-sandbox-provider');
  const parent = await realpath(tmpdir());
  const prefix = `pugport-${provider}-`;
  const reportRoot = join(parent, reportRootName);
  const reportPrefix = `${provider}-`;
  await mkdir(reportRoot, { recursive: true });
  // A root that something else made into a link (or a file) is never used.
  const root = await lstat(reportRoot);
  if (!root.isDirectory() || root.isSymbolicLink() || (await realpath(reportRoot)) !== reportRoot)
    throw new Error('unsafe-sandbox-report-root');
  const directory = await mkdtemp(join(parent, prefix));
  let reportDirectory: string;
  try {
    reportDirectory = await mkdtemp(join(reportRoot, reportPrefix));
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
  // Only a directory we created, never a replaced junction or its target.
  const remove = async (folder: string, home: string, start: string) => {
    const actual = await realpath(folder);
    if (actual !== resolve(folder) || dirname(actual) !== home || !basename(actual).startsWith(start))
      throw new Error('unsafe-sandbox-temp');
    await rm(actual, { recursive: true, force: true });
  };
  return {
    directory,
    reportRoot,
    reportDirectory,
    async dispose() {
      // Both folders are attempted even when one of them refuses.
      const results = await Promise.allSettled([
        remove(directory, parent, prefix),
        remove(reportDirectory, reportRoot, reportPrefix),
      ]);
      const failed = results.find((result) => result.status === 'rejected');
      if (failed) throw failed.reason;
    },
  };
}
