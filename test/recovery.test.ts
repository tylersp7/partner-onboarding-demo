import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { describe, it } from 'node:test';
import { actions, api, createdCounts, signupEvent, submitAndApprove, testStack } from './helpers.ts';

const WORKER = fileURLToPath(new URL('../src/worker.ts', import.meta.url));

describe('recovery', () => {
  it('dependency down mid-run: blocks with CRM and billing done; after a restart, resume provisions only the API key', async () => {
    const stack = await testStack();
    try {
      stack.stubs.api_keys.setDown(true);
      const id = await submitAndApprove(stack);

      assert.equal(stack.store.getSignup(id)!.status, 'blocked');
      assert.match(String(stack.store.getSignup(id)!.blocked_reason), /API key: HTTP 503 .* after 4 attempts/);
      assert.deepEqual(stack.store.getSteps(id).map((s) => [s.system, s.status]), [
        ['crm', 'succeeded'],
        ['billing', 'succeeded'],
        ['api_keys', 'failed'],
      ]);
      assert.deepEqual(stack.clock.sleeps, [150, 300, 600]);

      // The partner sees "delayed", not an internal error.
      const status = await api(stack, 'GET', `/status/${id}`);
      assert.equal(status.body.status, 'blocked');
      assert.match(status.body.label, /delayed/);
      assert.equal(JSON.stringify(status.body).includes('503'), false);

      // Process restart: in-memory state is gone; only the database remains.
      stack.restart();
      assert.deepEqual(stack.orchestrator.resumeInterrupted(), [], 'blocked runs wait for an operator');

      const crmCalls = stack.stubs.crm.calls;
      const billingCalls = stack.stubs.billing.calls;
      stack.stubs.api_keys.setDown(false);
      const r = await api(stack, 'POST', `/signups/${id}/resume`, { operator: 'ops@example.test' });
      assert.equal(r.status, 200);
      await stack.orchestrator.settle();

      assert.equal(stack.store.getSignup(id)!.status, 'active');
      assert.equal(stack.stubs.crm.calls, crmCalls, 'CRM not called again');
      assert.equal(stack.stubs.billing.calls, billingCalls, 'billing not called again');
      assert.deepEqual(createdCounts(stack), { crm: 1, billing: 1, api_keys: 1 });

      const trail = actions(stack, id);
      assert.deepEqual(trail.slice(trail.indexOf('resume_requested')), [
        'resume_requested',
        'provisioning_started',
        'step_skipped_already_done',
        'step_skipped_already_done',
        'step_succeeded',
        'signup_active',
      ]);

      // A second resume does nothing.
      assert.equal((await api(stack, 'POST', `/signups/${id}/resume`, { operator: 'ops@example.test' })).status, 409);
    } finally {
      await stack.close();
    }
  });

  it('crash mid-call: the worker is SIGKILLed after billing created the account but before it answered; a new worker finishes with no duplicates', async () => {
    const stack = await testStack({ autoRun: false });
    try {
      const sub = await api(stack, 'POST', '/signups', signupEvent(stack.partner.callbackUrl));
      const id = sub.body.signup_id as string;
      assert.equal((await api(stack, 'POST', `/signups/${id}/approve`, { approver: 'ops@example.test' })).status, 200);
      assert.equal(stack.store.getSignup(id)!.status, 'approved');

      const env = {
        ...process.env,
        DB_PATH: stack.dbPath,
        CRM_URL: stack.stubs.crm.url,
        BILLING_URL: stack.stubs.billing.url,
        KEYS_URL: stack.stubs.api_keys.url,
      };

      // Worker 1: dies the moment billing has created the customer.
      const worker1 = spawn(process.execPath, [WORKER], { env, stdio: 'ignore' });
      const exited = once(worker1, 'exit');
      stack.stubs.billing.onCreate = async () => {
        worker1.kill('SIGKILL');
        await exited;
      };
      const [code, signal] = (await exited) as [number | null, string | null];
      stack.stubs.billing.onCreate = null;
      assert.equal(signal, 'SIGKILL');
      assert.equal(code, null);

      // What the dead worker left behind: CRM done, billing created remotely but not recorded locally.
      stack.restart();
      assert.equal(stack.store.getSignup(id)!.status, 'provisioning');
      assert.equal(stack.store.getStep(id, 'crm').status, 'succeeded');
      assert.equal(stack.store.getStep(id, 'billing').status, 'pending');
      assert.equal(stack.store.getStep(id, 'billing').attempts, 1);
      assert.equal(stack.stubs.billing.records.length, 1);

      // Worker 2: a fresh process picks the run up and finishes it.
      const worker2 = spawn(process.execPath, [WORKER], { env, stdio: ['ignore', 'pipe', 'inherit'] });
      let out = '';
      worker2.stdout.on('data', (d) => (out += d));
      const [code2] = (await once(worker2, 'exit')) as [number | null];
      assert.equal(code2, 0);
      assert.match(out, new RegExp(`${id} is active`));

      stack.restart();
      assert.equal(stack.store.getSignup(id)!.status, 'active');
      assert.deepEqual(createdCounts(stack), { crm: 1, billing: 1, api_keys: 1 });
      assert.equal(stack.stubs.billing.replays, 1, 'billing answered the retry from its idempotency cache');
      assert.equal(stack.stubs.crm.calls, 1, 'CRM was not called again');

      const trail = actions(stack, id);
      assert.ok(trail.includes('run_picked_up_after_restart'));
      const billingOk = stack.store.auditFor(id).find((e) => e.action === 'step_succeeded' && e.detail.system === 'billing')!;
      assert.equal(billingOk.detail.idempotent_replay, true);
      assert.equal(billingOk.detail.total_attempts, 2);
    } finally {
      await stack.close();
    }
  });
});

describe('run guards', () => {
  it('a run whose signup was finished elsewhere writes no second "active" audit entry or webhook', async () => {
    const stack = await testStack();
    try {
      // Simulates a second worker finishing the same signup while this run is mid-call.
      stack.stubs.api_keys.onCreate = () => {
        const [row] = stack.store.listSignupsWithStatus(['provisioning']);
        stack.store.casStatus(row!.id, ['provisioning'], 'active');
      };
      const id = await submitAndApprove(stack);
      stack.stubs.api_keys.onCreate = null;
      assert.equal(stack.store.getSignup(id)!.status, 'active');
      assert.equal(actions(stack, id).filter((a) => a === 'signup_active').length, 0);
      assert.equal(stack.store.outboxFor(id).filter((o) => o.event_type === 'signup.active').length, 0);
    } finally {
      await stack.close();
    }
  });

  it('a run that throws is audited and left for a worker restart, not an unhandled rejection', async () => {
    const stack = await testStack();
    try {
      stack.stubs.api_keys.setDown(true);
      const id = await submitAndApprove(stack);
      assert.equal(stack.store.getSignup(id)!.status, 'blocked');
      // Corrupt a stored step so the resumed run throws while reading it.
      stack.store.db.prepare(`UPDATE provisioning_steps SET external_detail = '{bad' WHERE signup_id = ? AND system = 'crm'`).run(id);
      stack.stubs.api_keys.setDown(false);
      assert.equal((await api(stack, 'POST', `/signups/${id}/resume`, { operator: 'ops@example.test' })).status, 200);
      await stack.orchestrator.settle();
      assert.equal(stack.store.getSignup(id)!.status, 'provisioning');
      const err = stack.store.auditFor(id).find((e) => e.action === 'run_error')!;
      assert.match(String(err.detail.error), /JSON/);
    } finally {
      await stack.close();
    }
  });
});

describe('partner webhooks', () => {
  it('partner endpoint down: deliveries retry with backoff, in order, and the status page stays correct', async () => {
    const stack = await testStack({ webhookRetry: { baseMs: 1000, maxMs: 60_000, maxAttempts: 6 } });
    try {
      stack.partner.setDown(true);
      const id = await submitAndApprove(stack);
      assert.equal(stack.store.getSignup(id)!.status, 'active');

      assert.equal(await stack.notifier.flush(), 0);
      // Only the first webhook was tried: later ones for this signup wait behind it.
      assert.equal(stack.partner.attempts, 1);
      const status = await api(stack, 'GET', `/status/${id}`);
      assert.equal(status.body.status, 'active');
      assert.deepEqual(status.body.updates.map((u: { delivered: boolean }) => u.delivered), [false, false, false]);

      stack.clock.advance(400);
      assert.equal(await stack.notifier.flush(), 0, 'not due yet');
      assert.equal(stack.partner.attempts, 1);

      stack.clock.advance(400); // 800ms: first retry was scheduled at 750ms (base 1000, jitter 0.5)
      assert.equal(await stack.notifier.flush(), 0);
      assert.equal(stack.partner.attempts, 2);

      stack.partner.setDown(false);
      stack.clock.advance(60_000);
      assert.equal(await stack.notifier.flush(), 3);
      assert.deepEqual(stack.partner.received.map((w) => w.type), ['signup.received', 'signup.approved', 'signup.active']);
      const retries = stack.store.auditFor(id).filter((e) => e.action === 'webhook_retry_scheduled');
      assert.deepEqual(retries.map((e) => e.detail.retry_in_ms), [750, 1500]);
    } finally {
      await stack.close();
    }
  });

  it('gives up after the retry budget and marks the webhook dead (audited); a forged webhook is refused by the partner', async () => {
    const stack = await testStack({ webhookRetry: { baseMs: 10, maxMs: 10, maxAttempts: 3 } });
    try {
      stack.partner.setDown(true);
      const sub = await api(stack, 'POST', '/signups', signupEvent(stack.partner.callbackUrl));
      const id = sub.body.signup_id as string;
      for (let i = 0; i < 3; i++) {
        await stack.notifier.flush();
        stack.clock.advance(10);
      }
      const row = stack.store.outboxFor(id)[0]!;
      assert.equal(row.status, 'dead');
      assert.equal(row.attempts, 3);
      assert.ok(actions(stack, id).includes('webhook_dead'));
      const page = await api(stack, 'GET', `/status/${id}`);
      assert.equal(page.body.updates[0].state, 'failed');

      stack.partner.setDown(false);
      const forged = await fetch(stack.partner.callbackUrl, {
        method: 'POST',
        headers: { 'x-webhook-id': 'whk_forged', 'x-webhook-timestamp': '1', 'x-webhook-signature': 'v1=00' },
        body: JSON.stringify({ id: 'whk_forged', type: 'signup.active', data: { signup_id: id } }),
      });
      assert.equal(forged.status, 401);
      assert.equal(stack.partner.badSignatures, 1);
    } finally {
      await stack.close();
    }
  });

  it('status page renders HTML for browsers, escaping partner-supplied text', async () => {
    const stack = await testStack();
    try {
      const sub = await api(stack, 'POST', '/signups', signupEvent(stack.partner.callbackUrl, {
        company: { legal_name: 'Example <script>alert(1)</script> Co', country: 'US' },
      }));
      const res = await fetch(`${stack.apiUrl}/status/${sub.body.signup_id}`, { headers: { accept: 'text/html' } });
      const html = await res.text();
      assert.match(res.headers.get('content-type') ?? '', /text\/html/);
      assert.match(html, /Received: waiting for review/);
      assert.equal(html.includes('<script>alert'), false);
      assert.match(html, /&lt;script&gt;/);
    } finally {
      await stack.close();
    }
  });
});
