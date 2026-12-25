<h1 align="center">PugPort: One for all agents</h1>

<p align="center">
  Your AI subscriptions and accounts in one chat. PugPort sends each task to an account with usage to spare, picks the model for the job, and hands the work off when an account hits its usage limit.
</p>

<p align="center">
  <a href="https://pugport.com">Website</a> ·
  <a href="https://pugport.dev">Course: build an agent</a> ·
  <a href="https://pugport.com/log/">Dev log</a> ·
  <a href="docs/GETTING-STARTED.md">Getting started</a> ·
  <a href="docs/guides/README.md">User guides</a> ·
  <a href="docs/README.md">Docs</a>
</p>

<p align="center">
  <a href="https://github.com/pugport/pugport/actions/workflows/ci.yml"><img src="https://github.com/pugport/pugport/actions/workflows/ci.yml/badge.svg?branch=main&event=push" alt="Checks"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-Apache--2.0-blue" alt="Apache-2.0 license"></a>
</p>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/home-0.3-dark.webp">
    <img src="docs/images/home-0.3-light.webp" width="860" alt="The PugPort 0.3 home screen: one pixel pug per AI account with what is left of its usage limit, above the message box">
  </picture>
</p>

<p align="center"><sub>One pug per account, with what is left of its limit. The accounts and numbers are sample data.</sub></p>

## What it does

If you pay for more than one AI subscription, you end up as the scheduler: checking which account still has usage left, waiting for a limit window to reset, copying context from one tool to another. PugPort does that bookkeeping for you.

1. **Ask.** Describe what you need in one chat. Attach a folder only when the task needs your files.
2. **Route.** PugPort picks the account, model and reasoning effort from the task, how much usage each account has left and which limit windows reset soonest.
3. **Hand off.** If an account hits its usage limit mid-task, the work moves to one with usage left, along with a checked handoff note. An account you pick yourself is a preference: PugPort moves the task only if that account fails, for example at a usage limit. Routes you approve with “Confirm before running” stay put.

PugPort starts the official command-line tools you've already installed and signed in to; it never proxies or imitates them. It never asks for or stores your passwords: CLIs keep their own sign-ins, and API keys you add stay on this computer. Chats, history and usage records stay in a local database on your computer; your tasks still go to the AI services you choose.

## Highlights

- **Real usage, never guessed.** Usage limit readings come from each service, with their source and time. Unknown stays unknown.
- **Smart routing you can override.** A small language model that ships with the app judges on your computer how strong a model each message needs; then PugPort picks the account, model and effort, and says why under the answer. Move the next message up or down with a key, have an answer redone by a stronger model, or pick for yourself. New chats are shared out automatically, in turns, or one account at a time. For close calls you can have [Task Router](https://github.com/Waytrine/task-router) asked, a 322M classifier fine-tuned for PugPort ([weights on Hugging Face](https://huggingface.co/Waytrine/task-router)).
- **Steer while it works.** Send a follow-up into a running task when the executor supports it, or edit, reorder and cancel queued messages.
- **A queue that survives restarts.** Deadlines and priorities persist. Separate chats run side by side; messages in one chat stay in order.
- **Agents ask each other.** Write “ask Codex to review it” and the running agent hands the subtask to that account, read-only by default, and gets the answer back.
- **Mention participants in chat.** Use `@` for roles and executors, `@@` for your other devices, and `@@@` for remote servers connected over SSH.
- **Pug Pack.** Switch it on under the message box and a lead plans first, then hands the work to members you chose. You approve the plan, and one timeline shows who did what. Make your own packs in Settings.
- **Mods that people and AI share.** A Mod is a small tool inside PugPort. You use its interface, and once you allow it, any executor can call the tools it declares. See [Mods](docs/MODS.md).
- **Local redaction (macOS).** A local model reads your files and replaces the private details it finds before Claude sees the text. It can miss things, and every answer lists what was hidden. See [work modes](docs/WORK-MODES.md).
- **A trace for every chat.** What you asked, who took it and why, each step, and what failed. Output, tool calls, approvals and token use for every run, stored on your computer. Resume an interrupted task on the same executor, model and session.

Also included: the `pugport` terminal CLI, side chats, incognito chats, skills, MCP tools and local history search. Voice input and image search are optional components you install only if you want them. See the [user guides](docs/guides/README.md) and [all features](docs/FEATURES.md).

**Planned:** a Linux desktop app.

## Supported executors

An executor is the CLI or API runtime that does the work.

| Executor | How PugPort runs it | Where usage comes from |
| --- | --- | --- |
| Claude Code | `stream-json` | Native usage and subscription profile, including model-specific windows |
| Codex CLI | App Server protocol | `account/rateLimits/read` |
| Grok CLI | ACP sessions with native steering | ACP `_x.ai/billing` |
| Cursor CLI | Native ACP with your Cursor sign-in | Model pools, credits and billing for verified accounts; manual fallback |
| Antigravity CLI (`agy`) | Headless `agy -p` with `stream-json`, whole tasks only, on your own agy sign-in | `agy usage --json`, read from agy 1.5.28 on (earlier versions misreport missing data): weekly and 5-hour limits for Gemini and for Claude/GPT models; a usage-limit error hands the task off |
| API models via [Pi](https://github.com/earendil-works/pi) | RPC tool loop with isolated API keys | Usage ledger; balance where the provider reports it |

API models cover OpenAI, Anthropic, Google Gemini, DeepSeek, xAI, Kimi, GLM, Qwen, MiniMax, Mistral and OpenRouter, local Ollama and LM Studio, free tiers and custom endpoints, including Azure Responses. Add as many accounts of each executor as you have (CLI sign-ins or API keys); PugPort reads each account's usage separately.

## Architecture and key code map

Policy decides, a model advises, a ledger records. Each row is a guarantee enforced in code, and where to read it. The full map, with limits and known gaps, is in [ARCHITECTURE.md](docs/ARCHITECTURE.md).

| Area | Start here | What the code enforces |
| --- | --- | --- |
| Routing and policy | [`routing.ts`](src/server/routing.ts) `route()` → `routeOnce()`, [`routing-rules.ts`](src/server/routing-rules.ts) | User pin, then strict rules, then advice, then quota-aware choice; hard filters (sign-in, quota, CLI/API only) on every candidate |
| Difficulty | [`difficulty.ts`](src/server/difficulty.ts) `judgeDifficulty()`, [`tier-choice.ts`](src/server/tier-choice.ts) `chooseTier()` | Judged on this computer, nothing sent; what you ask for comes first, and a failed try never leads to a weaker model |
| Task Router advice | [`laya-runtime.ts`](src/server/laya-runtime.ts), [`laya-policy.ts`](src/server/laya-policy.ts) `layaPolicy()` | Off by default, and then only for close calls; deadline, then the built-in judgment; advice never widens a permission or overrides a pin or rule |
| Permissions and approvals | [`workspace.ts`](src/server/workspace.ts) `prepareDelegation()`, [`controller.ts`](src/server/controller.ts) `approve()`, [`permission-change.ts`](src/server/permission-change.ts) | A child writes only if its parent may; only the desktop can allow, HTTP can only deny or narrow |
| Tools | [`agent-bridge.ts`](src/server/agent-bridge.ts) `tools/call`, [`bridge-catalog.ts`](src/shared/bridge-catalog.ts), [`pugport-mcp.ts`](src/mcp/pugport-mcp.ts) | One dispatch point: caller check, permission gates, time budget, redacted audit event per call |
| Executors | [`src/server/adapters/`](src/server/adapters/) | One adapter per CLI or API runtime; one process launcher with permission audit |
| Delegation and swarm limits | [`swarm.ts`](src/shared/swarm.ts) `swarmLimits`, `workspace.ts` `assertSwarmDelegation()` | Navigator swarm: 60 members per task family over its life, 4 levels deep, 16 running at once, the rest wait in the queue; ordinary collaboration: 12 members, 3 at once |
| Parallel writers | [`scope.ts`](src/shared/scope.ts) `sideBySide()`, [`managed-worktrees.ts`](src/server/managed-worktrees.ts) | One write lease per project; siblings need non-overlapping scopes; in git projects each writer gets its own checkout |
| Review and verification | [`run-evidence.ts`](src/shared/run-evidence.ts), [`judge-config.ts`](src/server/judge-config.ts) `parseVerdict()`, [`verification-receipts.ts`](src/server/verification-receipts.ts) | "Done" is recorded apart from "verified"; a dependent task waits for a host verification receipt |
| Handoff at a usage limit | [`handoff-note.ts`](src/server/handoff-note.ts) `buildHandoffNote()` | Note assembled by code from tool results and git state; self-reported lines are labelled |
| Run ledger | `controller.ts` `recordRunEvent()`, [`usage.ts`](src/server/usage.ts), [`spend-ledger.ts`](src/server/spend-ledger.ts) | Output, tool calls, approvals and tokens recorded per run |
| Platform layer | [`src/server/platform/`](src/server/platform/), [`platform-branch-guard.test.ts`](tests/platform-branch-guard.test.ts) | OS-specific code behind one `Host`; a test stops new platform checks elsewhere |
| Updates and releases | [`mac-update.ts`](src/server/platform/mac-update.ts), [`app-updater.ts`](src/electron/app-updater.ts), [`release-mac.mjs`](scripts/release-mac.mjs) | Mac updates need an Ed25519-signed manifest, matching SHA-256 and a valid code signature |

Open pull requests that close gaps in this map: [#103](https://github.com/pugport/pugport/pull/103) checks tool arguments against their schema, [#101](https://github.com/pugport/pugport/pull/101) refuses overlapping parallel writers at delegation time, and [#102](https://github.com/pugport/pugport/pull/102) flags deliveries that weaken tests.

**CI matrix vs release builds.** CI ([`ci.yml`](.github/workflows/ci.yml)) runs the full test suite on Windows for every pull request and push to `main`, and on macOS for every pull request; Linux CI is paused. CI never publishes a release. Release builds are made by `npm run release:win` (Windows x64 installer) and `npm run release:mac` (Apple silicon app with a signed update feed). Details: [CI matrix vs release builds](docs/ARCHITECTURE.md#ci-matrix-vs-release-builds).

## Quick start

**Download:** the [Mac app and Windows installer](https://pugport.com/#download) (with in-app updates), or build from source below.

**First launch.**

- **Mac:** unzip the download, move PugPort to Applications and open it. From 0.1.0 the app is signed with a Developer ID and notarized by Apple, so macOS only asks once to confirm that you want to open an app downloaded from the internet.
- **Windows:** the installer is not signed by a recognised publisher yet. If SmartScreen says it is from an unknown publisher, choose **More info**, then **Run anyway**. Updates installed from inside PugPort do not need this again.

You need at least one executor: Claude Code, Codex CLI, Grok CLI, Cursor CLI or Antigravity CLI signed in, or an API key. Claude Code on Windows also needs Git for Windows.

**Windows** (Node.js 24.21+ and npm)

```powershell
git clone https://github.com/pugport/pugport.git
cd pugport
.\Setup-Windows.ps1    # local Node runtime, dependencies, tests and build
.\Start-PugPort.cmd    # open the desktop app
```

If PowerShell blocks the script, read it first, then run `powershell -ExecutionPolicy Bypass -File .\Setup-Windows.ps1`; this applies to that one run only.

**macOS** (native Node.js 24+ and Git; local validation, see [Mac status](docs/MAC-PORT.md))

```sh
git clone https://github.com/pugport/pugport.git
cd pugport
bash launchers/setup-macos.sh
bash launchers/start-macos.command
```

Closing the window keeps PugPort in the tray so queued work keeps running; choose **Quit PugPort** from the tray to exit. [Getting started](docs/GETTING-STARTED.md) covers optional components, where your data lives and review builds.

## Status

Early development. PugPort 0.3.0 runs on Apple silicon Macs and Windows x64, with in-app updates; download it from [pugport.com](https://pugport.com/#download). The Mac release is an Apple silicon (arm64) build, signed with a Developer ID, notarized by Apple, and updated from the signed feed; Intel Mac acceptance has not been performed. The Windows installer is not code-signed yet, so its first launch needs one extra step ([first launch](#quick-start)); Windows also builds a portable ZIP for review builds. Release instructions are in [Windows releases](docs/RELEASING-WINDOWS.md) and [Mac releases](docs/RELEASING-MAC.md); release notes are on the [dev log](https://pugport.com/log/); see also [platform support](docs/PLATFORMS.md). PugPort was called ComboRunner until October 2026; existing data, settings and chats carry over.

## Websites

| Site | What it's for |
| --- | --- |
| [pugport.com](https://pugport.com) | The product site: what PugPort does, the live routing demo, and downloads for Windows and Mac. |
| [pugport.dev](https://pugport.dev) | A free course, “Build an agent, from zero”, in English and Chinese, with real requests and code from PugPort. |
| [pugport.com/log](https://pugport.com/log/) | The dev log: build notes, release write-ups and the reasons behind design decisions. |
| [pugport.org](https://pugport.org) | Community and learning: step-by-step explainers of how agents and PugPort work, how to contribute, and a map of everyone who has helped. |

## Documentation

- [User guides](docs/guides/README.md): [getting started](docs/guides/getting-started.md), [chat and mentions](docs/guides/chat-and-mentions.md), [routing](docs/guides/routing.md), [terminal (`pugport`)](docs/guides/terminal.md), [remote servers and devices](docs/guides/remote-servers-and-devices.md), [inbox and notices](docs/guides/inbox-and-notices.md), [desktop and tray](docs/guides/desktop-and-tray.md), [permissions and safety](docs/guides/permissions-and-safety.md)
- [Getting started](docs/GETTING-STARTED.md): setup, optional components, where data lives, review builds
- [Mods author guide](docs/MODS.md): package format, API, v1 compatibility and a working v2 web example
- [All features](docs/FEATURES.md)
- [Hindsight memory pilot](docs/HINDSIGHT.md): optional setup and limits
- [Contributing](.github/CONTRIBUTING.md)
- [Dev log](https://pugport.com/log/): release notes and build notes
- [Course](https://pugport.dev): how to build an agent, from the loop to training the router
- [All documents](docs/README.md)

## Development

TypeScript, React, Electron, Express and SQLite. Tests use mocked protocols only and never send real model requests.

```powershell
$env:PATH = (Join-Path (Get-Location) '.runtime') + ';' + $env:PATH   # this checkout's private Node 24
npm.cmd run typecheck
npm.cmd test              # or npm.cmd run test:ci for at most two test files at a time
npm.cmd run format:check
npm.cmd run i18n:check
npm.cmd run build
npm.cmd run desktop
```

On macOS, skip the `PATH` line and use `npm` with native Node 24. Read [AGENTS.md](AGENTS.md) and [contributing](.github/CONTRIBUTING.md) before your first pull request. By opening a pull request you agree to the [Contributor License Agreement](docs/CLA.md); the PR template has a checkbox for it. Issues labeled `good first issue` are a good place to start.

Ideas and bug reports are welcome in English or Chinese: [open an issue](https://github.com/pugport/pugport/issues/new/choose); no development setup needed. Contributors can use their own tools. Larger PRs get a review-size reminder, not a hard line limit.

## Acknowledgements

PugPort builds on [Pi](https://github.com/earendil-works/pi), the agent runtime behind API models, and on [MarkItDown](https://github.com/microsoft/markitdown), [ripgrep](https://github.com/BurntSushi/ripgrep), [sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx), [ONNX Runtime](https://github.com/microsoft/onnxruntime), [sharp](https://github.com/lovell/sharp), [OpenCV](https://opencv.org) and more. Its account-health and routing design took ideas from [Magpie](https://github.com/yetone/magpie). [Acknowledgements](docs/ACKNOWLEDGEMENTS.md) lists the main projects, models and fonts with their licenses; [third-party notices](THIRD_PARTY_NOTICES.md) has the full attribution.

Built by [Yutong Wang](https://yutong.wiki).

## License

Apache-2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE). Third-party components keep their own licenses.

PugPort is an independent project and isn't affiliated with Anthropic, OpenAI, xAI, Google, Meta or Anysphere. You're responsible for using each service within its terms.
