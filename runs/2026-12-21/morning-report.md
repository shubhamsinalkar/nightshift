# Cobbler morning report

## 1. Headline

SonarQube run completed with 8 total checks, 2 skipped, 6 unfinished, no rules kept or rejected

| Kept | Rejected | Gate pending | Skipped | Unfinished |
|---|---|---|---|---|
| 0 | 0 | 0 | 2 | 6 |

- Started: 2026-12-21T16:23:09.177Z
- Ended: 2026-12-21T16:53:09.194Z
- Total: 0.5 hours
- Shift: `shift-2026-12-21T16-23-09-177Z`

## 2. Kept PRs

None.

## 3. Rejected

None.

## 4. Suggested won't-fix

- `AaKSVn5UfV6pZh3asDCE` in `src/functions.js` (S7767__functions): Using \|0 to truncate to integer index is intentional and safe; replacing with Math.trunc would change behavior for large indices beyond 32-bit range.

## 5. What went wrong

One chaos incident and one resume incident were recorded, no fixer calls were made

- 2026-12-21T16:36:35.185Z [chaos] Chaos kill of the shift process (pid 13028)
- 2026-12-21T16:36:45.351Z [resume] Shift restarted and resumed (S1523__expression/triage); 1 finished batch(es) skipped

## 6. Model usage

No Fixer calls.

## 7. Needs your decision

Review the 6 unfinished checks and the 1 wont‑fix suggestion before proceeding


Won't-fix items to confirm: 1 (see section 4).
