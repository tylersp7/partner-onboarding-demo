# Verification record

## Mutation probes (2026-12-06, Node v24.22.3, macOS)

Each row changes one line of source, runs `node --test "test/**/*.test.ts"`, and then
restores the file. A safety rule counts as covered only if removing it turns at least
one test red.

| # | Mutation (file: change) | Result |
|---|---|---|
| M1 | `src/workflow.ts`: `const key` → `let key` (control; no behaviour change) | 23 pass, 0 fail (expected) |
| M1b | `src/workflow.ts`: `Idempotency-Key` becomes `key + ':' + attempt` | 20 pass, **3 fail** |
| M2 | `src/store.ts`: `casStatus` matches any status (`OR 1=1`) | 21 pass, **2 fail** |
| M3 | `src/workflow.ts`: never skip a succeeded step | 21 pass, **2 fail** |
| M4 | `src/workflow.ts`: no intake dedupe on `event_id` | 21 pass, **2 fail** |
| M5 | `src/workflow.ts`: nothing is retryable | 21 pass, **2 fail** |
| M6 | `src/stubs/system.ts`: stub ignores `Idempotency-Key` | 20 pass, **3 fail** |

## Review fixes (2026-12-06)

Two tests were added with the review fixes. Each failed on the earlier commit 827f484d
and passes after the fix:

- "a run whose signup was finished elsewhere writes no second active audit entry or webhook"
- "a run that throws is audited and left for a worker restart, not an unhandled rejection"

## Checks on the final head

- `npm test`: 25/25 pass
- `npm run typecheck`: clean (TypeScript 5.9.3)
- `npm run demo`: exits 0 and prints "every system holds exactly one record per active partner"
- `npm start` + the curl steps in the README: signup → 503 ×2 on billing → active, three webhooks delivered
