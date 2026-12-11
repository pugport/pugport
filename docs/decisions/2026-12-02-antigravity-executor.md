# Antigravity CLI runs as a headless executor; the Gemini CLI stays blocked

Date: 2026-12-02
Issue: none; the owner asked in a working session
Owner ruling: 「现在google支持调用他们的agy了，你看看，把gemini这个mac和win都加上」
Decision: PugPort runs Google's Antigravity CLI (`agy`) as a native executor on Windows and macOS, the way Google's
[Antigravity FAQ](https://antigravity.google/docs/faq/) allows: the unmodified CLI in headless mode (`agy -p`), called
as a sub-agent that does a whole task. These limits from the FAQ are enforced in code and covered by
`tests/antigravity.test.ts`:

- PugPort never reads, copies or passes agy's OAuth tokens or credentials. The owner signs in inside agy. PugPort gives
  agy no Google key from its own environment. On macOS the sign-in button opens the owner's Terminal to run the
  unmodified `agy login` of their own local agy; that is the owner signing in inside official agy, under the same
  personal-only, no-credential-reading limits (`antigravityTerminalLoginProblem`, never a `spawnTarget` launch).
- PugPort never modifies or bypasses agy's runtime. Only the `agy` binary starts, with no saved extra arguments and only
  PugPort's print-mode flags or `--version`, `models`, `usage --json` and `update`
  (`src/server/adapters/antigravity-policy.ts`, checked by `spawnTarget` for every process).
- Remaining quota comes only from agy's own `agy usage --json`, an official metadata command that starts no model turn
  and spends no tokens; agy reads its own sign-in. The command exists since agy 1.5.22, but before 1.5.28 a bucket with
  missing data reported 0 remaining, so PugPort asks only agy 1.5.28 and later. PugPort shows the reported Gemini and
  Claude/GPT weekly and 5-hour shares and routes each model against its own group. Buckets without a numeric share are
  left out, and a report missing either group counts as no report. An older or unrecognised agy, or a failed or
  incomplete report, leaves the quota unreported, as before, and discovery still succeeds.
- agy is never a bare model behind another agent loop. Routing judges, summaries, memory distillation, Mod
  `model.run`, fact checks and image descriptions never use it (`wholeTasksOnly`).
- agy's entitlement is never shared. PugPort makes no second account for it, never offers it to another device and
  never gives it a paired device's or other people's tasks (`personalOnly`).

The Gemini CLI (`gemini`, `@google/gemini-cli`) stays blocked; its terms were not changed. agy cannot be added as an
MCP server.

Reason: Google's earlier terms treated third-party use of Antigravity sign-ins as a breach, so PugPort blocked both CLIs
on 2026-10-29. Around 2026-12-01 Google rewrote its FAQ to allow headless `agy -p` from another harness.

Scope: the Antigravity executor only. Other Google models still go through the Gemini API with an AI Studio key.

Replaces: the code-level block of `agy` in `src/server/extensions.ts` and `src/server/platform/executables.ts` from
2026-10-29, which was not recorded as a decision. The Gemini CLI part of that block stays.
