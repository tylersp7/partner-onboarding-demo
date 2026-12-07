# Plan: partner-onboarding integration demo

Status: approved by Tyler 2026-12-06 and built; see README.md. Deviation: approval is an HTTP route only (no `npm run approve` script).

**Purpose.** A small public demo that backs the "Integration & Workflow Acceleration"
service: one partner-onboarding workflow, end to end, built the way a production
integration should be (validated input, a human gate, idempotent provisioning, retries,
recovery, an audit trail). Synthetic data and local stub systems only.

## Stack: TypeScript on Node 24, zero runtime dependencies

TypeScript/Node is what Tyler ships most (the recruiting platform, the voice intake
assistant) and what most SaaS/fintech integration teams read. Node 24 runs `.ts` files
directly and ships `node:test`, `node:http` and `node:sqlite`, so the demo needs **no
`npm install`**: clone, `npm test`, `npm run demo`. That is what makes "under 5 minutes"
honest. (Python was the alternative; it would need a venv and pytest.)

## The workflow (one only)

1. **Intake.** `POST /signups` takes a partner sign-up event (`event_id`, company,
   contact, plan, callback URL). A hand-written schema check rejects bad input with
   field-level errors (422). Good input becomes normalized `partner` + `contact` records
   (trimmed, lower-cased email, E.164-style phone, ISO country code). State: `pending_approval`.
2. **Human approval.** An operator approves or rejects (`POST /signups/:id/approve`). State: `approved` → `provisioning`.
3. **Provisioning** to three simulated systems, in order: **CRM account → billing
   account → API key**. Each call carries an idempotency key `<request_id>:<system>`.
4. **Status back to the partner.** A signed webhook (HMAC, runtime-generated synthetic
   secret) to the partner's callback URL on every state change, plus a status page
   (`GET /status/:id`, HTML and JSON). State ends at `active` or `rejected`.

## Components

| Component | What it is |
|---|---|
| Intake API | `node:http` server; validation + normalization |
| Store | SQLite (`node:sqlite`): requests, provisioning steps, outbox, processed events, audit log. Unique constraints enforce idempotency |
| Workflow runner | Durable step runner: runs the next incomplete step, records each attempt, retries with exponential backoff + jitter (injectable clock, so tests run fast), parks the run as `blocked` when a step's retry budget is spent |
| Simulated systems | Three local HTTP stubs (CRM, billing, key issuer). Each honours `Idempotency-Key` like real payment APIs do, counts what it created, and takes fault injection: fail N times, time out, or **create then drop the response** |
| Notifier | Transactional outbox → webhook delivery with its own retries; a local stub receiver plays the partner |
| Audit trail | Append-only table: every transition, attempt, duplicate and operator action, with actor, time and correlation id. `npm run audit -- <id>` prints it |

```mermaid
flowchart LR
  P[Partner sign-up event] --> I[Intake API<br/>validate + normalize]
  I --> DB[(SQLite<br/>state · outbox · audit)]
  O[Operator] -->|approve| W[Workflow runner<br/>retries + backoff]
  DB --> W
  W -->|Idempotency-Key| CRM[CRM stub]
  W -->|Idempotency-Key| B[Billing stub]
  W -->|Idempotency-Key| K[API-key stub]
  DB --> N[Notifier / outbox] -->|signed webhook| PW[Partner webhook stub]
  DB --> S[Status page]
```

## Failure scenarios the demo shows (each is a test and a step in the demo script)

1. **Duplicate event.** The same `event_id` arrives twice (and concurrently): one request, the second gets the original id back, audit logs `duplicate_ignored`.
2. **Invalid input.** Missing/malformed fields → 422 with field errors; nothing provisioned.
3. **Transient failure.** Billing returns 503 twice → retried with backoff → succeeds; audit shows each attempt and delay.
4. **Lost response.** CRM creates the account but the response is dropped → the retry reuses the idempotency key → CRM returns the same account. CRM count stays 1.
5. **Dependency down mid-run.** Key issuer is down past the retry budget → run parks as `blocked` with CRM and billing done; the process is stopped and restarted; `resume` runs only the key step. Each system holds exactly one record.
6. **Double approval.** Approve sent twice → second is a no-op, audited.
7. **Partner webhook down.** Deliveries retry from the outbox; the status page is always correct.

## What done looks like

- New local git repo (this one) with this plan, the code, the tests and the README.
- `npm test` passes: scenarios 1–7 plus unit tests for validation, backoff and idempotency, each asserting stub record counts and audit entries.
- `npm run demo` prints a readable timeline of one happy run and scenarios 3–5.
- README opens with: what it solves, what it shows, run it in under 5 minutes, honest limits; then the Mermaid diagram.
- Independent review of the finished head before it is called done.
- No GitHub repo until Tyler says so.

## Honest limits (will be in the README)

Single process and SQLite, not a queue or a distributed system. At-least-once delivery
made safe by idempotency keys, not "exactly once". Stubs model a few real API behaviours,
not any vendor's API. Approval has no real authentication. No performance or scale
claims: nothing here is measured under load.

## Budget

About 3 working days: (1) store, intake, validation, approval, audit; (2) runner, stubs,
fault injection, resume; (3) webhooks, status page, tests, demo script, README.
Risk: LOW (new standalone repo, synthetic data, no external services, no spend).

Simplification check: is this overcomplicated? The outbox and the HTTP stubs are the
two places it could be. Both stay because "response lost after the remote write" and
"partner webhook down" only show up honestly over a real network boundary. Cut first
if time runs short: the HTML status page (keep JSON), and concurrent-duplicate testing
(keep sequential).
