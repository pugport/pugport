import * as childProcess from 'node:child_process';
import { promisify } from 'node:util';
import { withSpawnLock } from './spawn-lock.ts';
import { assertTestProcess, testProcessArgs, testProcessEnv, underTest, UnderTestError } from './under-test.ts';

export type * from 'node:child_process';

/**
 * Under a test runner, check and rewrite (file, args, options) the way every launch here is checked. Exported for the
 * Windows launcher thread (launcher-thread.ts), which checks on the calling thread and creates the process elsewhere.
 */
export function guardLaunchArguments(args: unknown[]): unknown[] {
  if (underTest()) {
    const settings = args.find((value) => value && typeof value === 'object' && !Array.isArray(value)) as
      childProcess.SpawnOptions | undefined;
    args[0] = assertTestProcess(args[0] as string, Array.isArray(args[1]) ? args[1] : [], false, settings?.env);
    if (Array.isArray(args[1])) args[1] = testProcessArgs(args[0] as string, args[1], settings?.env);
    let configured = false;
    for (let index = 1; index < args.length; index++) {
      const option = args[index];
      if (option && typeof option === 'object' && !Array.isArray(option)) {
        const options = option as childProcess.SpawnOptions;
        if (options.shell) throw new UnderTestError('shell command');
        args[index] = { ...options, env: testProcessEnv(args[0] as string, options.env) };
        configured = true;
      }
    }
    if (!configured) {
      const index = Array.isArray(args[1]) ? 2 : 1;
      args.splice(index, 0, { env: testProcessEnv(args[0] as string) });
    }
  }
  return args;
}

/**
 * Where asynchronous launches are created instead of the calling thread, given the checked arguments. Each returns
 * undefined for a call it cannot take, which is then made here as before. Only the Windows backend sets one
 * (launcher-thread.ts): every spawn, execFile and fork below goes through it, so no launch holds the HTTP thread.
 */
export type LaunchRouter = Record<
  'spawn' | 'execFile' | 'fork',
  (args: unknown[]) => childProcess.ChildProcess | undefined
>;
let router: LaunchRouter | undefined;
export function routeLaunches(value: LaunchRouter | undefined) {
  router = value;
}

function guarded<T extends (...args: never[]) => unknown>(
  original: T,
  current: () => T = () => original,
  route?: keyof LaunchRouter,
  check = true,
): T {
  // Fully injected VM modules contain no native ChildProcess constructor.
  if (!childProcess.ChildProcess) return original;
  const invoke = (target: T, input: unknown[]) => {
    const args = check ? guardLaunchArguments(input) : input;
    // A test double that replaced the runner gets the call, as before.
    const routed = route && router && target === original ? router[route](args) : undefined;
    // Windows, while launcher threads run: one creation at a time across threads (spawn-lock.ts).
    return routed ?? withSpawnLock(() => Reflect.apply(target, childProcess, args));
  };
  // Look up runners when called so existing injected test doubles remain visible.
  const wrapper = ((...args: unknown[]) => {
    const runner = current();
    return invoke(runner, args);
  }) as unknown as T;
  const custom = Reflect.get(original, promisify.custom);
  if (typeof custom === 'function')
    Object.defineProperty(wrapper, promisify.custom, {
      value: (...args: unknown[]) => {
        const runner = current();
        if (runner !== original)
          return new Promise((resolve, reject) => {
            invoke(runner, [
              ...args,
              (error: unknown, stdout: string, stderr: string) => (error ? reject(error) : resolve({ stdout, stderr })),
            ]);
          });
        if (route && router) {
          // As util.promisify(execFile) does, with the launch routed like a callback call.
          let child: unknown;
          const promise = new Promise((resolve, reject) => {
            child = invoke(runner, [
              ...args,
              (error: Error | null, stdout: unknown, stderr: unknown) =>
                error ? reject(Object.assign(error, { stdout, stderr })) : resolve({ stdout, stderr }),
            ]);
          });
          return Object.assign(promise, { child });
        }
        return invoke(custom as T, args);
      },
    });
  return wrapper;
}

export const spawn = guarded(childProcess.spawn, () => childProcess.spawn, 'spawn');
export const spawnSync = guarded(childProcess.spawnSync, () => childProcess.spawnSync);
export const execFile = guarded(childProcess.execFile, () => childProcess.execFile, 'execFile');
export const execFileSync = guarded(childProcess.execFileSync, () => childProcess.execFileSync);
/**
 * The same launches without the test-runner check, for the modules that have never had it (caller identity's system
 * tools, hardware probes, PDF text, Laya's Python worker, ssh). They are routed like the rest; whether a test may run
 * their programs is unchanged.
 */
export const uncheckedSpawn = guarded(childProcess.spawn, () => childProcess.spawn, 'spawn', false);
export const uncheckedExecFile = guarded(childProcess.execFile, () => childProcess.execFile, 'execFile', false);
export const fork = childProcess.ChildProcess
  ? new Proxy(childProcess.fork, {
      apply: (target, _this, args: unknown[]) => {
        if (underTest()) {
          const index = Array.isArray(args[1]) ? 2 : 1;
          const settings = (args[index] ?? {}) as childProcess.ForkOptions;
          const execPath = assertTestProcess(settings.execPath ?? process.execPath, [], false, settings.env);
          args[index] = { ...settings, execPath, env: testProcessEnv(execPath, settings.env) };
        }
        return router?.fork(args) ?? withSpawnLock(() => Reflect.apply(target, childProcess, args));
      },
    })
  : childProcess.fork;
