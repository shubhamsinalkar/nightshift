# Cobbler: Proof by Morning

A small team of AI agents that works overnight, unattended, fixing SonarQube
issues in a real repo. Every fix is checked with a **differential check** (old
code vs. new code on 2,000 inputs) and kept only if it passes the tests, the
differential check and the SonarQube PR quality gate. In the morning Cobbler
writes an honest report.

See [SPEC.md](SPEC.md) for the full build spec.

## What Cobbler does

Cobbler fixes the open SonarQube issues of one repo, the **target**: the fork
`shubhamsinalkar/expr-eval` (SonarQube Cloud project `shubhamsinalkar_expr-eval`).

1. **Scout** (Omega agent on Groq) fetches the open issues, groups them into
   **batches** (all issues of one rule in one file under `src/`, at most 15 per
   batch), orders the batches safest first, and tags each issue `fix`,
   `likely_false_positive` or `skip`.
2. **Fixer** (Tirion, headless) edits the target to fix the batch's `fix` issues
   without changing behavior. Cobbler commits the diff itself as
   `[cobbler <batchId>]` on `fix/<batchId>`.
3. **Differential check** runs the old code (`master`) and the new code on the
   same 2,000 seeded inputs, each in its own process. Any difference is a
   counterexample. The first one sends the batch back to the Fixer once with the
   counterexample in the prompt; a second one rejects the batch.
4. **Verifier** (plain code) runs the target's tests, pushes the branch, opens
   one pull request and waits for the SonarQube PR quality gate.
5. **Reporter** (Omega agent on Groq) writes the prose of the morning report
   around numbers that code computed.

Every decision that keeps or rejects work is made in code. Agent answers are
advice.

Failure handling:

- A **crash** (power loss, kill) is safe: the ledger and per-batch checkpoints
  let the next start resume the batch where it stopped. Every step is
  idempotent, so there are no duplicate commits, pushes or PRs.
- A **Fixer limit** switches to the backup profile; if both are limited, Cobbler
  sleeps until the reset. A lost connection (Tirion, `git push` or `gh`) is
  waited out and the same batch is tried again. Neither rejects a batch.
- A rejected batch (reason `tests`, `behavior-change` or `error`) gets **one**
  retry at the end of the shift, with the other Fixer model.

## Last overnight run

22-23 December 2026, 6 hours, unattended. The log and the report are in
[runs/2026-12-22/](runs/2026-12-22/).

- **Kept:** 3 pull requests on the target
  ([#3](https://github.com/shubhamsinalkar/expr-eval/pull/3),
  [#4](https://github.com/shubhamsinalkar/expr-eval/pull/4),
  [#5](https://github.com/shubhamsinalkar/expr-eval/pull/5)), 23 issues, each with
  0 differences across 2,000 inputs and a passed quality gate.
- **Skipped:** 3 batches the Scout advised against fixing.
- **Rejected:** 2 batches, because the internet was off. A lost connection is
  now waited out instead (see failure handling above).
- **Restart:** the shift process was stopped on purpose in the middle of a fix
  and resumed that batch.
- **Afterwards:** the 2 rejected batches were rerun on 23 December (21 minutes,
  [runs/2026-12-23/](runs/2026-12-23/)). Both were kept
  ([#6](https://github.com/shubhamsinalkar/expr-eval/pull/6),
  [#7](https://github.com/shubhamsinalkar/expr-eval/pull/7)) with the same checks,
  which makes 5 kept in total.

## Architecture

```mermaid
flowchart TD
  S[supervisor.ts<br/>preflight, restarts, chaos kills] --> SH[shift.ts<br/>overnight loop]
  SH --> B[batches.json<br/>Scout orders batches]
  SH --> W[Omega workflow per batch]
  W --> T[triage<br/>Scout, Groq]
  T --> F[fix<br/>Fixer, Tirion]
  F --> C[check<br/>differential check]
  C -->|counterexample, first time| F
  C -->|0 differences| V[verify<br/>npm test, push, PR, gate]
  V --> R[record]
  R --> L[(state/ledger.json<br/>state/checkpoints)]
  SH -->|at the end time| M[morning report<br/>Reporter, Groq]
  M --> O[runs/DATE/morning-report.md]
```

Layout:

```
src/
  supervisor.ts      starts shift.ts, restarts it, optional chaos kills
  preflight.ts       checks before a shift starts
  shift.ts           the overnight loop
  workflow.ts        Omega workflow for one batch
  steps/             fix.ts (Tirion), check.ts, verify.ts
  diff/              differential check: input generator, worker, runner
  agents/            scout.ts, reporter.ts (Omega, Groq)
  report.ts          morning report numbers and Markdown
  ledger.ts, log.ts  ledger with allowed status moves; JSONL logger
state/               git-ignored: ledger, checkpoints, batches.json
work/                git-ignored: target clone (work/expr-eval), base worktree (work/base)
runs/                committed: runs/<date>/log.jsonl, morning-report.md
```

## Setup

Requirements: Windows 11 with PowerShell (the code is cross-platform Node),
Node 24, and these CLIs on `PATH`: `git`, `gh` (signed in), `tirion`, `claude`
(signed in, used by the primary Fixer profile).

```powershell
npm install
Copy-Item .env.example .env   # then fill in the keys
```

Keys in `.env` (git-ignored):

| Variable | Used for |
|---|---|
| `GROQ_API_KEY` | Scout and Reporter (required) |
| `GEMINI_API_KEY` | Backup Fixer profile (`google`) |
| `SONAR_TOKEN` | Optional: the public SonarQube web API answers without one |

Clone the target into `work/expr-eval` and install it. Its old ESLint plugins
have a peer conflict, so use `--legacy-peer-deps`:

```powershell
git clone https://github.com/shubhamsinalkar/expr-eval.git work/expr-eval
cd work/expr-eval
npm install --legacy-peer-deps
cd ../..
```

`work/base` (the old code for the differential check) is created automatically
as a git worktree of `master`.

Check the setup:

```powershell
npm run check       # tsc --noEmit + all unit tests
npm run preflight   # tools, keys, disk space, target tests green on master
```

## Run a shift

```powershell
npm run shift -- --hours 6
```

Options: `--hours <n>` (shift length), `--chaos <n>` (kill the shift process at
`n` random moments to prove recovery, default 0), `--fresh` (start a new night
from nothing: archives `state/`, closes open Cobbler PRs, deletes `fix/*`
branches locally and on the fork; refused while a shift is in progress),
`--skip-preflight`.

Before you leave the laptop (preflight prints this checklist too): the laptop
must stay awake and online all shift.

- [ ] Sleep is set to "never" while plugged in.
- [ ] Windows Update is paused.
- [ ] The lid is set to "do nothing".
- [ ] The charger is connected.

If the process is killed anyway, run `npm run shift` again: a shift that has not
reached its end time resumes. In the morning read
`runs/<date>/morning-report.md`. Its sections are: headline, kept PRs,
rejected, suggested won't-fix, what went wrong, model usage, needs your
decision. PRs are never merged by Cobbler.

Single steps, for testing by hand (not while a shift runs; they share one clone):

```powershell
npm run scout -- --dry-run          # fetch issues, write state/batches.json
npm run fix -- --batch <id>         # Tirion fix, one commit on fix/<id>
npm run check-diff -- --batch <id>  # prints { inputs, differences }
npm run verify -- --batch <id>      # tests, push, one PR, gate result
```

## Pull-the-plug test

```powershell
npm run test:crash
```

Starts a shift with a stub Fixer against a throwaway repo, kills only the shift
process in the middle of a batch (leaving the Fixer's child process behind),
and starts it again. It asserts that the restart kills the orphaned child, the
log has a `resume` line naming the batch and step, every finished batch was
skipped, and each batch has exactly one commit.

## Models used

| Role | Model |
|---|---|
| Scout, Reporter (Omega agents) | `groq:openai/gpt-oss-20b` |
| Fixer, primary | Tirion profile `claude-plan`, `claude-sonnet-5-5` |
| Fixer, backup | Tirion profile `google`, `gemini-3.5-flash-lite` |

Groq's free tier allows 100 requests per day per model, so every agent call is
logged as an `agent.call` event and Cobbler falls back to a code-only path when
Groq refuses (fewest issues first for ordering, every issue tagged `fix`, plain
sentences in the report).

## Other AI tools used

- **Claude Code** for planning and review.
- **Tirion** built the code of Cobbler.

## License

MIT, see [LICENSE](LICENSE).
