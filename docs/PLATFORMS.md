# Platform status

Current support and validation scope, updated 2026-11-21. Other platform documents link here; dated validation records retain their original scope.

| Platform | Desktop status | Validation limits |
| --- | --- | --- |
| Windows x64 | Established desktop target; a portable ZIP and a per-user installer are available. | Windows CI checks run on every pull request; packaged releases are not signed yet. |
| macOS Apple Silicon | Current priority. Source startup and a local unsigned `.app` work on an Apple Silicon (M2) Mac; from 0.1.0 the Apple Silicon release is signed with a Developer ID and notarized by Apple, and the installed app updates itself from the signed update feed. | Local desktop acceptance continues in [MAC-PORT.md](MAC-PORT.md). Release signing and notarization are described in [RELEASING-MAC.md](RELEASING-MAC.md); the signed-feed update path is the supported Apple Silicon update path. |
| macOS Intel | Native packaging code accepts x64. | No Intel Mac desktop acceptance has been performed. |
| Linux | Portable backend and platform branches exist. CI is paused until Linux desktop work starts. | Desktop packaging, login interactions and end-user acceptance remain unverified. |

Server nodes are supported on Linux x64; other server architectures have not been verified.

## Checks and releases

The [CI workflow](../.github/workflows/ci.yml) runs Windows checks after a push to `main`. Pull requests and manual runs check both Windows and macOS. Feature-branch pushes do not start a second copy of the PR checks. Both platforms must pass; Linux checks are paused. CI does not infer which operating system a contributor used.

Both `npm test` and `npm run test:ci` limit file concurrency to two, and retained renderer smoke scripts run through the default suite. Platform skips are reported as skips.

CI success is evidence for those checks, not a desktop release certification. Windows review downloads are produced only by a manually requested workflow. Local Mac packages are unsigned test builds. No workflow here publishes a Release or merges a change.

See [Mac setup](MAC-PORT.md) for local use, [Windows releases](RELEASING-WINDOWS.md) for the shipped Windows update paths, [Mac releases](RELEASING-MAC.md) for the Mac release build, and [cross-platform notes](CROSS-PLATFORM.md) for deferred work.

## Keeping platform work apart

Windows, macOS and shared work land on one `main`. A Mac feature must leave Windows behaviour unchanged, and a Windows feature must leave macOS behaviour unchanged. Platform-specific behaviour belongs in a `src/server/platform/*` helper that takes a `Host` and is tested with [fake hosts](../tests/helpers/fake-host.ts); see the [Mac port rules](MAC-PORT.md#8-rules-for-future-windows-side-work).

### Path classes

[`scripts/platform-paths.mjs`](../scripts/platform-paths.mjs) assigns each changed path to the first matching class below (case-insensitive).

| Class | Paths | Must pass |
| --- | --- | --- |
| windows | `src/server/platform/powershell.ts`, `src/electron/windows-backend-guard.ts`, `src/electron/taskbar-identity.ts`, `src/server/sandbox/mxc-*`, `launchers/*.cmd`, `launchers/*.vbs`, `Start-PugPort.cmd`, `bin/*.cmd`, `Setup-Windows.ps1`, `scripts/create-windows-launcher.*`, `tests/windows-*.test.ts`, `tests/platform-windows-*.test.ts` | Windows |
| mac | `launchers/*macos*`, `scripts/*-mac-*`, `tests/*macos*.test.ts`, `**/*.plist` | macOS |
| posix | `src/server/platform/posix-*.ts`, `src/electron/posix-backend-guard.ts`, `tests/posix-*.test.ts` | macOS and Linux |
| linux | `launchers/*linux*` (no files yet) | Linux |
| platform-core | `src/server/platform/{host,dirs,executables,trash,protected-roots,terminal-path,service}.ts`, `tests/helpers/fake-host.ts` | Windows and macOS |
| docs-only | `docs/**` and `**/*.md`, except `docs/examples/**`, `docs/*.json`, `THIRD_PARTY_NOTICES.md` and files under `assets/`, `licenses/`, `src/` or `tests/` | Formatting and link checks |
| shared | Everything else | Windows and macOS |

A change must pass the checks of every class it touches; a rename counts both names. Classes are a minimum: `mxc-*`, `taskbar-identity.ts`, `platform-windows-pins.test.ts` and `posix-task-identity.test.ts` also load or run on the other system, and pull requests still run both platforms. While Linux checks are paused, a posix change needs macOS.

```bash
git -c core.quotePath=false diff --name-status main...HEAD | node scripts/platform-paths.mjs
```

It also accepts plain paths as arguments and prints `{ "classes", "checks", "files" }` as JSON.

### Guard test

[`tests/platform-branch-guard.test.ts`](../tests/platform-branch-guard.test.ts) counts lines in `src/**/*.{ts,tsx,mts,mjs}` outside `src/server/platform/` that use `process.platform`, `os.platform()`, a quoted `'win32'`, `'darwin'` or `'linux'`, a PowerShell program name, `%VARIABLE%` syntax, `APPDATA`, `LOCALAPPDATA` or `USERPROFILE`. Because Windows variable names ignore case, `env.appdata` and `%AppData%` count too. Comments do not count; strings do. The test documents the remaining choices.

It fails when a file has more hits than [the baseline](../tests/fixtures/platform-branch-baseline.json), or a new file has any, and names the lines: move that logic into a `src/server/platform/` helper. When counts drop it passes and prints the refresh command:

```bash
node scripts/platform-baseline.mjs --write
```

`--write` refuses increases; `--write --allow-increase` is only for an owner-approved exception. `node scripts/platform-baseline.mjs --check` runs the same comparison outside the test suite. The baseline holds 298 direct platform checks in 105 files.

### Branch names

Without an issue, name the branch after its class: `win/<slug>`, `mac/<slug>` or `shared/<slug>`. With an issue, `<who>/<issue>-<slug>` from [AGENTS.md](../AGENTS.md) still applies. Keep Windows-only and Mac-only work on separate branches.

## Sandboxed verification on macOS

An approved verification command (for example `npm test`) runs on the host after a task. On Windows it still runs in PowerShell and on Linux in `/bin/sh`, unsandboxed and unchanged. On macOS it runs as `/usr/bin/sandbox-exec -p <profile> /bin/sh -c <command>` under a deny-by-default Seatbelt profile built in [`src/server/platform/verification-sandbox.ts`](../src/server/platform/verification-sandbox.ts).

The threat model is narrow: the command must not damage the user's live checkout and must not send data off the machine. Everything else is allowed only as far as ordinary test runs need it, because a sandbox that breaks `npm test` would not be used.

The check fails closed. When `sandbox-exec` is missing, the private temporary folder cannot be created, or the profile cannot start `/bin/sh`, the check is reported as failed with no exit code, the reason and the command that was not run. It is never retried without the sandbox. The receipt's scope records `sandbox: { kind: 'macos-seatbelt', network: 'loopback' | 'all', checkout: 'writable' | 'read-only' }`, which is also part of the key for reusing a passed check; a receipt without it ran unsandboxed.

What the profile allows:

| Allowance | Why |
| --- | --- |
| Start and fork processes; signals and process information only inside the sandbox | Shells, git, node and build tools start other programs. |
| Read system facts (`sysctl-read`) | Runtimes read the CPU count and OS version at startup. |
| User and group lookups (`com.apple.system.opendirectoryd.libinfo`) | git and shells resolve the current user. |
| File metadata anywhere (`file-read-metadata`), never contents or folder listings | Path resolution: `realpath`, Node module lookup and git's repository search stat parent folders. |
| Read `/bin`, `/usr` (including `/usr/local`), `/System`, `/opt/homebrew`, `/Library/Developer/CommandLineTools` and the folder `xcode-select` points to | System tools, Homebrew and the Command Line Tools behind `/usr/bin/git`. |
| Read the root folder `/` itself (not below it), `/private/etc`, `/private/var/select`, `/private/var/db/timezone` and `/dev` | Every program aborts at start-up without `/`; configuration files, the shell `/bin/sh` starts, the time zone, and devices such as `/dev/urandom`. |
| Read the working folder and the project | The code being checked. |
| Read where the project's links lead: a linked worktree's Git folder and common Git folder, a symlinked `node_modules` or `.runtime`, and the `node_modules` folders that packages in the top-level `node_modules` link to | Managed child checkouts and shared installs keep Git data and dependencies outside the checkout. |
| Read `~/.nvm`, `~/.volta`, `~/.fnm`, `~/.local/share/fnm`, `~/.asdf`, `~/.local/share/mise`, `~/.bun`, `~/.npm-global`, `~/Library/pnpm`, `~/.cargo`, `~/.rustup` and `~/.pyenv` | Version managers and global installs that put node and build tools in the home folder. |
| Read `~/.gitconfig` and `~/.config/git` | git stops with "unable to access" when an existing user setting file is unreadable. |
| Read and write one new temporary folder, set as `TMPDIR`, `TMP` and `TEMP` and removed afterwards | Scratch space for tools and test runners. |
| Tool caches and logs in that folder: `npm_config_cache`, `npm_config_logs_dir`, `XDG_CACHE_HOME`, `COREPACK_HOME`, `YARN_CACHE_FOLDER` and `PIP_CACHE_DIR` (any other spelling of these names is replaced) | npm and other tools otherwise write `~/.npm` and `~/.cache`. |
| Read and write a managed child checkout when the check runs in it, and that checkout's own Git folder (index, `HEAD`) when Git registers it under the source repository and it points back at this checkout | The child is a disposable copy, so build output, coverage, `node_modules/.cache`, `.tsbuildinfo` and Git index updates are fine there. The shared Git objects and refs, the source checkout and dependency folders linked from it stay read-only. |
| Write `/dev/null`, `/dev/zero`, `/dev/tty`, `/dev/stdout`, `/dev/stderr`, `/dev/fd/*` and `/dev/dtracehelper` | Output redirection and runtime start-up. |
| Bind, accept and connect on `localhost` at all times | Tests start local servers and call them. |
| Other network only when the task may use it (the same rule as executors: a writable, owner-visible turn), with the DNS and certificate services and `/private/var/run/resolv.conf` | Package downloads and tests that call services. |

Any other folder, including the live checkout, stays read-only. When a command fails there, PugPort looks through its output for a line with "Operation not permitted" or `EPERM` that names a path inside the checkout (quoted, as `tool: path: Operation not permitted`, or on npm's `npm error path` line). Reads there are allowed, so such an error means the sandbox refused a write. The receipt records that path as `refusedWrite`, and the check output and the task error say that the sandbox refused writing it, that this is not a test failure, and to run the task in a managed child or write to `$TMPDIR`. Seatbelt does not report denials to PugPort, so a tool that hides the path or prints another error text still reads as an ordinary failure.

Known limits:

- Apple marks `sandbox-exec` as deprecated, but it still ships with macOS. If a release removes it, verification on the Mac refuses to run until this is replaced.
- Seatbelt's `localhost` also matches this Mac's own network addresses: a check can connect to a local service on the computer's LAN address, and a test server that listens on all interfaces can be reached from other machines while the check runs. Without network access, connections to other hosts are refused. Loopback also reaches other local services, such as databases or PugPort itself.
- Nothing else in the home folder is writable, and `npx` cannot fetch a package that is not installed in the project without network access.
- Hard links are refused everywhere, and a symbolic link in a writable folder does not open anything outside the readable folders.
- Tools installed elsewhere in the home folder (for example `~/.local/bin`) cannot be read, and other folders in the home folder, such as `~/Library` and `~/.ssh`, stay unreadable. Test runners that keep browsers in `~/Library/Caches` (Playwright) or open windows (Electron) are expected to fail; this has not been tested.
- Only the top-level `node_modules` is followed; dependencies that a managed child checkout links into nested workspace packages are not readable. A snapshot-mode managed child has no dependency links at all, so `npm test` there needs its own install.
