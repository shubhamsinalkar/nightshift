# Cobbler morning report

## 1. Headline

SonarQube run completed with 5 rules kept and 3 skipped.

| Kept | Rejected | Gate pending | Skipped | Unfinished |
|---|---|---|---|---|
| 5 | 0 | 0 | 3 | 0 |

- Started: 2026-12-23T00:33:39.304Z
- Ended: 2026-12-23T00:55:08.234Z
- Total: 0.36 hours
- Shift: `shift-2026-12-23T00-33-39-304Z`

## 2. Kept PRs

| PR | Rule | File | Issues | Differential check | Gate |
|---|---|---|---|---|---|
| https://github.com/shubhamsinalkar/expr-eval/pull/3 | S6861 | `src/token.js` | 9 | 0 differences across 2000 inputs | OK |
| https://github.com/shubhamsinalkar/expr-eval/pull/4 | S6861 | `src/instruction.js` | 13 | 0 differences across 2000 inputs | OK |
| https://github.com/shubhamsinalkar/expr-eval/pull/5 | S5850 | `src/evaluate.js` | 1 | 0 differences across 2000 inputs | OK |
| https://github.com/shubhamsinalkar/expr-eval/pull/6 | S7773 | `src/functions.js` | 3 | 0 differences across 2000 inputs | OK |
| https://github.com/shubhamsinalkar/expr-eval/pull/7 | S7773 | `src/token-stream.js` | 3 | 0 differences across 2000 inputs | OK |

## 3. Rejected

None.

## 4. Suggested won't-fix

- `AaKSVn5UfV6pZh3asDBx` in `src/functions.js` (S6534__functions): The constants are part of a mathematical algorithm; precision loss is acceptable and intentional.
- `AaKSVn5UfV6pZh3asDBy` in `src/functions.js` (S6534__functions): Same as above.
- `AaKSVn5UfV6pZh3asDBz` in `src/functions.js` (S6534__functions): Same as above.
- `AaKSVn5UfV6pZh3asDB0` in `src/functions.js` (S6534__functions): Same as above.
- `AaKSVn5UfV6pZh3asDB1` in `src/functions.js` (S6534__functions): Same as above.
- `AaKSVn5UfV6pZh3asDB2` in `src/functions.js` (S6534__functions): Same as above.
- `AaKSVn5UfV6pZh3asDB3` in `src/functions.js` (S6534__functions): Same as above.
- `AaKSVn5UfV6pZh3asDB4` in `src/functions.js` (S6534__functions): Same as above.
- `AaKSVn5UfV6pZh3asDB5` in `src/functions.js` (S6534__functions): Same as above.
- `AaKSVn5UfV6pZh3asDB6` in `src/functions.js` (S6534__functions): Same as above.
- `AaKSVn5UfV6pZh3asDB7` in `src/functions.js` (S6534__functions): Same as above.
- `AaKSVn5UfV6pZh3asDB8` in `src/functions.js` (S6534__functions): Same as above.
- `AaKSVn5UfV6pZh3asDB-` in `src/functions.js` (S6534__functions): Same as above.
- `AaKSVn5UfV6pZh3asDB9` in `src/functions.js` (S6534__functions): Same as above.
- `AaKSVn5UfV6pZh3asDB_` in `src/functions.js` (S6534__functions): Same as above.
- `AaKSVn5UfV6pZh3asDCE` in `src/functions.js` (S7767__functions): Using \|0 to truncate to integer index is intentional and safe; Math.trunc would change behavior for large indices beyond 32-bit range.

## 5. What went wrong

No crashes, restarts, limits or fallbacks were reported.

## 6. Model usage

| Profile | Model | Calls | Failed | Input tokens | Output tokens | Cost (USD) |
|---|---|---|---|---|---|---|
| claude-plan | claude-sonnet-5-5 | 2 | 0 | 115521 | 1485 | 0.12 |

## 7. Needs your decision

No decisions required this morning.

Pull requests to merge:
- https://github.com/shubhamsinalkar/expr-eval/pull/3
- https://github.com/shubhamsinalkar/expr-eval/pull/4
- https://github.com/shubhamsinalkar/expr-eval/pull/5
- https://github.com/shubhamsinalkar/expr-eval/pull/6
- https://github.com/shubhamsinalkar/expr-eval/pull/7

Won't-fix items to confirm: 16 (see section 4).
