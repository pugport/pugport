# Architecture

How PugPort is put together, grouped by responsibility. Each section names the files that own the behaviour, the function to start reading from, and what the code itself enforces. Function names are searchable; line numbers are left out because they move.

PugPort's rule of thumb: **policy decides, a model advises, a ledger records.** Limits, permissions and approvals are checked in code at a boundary. Prompts describe a role; they are not the guarantee.

**Contents:** [Request path](#request-path) · [Routing and policy](#1-routing-and-policy) · [Difficulty and Task Router advice](#2-difficulty-and-task-router-advice) · [Permissions and approvals](#3-permissions-approvals-and-the-delegation-ceiling) · [Tools](#4-tools) · [Executors](#5-executors) · [Delegation and swarm limits](#6-delegation-swarm-and-navigator) · [Parallel writers](#7-parallel-writers-and-overlap) · [Review and verification](#8-review-and-verification) · [Handoff](#9-handoff-at-a-usage-limit) · [Run ledger](#10-run-ledger) · [Platform layer](#11-platform-layer) · [Updates and releases](#12-updates-and-releases) · [CI matrix vs release builds](#ci-matrix-vs-release-builds) · [Tests](#tests)

## Request path

```mermaid
flowchart LR
  M[Message] --> R[Router: routing.ts]
  P[Policy: pins, rules, quotas, permission ceiling] -->|filters every candidate| R
  J[Built-in judgment: difficulty.ts] -->|how hard| R
  T[Task Router advice: laya-runtime.ts] -.->|close calls, if you choose it| J
  R --> E[Executor adapters: adapters/]
  E <--> B[Tool bridge: agent-bridge.ts]
  E --> D[Run ledger: run_audit_events]
  E -->|usage limit| H[Handoff note: handoff-note.ts]
  H --> R
```

| Folder | What lives there |
| --- | --- |
| [`src/server/`](../src/server/) | The local backend: routing, workspace and task queue, tool bridge, approvals, ledgers |
| [`src/server/adapters/`](../src/server/adapters/) | One adapter per executor: protocol, sessions, streaming |
| [`src/server/platform/`](../src/server/platform/) | Operating-system specific code behind one `Host` interface |
| [`src/shared/`](../src/shared/) | Types and pure rules shared by the backend and the UI (limits, scopes, evidence) |
| [`src/mcp/`](../src/mcp/) | PugPort as an MCP server that other agents can call |
| [`src/electron/`](../src/electron/) | Desktop shell, tray, updaters |
| [`src/ui/`](../src/ui/) | React interface |
| [`src/cli/`](../src/cli/) | The `pugport` terminal client |
| [`tests/`](../tests/) | Behaviour tests with mocked CLI protocols and synthetic data |

## 1. Routing and policy

| What | Where | Start at |
| --- | --- | --- |
| Route one task | [`src/server/routing.ts`](../src/server/routing.ts) | `route()` → `routeWithinPolicy()` → `routeOnce()` |
| Hard filters on every candidate: retired providers, the automatic-executor list, CLI-only or API-only, expired sign-in, quota windows and reserve, models that need approval when approval is automatic | `routing.ts` | `routeOnce()` |
| Routing rules; strict rules fire only when the category is known with high confidence, or is adult content | [`src/server/routing-rules.ts`](../src/server/routing-rules.ts) | `matchRule()`, `effectiveRules()` |
| Saved rule profiles and their schema | [`src/server/routing-profiles.ts`](../src/server/routing-profiles.ts), [`src/shared/routing-schema.ts`](../src/shared/routing-schema.ts) | `RoutingProfiles` |
| Model and effort after filtering | [`src/server/model-selection.ts`](../src/server/model-selection.ts) | `selectAutomaticModel()` |
| A chat with a warm prompt cache keeps its account, and a big one its model, except on Cursor cards; the reason goes out as data in `RouteDecision.why` | `routing.ts` | `cacheTtlMs()`, `holds()`, `keepable` in `routeOnce()` |
| Whether a message can go on in the native session a run left; one test for routing the message and for starting it | [`src/server/controller.ts`](../src/server/controller.ts) | `resumable()` |
| Rest after technical failures, longer each time, then one trial run until it answers | [`src/server/executor-cooldown.ts`](../src/server/executor-cooldown.ts) | `ExecutorCooldownStore.apply()` |
| Whose fault a failed run was; only bad work makes an executor count as struggling | [`src/server/run-fault.ts`](../src/server/run-fault.ts) | `runFault()` |
| Child tasks routed under the conversation's rules | [`src/server/conversation-routing.ts`](../src/server/conversation-routing.ts) | `routedDelegation()` |

Precedence: **user pin → strict rule → the tier the user asked for, one tier up after a failed try, or the built-in judgment (a model the user chose is asked only when that one is close) → quota-aware automatic choice, shared out by the account strategy → technical fallback.** The filters in `routeOnce()` apply on every path. User-facing guide: [routing](guides/routing.md); rule design: [ROUTING-RULES-DESIGN.md](ROUTING-RULES-DESIGN.md).

## 2. Difficulty and Task Router advice

[`src/server/difficulty.ts`](../src/server/difficulty.ts) judges every message on this computer: `judgeDifficulty()` returns a tier, the chances behind it, what spoke for it and whether it was `close`. [`src/server/tier-choice.ts`](../src/server/tier-choice.ts) turns that into the tier for this turn: `chooseTier()` puts the user's own choice first, moves up when a message goes on with, repeats or complains about a run that failed at the work, moves up after a complaint when the last model was probably too weak or it is the second in a row, and never moves to a weaker model for "go on" or "still wrong". Only when a model is chosen for close calls does `judgeLaya()` in [`src/server/workspace.ts`](../src/server/workspace.ts) (`judgeTask()` for Jev) ask it, and without an answer the built-in judgment stands.

| What | Where | Start at |
| --- | --- | --- |
| Signs read from the text: files named, steps, words such as "root cause", greetings settled at once | [`src/server/task-rules.ts`](../src/server/task-rules.ts) | `facts()`, `signs`, `quickRequest()` |
| The language model that ships with the app, its weights and what they mean | [`src/server/difficulty-model.ts`](../src/server/difficulty-model.ts), `difficulty-model.bin` | `readMessage()` |
| Runs it without a library: matrix products in WebAssembly SIMD, the rest in plain JavaScript | [`src/server/small-transformer.ts`](../src/server/small-transformer.ts), [`src/server/sentence-pieces.ts`](../src/server/sentence-pieces.ts) | `SmallTransformer.run()`, `splitPieces()` |
| The tier while the user types, and the sentence that explains it | `workspace.ts`, [`src/shared/route-why.ts`](../src/shared/route-why.ts) | `tierPreview()`, `whyLines()` |

How often it is right, and what it learned from: [Task Router routing](LAYA-ROUTING.md#how-often-it-is-right).

[Task Router](https://github.com/Waytrine/task-router) is a 322M classifier that answers ten core routing questions (plus two optional advisory v6 heads: `orchestration` and `schedule_intent`, which never auto-enable Pug Pack or create schedules) in one pass. In code it is called Laya. Local inference supports manifest-verified ONNX Runtime bundles (`scripts/laya-worker.py`, `CPUExecutionProvider` default on macOS with `CoreML` opt-in, `DirectML`/`CUDA`/`CPU` on Windows) and PyTorch GPU fallback (`cuda` / Apple Silicon `mps` FP32).

| What | Where | Start at |
| --- | --- | --- |
| Call the classifier with a deadline; pins `pugport-laya-v4` / `pugport-laya-v6` digests; any failure (busy, cooldown, timeout, invalid output) returns a fallback, and the built-in judgment stands | [`src/server/laya-runtime.ts`](../src/server/laya-runtime.ts) | `LayaRuntime.predict()`, `fallback()`, `PREDICT_MS`, `COOLDOWN_MS` |
| Turn answers into advice (including advisory `suggestedOrchestration` / `suggestedScheduleIntent`); only explicit message text can narrow to read-only; contradictions become recorded conflicts | [`src/server/laya-policy.ts`](../src/server/laya-policy.ts) | `layaPolicy()` |
| Apply the judged tier to the model and effort that the user or a rule left open; never to a confirmed route or a coordinator | [`src/server/laya-workflow.ts`](../src/server/laya-workflow.ts) | `applyLayaRunHints()` |
| Reply-or-task decision; the caller reapplies permission and scope | [`src/shared/laya-route-decision.ts`](../src/shared/laya-route-decision.ts) | `layaRouteDecision()` |
| Optional read-only assessment for long input or a brief that can't be read, only when a model is chosen for close calls; 30 s cap, schema-checked output | [`src/server/laya-route-assessment.ts`](../src/server/laya-route-assessment.ts) | `assessLayaRoute()` |

Without Task Router, the default, routing works on the built-in judgment and quotas. Choosing it adds a second opinion on close calls. Details: [LAYA-ROUTING.md](LAYA-ROUTING.md).

## 3. Permissions, approvals and the delegation ceiling

| What | Where | Start at |
| --- | --- | --- |
| A child may write only if its parent may write; a child's file scope cannot widen the parent's | [`src/server/workspace.ts`](../src/server/workspace.ts) | `prepareDelegation()`, `delegate()` |
| The parent's grant is checked again when the child starts and when its work is delivered | `workspace.ts` | `prepareExecutionWorkspace()`, `deliverWorkspaceOnce()` |
| Approvals wait for the user or a remembered rule; in automatic mode an unexpected permission prompt is denied; every request and decision is a run event | [`src/server/controller.ts`](../src/server/controller.ts) | `approve()` |
| Only the desktop process can allow; over HTTP an approval can only be denied and settings only narrowed | [`src/server/permission-change.ts`](../src/server/permission-change.ts), [`src/server/permission-guards.ts`](../src/server/permission-guards.ts), `POST /api/approvals/:id` in [`src/server/main.ts`](../src/server/main.ts) | `desktopPermissionChange()`, `assertSettingsNarrowing()` |
| External callers (Claude Code, Codex over MCP): an unknown or unverified caller, or a path outside its roots, is read-only | [`src/server/caller-ceiling.ts`](../src/server/caller-ceiling.ts) | `inheritedCeiling()`, `narrowCeiling()` |
| Remembered approval rules are normalized and never include sandbox bypass | [`src/server/approval-rules.ts`](../src/server/approval-rules.ts) | `approvalKey()` |

User guide: [permissions and safety](guides/permissions-and-safety.md).

## 4. Tools

Every tool an executor calls through PugPort goes through one dispatch point: `case 'tools/call'` in [`src/server/agent-bridge.ts`](../src/server/agent-bridge.ts) (`AgentBridge.handle()`). In order, it:

1. identifies the caller from its bearer token;
2. classifies the handler (catalog, GitHub, connector, built-in, extension);
3. records a `pugportToolCall` run event with redacted arguments;
4. refuses command tools when commands are prohibited, and tools hidden from a Navigator lead;
5. allows proxy calls only to read-only tools unless the caller may write;
6. for GitHub writes: scans outbound text, checks gates, asks the user, then reads the result back;
7. runs the handler inside a wait budget (`bridgeTiming` in [`src/shared/provider-registry.ts`](../src/shared/provider-registry.ts), 240 s by default);
8. records the result or the failure.

| What | Where | Start at |
| --- | --- | --- |
| Tool catalog; discovering a tool grants no permission | [`src/shared/bridge-catalog.ts`](../src/shared/bridge-catalog.ts) | `deferredBridgeTools` |
| Connector calls, validated with zod | [`src/server/connectors.ts`](../src/server/connectors.ts) | `validateCall()` |
| Installed MCP servers, re-checked before and during a call | [`src/server/extensions.ts`](../src/server/extensions.ts), [`src/server/mcp-client.ts`](../src/server/mcp-client.ts) | `ExtensionHub.call()`, `McpConnection.request()` |
| Local read tools (ripgrep, MarkItDown) | [`src/server/local-tools.ts`](../src/server/local-tools.ts) | `findFiles()`, `searchText()`, `readDocument()` |
| PugPort as an MCP server for other agents | [`src/mcp/pugport-mcp.ts`](../src/mcp/pugport-mcp.ts), [`src/server/external-tasks.ts`](../src/server/external-tasks.ts) | `dispatch_task`, `dispatchSchema` |

Tools defined in the bridge include `delegate`, `delegate_many`, `get_result`, `message_agent`, `set_plan`, `report_outcome`, `run_judge`, `judge_result`, `git` (read-only), `find_files`, `search_text`, `read_document`, `commit_branch`, `push_branch` and `open_branch_pull_request`.

Known gap: built-in tools declare an `inputSchema` with `additionalProperties: false`, but their arguments are checked by hand inside each handler. The bridge has no generic JSON Schema validator yet. Open pull request [#103](https://github.com/pugport/pugport/pull/103) adds a shape check at this dispatch point (unknown parameters, types, enums) before any handler runs; required fields and ranges stay with the handlers.

## 5. Executors

| Executor | Adapter | How it runs |
| --- | --- | --- |
| Claude Code | [`adapters/claude.ts`](../src/server/adapters/claude.ts) `createClaudeAdapter()` | `claude -p` with `stream-json`; approval mode maps to `--permission-mode`; untrusted content runs with no tools |
| Codex CLI | [`adapters/codex.ts`](../src/server/adapters/codex.ts) `createCodexAdapter()` | `codex app-server` with PugPort's bridge as an MCP server; shell off when commands are prohibited |
| Grok CLI | [`adapters/grok.ts`](../src/server/adapters/grok.ts), [`adapters/grok-acp.ts`](../src/server/adapters/grok-acp.ts) | ACP session for steering, images and fact checks; tool deny list. On Grok Build 2.x a read-only ACP session needs PugPort's bridge, must stay in ask mode, and may call only the tools on PugPort's list; other limited tasks run headless ([Grok Build 2.x](GROK-BUILD-2.md)) |
| Cursor CLI | [`adapters/cursor.ts`](../src/server/adapters/cursor.ts) `createCursorAdapter()` | ACP; read-only runs use Cursor's ask mode |
| API models | [`adapters/pi.ts`](../src/server/adapters/pi.ts) `createPiAdapter()` | Pi in RPC mode with isolated keys and a permission extension |
| All of them | [`adapters/process.ts`](../src/server/adapters/process.ts) `spawnTarget()`, [`adapters/execution-audit.ts`](../src/server/adapters/execution-audit.ts) | The single place processes start; redacted audit of requested and observed permission settings |

## 6. Delegation, swarm and Navigator

The limits are in [`src/shared/swarm.ts`](../src/shared/swarm.ts):

| Limit | `swarmLimits` (Navigator in a project chat) | `managedAgentLimits` (ordinary collaboration) |
| --- | --- | --- |
| `children`: members one task family may create over its whole life | 60 | 12 |
| `depth`: levels of delegation below the root task | 4 | 4 |
| `active`: members computing at the same time | 16 | 3 |

So "60 members, 16 at once" means: at any moment up to 16 run; the others have finished, are waiting for a slot (`waiting-resource`), or have not been created yet.

| What | Where | Start at |
| --- | --- | --- |
| Children and depth, checked before a child is created | [`src/server/workspace.ts`](../src/server/workspace.ts) | `assertSwarmDelegation()` |
| Running cap; members beyond it wait in the queue | `workspace.ts`, [`src/server/controller.ts`](../src/server/controller.ts) | `evaluateQueueImpl()`, `hasSwarmExecutionCapacity()` |
| Per-account and per-machine caps | [`src/server/member-allocation.ts`](../src/server/member-allocation.ts) | `memberAllowance()`, `localRunLimit()` |
| Dependency graph: a dependent task is released only on host completion plus a verification receipt, never on the executor's claim | [`src/server/delegation-graph.ts`](../src/server/delegation-graph.ts) | `validateDelegationGraph()`, `delegationDependencyGate()` |
| Queue order: deadline, then priority, then arrival | [`src/server/task-queue.ts`](../src/server/task-queue.ts) | `compareQueuedWorkflows()` |
| Navigator lead is read-only, and its hidden tools are refused at the bridge | `workspace.ts`, `agent-bridge.ts` | `navigatorHiddenTools` |

Guides: [work modes](WORK-MODES.md), [managed child workspaces](managed-child-workspaces.md), [live UI and subagents](live-ui-and-subagents.md).

## 7. Parallel writers and overlap

| What | Where | Start at |
| --- | --- | --- |
| Admission: one write lease per project; a second writer may start only beside a sibling whose declared scope does not overlap | [`src/shared/scope.ts`](../src/shared/scope.ts), [`src/server/controller.ts`](../src/server/controller.ts) | `sideBySide()`, `scopesOverlap()`, `reserveProject()`, `startOnce()` |
| Isolation in a git project: a writing child works in its own checkout; delivery is blocked if changes leave the scope or conflict with the parent | [`src/server/managed-worktrees.ts`](../src/server/managed-worktrees.ts) | `ManagedWorktrees`: `prepare()`, `apply()` |
| After the run, git reports files changed outside the declared scope | `workspace.ts`, [`src/server/scope-check.ts`](../src/server/scope-check.ts) | `checkScope()` |

Limits: in a folder without git, scopes are declarations and the after-the-fact check reports rather than isolates. Two tasks that solve the same problem in different files are not detected by code; that is left to review. Overlap is currently found only when a writer starts; open pull request [#101](https://github.com/pugport/pugport/pull/101) refuses a `delegate_many` batch at delegation time when two writers overlap with no `depends_on` between them.

## 8. Review and verification

| What | Where | Start at |
| --- | --- | --- |
| "Done" is not "verified": run status, the executor's own report and host verification are separate fields | [`src/shared/run-evidence.ts`](../src/shared/run-evidence.ts) | `projectRunEvidence()` |
| Verification command run by the host, with a snapshot receipt | [`src/server/verification-receipts.ts`](../src/server/verification-receipts.ts) | `VerificationReceipts.verify()` |
| Judge in a fresh detached checkout; verdict line `<WORD> @ <sha>` maps to pass, fail, blocked or invalid | [`src/server/judge-runner.ts`](../src/server/judge-runner.ts), [`src/server/judge-config.ts`](../src/server/judge-config.ts) | `JudgeRunner.start()`, `parseVerdict()` |
| Fact checker in a fresh read-only run; `verified` and `wrong` need a source | [`src/server/fact-check.ts`](../src/server/fact-check.ts) | `factCheckPrompt()`, `parseFactCheck()` |

Limit: the judge's checklist comes from the project's own `.pugport/judge.md`; this repository does not ship one. The code fixes the verdict format and what a verdict may unlock, not the quality rubric. A delivery records changed paths only; open pull request [#102](https://github.com/pugport/pugport/pull/102) adds delivery quality signals that flag deleted or skipped tests and reduced assertions to the lead.

## 9. Handoff at a usage limit

| What | Where | Start at |
| --- | --- | --- |
| The note is assembled by code, never by a model; the measured section comes from git (HEAD, working tree, diff since the start) | [`src/server/handoff-note.ts`](../src/server/handoff-note.ts) | `buildHandoffNote()`, `measureHandoffState()` |
| Capture the base when a task starts, measure again before handing over | [`src/server/handoff-tracker.ts`](../src/server/handoff-tracker.ts) | `HandoffTracker` |
| Progress is never inferred from the executor's prose | [`src/server/task-continuation.ts`](../src/server/task-continuation.ts) | `TaskContinuationProgress` |

Lines the executor wrote about itself are kept but labelled 自述 (self-report); only 实测状态 (measured state) is measured by PugPort.

## 10. Run ledger

| What | Where | Start at |
| --- | --- | --- |
| Every run event, including tool calls and approvals, appended to `run_audit_events` | [`src/server/controller.ts`](../src/server/controller.ts), [`src/server/store.ts`](../src/server/store.ts) | `recordRunEvent()`, `appendRunAuditEvent()` |
| Token use per run and request | [`src/server/usage.ts`](../src/server/usage.ts), [`src/server/usage-requests.ts`](../src/server/usage-requests.ts) | `UsageLedger`, `RequestLedger` |
| Spend | [`src/server/spend-ledger.ts`](../src/server/spend-ledger.ts) | `SpendLedger` |
| What context each run received | [`src/server/trace-context.ts`](../src/server/trace-context.ts) | `TraceContext` |

## 11. Platform layer

Operating-system code lives in [`src/server/platform/`](../src/server/platform/) behind a `Host` interface (`currentHost()` in `host.ts`) and is tested with fake hosts. [`tests/platform-branch-guard.test.ts`](../tests/platform-branch-guard.test.ts) with [`scripts/platform-baseline.mjs`](../scripts/platform-baseline.mjs) is a ratchet: platform checks outside that folder may only go down. See [platform status](PLATFORMS.md#keeping-platform-work-apart).

## 12. Updates and releases

| Platform | Where | What is checked |
| --- | --- | --- |
| macOS | [`src/server/platform/mac-update.ts`](../src/server/platform/mac-update.ts), [`src/electron/mac-updater.ts`](../src/electron/mac-updater.ts) | `verifyMacManifest()`: Ed25519 signature over the exact `latest.json` bytes; `downloadMacUpdate()`: SHA-256 and size; `unpackMacUpdate()`: exactly one `PugPort.app`, version, `codesign --verify` |
| Windows | [`src/electron/app-updater.ts`](../src/electron/app-updater.ts) | electron-updater with the SHA-512 in `latest.yml`; the installer is not code-signed yet |

## CI matrix vs release builds

Two different things. CI is test evidence; a release is a build someone can install.

| | Windows x64 | macOS Apple silicon (arm64) | Linux |
| --- | --- | --- | --- |
| **CI tests** ([`ci.yml`](../.github/workflows/ci.yml), job `check`) | Every pull request and every push to `main`: format, typecheck, i18n and license checks, the full suite in 3 shards, build | Every pull request (not pushes to `main`): the same checks and 3 test shards | Paused until Linux desktop work starts |
| **Release build** | `npm run release:win` ([`scripts/release-win.mjs`](../scripts/release-win.mjs)), run locally: NSIS per-user installer, not code-signed yet ([Windows releases](RELEASING-WINDOWS.md)) | `npm run release:mac` ([`scripts/release-mac.mjs`](../scripts/release-mac.mjs)), run on a Mac: signed app bundle and an Ed25519-signed update manifest ([Mac releases](RELEASING-MAC.md)) | None |
| **CI download** | Portable ZIP review build, manual runs only (job `windows-download`); never a published Release | None | None |

- No workflow publishes a Release or merges a change. Release scripts build and upload, and only with explicit authorization.
- A green CI run is evidence for those checks on those runners, not a desktop release certification ([platform status](PLATFORMS.md#checks-and-releases)).
- Linux has a portable backend, platform branches and Linux x64 server nodes, but no desktop build and no CI today.

## Tests

[`tests/`](../tests/) holds 917 test files and about 8,200 test cases (counted as `test(` and `it(` calls). They use mocked CLI protocols and synthetic data and never send a real model request. Each section above has behaviour tests named after its module, for example `tests/handoff-note.test.ts`, `tests/file-scope.test.ts` and `tests/platform-branch-guard.test.ts`.
