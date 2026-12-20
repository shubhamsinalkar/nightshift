# Cobbler: build spec

**Cobbler: Proof by Morning.** A small team of AI agents that works overnight, unattended, fixing SonarQube issues in a real repo. It checks every fix with a **differential check** (old code vs. new code on 2,000 inputs) and keeps only fixes that pass the tests, the differential check and the SonarQube PR quality gate. In the morning it writes an honest report.

This file is the source of truth for the build. It is written for Tirion, the coding agent that builds Cobbler.

## How to work on this spec

1. You get one milestone per session ("Implement M*n*"). Read this whole file first, then build only that milestone.
2. The milestone is done when its **acceptance command** runs green and `npm run check` is still green.
3. Add vitest tests for every piece of logic you write (ledger, batching, parsing, comparison). Keep SonarQube issues in Cobbler's own code at zero.
4. Commit once at the end: `M<n>: <milestone title>`.

## Glossary (leading words)

- **target**: the repo Cobbler fixes. GitHub fork `shubhamsinalkar/expr-eval`, default branch `master`, SonarQube Cloud project key `shubhamsinalkar_expr-eval`.
- **issue**: one open SonarQube issue on the target.
- **batch**: the unit of work. All issues of **one rule in one file** under `src/`. More than 15 issues → split into parts of at most 15. Batch id: `<rule>__<file-slug>[__p<n>]`, e.g. `S7773__functions__p1`.
- **ledger**: `state/ledger.json`, one entry per batch with its status. The source of truth across batches.
- **checkpoint**: Omega's saved workflow state for the batch in progress, `state/checkpoints/<batchId>.json`. The source of truth inside a batch.
- **idempotent**: running a step twice has the same effect as running it once. Every side effect checks whether it already happened.
- **differential check**: run the target's old code (`master`) and new code (the batch branch) on the same seeded inputs and compare results.
- **counterexample**: one input where old and new code differ: `{ expr, vars, before, after }`.
- **shift**: one overnight run (6+ hours), with its own run id and folder `runs/<YYYY-MM-DD>/`.

## Stack and environment

- Node 24, TypeScript (ESM), run with `tsx`. Tests: `vitest`. `npm run check` = `tsc --noEmit` + `vitest run`.
- Omega: `@future-agi/omega-core` (plus `@future-agi/omega-sdk` / `@future-agi/omega-memory` only if needed). Install only `@future-agi/*` packages; the `@omega/*` names on npm belong to unrelated third parties.
- Runs natively on **Windows 11** (PowerShell). Write cross-platform Node:
  - The user's home path contains a space (`C:\Users\PRAFULLA NAIK\...`). Pass paths as separate `spawn` arguments with `shell: false`, never as strings joined into a shell command.
  - Kill process trees with `taskkill /PID <pid> /T /F` on Windows and `process.kill(-pid)` elsewhere.
- External CLIs, called with `child_process.spawn`: `git`, `gh` (already signed in), `tirion`, `npm`.
- Secrets come from environment variables, listed in `.env.example`. Read `GROQ_API_KEY` and `GEMINI_API_KEY` from the environment. `.env` is git-ignored.
- Models:
  - Omega agents (Scout, Reporter): `groq:openai/gpt-oss-20b`. Groq's free tier allows **100 requests per day per model** and 8,000 tokens per minute, so keep each agent call small, log every call as an `agent.call` event in `runs/<date>/log.jsonl` (agent name, model, ok/refused), and fall back to the code-only path when Groq refuses.
  - Fixer (Tirion): profile `claude-plan`, model `claude-sonnet-5-5`. Backup: profile `google`, model `gemini-3.5-flash-lite` (free AI Studio key; checked working with Tirion on Dec 20).

## Target facts (checked on Dec 20)

- Clone at `work/expr-eval`. Install with `npm install --legacy-peer-deps`: its 2019-era eslint plugins have a peer conflict that plain `npm install` rejects. `work/base` needs its own install the same way.
- `npm test` = `npm run build` (rollup → `dist/`) + mocha; 479 tests pass on master under Node 24. The CommonJS entry is `dist/bundle.js`, so build a copy before loading it.
- `new Parser()` exposes `functions`, `unaryOps` and `binaryOps` as plain objects.
- `npm install` leaves an untracked `package-lock.json`. Cobbler stages only tracked files under `src/` (`git add -u -- src`), so fix commits contain source changes only.
- `gh` on a fork can default to the upstream repo (silentmatt). Pass `--repo shubhamsinalkar/expr-eval` on every `gh pr` call.
- The PR gate answers without a token: `api/qualitygates/project_status?...&pullRequest=<n>` returned `NONE` while analysis ran, then `OK` about 1 minute after the PR opened. The gate has no coverage condition.

## Repository layout

```
src/
  config.ts          env + constants (paths, timeouts, pacing, chaos settings)
  log.ts             append-only JSONL logger
  ledger.ts          ledger read/write, status transitions
  sonar.ts           SonarQube Cloud web API client
  git.ts, gh.ts      thin wrappers over the CLIs
  batches.ts         group issues into batches
  agents/scout.ts    Scout agent (Omega)
  agents/reporter.ts Reporter agent (Omega)
  steps/fix.ts       Fixer: calls Tirion
  steps/check.ts     differential check
  steps/verify.ts    npm test, push, PR, gate
  workflow.ts        Omega workflow for one batch
  shift.ts           the overnight loop
  supervisor.ts      starts shift.ts, restarts it, optional chaos kills
  preflight.ts       checks before a shift starts
test/                vitest tests (fixtures here too)
state/               git-ignored: ledger, checkpoints, batches.json
work/                git-ignored: target clone (work/expr-eval) and base worktree (work/base)
runs/                committed: runs/<date>/log.jsonl, morning-report.md
```

## Data shapes

**Log line** (`runs/<date>/log.jsonl`, one JSON object per line, flushed on every write):
`{ ts: ISO-8601, runId, pid, event, batch?, step?, level: "info"|"warn"|"error", data? }`
Key events: `shift.start`, `heartbeat` (every 60 s), `resume` (names the batch, the step, and the finished batches skipped), `step.start`, `step.end`, `fixer.limit`, `fixer.fallback`, `fixer.sleep`, `check.counterexample`, `chaos.kill`, `shift.end`.

**Ledger entry** (written atomically: temp file, then rename):
```ts
{ batchId, rule, file, issueKeys: string[],
  status: "planned"|"skipped"|"branched"|"fixed"|"checked"|"pushed"|"pr_open"
        |"kept"|"rejected"|"gate_pending",
  attempts: number, retried: boolean, model?: string, prUrl?: string, prNumber?: number,
  reason?: string, counterexample?: Counterexample,
  triage?: { issueKey, verdict: "fix"|"likely_false_positive"|"skip", reason }[],
  updatedAt }
```
Statuses only move forward, with two exceptions:
- `gate_pending` → `kept` or `rejected` on a later pass.
- **Retry:** `rejected` → `planned` once, only for reason `tests`, `behavior-change` or `error`, during the end-of-shift retry with the other Fixer model. Allowed only while `retried` is `false`; the move sets `retried: true` and resets `attempts` to 0.

Field meanings:
- `attempts`: Fixer calls in the current pass (1 = first fix, 2 = the counterexample retry). It reset on the end-of-shift retry.
- `retried: boolean`: whether the one end-of-shift retry has been used.
- `history: { status, reason?, at }[]`: an item is appended whenever `status` **or** `reason` changes, so the report can show what happened before a retry.

## The agents

| Agent | Kind | Job |
|---|---|---|
| **Scout** | Omega agent (Groq), no side-effecting tools | Once per shift, orders the batches safest first. Per batch, tags each issue `fix` / `likely_false_positive` / `skip` with a one-line reason, using the rule description and the code around the issue. |
| **Fixer** | Tirion, headless | Edits the target to fix the batch's `fix` issues, keeping behavior unchanged. |
| **Verifier** | plain code | Differential check, `npm test`, push, PR, PR quality gate. Makes the keep/reject decision. |
| **Reporter** | Omega agent (Groq), `tools: []` | Writes the prose of the morning report around numbers that code computed. |

Every decision that keeps or rejects work is made in code. Agent answers are advice.

## Batch workflow (one Omega workflow run per batch)

Steps: `triage → fix → check → verify → record`. Build it with `defineWorkflow` and `AgentWorkflowRunner` from the Omega cookbook recipe 39 (crash-safe workflow); read that recipe for the exact signatures. Register the agents in `new AgentWorkflowRunner({ runtime, agents: [...], onEvent })`, or Omega fails with `unknown agent`. On every `workflow.checkpointed` event, write the checkpoint to a temp file and rename it into place. On startup, if the ledger shows a batch in progress and its checkpoint exists, call `runner.resume(workflow, { input }, { checkpoint })`.

Omega re-runs the in-progress step after a resume, so every step is idempotent:

1. **triage** (Scout). Fetch the issues, `api/rules/show` for the rule and ±5 lines of code around each issue. Store the tags in the ledger. If no issue is tagged `fix`, set status `skipped` and stop.
2. **fix** (Fixer).
   - In `work/expr-eval`: `git checkout -B fix/<batchId> master`, then `git clean -fd` and `git reset --hard`, unless the ledger already says `fixed`.
   - If the branch already has a commit whose message contains `[cobbler <batchId>]`, skip Tirion.
   - Otherwise call Tirion (see "Calling Tirion"). The prompt names the rule, its description, and each `fix` issue (file, line, message). It says: fix only these issues, keep behavior identical for every input, leave tests untouched, make no commits.
   - Cobbler commits the diff itself: `fix(<rule>): <n> issues in <file> [cobbler <batchId>]`. An empty diff → `rejected`, reason `no-change`.
   - Status `fixed`.
3. **check** (differential check, see below). 0 differences → `checked`. A counterexample on attempt 1 → log `check.counterexample`, go back to **fix** once with the counterexample added to the prompt ("this input must give the same result"). A counterexample on attempt 2 → `rejected`, reason `behavior-change`, counterexample stored, branch left unpushed.
4. **verify**.
   - `npm test` in `work/expr-eval`; red → `rejected`, reason `tests`.
   - `git push -u origin fix/<batchId>` → `pushed`.
   - `gh pr list --repo shubhamsinalkar/expr-eval --head fix/<batchId> --json number,url`; open a PR only if none exists (`gh pr create --base master --head fix/<batchId>`). The PR body includes the triage and "0 differences across N inputs". Status `pr_open`.
   - Poll `api/qualitygates/project_status?projectKey=shubhamsinalkar_expr-eval&pullRequest=<n>` every 60 s for up to 15 min. `NONE` means the analysis is still running. `OK` → `kept`. `ERROR` → `rejected`, reason `gate`. No result → `gate_pending`.
5. **record**. Final ledger write and a `step.end` log line.

## Differential check

- `work/base` is a `git worktree` of `master`; `work/expr-eval` has the batch branch. If the target's entry point needs a build step (check its `package.json`), build both copies first. Load each copy from its own path, in its own child process, so the two module caches never mix.
- Inputs, 2,000 per batch, from a seeded PRNG (mulberry32) with seed = a 32-bit hash of `batchId`. The same batch always gets the same inputs, so a resumed check reaches the same verdict.
  - Expressions harvested from the target's test files (string literals passed to `evaluate` / `parse`).
  - Generated calls for every name in the parser's `functions`, `unaryOps` and `binaryOps`, with arguments drawn from the edge pool. Leave out `random`, whose output changes on every call. Give `map`, `fold` and `filter` a function argument defined in the expression.
  - Edge pool for variables and arguments: `0, -0, 1, -1, 0.1, 1e21, -1e21, 2**53, NaN, Infinity, -Infinity, "", "abc", "12", null, undefined, true, [], [1,2]`, plus seeded random numbers.
- Compare with `new Parser().evaluate(expr, vars)` in both copies. Results match when they are `Object.is`-equal (deep-equal for arrays), or when both throw the same error class and message.
- The output is `{ inputs: number, differences: number, counterexample?: Counterexample }`, where the counterexample is the first difference found.

## Calling Tirion

```
tirion --prompt <text> --format result-json --prompt-permission-mode fail-on-ask
       --timeout 900 --cd work/expr-eval
       --build-provider-profile <claude-plan|google> --build-base-model <model>
```
- Parse the JSON result: `exit_classification`, the final text, usage.
- **Limit detection.** The docs don't name an exit code for plan limits, so search the result's `error` and final text for `out of quota`, `weekly limit reached`, `Extra usage limit reached`, `at capacity`, `exceeded your current quota`, `high demand`, and parse `resets in <time>` when present. A limit can also show up as exit `143` with `exit_classification: "cancelled"` when `--timeout` expires while Tirion is retrying the provider. On a limit: log `fixer.limit`, switch to the backup profile (`fixer.fallback`), and retry the step. If both are limited: log `fixer.sleep` with the reset time, keep writing heartbeats, and retry after the reset (if no time is given, wait 30 min).
- Exit `75` (connection lost) → retry the same call up to 3 times, 60 s apart.

## The shift loop

- `supervisor.ts` runs preflight, then starts `shift.ts` as a child process and restarts it if it exits before the shift's end time. With `--chaos <n>`, it kills the child at `n` random moments (seeded, logged as `chaos.kill`). `--chaos 0` turns this off.
- `shift.ts`:
  - On start, logs `shift.start` (or `resume`).
  - Builds or loads `state/batches.json`: fetch open issues with `api/issues/search?componentKeys=shubhamsinalkar_expr-eval&resolved=false&ps=500`, group them into batches, let the Scout order them (fixed order on any Scout failure: fewest issues first). Writes this file once per shift and reuses it afterwards: `batches.json` stores the shift's `runId`, and a file from another shift is rebuilt. Only the shift loop moves batches into the ledger as `planned`.
  - Loop: finish any batch in progress, then take the next `planned` batch. Start batches at least 20 minutes apart. Heartbeat every 60 s, also while waiting.
  - When no `planned` batch is left: re-check `gate_pending` batches, retry `rejected` batches with reason `tests` or `behavior-change` once using the other Fixer model, then idle (heartbeat, re-check SonarQube every 15 min) until the end time.
  - At the end time: write the morning report, log `shift.end`.
- `preflight.ts` checks that `tirion`, `gh auth status`, `claude auth status` and `git` work, that `GROQ_API_KEY` is set, that the target's `npm test` is green on `master`, and that there are at least 2 GB free on disk. It prints the laptop checklist (sleep set to never on AC, Windows Update paused, lid set to "do nothing"). If any check fails, the shift refuses to start.

## Morning report (`runs/<date>/morning-report.md`)

Code computes every number from the ledger and the log. The Reporter writes the prose between them. Sections:
1. Headline: kept / rejected / gate-pending / skipped, the shift's start and end times, total hours.
2. Kept PRs: link, rule, file, issue count, "0 differences across N inputs", gate status.
3. Rejected: the reason, and the counterexample when there is one.
4. Suggested won't-fix: issues tagged `likely_false_positive`, with the Scout's reason.
5. What went wrong: crashes and resumes (with timestamps), limit sleeps, model fallbacks, Scout fallbacks, errors.
6. Model usage per Fixer profile.
7. Needs your decision: PRs to merge, won't-fix items to confirm.

## Requirements found in the M3 review

For M4:
- **A limit or a lost connection never rejects a batch.** `shift.ts` marks a batch `rejected` (reason `error`) on any thrown error, so the Fixer handles limits, fallback, sleeping and exit `75` retries itself and returns only when it has a result.
- **No orphan Tirion.** Killing only the shift process leaves its Tirion child editing `work/expr-eval`. Save the child's pid in `state/`, and on startup kill that process tree before touching the clone. The crash test covers this with a long-running stub child.

For M7:
- **`--fresh` shift.** The ledger, `fix/*` branches and PRs outlive a shift, so a second night would skip finished batches and reuse old fix commits without calling Tirion. `--fresh` archives `state/` (keeping `runs/`), closes open Cobbler PRs and deletes `fix/*` branches locally and on the fork. A resumed shift never does this.

## Milestones

Each milestone ends on its acceptance command. Milestones 1–4 are for Dec 20, 5–7 for Dec 21.

| # | Title | Acceptance command (green = done) |
|---|---|---|
| M1 | Skeleton | `npm run check` passes. `.gitignore` covers `state/`, `work/`, `.env`, `node_modules/`. LICENSE (MIT), README stub and `.env.example` exist. Tests cover the logger and atomic ledger writes. |
| M2 | Scout and batches | `npm run scout -- --dry-run` fetches the live issues, writes `state/batches.json` with ordered batches (each at most 15 issues, all under `src/`), and prints a summary. Running it again reuses the file. Grouping and fallback ordering are unit tested. |
| M3 | Crash-safe workflow (stub fixer) | `npm run test:crash` starts a shift with a stub fixer, kills it during a batch, restarts it, and asserts: the log has a `resume` line naming the batch and step, every finished batch was skipped, and each batch has exactly one stub commit. |
| M4 | Fixer | `npm run fix -- --batch <id>` produces one `[cobbler <id>]` commit on `fix/<id>` through Tirion. Running it again makes no Tirion call. Limit detection is unit tested with sample result texts. |
| M5 | Differential check | `npm run check-diff -- --batch <id>` prints `{ inputs, differences }`. A vitest fixture with an `isNaN` → `Number.isNaN` change returns a counterexample; a fixture with a pure rename returns 0 differences. The same seed gives the same inputs. |
| M6 | Verifier | `npm run verify -- --batch <id>` runs the tests, pushes, opens exactly one PR and reports the gate result. Running it again opens no second PR. |
| M7 | Reporter, supervisor, preflight | `npm run shift -- --hours 0.5 --chaos 1` runs end to end: preflight, at least one batch, one chaos kill with a resume, and a morning report with every section. |
| M8 | README | The README covers what Cobbler does, an architecture diagram, setup, how to run a shift, how to run the pull-the-plug test (`npm run test:crash`), the models used, and the other AI tools used (Claude Code for planning and review; Tirion built the code). |
