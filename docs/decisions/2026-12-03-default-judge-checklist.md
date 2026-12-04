# A built-in review checklist when .pugport/judge.md is missing

Date: 2026-12-03
Issue: none; the owner asked in the maintainer's working session
Owner ruling: 「全做」, the owner's reply on 2026-12-03 to a list of remaining gaps that included "a default judge
checklist when .pugport/judge.md is missing".
Decision: when the registered project folder has no `.pugport/judge.md`, `run_judge` no longer refuses. It runs with
PugPort's short built-in checklist (`defaultJudgeTemplate` in `src/server/judge-config.ts`) and the default settings:
Codex, no network, 60 minutes. The checklist asks the judge to verify the single claim against the given commit, check
that the change is limited to what the claim needs, check that relevant tests and type checks pass or name those it
could not run, confirm that no test was deleted, skipped or weakened, confirm that no secrets or unrelated files were
added, and answer with the `<VERDICT> @ <sha>` first line, preferring `UNVERIFIABLE` over a guess. The result's
`checklist` field and the provenance line say which checklist was used: `checklist=default config=none` or
`checklist=project`.

A project's own `.pugport/judge.md` always overrides the default. Its prompt and settings replace the built-in
checklist entirely; nothing from the default is merged into it.

Reason: a project without its own judge prompt could not use the formal judge at all. A conservative default makes the
judge usable out of the box while making it visible that no project-specific checklist was applied.

Scope: the tool-using formal judge (`run_judge`) only. The maintainer bot's no-tools PR judge and its template, the
verdict parser and the platforms where the formal judge runs are unchanged.

Replaces: the earlier behaviour in which `run_judge` refused to start without `.pugport/judge.md` ("PugPort only runs
the judge"). That behaviour was not recorded as a decision.
