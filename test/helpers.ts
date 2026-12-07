import { FakeClock } from '../src/clock.ts';
import { startStack, type Stack, type StackOptions } from '../src/stack.ts';

/**
 * A stack with a fake clock (retry sleeps return at once but are recorded),
 * deterministic jitter, and short HTTP timeouts so timeout cases stay fast.
 */
export async function testStack(o: StackOptions = {}): Promise<Stack & { clock: FakeClock }> {
  const clock = new FakeClock();
  const stack = await startStack({
    clock,
    random: () => 0.5,
    requestTimeoutMs: 300,
    slowStubMs: 600,
    ...o,
  });
  return Object.assign(stack, { clock });
}

let seq = 0;

/** A valid synthetic sign-up event. Names and domains are reserved/example values. */
export function signupEvent(callbackUrl: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  seq++;
  return {
    event_id: `evt_test_${process.pid}_${seq}`,
    submitted_at: '2026-01-05T08:59:00Z',
    company: { legal_name: '  Example   Harbor Insurance Ltd ', country: 'gb', website: 'https://Harbor.Example.com' },
    contact: { name: 'Sam Example', email: 'Sam.Example@Example.com', phone: '+44 20 7946 0000' },
    plan: 'Growth',
    callback_url: callbackUrl,
    ...overrides,
  };
}

export async function api(stack: Stack, method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const res = await fetch(stack.apiUrl + path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, body: await res.json() };
}

/** Submit and approve one sign-up over HTTP, then wait for its run to finish. */
export async function submitAndApprove(stack: Stack, overrides: Record<string, unknown> = {}): Promise<string> {
  const sub = await api(stack, 'POST', '/signups', signupEvent(stack.partner.callbackUrl, overrides));
  if (sub.status !== 202) throw new Error(`submit failed: ${sub.status} ${JSON.stringify(sub.body)}`);
  const id = sub.body.signup_id as string;
  const ap = await api(stack, 'POST', `/signups/${id}/approve`, { approver: 'ops@example.test' });
  if (ap.status !== 200) throw new Error(`approve failed: ${ap.status}`);
  await stack.orchestrator.settle();
  return id;
}

export const actions = (stack: Stack, id: string): string[] => stack.store.auditFor(id).map((e) => e.action);

export const createdCounts = (stack: Stack) => ({
  crm: stack.stubs.crm.records.length,
  billing: stack.stubs.billing.records.length,
  api_keys: stack.stubs.api_keys.records.length,
});
