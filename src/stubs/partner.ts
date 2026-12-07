/**
 * Plays the partner's webhook endpoint. It checks the signature, dedupes on
 * X-Webhook-Id (deliveries are at-least-once) and can be made to fail.
 */
import { createServer, type Server } from 'node:http';
import { closeServer, listen, readBody, sendJson } from '../http.ts';
import { verifyWebhook } from '../signature.ts';

export interface ReceivedWebhook {
  id: string;
  type: string;
  signup_id: string;
  data: Record<string, unknown>;
}

export class PartnerWebhookStub {
  readonly received: ReceivedWebhook[] = [];
  attempts = 0;
  duplicates = 0;
  badSignatures = 0;
  url = '';

  private readonly secretFor: (signupId: string) => string | undefined;
  private failCount = 0;
  private down = false;
  private readonly seen = new Set<string>();
  private server: Server | null = null;

  /** @param secretFor the signing secret the partner was given at sign-up */
  constructor(secretFor: (signupId: string) => string | undefined) {
    this.secretFor = secretFor;
  }

  failNext(times = 1): void {
    this.failCount += times;
  }

  setDown(down: boolean): void {
    this.down = down;
  }

  get callbackUrl(): string {
    return `${this.url}/webhooks/onboarding`;
  }

  async start(port = 0): Promise<string> {
    this.server = createServer((req, res) => {
      void (async () => {
        if (req.method !== 'POST' || req.url !== '/webhooks/onboarding') return sendJson(res, 404, { error: 'not found' });
        const raw = (await readBody(req)) ?? '';
        this.attempts++;
        if (this.down) return sendJson(res, 503, { error: 'partner endpoint down' });
        if (this.failCount > 0) {
          this.failCount--;
          return sendJson(res, 500, { error: 'partner endpoint error' });
        }
        let body: { id?: string; type?: string; data?: Record<string, unknown> };
        try {
          body = JSON.parse(raw);
        } catch {
          return sendJson(res, 400, { error: 'bad json' });
        }
        const signupId = String(body.data?.signup_id ?? '');
        const secret = this.secretFor(signupId);
        const ts = String(req.headers['x-webhook-timestamp'] ?? '');
        const sig = String(req.headers['x-webhook-signature'] ?? '');
        if (!secret || !verifyWebhook(secret, ts, raw, sig)) {
          this.badSignatures++;
          return sendJson(res, 401, { error: 'bad signature' });
        }
        const id = String(req.headers['x-webhook-id'] ?? body.id);
        if (this.seen.has(id)) {
          this.duplicates++;
          return sendJson(res, 200, { ok: true, duplicate: true });
        }
        this.seen.add(id);
        this.received.push({ id, type: String(body.type), signup_id: signupId, data: body.data ?? {} });
        sendJson(res, 200, { ok: true });
      })().catch(() => {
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
}
