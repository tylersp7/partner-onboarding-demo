/**
 * `npm run demo`: one readable run of the workflow against local stubs.
 *
 * Every line under a scenario heading is an audit-log entry, printed the
 * moment it is committed, so what you read is the audit trail itself.
 * Retry delays are real but short (base 150ms) so the whole run takes a few seconds.
 */
import { startStack, type Stack } from '../src/stack.ts';
import type { AuditEntry } from '../src/store.ts';

const color = process.stdout.isTTY && !process.env.NO_COLOR;
const c = (code: number, s: string) => (color ? `\x1b[${code}m${s}\x1b[0m` : s);
const dim = (s: string) => c(2, s);
const bold = (s: string) => c(1, s);
const green = (s: string) => c(32, s);
const red = (s: string) => c(31, s);
const yellow = (s: string) => c(33, s);

const t0 = Date.now();
const elapsed = () => ((Date.now() - t0) / 1000).toFixed(3).padStart(6) + 's';

const SUMMARIES: Record<string, (d: Record<string, unknown>) => string> = {
  signup_received: (d) => `normalized ${(d.normalized_fields as string[]).length} fields · plan ${d.plan} · country ${d.country}`,
  signup_invalid: (d) => red(`rejected: ${(d.errors as Array<{ field: string; message: string }>).map((e) => `${e.field} ${e.message}`).join('; ')}`),
  duplicate_event_ignored: (d) => yellow(`same event ${d.event_id} again → returned the existing signup, nothing new created`),
  signup_approved: () => green('approved'),
  approve_ignored: (d) => yellow(`second approval ignored (status is already ${d.current_status})`),
  provisioning_started: (d) => (d.resumed ? 'provisioning resumed' : 'provisioning started'),
  step_succeeded: (d) =>
    green(`${d.system} → ${d.external_id}`) +
    (d.idempotent_replay ? yellow(' (idempotent replay: the system already had it; no duplicate created)') : '') +
    (d.key_hint ? dim(` key ${d.key_hint}`) : '') +
    dim(` attempt ${d.attempt}`),
  step_attempt_failed: (d) => red(`${d.system} attempt ${d.attempt} failed: ${d.error}`) + dim(` → retry in ${d.retry_in_ms}ms`),
  step_retries_exhausted: (d) => red(`${d.system} still failing after ${d.attempts} attempts: ${d.error}`),
  step_failed_permanent: (d) => red(`${d.system} refused: ${d.error} (not retryable)`),
  provisioning_blocked: (d) => red(`run parked as BLOCKED at ${d.system}; waiting for an operator`),
  resume_requested: (d) => `operator resumed the run (${d.steps_reset} failed step reset)`,
  run_picked_up_after_restart: (d) => `picked up after restart (was ${d.status_found})`,
  step_skipped_already_done: (d) => dim(`${d.system} already done (${d.external_id}), not called again`),
  signup_active: () => green(bold('ACTIVE')),
  webhook_delivered: (d) => dim(`webhook ${d.type} delivered (attempt ${d.attempt})`),
  webhook_retry_scheduled: (d) => yellow(`webhook ${d.type} failed: ${d.error} → retry in ${d.retry_in_ms}ms`),
};

function printEntry(e: AuditEntry): void {
  const summary = SUMMARIES[e.action]?.(e.detail) ?? JSON.stringify(e.detail);
  console.log(`  ${dim(elapsed())}  ${(e.signup_id ?? '-').padEnd(15)} ${e.actor.padEnd(17)} ${summary}`);
}

const heading = (s: string) => console.log('\n' + bold(`── ${s} `.padEnd(78, '─')));
const say = (s: string) => console.log(`  ${dim(elapsed())}  ${c(36, '▶ ' + s)}`);

async function call(stack: Stack, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(stack.apiUrl + path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

function event(stack: Stack, n: number, name: string, extra: Record<string, unknown> = {}) {
  return {
    event_id: `evt_demo_${String(n).padStart(4, '0')}`,
    submitted_at: new Date().toISOString(),
    company: { legal_name: name, country: 'gb', website: 'https://partner.example.com' },
    contact: { name: 'Sam Example', email: 'Sam.Example@Example.com', phone: '+44 20 7946 0000' },
    plan: 'Growth',
    callback_url: stack.partner.callbackUrl,
    ...extra,
  };
}

const stack = await startStack({ retry: { baseMs: 150, maxMs: 1000, maxAttempts: 4 }, requestTimeoutMs: 400, slowStubMs: 700 });
let attached = stack.store;
attached.onAudit(printEntry);

console.log(bold('Partner onboarding demo') + dim('  (synthetic data, local stub systems, nothing leaves this machine)'));
console.log(dim(`  API ${stack.apiUrl} · CRM ${stack.stubs.crm.url} · billing ${stack.stubs.billing.url} · keys ${stack.stubs.api_keys.url}`));

// ── 1 ──────────────────────────────────────────────────────────────────────
heading('1. A partner signs up; flaky CRM and billing on the way');
say('partner POSTs a sign-up event');
const ev1 = event(stack, 1, '  Example Harbor   Insurance Ltd ');
const sub = await call(stack, 'POST', '/signups', ev1);
const id1 = sub.body.signup_id as string;
say(`partner's network retries the same event`);
await call(stack, 'POST', '/signups', ev1);

say('fault injected: CRM will create the account, then drop the connection');
stack.stubs.crm.failNext('drop_after_create');
say('fault injected: billing will answer 503 twice');
stack.stubs.billing.failNext('error_503', 2);

say('operator approves (and double-clicks)');
await Promise.all([
  call(stack, 'POST', `/signups/${id1}/approve`, { approver: 'ops@example.test' }),
  call(stack, 'POST', `/signups/${id1}/approve`, { approver: 'ops@example.test' }),
]);
await stack.orchestrator.settle();
say('partner webhook endpoint is down for the first delivery');
stack.partner.failNext(1);
await stack.notifier.flush();
await new Promise((r) => setTimeout(r, 600));
await stack.notifier.flush();

// ── 2 ──────────────────────────────────────────────────────────────────────
heading('2. Invalid input is rejected with field errors');
say('partner POSTs a sign-up with a bad email and an unknown plan');
const bad = await call(stack, 'POST', '/signups', event(stack, 2, 'Example Rivet Payments', {
  contact: { name: 'Alex Example', email: 'alex@@example' },
  plan: 'platinum',
}));
say(`API answered ${bad.status}: ${JSON.stringify(bad.body.fields)}`);

// ── 3 ──────────────────────────────────────────────────────────────────────
heading('3. The API-key issuer goes down mid-run; restart; resume');
const sub3 = await call(stack, 'POST', '/signups', event(stack, 3, 'Example Lantern Marketplace'));
const id3 = sub3.body.signup_id as string;
say('fault injected: API-key issuer is DOWN');
stack.stubs.api_keys.setDown(true);
await call(stack, 'POST', `/signups/${id3}/approve`, { approver: 'ops@example.test' });
await stack.orchestrator.settle();
const page = await call(stack, 'GET', `/status/${id3}`);
say(`partner status page says: "${page.body.label}"`);

say('the service process restarts (in-memory state is gone; the database remains)');
stack.restart();
attached = stack.store;
attached.onAudit(printEntry);
say('API-key issuer recovers; operator resumes the run');
stack.stubs.api_keys.setDown(false);
await call(stack, 'POST', `/signups/${id3}/resume`, { operator: 'ops@example.test' });
await stack.orchestrator.settle();
await stack.notifier.flush();

// ── summary ────────────────────────────────────────────────────────────────
heading('Result');
const active = stack.store.listSignupsWithStatus(['active']).length;
console.log(`  Active partners: ${active}`);
console.log('  ' + 'system'.padEnd(10) + 'calls'.padStart(7) + 'replays'.padStart(9) + 'records'.padStart(9));
let ok = true;
for (const s of Object.values(stack.stubs)) {
  console.log('  ' + s.name.padEnd(10) + String(s.calls).padStart(7) + String(s.replays).padStart(9) + String(s.records.length).padStart(9));
  if (s.records.length !== active) ok = false;
}
console.log(
  ok
    ? green(`  ✔ every system holds exactly one record per active partner, despite ${Object.values(stack.stubs).reduce((n, s) => n + s.calls, 0)} calls`)
    : red('  ✘ record counts do not match active partners'),
);
const partnerTypes = stack.partner.received.filter((w) => w.signup_id === id1).map((w) => w.type);
console.log(`  Webhooks the partner received for ${id1}: ${partnerTypes.join(' → ')}`);
console.log(`  Audit entries written: ${stack.store.allAudit().length}`);
console.log(dim(`\n  The database is kept for inspection: sqlite3 "${stack.dbPath}" "select * from audit_log"`));

await stack.close();
if (!ok) process.exit(1);
