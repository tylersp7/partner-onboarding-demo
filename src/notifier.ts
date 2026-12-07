/**
 * Delivers queued partner webhooks from the outbox.
 *
 * At-least-once: a webhook may arrive more than once (for example if the
 * partner answered 200 but the response was lost), so each carries a stable
 * X-Webhook-Id for the partner to dedupe on. Webhooks for one signup are sent
 * in order: a failed one holds back the later ones for that signup.
 */
import type { Clock } from './clock.ts';
import { backoffDelay, type BackoffPolicy } from './backoff.ts';
import { postJson } from './http.ts';
import { signWebhook } from './signature.ts';
import type { Store } from './store.ts';

export interface NotifierOptions {
  store: Store;
  clock: Clock;
  retry: BackoffPolicy;
  timeoutMs: number;
  random?: () => number;
}

export class Notifier {
  private readonly o: NotifierOptions;
  private flushing: Promise<number> | null = null;

  constructor(o: NotifierOptions) {
    this.o = o;
  }

  /** Send every webhook that is due. Returns how many were delivered. */
  flush(): Promise<number> {
    if (!this.flushing) this.flushing = this.flushOnce().finally(() => (this.flushing = null));
    return this.flushing;
  }

  private async flushOnce(): Promise<number> {
    const { store, clock, retry } = this.o;
    const held = new Set<string>();
    let delivered = 0;

    for (const row of store.pendingOutbox()) {
      if (held.has(row.signup_id)) continue;
      if (row.next_attempt_at > clock.now()) {
        held.add(row.signup_id);
        continue;
      }
      const signup = store.getSignup(row.signup_id);
      if (!signup) continue;

      const timestamp = String(Math.floor(clock.now() / 1000));
      const res = await postJson(
        signup.callback_url,
        row.payload,
        {
          'X-Webhook-Id': row.event_id,
          'X-Webhook-Timestamp': timestamp,
          'X-Webhook-Signature': signWebhook(signup.webhook_secret, timestamp, row.payload),
        },
        this.o.timeoutMs,
      );
      const attempt = row.attempts + 1;

      if (res.kind === 'ok' || (res.kind === 'http_error' && res.status >= 200 && res.status < 300)) {
        store.tx(() => {
          store.markDelivered(row.id);
          store.audit(row.signup_id, 'notifier', 'webhook_delivered', { type: row.event_type, webhook_id: row.event_id, attempt });
        });
        delivered++;
        continue;
      }

      const error = res.kind === 'network_error' ? res.message : `HTTP ${res.status}`;
      held.add(row.signup_id);
      if (attempt >= retry.maxAttempts) {
        store.tx(() => {
          store.markDeliveryFailed(row.id, error, null);
          store.audit(row.signup_id, 'notifier', 'webhook_dead', { type: row.event_type, webhook_id: row.event_id, attempts: attempt, error });
        });
      } else {
        const delay = backoffDelay(attempt, retry, this.o.random);
        store.tx(() => {
          store.markDeliveryFailed(row.id, error, clock.now() + delay);
          store.audit(row.signup_id, 'notifier', 'webhook_retry_scheduled', { type: row.event_type, attempt, error, retry_in_ms: delay });
        });
      }
    }
    return delivered;
  }
}
