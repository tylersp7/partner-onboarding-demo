# Partner onboarding integration demo

A small, runnable example of partner-onboarding integration engineering: one sign-up
request goes through validation, a human approval and provisioning in three downstream
systems, and the partner hears back. Along the way it handles the failures real
integrations hit. All data is synthetic, and every "external" system is a local stub.

## What it solves

Onboarding a new partner usually means touching several systems: a CRM record, a billing
account, API credentials and a message back to the partner. Built quickly, that chain
breaks quietly. A retried request creates a second billing account. A timeout leaves a
half-provisioned partner. A crash mid-run means someone has to fix rows by hand, and
nobody can say afterwards what happened. This demo shows one way to build that chain so
retries are safe, failures stop cleanly, recovery doesn't duplicate anything, and every
step is on the record.

## What it shows

| Behaviour | How it works | Where to see it |
|---|---|---|
| **Schema validation + normalization** | Field-level errors (422); names trimmed, email lower-cased, phone in `+` digits form, country upper-cased | `src/validate.ts`, demo scenario 2 |
| **Human approval** | Operator approves or rejects; approval is a compare-and-set, so a double-click starts one run | demo scenario 1 |
| **Idempotent duplicate events** | The partner's `event_id` is unique; a repeat returns the original signup (same payload) or 409 (different payload) | demo scenario 1, `workflow.test.ts` |
| **Idempotent provisioning** | Every downstream call carries `Idempotency-Key: <signup>:<system>`; a retry after a lost response or timeout gets the existing resource back | demo scenario 1 (CRM "idempotent replay") |
| **Retries with backoff** | Exponential backoff with jitter on 5xx, 429, timeouts and dropped connections; 4xx errors are not retried | demo scenario 1 (billing 503 ×2) |
| **Recovery mid-run** | A dependency down past the retry budget parks the run as `blocked`; after a restart an operator resumes it and only the unfinished step runs | demo scenario 3, `recovery.test.ts` |
| **Crash recovery** | A test SIGKILLs a real worker process after billing created the account but before it answered; a new worker finishes with no duplicate | `recovery.test.ts` |
| **Status back to the partner** | Signed webhooks (HMAC-SHA256) from a transactional outbox, retried with backoff and delivered in order per signup; plus a status page (HTML or JSON) | demo scenario 1, `GET /status/:id` |
| **Audit trail** | Every transition, attempt, retry, duplicate and operator action is written in the same transaction as the change it records | demo output (each line is an audit entry), `GET /signups/:id/audit` |

## Run it in under 5 minutes

You need **Node.js 24** (`node --version`). There are no runtime dependencies, so you
don't need `npm install` to run the tests or the demo.

```bash
git clone https://github.com/tylersp7/partner-onboarding-demo.git
cd partner-onboarding-demo
npm test        # 25 tests
npm run demo    # a readable run of the three scenarios
```

On the author's laptop the test suite takes about 1 second and the demo about 2 seconds.

Abridged demo output (each line under a heading is an audit-log entry):

```text
── 1. A partner signs up; flaky CRM and billing on the way ──────────────
  su_7e03e9a1b9aa partner     normalized 8 fields · plan growth · country GB
  su_7e03e9a1b9aa partner     same event evt_demo_0001 again → returned the existing signup, nothing new created
  su_7e03e9a1b9aa ops@…       approved
  su_7e03e9a1b9aa ops@…       second approval ignored (status is already provisioning)
  su_7e03e9a1b9aa worker      crm attempt 1 failed: connection closed before a response → retry in 83ms
  su_7e03e9a1b9aa worker      crm → acct_0001 (idempotent replay: the system already had it; no duplicate created)
  su_7e03e9a1b9aa worker      billing attempt 1 failed: HTTP 503 → retry in 100ms
  su_7e03e9a1b9aa worker      billing attempt 2 failed: HTTP 503 → retry in 150ms
  su_7e03e9a1b9aa worker      billing → cus_0001 attempt 3
  su_7e03e9a1b9aa worker      api_keys → key_0001 key …d817
  su_7e03e9a1b9aa worker      ACTIVE
── 3. The API-key issuer goes down mid-run; restart; resume ─────────────
  su_4eba52005132 worker      api_keys still failing after 4 attempts: HTTP 503
  su_4eba52005132 worker      run parked as BLOCKED at api_keys; waiting for an operator
  ▶ the service process restarts (in-memory state is gone; the database remains)
  su_4eba52005132 ops@…       operator resumed the run (1 failed step reset)
  su_4eba52005132 worker      crm already done (acct_0002), not called again
  su_4eba52005132 worker      billing already done (cus_0002), not called again
  su_4eba52005132 worker      api_keys → key_0002
  ✔ every system holds exactly one record per active partner, despite 13 calls
```

### Try it by hand (optional)

`npm start` runs the whole stack on ports 4810–4814 (set `BASE_PORT` to move them) and
prints every audit entry as it happens.

```bash
# submit (the partner stub on :4814 plays the partner's webhook endpoint)
curl -s -X POST localhost:4810/signups -H 'content-type: application/json' -d '{
  "event_id": "evt_manual_0001", "submitted_at": "2026-01-05T09:00:00Z",
  "company": {"legal_name": "Example Co", "country": "us"},
  "contact": {"name": "Pat Example", "email": "pat@example.com"},
  "plan": "starter", "callback_url": "http://127.0.0.1:4814/webhooks/onboarding"}'

# make billing fail twice, then approve (use the signup_id from the first answer)
curl -s -X POST localhost:4812/_faults -d '{"fault":"error_503","times":2}'
curl -s -X POST localhost:4810/signups/<id>/approve -H 'content-type: application/json' -d '{"approver":"me@example.test"}'

curl -s localhost:4810/status/<id>          # partner view (open it in a browser for HTML)
curl -s localhost:4810/signups/<id>/audit   # operator view
```

Faults you can inject on any stub (`:4811` CRM, `:4812` billing, `:4813` keys):
`error_503`, `reject_400`, `drop_after_create`, `slow_after_create`, or `{"down": true}`.

## Honest limits

- **Single process, SQLite.** Nothing here is a queue, a cluster or a distributed lock.
  One worker at a time is assumed; a real deployment would add a lease with an expiry
  so two workers can't claim the same run.
- **At-least-once, not "exactly once."** Calls and webhooks can repeat. What makes that safe
  is idempotency keys downstream and a webhook id the partner can dedupe on.
- **The stubs are simplified.** They copy a few real API behaviours (idempotency keys,
  replay headers, 503s, dropped connections). They don't model any vendor's API.
- **No authentication.** Operator routes (`approve`, `reject`, `resume`, `audit`) are open.
  Webhook signatures are checked, but timestamps aren't checked for replay, and callback
  URLs aren't restricted to an allowlist. A real system needs all three, plus SSRF
  protection on callbacks.
- **Secrets are synthetic.** The webhook secret and API key are random `*_test_*` strings.
  The workflow stores only the key's last four characters, and the webhook secret sits
  in the database unencrypted.
- **No compensation.** A rejected or blocked partner keeps any CRM or billing records
  already created. Undoing them (a saga's compensating steps) is out of scope.
- **No performance or scale claims.** Nothing here was measured under load. The timings
  above are wall-clock time for this tiny run.
- **Idempotency keys never expire here.** The stubs remember keys forever. Real providers
  usually expire them (often after about 24 hours) and some store a 4xx result against
  the key. A run blocked for longer than that, or resumed after a 400, can behave
  differently against a real API.
- **The partner never receives the API key secret.** Only its last four characters go
  out in the `signup.active` webhook. Handing over the secret (a portal, a one-time
  link) is out of scope.
- **No alerting.** A blocked run writes an audit entry and tells the partner the setup is
  delayed. Nothing pages an operator.
- **Webhook ordering holds until a webhook is given up on.** After the retry budget, a
  webhook is marked failed (shown on the status page) and later ones for that signup are
  sent anyway.
- **"Concurrent" tests are concurrent HTTP requests into one process.** They show the
  database checks serialize them. They don't test several processes racing.
- **Retry budgets are small on purpose** (4 attempts, 200 ms base) so the demo is quick.

## Architecture

```mermaid
flowchart LR
  P[Partner<br/>sign-up event] -->|POST /signups| I[Intake API<br/>validate + normalize]
  I --> DB[(SQLite<br/>signups · steps · outbox · audit)]
  O[Operator] -->|approve / reject / resume| I
  DB --> W[Workflow runner<br/>retries + backoff]
  W -->|Idempotency-Key| CRM[CRM stub]
  W -->|Idempotency-Key| B[Billing stub]
  W -->|Idempotency-Key| K[API-key stub]
  W --> DB
  DB --> N[Notifier<br/>outbox] -->|signed webhook| PW[Partner endpoint stub]
  DB --> S[Status page<br/>GET /status/:id]
```

```mermaid
stateDiagram-v2
  [*] --> pending_approval: valid event
  pending_approval --> approved: approve
  pending_approval --> rejected: reject
  approved --> provisioning: worker claims run
  provisioning --> active: CRM, billing, key all done
  provisioning --> blocked: retries exhausted or 4xx
  blocked --> approved: operator resume
  provisioning --> provisioning: restart picks up interrupted run
```

Key decisions:

- **Each state change commits together with its audit entries and its outbox row.** After
  a crash, the database never says "approved" without the matching audit entry and the
  queued webhook.
- **An attempt is recorded before the remote call.** A crash mid-call therefore leaves
  visible evidence ("attempt 1, no result"), and the next worker retries with the same
  idempotency key.
- **A completed step is never called again.** On resume it is skipped and its stored id
  is reused, so a recovered run only touches what was unfinished.
- **Blocked runs wait for a person.** A worker started after a crash (`npm run worker`)
  picks up runs that were interrupted mid-provisioning. A run that exhausted its retries needs an operator to resume it, because
  the dependency usually needs fixing first.
- **The partner sees a label, not internals.** The status page says "setup is delayed";
  the 503 details stay in the operator's audit trail.

## Layout

```text
src/validate.ts        schema check + normalization
src/workflow.ts        intake, approval, provisioning runner, resume
src/store.ts           SQLite tables, compare-and-set, audit, outbox
src/notifier.ts        signed webhook delivery from the outbox
src/backoff.ts         exponential backoff with jitter
src/api.ts, status.ts  HTTP routes and the partner status page
src/stubs/             CRM / billing / API-key stubs with fault injection; partner webhook stub
src/stack.ts           wires it all together (used by tests, demo, npm start)
src/worker.ts          resume-on-start worker process (used by the crash test)
scripts/demo.ts        the readable run
test/                  unit, workflow, recovery and webhook tests
```

## How the tests were checked

A test that can't fail proves nothing. Each safety rule was broken on purpose and the
suite re-run (the run on 2026-12-06 is recorded in `docs/verification.md`):

| Rule removed | Tests that failed |
|---|---|
| Idempotency key changes per attempt | 3 |
| Approval not a compare-and-set | 2 |
| Completed steps not skipped on resume | 2 |
| No intake dedupe on `event_id` | 2 |
| No retries | 2 |
| Stub ignores idempotency keys | 3 |

## Why TypeScript on Node

TypeScript/Node is a common stack for SaaS and fintech integration teams, and it is
what the author ships most. Node 24 runs `.ts` files directly and includes a test
runner, an HTTP server and SQLite, so the demo has no runtime dependencies.
TypeScript itself is a dev dependency, needed only for `npm run typecheck`.

## Licence

Source shared for review; no licence granted.
