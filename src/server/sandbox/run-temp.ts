import { mkdtemp, realpath, rm } from 'node:fs/promises';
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

/**
 * Two sibling folders per run: `directory` is the sandbox's writable temp folder and `reportDirectory` is a host-only
 * folder for the native denial report. The policy builder denies the report folder to the sandbox, so nothing the
 * agent writes can end up among the files `readLearningReport` reads (issue #116).
 */
export async function createRunTemp(provider: string) {
  if (!/^[a-z]+$/.test(provider)) throw new Error('invalid-sandbox-provider');
  const parent = await realpath(tmpdir());
  const prefix = `pugport-${provider}-`;
  const reportPrefix = `pugport-report-${provider}-`;
  const directory = await mkdtemp(join(parent, prefix));
  let reportDirectory: string;
  try {
    reportDirectory = await mkdtemp(join(parent, reportPrefix));
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
  // Only a directory we created, never a replaced junction or its target.
  const remove = async (folder: string, start: string) => {
    const actual = await realpath(folder);
    if (actual !== resolve(folder) || dirname(actual) !== parent || !basename(actual).startsWith(start))
      throw new Error('unsafe-sandbox-temp');
    await rm(actual, { recursive: true, force: true });
  };
  return {
    directory,
    reportDirectory,
    async dispose() {
      // Both folders are attempted even when one of them refuses.
      const results = await Promise.allSettled([remove(directory, prefix), remove(reportDirectory, reportPrefix)]);
      const failed = results.find((result) => result.status === 'rejected');
      if (failed) throw failed.reason;
    },
  };
}
