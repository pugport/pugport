# Trusted local projects share full-access parity across executors

Date: 2026-12-09
Owner ruling: cleared under the v0.2.0 frictionless-permissions track (autonomous architecture council with Claude Fable 5.2).

Decision: in a trusted local project during a writable automatic turn (`trustedCommandTurn(input, trustedProject)` with `toolApprovalMode: 'auto'`), Claude and Grok also run with `bypassPermissions` (and Grok ACP `yoloMode: true`), matching Codex's `danger-full-access` and Pi's trusted command execution.

Reason: Codex, Pi, and Cursor already ran unnarrowed on trusted writable automatic turns, while Claude and Grok stayed on their native `auto` classifiers and repeatedly refused ordinary file and command operations or stopped on accounts/models without `auto` classifier support. Aligning all four executors removes the inconsistency without adding a separate permission tier.

Security hardening kept in force:

- Claude always passes explicit `permissions.deny` rules via `--settings` for both `Edit(...)` and `Read(...)` on credential and secret directories (`~/.ssh/**`, `~/.gnupg/**`, `~/.aws/**`, `~/.azure/**`, `~/.kube/**`, `~/.codex/auth.json`, `~/.claude/.credentials.json`, `~/.config/gh/**`, `~/.config/gcloud/**`, `~/.docker/config.json`, `~/.netrc`, `~/.npmrc`, `~/.git-credentials`, `~/.grok/**`, `~/.cursor/**`, `~/.pugport/**`, host + managed-account `CLAUDE_CONFIG_DIR/.credentials.json`, `CODEX_HOME/auth.json`, Windows `%APPDATA%\GitHub CLI`, `<dataDir>/accounts`, and `secretsDirectory()`), empirically verified to stay enforced for built-in file tools under `bypassPermissions`. As with Codex and Pi in trusted projects, shell commands — as well as Grok's native CLI file tools — run without an OS filesystem sandbox in trusted local projects; the trust confirmation copy states this boundary explicitly.
- If the host's secrets path contains glob characters that prevent encoding its deny rule, or if a host policy / root environment disables `bypassPermissions` on a local trusted project, Claude falls back cleanly to `auto` with a visible status notice instead of failing the run; paired-device writes retain their strict check.
- Read-only automatic Claude turns use deterministic `--permission-mode dontAsk` with `--tools Read,Glob,Grep --allowedTools Read,Glob,Grep --strict-mcp-config`, removing classifier dependency and false failures.
- Everyday chats (`scope: 'chat'`), untrusted projects, read-only turns, `prohibitCommands`, `textOnly`, `untrustedContent`, Hybrid turns, and `webDriven` turns (whenever web search results remain in conversation context) never receive `bypassPermissions`.
- Trusting a project continues to require owned-main-frame desktop IPC confirmation, and the confirmation copy explicitly states that writable automatic turns may run commands and edit files without prompting.

Supersedes: the "Local tasks keep their usual modes" sentence in the 2026-10-21 amendment of [2026-10-20-device-node-trust.md](2026-10-20-device-node-trust.md).
