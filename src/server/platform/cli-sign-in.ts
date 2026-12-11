import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import type { RuntimeTarget } from '../../shared/types.ts';
import { providerSpec } from '../../shared/provider-registry.ts';
import { terminalCliSignIn } from '../../shared/cli-sign-in.ts';
import { antigravityTerminalLoginProblem } from '../adapters/antigravity-policy.ts';
import { cliEnvironment, isDirectExecutable } from './executables.ts';
import { currentHost, type Host } from './host.ts';
import { assertTestProcess } from './under-test.ts';
import { restrictDirectory } from './secure-file.ts';
import { spawn, type ChildProcess, type SpawnOptions } from './test-process.ts';

type Launcher = (command: string, args: string[], options: SpawnOptions) => ChildProcess;

const quote = (value: string) => `'${value.replace(/'/g, `'"'"'`)}'`;

/** macOS opens a CLI's own login in Terminal (`open -a Terminal`); other systems keep their existing sign-in paths. */
export function terminalSignInAvailable(host: Host = currentHost()): boolean {
  return host.platform === 'darwin';
}

/**
 * Opens the CLI's own sign-in (`cursor-agent login`, `agy login`) in a macOS Terminal window for the default local
 * card. The CLI signs in to its own default profile exactly as when the owner types the command; PugPort passes no
 * key, never reads what the CLI saves, and only checks the card again afterwards. Resolves once Terminal has opened.
 */
export async function launchTerminalSignIn(
  target: RuntimeTarget,
  dataDir: string,
  launcher: Launcher = spawn,
  host: Host = currentHost(),
): Promise<{ opened: true }> {
  if (!terminalCliSignIn(target, terminalSignInAvailable(host))) throw new Error('这个执行器不支持在终端里登录。');
  const args = [...(providerSpec(target.provider)?.loginArgs ?? [])];
  if (!args.length) throw new Error('这个执行器不支持在终端里登录。');
  // Antigravity: exactly `agy login` from the unmodified official agy, the owner's own (its terms, see the policy file).
  if (target.provider === 'antigravity') {
    const problem = antigravityTerminalLoginProblem(target, args);
    if (problem) throw new Error(problem);
  }
  if (!isAbsolute(target.command) || /[\0\r\n]/.test(target.command) || !isDirectExecutable(target.command, host))
    throw new Error('没有找到命令行工具，请先安装，或在连接里检查它的启动路径。');
  const command = resolve(assertTestProcess(target.command, args, true));
  if (!isAbsolute(dataDir)) throw new Error('无法打开登录终端。');
  const directory = join(dataDir, 'cli-sign-in');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  await restrictDirectory(directory, {}, host);
  const file = join(directory, `${target.provider}-${randomUUID()}.command`);
  // A Finder-started app has almost nothing on PATH; the CLI still finds its own helpers (node for cursor-agent).
  const path = cliEnvironment(command, host.env, host).PATH ?? '/usr/bin:/bin:/usr/sbin:/sbin';
  await writeFile(
    file,
    [
      '#!/bin/sh',
      `rm -f -- ${quote(file)}`,
      `PATH=${quote(path)}; export PATH`,
      // The shell's own unset, not `env -u`: env would read a command path containing `=` as a variable assignment.
      'unset NODE_OPTIONS BUN_OPTIONS ELECTRON_RUN_AS_NODE',
      `exec ${[command, ...args].map(quote).join(' ')}`,
      '',
    ].join('\n'),
    { flag: 'wx', mode: 0o700 },
  );
  try {
    await new Promise<void>((resolveOpen, reject) => {
      let settled = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error);
        else resolveOpen();
      };
      const failed = () => new Error('无法打开登录终端。');
      const child = launcher('/usr/bin/open', ['-a', 'Terminal', file], {
        cwd: directory,
        shell: false,
        detached: false,
        stdio: 'ignore',
      });
      const timer = setTimeout(() => {
        child.kill();
        finish(failed());
      }, 10_000);
      child.once('error', () => finish(failed()));
      child.once('close', (code) => finish(code === 0 ? undefined : failed()));
    });
  } catch (error) {
    await rm(file, { force: true }).catch(() => undefined);
    throw error;
  }
  return { opened: true };
}
