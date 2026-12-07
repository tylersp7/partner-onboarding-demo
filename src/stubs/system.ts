/**
 * A local stand-in for a downstream system (CRM, billing, API-key issuer).
 *
 * It behaves like many real APIs that support idempotency keys: the first
 * request with a key creates the resource; a repeat with the same key and
 * body replays the original response (header Idempotent-Replayed: true); the
 * same key with a different body is refused with 422.
 *
 * Faults can be injected to show how the workflow copes:
 *   error_503         answer 503 without doing anything
 *   reject_400        answer 400 (a permanent error)
 *   drop_after_create create the resource, then drop the connection
 *   slow_after_create create the resource, then answer too late
 *   setDown(true)     answer 503 to everything until setDown(false)
 */
import { createHash, randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { closeServer, listen, readBody, sendJson } from '../http.ts';

export type Fault = 'error_503' | 'reject_400' | 'drop_after_create' | 'slow_after_create';

export interface StubRecord {
  id: string;
  idempotencyKey: string;
  request: Record<string, unknown>;
  response: Record<string, unknown>;
}

export interface SystemStubOptions {
  name: string;
  path: string;
  idPrefix: string;
  /** Extra response fields for a new resource. */
  extra?: () => Record<string, unknown>;
  /** How long slow_after_create waits before answering. */
  slowMs?: number;
}

export class SystemStub {
  readonly name: string;
  readonly records: StubRecord[] = [];
  /** Every request received, faults included. */
  calls = 0;
  /** Requests answered from the idempotency cache. */
  replays = 0;
  /** Runs after a resource is created, before any response (used to crash the caller mid-call). */
  onCreate: ((rec: StubRecord) => Promise<void> | void) | null = null;
  url = '';

  private readonly o: SystemStubOptions;
  private readonly byKey = new Map<string, { bodyHash: string; rec: StubRecord }>();
  private faults: Fault[] = [];
  private down = false;
  private server: Server | null = null;

  constructor(o: SystemStubOptions) {
    this.o = o;
    this.name = o.name;
  }

  failNext(fault: Fault, times = 1): void {
    for (let i = 0; i < times; i++) this.faults.push(fault);
  }

  setDown(down: boolean): void {
    this.down = down;
  }

  clearFaults(): void {
    this.faults = [];
    this.down = false;
  }

  async start(port = 0): Promise<string> {
    this.server = createServer((req, res) => {
      void this.handle(req, res).catch(() => {
        if (!res.headersSent) sendJson(res, 500, { error: 'stub error' });
      });
    });
    this.url = await listen(this.server, port);
    return this.url;
  }

  async close(): Promise<void> {
    if (this.server) await closeServer(this.server);
    this.server = null;
  }

  private async handle(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse): Promise<void> {
    const raw = (await readBody(req)) ?? '';

    // Admin hook for manual exploring with `npm start`: POST /_faults {"fault":"error_503","times":2} or {"down":true}
    if (req.method === 'POST' && req.url === '/_faults') {
      const b = JSON.parse(raw || '{}') as { fault?: Fault; times?: number; down?: boolean; clear?: boolean };
      if (b.clear) this.clearFaults();
      if (typeof b.down === 'boolean') this.setDown(b.down);
      if (b.fault) this.failNext(b.fault, b.times ?? 1);
      return sendJson(res, 200, { queued: this.faults, down: this.down });
    }
    if (req.method === 'GET' && req.url === '/_records') {
      return sendJson(res, 200, { calls: this.calls, replays: this.replays, records: this.records.map((r) => r.response) });
    }
    if (req.method !== 'POST' || req.url !== this.o.path) return sendJson(res, 404, { error: 'not found' });

    this.calls++;
    if (this.down) return sendJson(res, 503, { error: `${this.name} unavailable` });
    const fault = this.faults.shift();
    if (fault === 'error_503') return sendJson(res, 503, { error: `${this.name} temporarily unavailable` });
    if (fault === 'reject_400') return sendJson(res, 400, { error: 'request rejected' });

    const key = req.headers['idempotency-key'];
    if (typeof key !== 'string' || key.length === 0) return sendJson(res, 400, { error: 'Idempotency-Key header is required' });

    let body: Record<string, unknown>;
    try {
      body = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      return sendJson(res, 400, { error: 'body must be JSON' });
    }
    const bodyHash = createHash('sha256').update(raw).digest('hex');

    const seen = this.byKey.get(key);
    if (seen) {
      if (seen.bodyHash !== bodyHash) return sendJson(res, 422, { error: 'Idempotency-Key reused with a different body' });
      this.replays++;
      return sendJson(res, 200, seen.rec.response, { 'Idempotent-Replayed': 'true' });
    }

    const id = `${this.o.idPrefix}_${String(this.records.length + 1).padStart(4, '0')}`;
    const response = { id, object: this.name, created: true, ...(this.o.extra ? this.o.extra() : {}) };
    const rec: StubRecord = { id, idempotencyKey: key, request: body, response };
    this.records.push(rec);
    this.byKey.set(key, { bodyHash, rec });
    if (this.onCreate) await this.onCreate(rec);

    if (fault === 'drop_after_create') {
      req.socket.destroy();
      return;
    }
    if (fault === 'slow_after_create') {
      await new Promise((r) => setTimeout(r, this.o.slowMs ?? 1500));
      if (req.socket.destroyed) return;
    }
    sendJson(res, 201, response);
  }
}

export function createSystemStubs(slowMs?: number): { crm: SystemStub; billing: SystemStub; api_keys: SystemStub } {
  return {
    crm: new SystemStub({ name: 'crm', path: '/accounts', idPrefix: 'acct', slowMs }),
    billing: new SystemStub({ name: 'billing', path: '/customers', idPrefix: 'cus', slowMs }),
    api_keys: new SystemStub({
      name: 'api_keys',
      path: '/keys',
      idPrefix: 'key',
      slowMs,
      extra: () => {
        // A fake, clearly-test secret. Real issuers show it once; the workflow keeps only last4.
        const secret = 'sk_test_' + randomBytes(12).toString('hex');
        return { secret, last4: secret.slice(-4) };
      },
    }),
  };
}
