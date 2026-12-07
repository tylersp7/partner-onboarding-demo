/**
 * The onboarding workflow: intake → human approval → provisioning in three
 * downstream systems → active.
 *
 * Safety rules this file keeps:
 * - Intake is idempotent on the partner's event_id (unique constraint).
 * - Approval is a compare-and-set, so it can only start provisioning once.
 * - Every downstream call carries the idempotency key "<signup id>:<system>",
 *   so a retry after a lost response, a timeout or a crash returns the
 *   resource that was already created instead of creating a second one.
 * - A step that succeeded is never called again; a resumed run skips it.
 * - Each state change, its audit entries and its partner webhook (outbox row)
 *   commit together.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Clock } from './clock.ts';
import { backoffDelay, type BackoffPolicy } from './backoff.ts';
import { postJson, type CallResult } from './http.ts';
import { SYSTEMS, type SignupRow, type SignupStatus, type Store, type SystemName } from './store.ts';
import { validateSignup, type FieldError, type NormalizedSignup } from './validate.ts';

export interface OrchestratorOptions {
  store: Store;
  clock: Clock;
  systemUrls: Record<SystemName, string>;
  retry: BackoffPolicy;
  requestTimeoutMs: number;
  random?: () => number;
  /** Start provisioning right after approval (default true). */
  autoRun?: boolean;
}

export type SubmitResult =
  | { kind: 'accepted'; id: string; status: SignupStatus; webhookSecret: string }
  | { kind: 'duplicate'; id: string; status: SignupStatus }
  | { kind: 'conflict'; id: string }
  | { kind: 'invalid'; errors: FieldError[] };

export type DecisionResult =
  | { kind: 'not_found' }
  | { kind: 'changed'; status: SignupStatus }
  | { kind: 'ignored'; status: SignupStatus };

type Results = Partial<Record<SystemName, string>>;

interface StepSpec {
  label: string;
  path: string;
  body(s: SignupRow, prior: Results): Record<string, unknown>;
  /** Non-secret facts worth keeping from the response. */
  keep?(body: Record<string, unknown>): Record<string, unknown>;
}

export const STEP_SPECS: Record<SystemName, StepSpec> = {
  crm: {
    label: 'CRM account',
    path: '/accounts',
    body: (s) => ({
      company_name: s.legal_name,
      country: s.country,
      website: s.website,
      plan: s.plan,
      primary_contact: { name: s.contact_name, email: s.contact_email, phone: s.contact_phone },
    }),
  },
  billing: {
    label: 'billing account',
    path: '/customers',
    body: (s, prior) => ({
      crm_account_id: prior.crm,
      legal_name: s.legal_name,
      billing_email: s.contact_email,
      plan: s.plan,
    }),
  },
  api_keys: {
    label: 'API key',
    path: '/keys',
    body: (s, prior) => ({
      billing_customer_id: prior.billing,
      label: `${s.legal_name} (sandbox)`,
      scopes: ['partner.read', 'partner.write'],
    }),
    // The key secret is never stored or sent on: only its last 4 characters.
    keep: (b) => ({ key_hint: typeof b.last4 === 'string' ? `…${b.last4}` : null }),
  },
};

export class Orchestrator {
  readonly store: Store;
  private readonly clock: Clock;
  private readonly urls: Record<SystemName, string>;
  private readonly retry: BackoffPolicy;
  private readonly timeoutMs: number;
  private readonly random: () => number;
  private readonly autoRun: boolean;
  private readonly running = new Map<string, Promise<void>>();

  constructor(o: OrchestratorOptions) {
    this.store = o.store;
    this.clock = o.clock;
    this.urls = o.systemUrls;
    this.retry = o.retry;
    this.timeoutMs = o.requestTimeoutMs;
    this.random = o.random ?? Math.random;
    this.autoRun = o.autoRun ?? true;
  }

  // ── 1. intake ────────────────────────────────────────────────────────────

  submit(raw: unknown): SubmitResult {
    const v = validateSignup(raw);
    if (!v.ok) {
      const eventId = typeof (raw as { event_id?: unknown })?.event_id === 'string'
        ? String((raw as { event_id: string }).event_id).slice(0, 64)
        : null;
      // Field names and messages only: rejected input values are not copied into the audit log.
      this.store.audit(null, 'partner', 'signup_invalid', { event_id: eventId, errors: v.errors });
      return { kind: 'invalid', errors: v.errors };
    }
    const n = v.value;
    const hash = payloadHash(n);

    return this.store.tx((): SubmitResult => {
      const existing = this.store.getSignupByEvent(n.eventId);
      if (existing) {
        if (existing.payload_hash !== hash) {
          this.store.audit(existing.id, 'partner', 'duplicate_event_conflict', { event_id: n.eventId });
          return { kind: 'conflict', id: existing.id };
        }
        this.store.audit(existing.id, 'partner', 'duplicate_event_ignored', { event_id: n.eventId, current_status: existing.status });
        return { kind: 'duplicate', id: existing.id, status: existing.status };
      }

      const id = 'su_' + randomUUID().replaceAll('-', '').slice(0, 12);
      const webhookSecret = 'whsec_test_' + randomBytes(16).toString('hex');
      this.store.insertSignup({
        id,
        event_id: n.eventId,
        payload_hash: hash,
        status: 'pending_approval',
        legal_name: n.partner.legalName,
        country: n.partner.country,
        website: n.partner.website,
        plan: n.partner.plan,
        contact_name: n.contact.name,
        contact_email: n.contact.email,
        contact_phone: n.contact.phone,
        callback_url: n.callbackUrl,
        webhook_secret: webhookSecret,
        submitted_at: n.submittedAt,
      });
      this.store.createSteps(id);
      this.store.audit(id, 'partner', 'signup_received', {
        event_id: n.eventId,
        plan: n.partner.plan,
        country: n.partner.country,
        normalized_fields: normalizedFieldNames(n),
      });
      this.notify(id, 'signup.received', { status: 'pending_approval' });
      return { kind: 'accepted', id, status: 'pending_approval', webhookSecret };
    });
  }

  // ── 2. human approval ────────────────────────────────────────────────────

  approve(id: string, approver: string): DecisionResult {
    const result = this.decide(id, approver, 'approved', null);
    if (result.kind === 'changed' && this.autoRun) void this.run(id);
    return result;
  }

  reject(id: string, approver: string, reason: string): DecisionResult {
    return this.decide(id, approver, 'rejected', reason);
  }

  private decide(id: string, approver: string, to: 'approved' | 'rejected', note: string | null): DecisionResult {
    return this.store.tx((): DecisionResult => {
      const s = this.store.getSignup(id);
      if (!s) return { kind: 'not_found' };
      const changed = this.store.casStatus(id, ['pending_approval'], to, { decided_by: approver, decision_note: note });
      if (!changed) {
        this.store.audit(id, approver, to === 'approved' ? 'approve_ignored' : 'reject_ignored', {
          reason: 'already decided',
          current_status: s.status,
        });
        return { kind: 'ignored', status: s.status };
      }
      this.store.audit(id, approver, to === 'approved' ? 'signup_approved' : 'signup_rejected', note ? { reason: note } : {});
      this.notify(id, to === 'approved' ? 'signup.approved' : 'signup.rejected', { status: to, ...(note ? { reason: note } : {}) });
      return { kind: 'changed', status: to };
    });
  }

  // ── 3. provisioning ──────────────────────────────────────────────────────

  /** Operator action: retry a blocked run after the failing dependency is fixed. */
  resume(id: string, operator: string): DecisionResult {
    const result = this.store.tx((): DecisionResult => {
      const s = this.store.getSignup(id);
      if (!s) return { kind: 'not_found' };
      if (!this.store.casStatus(id, ['blocked'], 'approved', { blocked_reason: null })) {
        this.store.audit(id, operator, 'resume_ignored', { current_status: s.status });
        return { kind: 'ignored', status: s.status };
      }
      const reset = this.store.resetFailedSteps(id);
      this.store.audit(id, operator, 'resume_requested', { steps_reset: reset });
      return { kind: 'changed', status: 'approved' };
    });
    if (result.kind === 'changed') void this.run(id);
    return result;
  }

  /**
   * On worker start: pick up runs a previous process left unfinished
   * ("approved" or still "provisioning" when it stopped). Blocked runs wait
   * for an operator's resume.
   */
  resumeInterrupted(): string[] {
    const rows = this.store.listSignupsWithStatus(['approved', 'provisioning']);
    for (const r of rows) {
      this.store.audit(r.id, 'worker', 'run_picked_up_after_restart', { status_found: r.status });
      void this.run(r.id);
    }
    return rows.map((r) => r.id);
  }

  /** Start (or join) the provisioning run for one signup. */
  run(id: string): Promise<void> {
    const existing = this.running.get(id);
    if (existing) return existing;
    const p = this.runInner(id)
      .catch((err: unknown) => {
        // The row stays as it was (e.g. "provisioning"), so a worker restart picks it up.
        try {
          this.store.audit(id, 'worker', 'run_error', { error: err instanceof Error ? err.message : String(err) });
        } catch {
          // the database itself is unavailable; nothing more to record
        }
      })
      .finally(() => this.running.delete(id));
    this.running.set(id, p);
    return p;
  }

  /** Wait until no run is in flight. */
  async settle(): Promise<void> {
    while (this.running.size > 0) await Promise.allSettled([...this.running.values()]);
  }

  private async runInner(id: string): Promise<void> {
    const before = this.store.getSignup(id);
    if (!before) return;
    const claimed = this.store.tx(() => {
      if (!this.store.casStatus(id, ['approved', 'provisioning'], 'provisioning')) return false;
      this.store.audit(id, 'worker', 'provisioning_started', { resumed: before.status === 'provisioning' || this.store.getSteps(id).some((s) => s.attempts > 0) });
      return true;
    });
    if (!claimed) return;

    const signup = this.store.getSignup(id)!;
    const results: Results = {};
    const details: Record<string, unknown> = {};

    for (const system of SYSTEMS) {
      const step = this.store.getStep(id, system);
      if (step.status === 'succeeded' && step.external_id) {
        results[system] = step.external_id;
        Object.assign(details, step.external_detail ? JSON.parse(step.external_detail) : {});
        this.store.audit(id, 'worker', 'step_skipped_already_done', { system, external_id: step.external_id });
        continue;
      }
      const outcome = await this.provisionStep(signup, system, results);
      if (!outcome.ok) {
        this.store.tx(() => {
          if (!this.store.casStatus(id, ['provisioning'], 'blocked', { blocked_reason: outcome.reason })) return;
          this.store.audit(id, 'worker', 'provisioning_blocked', { system, reason: outcome.reason, needs: 'operator resume' });
          this.notify(id, 'signup.delayed', { status: 'blocked' });
        });
        return;
      }
      results[system] = outcome.externalId;
      Object.assign(details, outcome.kept);
    }

    this.store.tx(() => {
      if (!this.store.casStatus(id, ['provisioning'], 'active')) return;
      this.store.audit(id, 'worker', 'signup_active', { ...results, ...details });
      this.notify(id, 'signup.active', {
        status: 'active',
        crm_account_id: results.crm,
        billing_customer_id: results.billing,
        api_key_id: results.api_keys,
        ...details,
      });
    });
  }

  private async provisionStep(
    s: SignupRow,
    system: SystemName,
    prior: Results,
  ): Promise<{ ok: true; externalId: string; kept: Record<string, unknown> } | { ok: false; reason: string }> {
    const spec = STEP_SPECS[system];
    const key = `${s.id}:${system}`;
    const max = this.retry.maxAttempts;

    for (let attempt = 1; attempt <= max; attempt++) {
      const totalAttempts = this.store.startAttempt(s.id, system);
      const res = await postJson(
        this.urls[system] + spec.path,
        spec.body(s, prior),
        { 'Idempotency-Key': key, 'X-Correlation-Id': s.id },
        this.timeoutMs,
      );

      if (res.kind === 'ok' && typeof res.body.id === 'string') {
        const externalId = res.body.id;
        const kept = spec.keep ? spec.keep(res.body) : {};
        const replayed = res.headers.get('idempotent-replayed') === 'true';
        this.store.tx(() => {
          this.store.markStep(s.id, system, 'succeeded', { externalId, externalDetail: kept });
          this.store.audit(s.id, 'worker', 'step_succeeded', {
            system,
            attempt,
            total_attempts: totalAttempts,
            external_id: externalId,
            idempotent_replay: replayed,
            ...kept,
          });
        });
        return { ok: true, externalId, kept };
      }

      const error = describe(res);
      const retryable = res.kind === 'network_error' || (res.kind === 'http_error' && (res.status >= 500 || res.status === 429));
      if (!retryable) {
        this.failStep(s.id, system, 'step_failed_permanent', { system, attempt, error });
        return { ok: false, reason: `${spec.label}: ${error} (not retryable)` };
      }
      if (attempt === max) {
        this.failStep(s.id, system, 'step_retries_exhausted', { system, attempts: attempt, error });
        return { ok: false, reason: `${spec.label}: ${error} after ${attempt} attempts` };
      }
      const delay = backoffDelay(attempt, this.retry, this.random);
      this.store.tx(() => {
        this.store.markStep(s.id, system, 'pending', { lastError: error });
        this.store.audit(s.id, 'worker', 'step_attempt_failed', { system, attempt, error, retry_in_ms: delay });
      });
      await this.clock.sleep(delay);
    }
    /* c8 ignore next */
    return { ok: false, reason: 'unreachable' };
  }

  private failStep(id: string, system: SystemName, action: string, detail: Record<string, unknown>): void {
    this.store.tx(() => {
      this.store.markStep(id, system, 'failed', { lastError: String(detail.error) });
      this.store.audit(id, 'worker', action, detail);
    });
  }

  // ── 4. status back to the partner ────────────────────────────────────────

  /** Queue a partner webhook in the same transaction as the change it reports. */
  private notify(signupId: string, type: string, data: Record<string, unknown>): void {
    const eventId = 'whk_' + randomUUID().replaceAll('-', '').slice(0, 16);
    this.store.enqueue(signupId, eventId, type, {
      id: eventId,
      type,
      created_at: this.store.nowIso(),
      data: { signup_id: signupId, ...data },
    });
  }
}

function describe(res: CallResult): string {
  if (res.kind === 'network_error') return res.message;
  if (res.kind === 'ok') return `HTTP ${res.status} without an id`;
  const msg = (res.body as { error?: unknown } | null)?.error;
  return `HTTP ${res.status}${typeof msg === 'string' ? ` (${msg})` : ''}`;
}

function payloadHash(n: NormalizedSignup): string {
  return createHash('sha256').update(JSON.stringify(n)).digest('hex');
}

function normalizedFieldNames(n: NormalizedSignup): string[] {
  const names = ['partner.legal_name', 'partner.country', 'partner.plan', 'contact.name', 'contact.email', 'callback_url'];
  if (n.partner.website) names.push('partner.website');
  if (n.contact.phone) names.push('contact.phone');
  return names;
}
