/**
 * Wires the whole local stack: the three downstream stubs, the partner's
 * webhook endpoint, the store, the workflow, the notifier and the API.
 * Used by the demo, the tests and `npm start`.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { createApi } from './api.ts';
import type { BackoffPolicy } from './backoff.ts';
import { realClock, type Clock } from './clock.ts';
import { closeServer, listen } from './http.ts';
import { Notifier } from './notifier.ts';
import { Store, type SystemName } from './store.ts';
import { PartnerWebhookStub } from './stubs/partner.ts';
import { createSystemStubs, type SystemStub } from './stubs/system.ts';
import { Orchestrator } from './workflow.ts';

export interface StackOptions {
  dbPath?: string;
  clock?: Clock;
  random?: () => number;
  retry?: Partial<BackoffPolicy>;
  webhookRetry?: Partial<BackoffPolicy>;
  requestTimeoutMs?: number;
  slowStubMs?: number;
  autoRun?: boolean;
  /** Fixed ports for `npm start`; ephemeral when omitted. */
  ports?: { api: number; crm: number; billing: number; api_keys: number; partner: number };
  /** Flush the webhook outbox on a timer (ms). Off when omitted. */
  pumpMs?: number;
}

export const DEFAULT_RETRY: BackoffPolicy = { baseMs: 200, maxMs: 2000, maxAttempts: 4 };
export const DEFAULT_WEBHOOK_RETRY: BackoffPolicy = { baseMs: 500, maxMs: 30_000, maxAttempts: 6 };

export interface Stack {
  dbPath: string;
  apiUrl: string;
  stubs: Record<SystemName, SystemStub>;
  partner: PartnerWebhookStub;
  store: Store;
  orchestrator: Orchestrator;
  notifier: Notifier;
  /** Simulate a process restart: drop in-memory state, reopen the same database. */
  restart(): void;
  close(): Promise<void>;
}

export async function startStack(o: StackOptions = {}): Promise<Stack> {
  const clock = o.clock ?? realClock;
  const dbPath = o.dbPath ?? join(mkdtempSync(join(tmpdir(), 'onboarding-demo-')), 'demo.sqlite');
  const retry = { ...DEFAULT_RETRY, ...o.retry };
  const webhookRetry = { ...DEFAULT_WEBHOOK_RETRY, ...o.webhookRetry };
  const timeoutMs = o.requestTimeoutMs ?? 1000;

  const stubs = createSystemStubs(o.slowStubMs ?? timeoutMs + 500);
  await stubs.crm.start(o.ports?.crm);
  await stubs.billing.start(o.ports?.billing);
  await stubs.api_keys.start(o.ports?.api_keys);
  const systemUrls = { crm: stubs.crm.url, billing: stubs.billing.url, api_keys: stubs.api_keys.url };

  const build = () => {
    const store = new Store(dbPath, clock);
    const orchestrator = new Orchestrator({
      store, clock, systemUrls, retry, requestTimeoutMs: timeoutMs, random: o.random, autoRun: o.autoRun,
    });
    const notifier = new Notifier({ store, clock, retry: webhookRetry, timeoutMs, random: o.random });
    return { store, orchestrator, notifier };
  };

  let current = build();
  // The partner verifies with the secret it was given at sign-up.
  const partner = new PartnerWebhookStub((id) => current.store.getSignup(id)?.webhook_secret);
  await partner.start(o.ports?.partner);

  const api: Server = createApi(() => current.orchestrator);
  const apiUrl = await listen(api, o.ports?.api);

  let timer: NodeJS.Timeout | null = null;
  if (o.pumpMs) timer = setInterval(() => void current.notifier.flush().catch(() => {}), o.pumpMs);

  const stack: Stack = {
    dbPath,
    apiUrl,
    stubs,
    partner,
    get store() { return current.store; },
    get orchestrator() { return current.orchestrator; },
    get notifier() { return current.notifier; },
    restart() {
      current.store.close();
      current = build();
    },
    async close() {
      if (timer) clearInterval(timer);
      await current.orchestrator.settle();
      await closeServer(api);
      await partner.close();
      await Promise.all(Object.values(stubs).map((s) => s.close()));
      current.store.close();
    },
  };
  return stack;
}
