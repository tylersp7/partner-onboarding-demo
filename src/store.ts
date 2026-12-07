/**
 * Durable state in SQLite (Node's built-in node:sqlite).
 *
 * Every state change and its audit entries (and any outgoing webhook, via the
 * outbox table) are written in one transaction, so after a crash the database
 * never says "approved" without the matching audit entry and webhook.
 */
import { DatabaseSync } from 'node:sqlite';
import type { Clock } from './clock.ts';

export const SYSTEMS = ['crm', 'billing', 'api_keys'] as const;
export type SystemName = (typeof SYSTEMS)[number];

export type SignupStatus = 'pending_approval' | 'approved' | 'provisioning' | 'blocked' | 'active' | 'rejected';
export type StepStatus = 'pending' | 'succeeded' | 'failed';

export interface SignupRow {
  id: string;
  event_id: string;
  payload_hash: string;
  status: SignupStatus;
  legal_name: string;
  country: string;
  website: string | null;
  plan: string;
  contact_name: string;
  contact_email: string;
  contact_phone: string | null;
  callback_url: string;
  webhook_secret: string;
  submitted_at: string;
  created_at: string;
  updated_at: string;
  decided_by: string | null;
  decision_note: string | null;
  blocked_reason: string | null;
}

export interface StepRow {
  signup_id: string;
  system: SystemName;
  status: StepStatus;
  attempts: number;
  external_id: string | null;
  /** Non-secret facts about the created resource, as JSON. */
  external_detail: string | null;
  last_error: string | null;
  updated_at: string;
}

export interface OutboxRow {
  id: number;
  signup_id: string;
  event_id: string;
  event_type: string;
  payload: string;
  status: 'pending' | 'delivered' | 'dead';
  attempts: number;
  next_attempt_at: number;
  last_error: string | null;
  created_at: string;
  delivered_at: string | null;
}

export interface AuditEntry {
  seq: number;
  at: string;
  signup_id: string | null;
  actor: string;
  action: string;
  detail: Record<string, unknown>;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS signups (
  id             TEXT PRIMARY KEY,
  event_id       TEXT NOT NULL UNIQUE,      -- the partner's event id: intake idempotency
  payload_hash   TEXT NOT NULL,             -- same event id + different payload = conflict
  status         TEXT NOT NULL,
  legal_name     TEXT NOT NULL,
  country        TEXT NOT NULL,
  website        TEXT,
  plan           TEXT NOT NULL,
  contact_name   TEXT NOT NULL,
  contact_email  TEXT NOT NULL,
  contact_phone  TEXT,
  callback_url   TEXT NOT NULL,
  webhook_secret TEXT NOT NULL,
  submitted_at   TEXT NOT NULL,
  created_at     TEXT NOT NULL,
  updated_at     TEXT NOT NULL,
  decided_by     TEXT,
  decision_note  TEXT,
  blocked_reason TEXT
);
CREATE TABLE IF NOT EXISTS provisioning_steps (
  signup_id       TEXT NOT NULL REFERENCES signups(id),
  system          TEXT NOT NULL,
  status          TEXT NOT NULL,
  attempts        INTEGER NOT NULL DEFAULT 0,
  external_id     TEXT,
  external_detail TEXT,
  last_error      TEXT,
  updated_at      TEXT NOT NULL,
  PRIMARY KEY (signup_id, system)
);
CREATE TABLE IF NOT EXISTS outbox (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  signup_id       TEXT NOT NULL REFERENCES signups(id),
  event_id        TEXT NOT NULL UNIQUE,     -- sent as X-Webhook-Id so the partner can dedupe
  event_type      TEXT NOT NULL,
  payload         TEXT NOT NULL,
  status          TEXT NOT NULL,
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL,
  last_error      TEXT,
  created_at      TEXT NOT NULL,
  delivered_at    TEXT
);
CREATE TABLE IF NOT EXISTS audit_log (
  seq       INTEGER PRIMARY KEY AUTOINCREMENT,
  at        TEXT NOT NULL,
  signup_id TEXT,
  actor     TEXT NOT NULL,
  action    TEXT NOT NULL,
  detail    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS audit_by_signup ON audit_log(signup_id, seq);
CREATE INDEX IF NOT EXISTS outbox_pending ON outbox(status, id);
`;

export class Store {
  readonly db: DatabaseSync;
  readonly clock: Clock;
  private depth = 0;
  private pendingAudit: AuditEntry[] = [];
  private listeners: Array<(entry: AuditEntry) => void> = [];

  constructor(path: string, clock: Clock) {
    this.db = new DatabaseSync(path);
    this.clock = clock;
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
    this.db.exec(SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  nowIso(): string {
    return new Date(this.clock.now()).toISOString();
  }

  /** Called with each audit entry after its transaction commits. */
  onAudit(listener: (entry: AuditEntry) => void): void {
    this.listeners.push(listener);
  }

  /** Run fn in one transaction. Nested calls join the outer transaction. */
  tx<T>(fn: () => T): T {
    if (this.depth > 0) return fn();
    this.db.exec('BEGIN IMMEDIATE');
    this.depth = 1;
    try {
      const result = fn();
      this.db.exec('COMMIT');
      this.depth = 0;
      const committed = this.pendingAudit;
      this.pendingAudit = [];
      for (const entry of committed) for (const l of this.listeners) l(entry);
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      this.depth = 0;
      this.pendingAudit = [];
      throw err;
    }
  }

  // ── audit ────────────────────────────────────────────────────────────────

  audit(signupId: string | null, actor: string, action: string, detail: Record<string, unknown> = {}): void {
    this.tx(() => {
      const at = this.nowIso();
      const r = this.db
        .prepare('INSERT INTO audit_log (at, signup_id, actor, action, detail) VALUES (?, ?, ?, ?, ?)')
        .run(at, signupId, actor, action, JSON.stringify(detail));
      this.pendingAudit.push({ seq: Number(r.lastInsertRowid), at, signup_id: signupId, actor, action, detail });
    });
  }

  auditFor(signupId: string): AuditEntry[] {
    const rows = this.db
      .prepare('SELECT seq, at, signup_id, actor, action, detail FROM audit_log WHERE signup_id = ? ORDER BY seq')
      .all(signupId) as unknown as Array<Omit<AuditEntry, 'detail'> & { detail: string }>;
    return rows.map((r) => ({ ...r, detail: JSON.parse(r.detail) as Record<string, unknown> }));
  }

  allAudit(): AuditEntry[] {
    const rows = this.db
      .prepare('SELECT seq, at, signup_id, actor, action, detail FROM audit_log ORDER BY seq')
      .all() as unknown as Array<Omit<AuditEntry, 'detail'> & { detail: string }>;
    return rows.map((r) => ({ ...r, detail: JSON.parse(r.detail) as Record<string, unknown> }));
  }

  // ── signups ──────────────────────────────────────────────────────────────

  /** Returns false when a signup with this event_id already exists. */
  insertSignup(row: Omit<SignupRow, 'created_at' | 'updated_at' | 'decided_by' | 'decision_note' | 'blocked_reason'>): boolean {
    const now = this.nowIso();
    const r = this.db
      .prepare(
        `INSERT INTO signups (id, event_id, payload_hash, status, legal_name, country, website, plan,
           contact_name, contact_email, contact_phone, callback_url, webhook_secret, submitted_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(event_id) DO NOTHING`,
      )
      .run(
        row.id, row.event_id, row.payload_hash, row.status, row.legal_name, row.country, row.website, row.plan,
        row.contact_name, row.contact_email, row.contact_phone, row.callback_url, row.webhook_secret,
        row.submitted_at, now, now,
      );
    return Number(r.changes) === 1;
  }

  getSignup(id: string): SignupRow | undefined {
    return this.db.prepare('SELECT * FROM signups WHERE id = ?').get(id) as unknown as SignupRow | undefined;
  }

  getSignupByEvent(eventId: string): SignupRow | undefined {
    return this.db.prepare('SELECT * FROM signups WHERE event_id = ?').get(eventId) as unknown as SignupRow | undefined;
  }

  listSignupsWithStatus(statuses: SignupStatus[]): SignupRow[] {
    const marks = statuses.map(() => '?').join(', ');
    return this.db
      .prepare(`SELECT * FROM signups WHERE status IN (${marks}) ORDER BY created_at, id`)
      .all(...statuses) as unknown as SignupRow[];
  }

  /**
   * Compare-and-set on status: changes the row only if its status is one of
   * `from`. Returns whether it changed. This is what makes a second
   * "approve" click a no-op instead of a second provisioning run.
   */
  casStatus(
    id: string,
    from: SignupStatus[],
    to: SignupStatus,
    extra: Partial<Pick<SignupRow, 'decided_by' | 'decision_note' | 'blocked_reason'>> = {},
  ): boolean {
    const marks = from.map(() => '?').join(', ');
    const sets = ['status = ?', 'updated_at = ?'];
    const values: Array<string | null> = [to, this.nowIso()];
    for (const [k, v] of Object.entries(extra)) {
      sets.push(`${k} = ?`);
      values.push(v ?? null);
    }
    const r = this.db
      .prepare(`UPDATE signups SET ${sets.join(', ')} WHERE id = ? AND status IN (${marks})`)
      .run(...values, id, ...from);
    return Number(r.changes) === 1;
  }

  // ── provisioning steps ───────────────────────────────────────────────────

  createSteps(signupId: string): void {
    const now = this.nowIso();
    const stmt = this.db.prepare(
      `INSERT INTO provisioning_steps (signup_id, system, status, updated_at) VALUES (?, ?, 'pending', ?)
       ON CONFLICT DO NOTHING`,
    );
    for (const system of SYSTEMS) stmt.run(signupId, system, now);
  }

  getSteps(signupId: string): StepRow[] {
    const rows = this.db
      .prepare('SELECT * FROM provisioning_steps WHERE signup_id = ?')
      .all(signupId) as unknown as StepRow[];
    return SYSTEMS.map((s) => rows.find((r) => r.system === s)!).filter(Boolean);
  }

  getStep(signupId: string, system: SystemName): StepRow {
    return this.db
      .prepare('SELECT * FROM provisioning_steps WHERE signup_id = ? AND system = ?')
      .get(signupId, system) as unknown as StepRow;
  }

  /** Counts an attempt before the remote call, so a crash mid-call is still visible. */
  startAttempt(signupId: string, system: SystemName): number {
    this.db
      .prepare('UPDATE provisioning_steps SET attempts = attempts + 1, updated_at = ? WHERE signup_id = ? AND system = ?')
      .run(this.nowIso(), signupId, system);
    return this.getStep(signupId, system).attempts;
  }

  markStep(
    signupId: string,
    system: SystemName,
    status: StepStatus,
    fields: { externalId?: string; externalDetail?: Record<string, unknown>; lastError?: string | null } = {},
  ): void {
    this.db
      .prepare(
        `UPDATE provisioning_steps
           SET status = ?, external_id = COALESCE(?, external_id), external_detail = COALESCE(?, external_detail),
               last_error = ?, updated_at = ?
         WHERE signup_id = ? AND system = ?`,
      )
      .run(
        status,
        fields.externalId ?? null,
        fields.externalDetail ? JSON.stringify(fields.externalDetail) : null,
        fields.lastError ?? null,
        this.nowIso(),
        signupId,
        system,
      );
  }

  resetFailedSteps(signupId: string): number {
    const r = this.db
      .prepare(`UPDATE provisioning_steps SET status = 'pending', updated_at = ? WHERE signup_id = ? AND status = 'failed'`)
      .run(this.nowIso(), signupId);
    return Number(r.changes);
  }

  // ── outbox (webhooks to the partner) ─────────────────────────────────────

  enqueue(signupId: string, eventId: string, eventType: string, payload: unknown): void {
    this.db
      .prepare(
        `INSERT INTO outbox (signup_id, event_id, event_type, payload, status, next_attempt_at, created_at)
         VALUES (?, ?, ?, ?, 'pending', ?, ?)`,
      )
      .run(signupId, eventId, eventType, JSON.stringify(payload), this.clock.now(), this.nowIso());
  }

  pendingOutbox(): OutboxRow[] {
    return this.db.prepare(`SELECT * FROM outbox WHERE status = 'pending' ORDER BY id`).all() as unknown as OutboxRow[];
  }

  outboxFor(signupId: string): OutboxRow[] {
    return this.db.prepare('SELECT * FROM outbox WHERE signup_id = ? ORDER BY id').all(signupId) as unknown as OutboxRow[];
  }

  markDelivered(id: number): void {
    this.db
      .prepare(`UPDATE outbox SET status = 'delivered', attempts = attempts + 1, delivered_at = ?, last_error = NULL WHERE id = ?`)
      .run(this.nowIso(), id);
  }

  markDeliveryFailed(id: number, error: string, nextAttemptAt: number | null): void {
    this.db
      .prepare(
        `UPDATE outbox SET attempts = attempts + 1, last_error = ?,
           status = CASE WHEN ? IS NULL THEN 'dead' ELSE 'pending' END,
           next_attempt_at = COALESCE(?, next_attempt_at)
         WHERE id = ?`,
      )
      .run(error, nextAttemptAt, nextAttemptAt, id);
  }
}
