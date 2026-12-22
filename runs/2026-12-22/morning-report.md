# Cobbler morning report

## 1. Headline

The shift ran 6 hours: 3 batch(es) kept, 2 rejected, 0 waiting for the quality gate, 3 skipped.

| Kept | Rejected | Gate pending | Skipped | Unfinished |
|---|---|---|---|---|
| 3 | 2 | 0 | 3 | 0 |

- Started: 2026-12-22T16:44:18.360Z
- Ended: 2026-12-22T22:44:18.508Z
- Total: 6 hours
- Shift: `shift-2026-12-22T16-44-18-360Z`

## 2. Kept PRs

| PR | Rule | File | Issues | Differential check | Gate |
|---|---|---|---|---|---|
| https://github.com/shubhamsinalkar/expr-eval/pull/3 | S6861 | `src/token.js` | 9 | 0 differences across 2000 inputs | OK |
| https://github.com/shubhamsinalkar/expr-eval/pull/4 | S6861 | `src/instruction.js` | 13 | 0 differences across 2000 inputs | OK |
| https://github.com/shubhamsinalkar/expr-eval/pull/5 | S5850 | `src/evaluate.js` | 1 | 0 differences across 2000 inputs | OK |

## 3. Rejected

- `S7773__functions` (S7773, `src/functions.js`): **error**
- `S7773__token-stream` (S7773, `src/token-stream.js`): **error**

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

7 event(s) are listed below, from crashes and restarts to Fixer limits.

- 2026-12-22T17:04:44.857Z [resume] Shift restarted and resumed (S6861__instruction/fix); 1 finished batch(es) skipped
- 2026-12-22T18:44:20.118Z [scout] Scout fallback in triage (S7773__functions/triage): context failed: fetch failed
- 2026-12-22T18:45:20.652Z [error] Batch error (S7773__functions): Workflow failed at fix: exit 1 failure: provider stream failed: Claude's service didn't take the request · try again in a moment; gave up after 5 reconnect attempts over 24s; try again
- 2026-12-22T19:04:20.110Z [scout] Scout fallback in triage (S7773__token-stream/triage): context failed: fetch failed
- 2026-12-22T19:05:18.145Z [error] Batch error (S7773__token-stream): Workflow failed at fix: exit 1 failure: provider stream failed: Claude's service didn't take the request · try again in a moment; gave up after 5 reconnect attempts over 24s; try again
- 2026-12-22T19:25:18.348Z [error] Batch error (S7773__functions): Workflow failed at fix: exit 1 failure: provider stream failed: Claude's service didn't take the request · try again in a moment; gave up after 5 reconnect attempts over 25s; try again
- 2026-12-22T19:45:19.264Z [error] Batch error (S7773__token-stream): Workflow failed at fix: exit 1 failure: provider stream failed: Claude's service didn't take the request · try again in a moment; gave up after 5 reconnect attempts over 25s; try again

## 6. Model usage

| Profile | Model | Calls | Failed | Input tokens | Output tokens | Cost (USD) |
|---|---|---|---|---|---|---|
| claude-plan | claude-sonnet-5-5 | 7 | 4 | 250852 | 6265 | 0.22 |

## 7. Needs your decision

3 pull request(s) are waiting for your merge decision, and 16 issue(s) are suggested as won't-fix.

Pull requests to merge:
- https://github.com/shubhamsinalkar/expr-eval/pull/3
- https://github.com/shubhamsinalkar/expr-eval/pull/4
- https://github.com/shubhamsinalkar/expr-eval/pull/5

Won't-fix items to confirm: 16 (see section 4).
