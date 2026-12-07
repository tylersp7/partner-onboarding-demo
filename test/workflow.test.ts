import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, it } from 'node:test';
import type { Stack } from '../src/stack.ts';
import type { FakeClock } from '../src/clock.ts';
import { actions, api, createdCounts, signupEvent, submitAndApprove, testStack } from './helpers.ts';

type TestStack = Stack & { clock: FakeClock };

describe('onboarding workflow', () => {
  let stack: TestStack;
  before(async () => (stack = await testStack()));
  after(async () => stack.close());
  beforeEach(() => {
    for (const s of Object.values(stack.stubs)) s.clearFaults();
    stack.clock.sleeps.length = 0;
  });

  it('happy path: validated, approved, provisioned once in each system, partner told, every step audited', async () => {
    const before = createdCounts(stack);
    const id = await submitAndApprove(stack);

    const s = stack.store.getSignup(id)!;
    assert.equal(s.status, 'active');
    assert.equal(s.legal_name, 'Example Harbor Insurance Ltd');
    assert.equal(s.contact_email, 'sam.example@example.com');
    assert.equal(s.country, 'GB');

    const after = createdCounts(stack);
    assert.deepEqual(after, { crm: before.crm + 1, billing: before.billing + 1, api_keys: before.api_keys + 1 });

    // Data flows downstream: billing is linked to the CRM account, the key to the billing customer.
    const crm = stack.stubs.crm.records.at(-1)!;
    const billing = stack.stubs.billing.records.at(-1)!;
    assert.equal(billing.request.crm_account_id, crm.id);
    assert.equal(stack.stubs.api_keys.records.at(-1)!.request.billing_customer_id, billing.id);
    assert.equal(crm.idempotencyKey, `${id}:crm`);

    assert.deepEqual(actions(stack, id), [
      'signup_received',
      'signup_approved',
      'provisioning_started',
      'step_succeeded',
      'step_succeeded',
      'step_succeeded',
      'signup_active',
    ]);

    await stack.notifier.flush();
    const types = stack.partner.received.filter((w) => w.signup_id === id).map((w) => w.type);
    assert.deepEqual(types, ['signup.received', 'signup.approved', 'signup.active']);

    // The API key secret never leaves the key issuer: only its last 4 characters.
    const active = stack.partner.received.find((w) => w.signup_id === id && w.type === 'signup.active')!;
    assert.match(String(active.data.key_hint), /^…[0-9a-f]{4}$/);
    const everything = JSON.stringify([stack.store.auditFor(id), stack.store.outboxFor(id), stack.store.getSteps(id)]);
    const secret = String(stack.stubs.api_keys.records.at(-1)!.response.secret);
    assert.equal(everything.includes(secret), false, 'key secret must not be stored');
  });

  it('duplicate event: the same event_id twice (and concurrently) makes one signup', async () => {
    const event = signupEvent(stack.partner.callbackUrl);
    const first = await api(stack, 'POST', '/signups', event);
    const second = await api(stack, 'POST', '/signups', event);
    assert.equal(first.status, 202);
    assert.equal(second.status, 200);
    assert.equal(second.body.duplicate, true);
    assert.equal(second.body.signup_id, first.body.signup_id);
    assert.equal(second.body.webhook_secret, undefined, 'a replay does not hand out the secret again');

    const burst = signupEvent(stack.partner.callbackUrl);
    const results = await Promise.all(Array.from({ length: 5 }, () => api(stack, 'POST', '/signups', burst)));
    const ids = new Set(results.map((r) => r.body.signup_id));
    assert.equal(ids.size, 1);
    assert.deepEqual(results.map((r) => r.status).sort(), [200, 200, 200, 200, 202]);

    const id = first.body.signup_id as string;
    assert.deepEqual(actions(stack, id), ['signup_received', 'duplicate_event_ignored']);
  });

  it('duplicate event with a different payload is refused with 409', async () => {
    const event = signupEvent(stack.partner.callbackUrl);
    const first = await api(stack, 'POST', '/signups', event);
    const changed = await api(stack, 'POST', '/signups', { ...event, plan: 'enterprise' });
    assert.equal(changed.status, 409);
    assert.equal(stack.store.getSignup(first.body.signup_id)!.plan, 'growth');
    assert.ok(actions(stack, first.body.signup_id).includes('duplicate_event_conflict'));
  });

  it('invalid input: 422 with field errors, nothing stored or provisioned, rejection audited without values', async () => {
    const before = createdCounts(stack);
    const calls = stack.stubs.crm.calls;
    const bad = signupEvent(stack.partner.callbackUrl, { contact: { name: 'X', email: 'secret-looking@@nope' }, plan: 'gold' });
    const r = await api(stack, 'POST', '/signups', bad);
    assert.equal(r.status, 422);
    assert.deepEqual(r.body.fields.map((f: { field: string }) => f.field), ['contact.email', 'plan']);
    assert.equal(stack.store.getSignupByEvent(String(bad.event_id)), undefined);
    assert.deepEqual(createdCounts(stack), before);
    assert.equal(stack.stubs.crm.calls, calls);
    const entry = stack.store.allAudit().filter((e) => e.action === 'signup_invalid').at(-1)!;
    assert.equal(entry.detail.event_id, bad.event_id);
    assert.equal(JSON.stringify(entry).includes('secret-looking'), false);
  });

  it('transient failure: billing answers 503 twice, the run retries with growing backoff and succeeds', async () => {
    stack.stubs.billing.failNext('error_503', 2);
    const id = await submitAndApprove(stack);
    assert.equal(stack.store.getSignup(id)!.status, 'active');
    assert.equal(stack.store.getStep(id, 'billing').attempts, 3);
    // base 200ms, jitter fixed at 0.5: 150ms, then 300ms
    assert.deepEqual(stack.clock.sleeps, [150, 300]);
    const failures = stack.store.auditFor(id).filter((e) => e.action === 'step_attempt_failed');
    assert.deepEqual(failures.map((e) => [e.detail.system, e.detail.attempt, e.detail.retry_in_ms]), [
      ['billing', 1, 150],
      ['billing', 2, 300],
    ]);
  });

  it('lost response: the CRM creates the account but the connection drops; the retry gets the same account back', async () => {
    const before = stack.stubs.crm.records.length;
    stack.stubs.crm.failNext('drop_after_create');
    const id = await submitAndApprove(stack);
    assert.equal(stack.store.getSignup(id)!.status, 'active');
    assert.equal(stack.stubs.crm.records.length, before + 1, 'exactly one CRM account');
    const ok = stack.store.auditFor(id).find((e) => e.action === 'step_succeeded' && e.detail.system === 'crm')!;
    assert.equal(ok.detail.attempt, 2);
    assert.equal(ok.detail.idempotent_replay, true);
    assert.equal(ok.detail.external_id, stack.stubs.crm.records.at(-1)!.id);
  });

  it('timeout: the key issuer creates the key but answers too late; the retry does not issue a second key', async () => {
    const before = stack.stubs.api_keys.records.length;
    stack.stubs.api_keys.failNext('slow_after_create');
    const id = await submitAndApprove(stack);
    assert.equal(stack.store.getSignup(id)!.status, 'active');
    assert.equal(stack.stubs.api_keys.records.length, before + 1);
    const fail = stack.store.auditFor(id).find((e) => e.action === 'step_attempt_failed')!;
    assert.match(String(fail.detail.error), /timed out/);
  });

  it('a permanent error (400) blocks the run at once, without retries', async () => {
    stack.stubs.billing.failNext('reject_400');
    const id = await submitAndApprove(stack);
    assert.equal(stack.store.getSignup(id)!.status, 'blocked');
    assert.equal(stack.store.getStep(id, 'billing').attempts, 1);
    assert.deepEqual(stack.clock.sleeps, []);
    assert.ok(actions(stack, id).includes('step_failed_permanent'));
  });

  it('double approval: the second approve is a no-op and is audited', async () => {
    const sub = await api(stack, 'POST', '/signups', signupEvent(stack.partner.callbackUrl));
    const id = sub.body.signup_id as string;
    const [a, b] = await Promise.all([
      api(stack, 'POST', `/signups/${id}/approve`, { approver: 'ops-a@example.test' }),
      api(stack, 'POST', `/signups/${id}/approve`, { approver: 'ops-b@example.test' }),
    ]);
    await stack.orchestrator.settle();
    assert.deepEqual([a.status, b.status].sort(), [200, 409]);
    assert.equal(actions(stack, id).filter((x) => x === 'provisioning_started').length, 1);
    assert.equal(actions(stack, id).filter((x) => x === 'approve_ignored').length, 1);
    const reject = await api(stack, 'POST', `/signups/${id}/reject`, { approver: 'ops@example.test', reason: 'too late' });
    assert.equal(reject.status, 409);
  });

  it('rejection: no provisioning, partner is told', async () => {
    const before = createdCounts(stack);
    const sub = await api(stack, 'POST', '/signups', signupEvent(stack.partner.callbackUrl));
    const id = sub.body.signup_id as string;
    const r = await api(stack, 'POST', `/signups/${id}/reject`, { approver: 'ops@example.test', reason: 'Outside supported regions' });
    assert.equal(r.status, 200);
    assert.deepEqual(createdCounts(stack), before);
    await stack.notifier.flush();
    const types = stack.partner.received.filter((w) => w.signup_id === id).map((w) => w.type);
    assert.deepEqual(types, ['signup.received', 'signup.rejected']);
  });

  it('operator routes validate input and return 404 for unknown ids', async () => {
    assert.equal((await api(stack, 'POST', '/signups/su_nope/approve', { approver: 'ops@example.test' })).status, 404);
    assert.equal((await api(stack, 'POST', '/signups/su_nope/approve', {})).status, 422);
    assert.equal((await api(stack, 'GET', '/signups/su_nope/audit')).status, 404);
    const bad = await fetch(stack.apiUrl + '/signups', { method: 'POST', body: '{not json' });
    assert.equal(bad.status, 400);
  });
});
