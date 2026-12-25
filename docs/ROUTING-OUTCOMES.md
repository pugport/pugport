# Routing outcome report

The routing outcome report answers one question: **for tasks routed to executor X at tier T and effort E, what happened?** It compares the routed choice with what followed: success, verification, handoffs, retries, cost and time.

It complements two existing checks. `scripts/routing-replay.mts` replays saved routing records and checks that tier and effort follow the routing rules. It says nothing about results. The routing section of the Usage page shows router health, latency and the difficulty mix, and its summary shows overall success and fallback rates. Neither connects a routed choice to its outcome.

## Running it

```text
node --import tsx scripts/routing-outcome-report.mts [--data <dir>] [--out <dir>] [--min-n 5] [--by provider,tier,effort]
```

- `--data`: the PugPort data folder. By default, the app's own data folder, resolved as the app resolves it.
- `--out`: a folder for `routing-outcomes.md` and `routing-outcomes.json`. By default, `reports/routing-outcomes-<time>/` in the checkout, which Git ignores. Existing files are never overwritten. A folder inside the data folder is refused.
- `--min-n`: groups with fewer tasks are marked as small. The default is 5.
- `--by`: how to group the main table. Choose from `provider`, `runtime`, `model`, `tier`, `effort`, `difficulty`, `taskType` and `advice`. The default is `provider,tier,effort`.

The report always contains a second table grouped by Task Router advice and difficulty.

## Unit of analysis

One row is one **task**: a top-level request together with everything it caused. That includes its subtasks and reviewers (`delegation.parentId`) and its automatic fixes and continuations (`parentWorkflowId`). This is the same grouping as the whole-task cost (`rootOf` in `src/server/task-costs.ts`). Deleted workflows are ignored, and so are subtasks whose caller was deleted.

- **Routed choice:** the first answering run of the request's own workflow. That is the earliest run with a plan step. Image-helper runs and the parallel route assessment are skipped. Planner runs have no step, so they are skipped too. A workflow with no step run uses its earliest run.
- **Outcome:** the latest workflow in the chain that is not a subtask, because a fix supersedes what it fixed. The Usage page's success rate uses the same rule.
- **Counted tasks:** only finished tasks, where that final workflow is `completed`, `blocked` (its last step failed), `failed`, `cancelled` or `interrupted`. Open tasks and tasks that never started a run appear only in the coverage counts.

## Recorded fields used

| Field | Stored in | Used for |
| --- | --- | --- |
| `route.runtimeId`, `route.model`, `route.effort`, `route.targetTier` | `run_summaries` (the trimmed copy of `runs`) | Account card, model, effort, and the tier the router aimed at |
| `usage_runs.provider`, then `account.provider` | `usage_runs`, `run_summaries` | Executor (provider) |
| `workflowId`, `stepId`, `visualAssistant`, `startedAt` | `run_summaries` | Task membership, routed run, retries |
| `relay.reason`, `relay.fromRuntimeId` | `run_summaries` | Handoffs |
| `verification.status` | `run_summaries` | Verification |
| `status`, `createdAt`, `startedAt`, `endedAt`, `deletedAt`, `parentWorkflowId`, `delegation.parentId`, `delegation.role` | `workspace_records` (kind `workflow`) | Task chain, outcome, wall time |
| `laya.inference.status`, `laya.inference.choices.difficulty`, `laya.inference.choices.task_type` | `workspace_records` | Difficulty and task type from the Task Router |
| `laya.policy.suggestedTier`, `laya.policy.suggestedEffort` | `workspace_records` | Task Router advice |
| `review.status`, `review.verdict`, number of `failedChecks` | `workspace_records` | Verification |
| `estimatedCostUsd` | `usage_runs` | Cost |

The report doesn't use these sources:

- The spend ledger (`spend_ledger`) holds budget, credit and quota periods. It has no per-run cost by design, so it can't add costs the usage ledger lacks.
- The routing records in `routing-training/` contain raw message text. The workflow's `laya` field carries the same advice without the text.
- Jev's judgment (`taskJudgment`) is not Task Router advice.
- The executor's own report (`taskOutcome`) is a claim, not evidence.

## Metrics

Each group, and the whole set, reports these metrics:

- **n:** finished tasks in the group.
- **success:** the final workflow ended `completed`. Blocked, cancelled and interrupted tasks count as unsuccessful.
- **verified:** independent evidence on the final workflow. Its last verification command passed, or its automatic review passed, and no failed check remains.
- **check failed:** the last verification command failed, a failed check remains, or the review stopped with `redo` or `stronger`. Tasks with neither result are unchecked, which includes most chat tasks.
- **handed off** (`relayRate` in JSON): a run in the task took over from a different executor because of quota, authentication, content or technical reasons. A user's own selection switch doesn't count. This matches the fallback rate on the Usage page.
- **retried:** a plan step ran more than once. Handoffs count as retries too.
- **cost (median, p90, with cost):** the sum of `estimatedCostUsd` over every run of the task: planner, steps, image helpers, route assessment, subtasks, reviews and fixes. If any run has no cost, the task has no cost. **with cost** counts the tasks that have one, and only those enter the percentiles.
- **time (median, p90):** wall time from the request's start (`startedAt`, or `createdAt` if missing) to the end of the final workflow.

Percentiles use the same continuous interpolation as the Usage page.

### Task Router advice: followed or overridden

- **none:** the Task Router gave no tier or effort suggestion.
- **followed:** the routed run's target tier equals the suggested tier, and its effort equals the suggested effort. Only the parts that were suggested are compared.
- **overridden:** the tier or effort differs. Causes include a pinned executor, model or effort, a strict rule, a confirmed route, the router's own rules (a plan step is never routed below its whole task, for example), a warm chat that keeps its effort and no available model at that tier or effort. A nearest available effort also counts as overridden.
- **unrecorded:** advice exists, but the run was saved before routes recorded their target tier.

When the Task Router gave no judgment (fallback or skipped), difficulty and task type show as `unjudged`, and advice as `none`. A judgment of compacted input can still carry provisional strong/high advice, which counts like any other advice.

## Small groups

Groups with fewer tasks than `--min-n` are marked `*` in Markdown and `smallSample: true` in JSON. A 2-out-of-3 success rate says little. Don't rank or compare marked groups.

## Known biases

Read the report as **association, not causation**.

- **Selection effects.** Routing is not random. Hard tasks go to strong tiers and high effort. The executor also depends on quota, availability and the user's own picks. A strong tier with a lower success rate may simply get harder tasks. Compare within one difficulty, for example `--by provider,tier,effort,difficulty`, when the numbers allow it.
- **Survivorship.** Open and deleted tasks are left out, so long tasks are under-represented in recent data.
- **User behaviour.** Cancellations and resends are not routing failures, but they count as unsuccessful. Each resend attempt is its own task.
- **Uneven verification.** Only tasks with a check command or review mode can be verified. Those settings depend on the project and the kind of work.
- **Uneven cost coverage.** Many subscription CLIs report tokens without a price. Their tasks have no cost, so the cost percentiles lean towards priced executors. Subscription costs are reference prices, not money spent.
- **Wall time includes waiting:** for approvals, the user's answers, quota and a free slot after the task started.

## What existing data can't answer

- **Answer quality.** No rating is stored. Success means the task finished, not that the answer was right.
- **The tier of the model actually used.** The report reads only the tier the router aimed at. The model catalog that mapped each model to a tier at the time is not stored. Use `--by model` to see the concrete models.
- **Why advice was overridden.** No field records it. The reason exists only in free text, which this report doesn't read.
- **Cost for executors that report no price.** The spend ledger has no per-run cost to fill the gap.
- **Counterfactuals.** What another route would have done can't be observed.
- **Older history.** Runs saved before target tiers were recorded show tier `unknown` and advice `unrecorded`. Tasks from before the Task Router have no advice.
- **Waiting versus working time.** Waiting is not stored separately.

## Privacy

- **Offline.** The script makes no network calls and sends no model requests.
- **Read-only.** It opens `studio.sqlite` with SQLite's read-only flag and refuses to write its report into the data folder. The database is not changed. As with any SQLite reader, SQLite may create its `-wal` and `-shm` index files beside the database when the app is not running.
- **Only routing fields.** The SQL selects only the fields listed above. Prompts, messages, outputs, routing reasons, errors, review notes, check commands and account labels are never read into the process.
- **Aggregates only.** The output contains no task IDs, conversation or project names, paths, account labels or message text. Group values are provider, account card ID (only with `--by runtime`), model, tier, effort, difficulty, task type and advice status. The only dates are the period the tasks cover.
- Reports stay on your computer. Review one before you share it.
