# PugPort documentation

Find setup instructions, development guides and release records here. Start with the [overview](../README.md).

## Usage

- [Platform status](PLATFORMS.md) — current support, CI requirements and unverified areas.

- [Getting started](GETTING-STARTED.md) — launch the app, connect executors and find local data.
- [User guides](guides/README.md) — chat, routing, the terminal, remote servers, notices, the desktop and safety.
- [Features](FEATURES.md) — everything PugPort does, in detail.
- [Work modes](WORK-MODES.md) — Mods author, Navigator and Group chat: building Mods in a chat, a lead that plans and delegates, and members that answer together.
- [Local redaction](HYBRID.md) — macOS only: a cloud model that thinks, a local model that touches files, and the privacy gate between them.
- [Local web search](LOCAL-WEB-SEARCH.md) — macOS, off by default: a local model's turn searches with only a short query it writes sent to your SearXNG or Wikipedia, and pages read on this computer.
- [Mac desktop setup and acceptance](MAC-PORT.md) — current desktop priority, local builds, verification limits and deferred device-node plan.
- [Launchers and platform support](../launchers/README.md) — desktop, web and experimental macOS entry points.
- [Hindsight memory pilot](HINDSIGHT.md) — optional local service setup, API budgets, source checks and forgetting copies.

## Development

- [Architecture](ARCHITECTURE.md) — the codebase grouped by responsibility: routing, permissions, tools, executors, delegation limits, review, handoff, ledger, platform layer, releases, and CI versus release builds.
- [Agent workflow](AGENT-WORKFLOW.md) covers the maintainer's own agent workflow (optional for contributors), Codex compatibility, and pinned sources.
- [English UI glossary](ui-glossary.md) — terminology, voice rules and navigation-label dependencies.
- [Contributing](../.github/CONTRIBUTING.md) — environment setup, workflow and required checks.
- [Scripts](../scripts/README.md) — build, packaging, license checks, fixture tests and live checks.
- [Backend performance](PERFORMANCE.md) — the backend load benchmark, how to run it and recorded results.
- [Grok Build 2.x](GROK-BUILD-2.md) — what the unified Grok and Cursor CLI 2.0.15 answered, and how PugPort runs it apart from 1.x.
- [Security policy](../.github/SECURITY.md) · [Contributor license agreement](CLA.md) · [Code of conduct](../.github/CODE_OF_CONDUCT.md).

## Releases

- [Dev log](https://pugport.com/log/) — release notes and build notes.
- [Course](https://pugport.dev) — how to build an agent, from the loop to training the router.
- [Windows releases](RELEASING-WINDOWS.md) — the shipped Windows per-user installer and portable review builds.
- [Mac releases](RELEASING-MAC.md) — the Apple Silicon release build and signed update feed.
- [Optional runtimes](OPTIONAL-RUNTIMES.md) — ONNX Runtime, sherpa-onnx and OpenCV: left out of release packages, downloaded on first use from PugPort's own host and checked against pins the app ships.
- [Acknowledgements](ACKNOWLEDGEMENTS.md).
- [Third party notices](../THIRD_PARTY_NOTICES.md) — attribution and distribution requirements.
- [npm license materials](../licenses/npm/README.md). Earlier release records keep their original bundled-component scope; the current app no longer bundles the Magpie gateway.

## Decisions

- [Decision records](decisions/README.md) — owner rulings and the scope each one covers.
- [Portable feature trim](decisions/2026-10-14-portable-feature-trim.md) covers legacy runtime cleanup, optional components and compatibility.
