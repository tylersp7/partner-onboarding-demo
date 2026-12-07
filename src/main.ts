/**
 * `npm start`: the whole stack on fixed local ports, for poking at with curl.
 * See README "Try it by hand". Stop with Ctrl-C.
 */
import { startStack } from './stack.ts';

// Five consecutive ports from BASE_PORT (default 4810): API, CRM, billing, API keys, partner.
const base = Number(process.env.BASE_PORT ?? 4810);
const stack = await startStack({
  ports: { api: base, crm: base + 1, billing: base + 2, api_keys: base + 3, partner: base + 4 },
  pumpMs: 500,
});

console.log(`Onboarding API      ${stack.apiUrl}
CRM stub            ${stack.stubs.crm.url}      (GET /_records, POST /_faults)
Billing stub        ${stack.stubs.billing.url}
API-key stub        ${stack.stubs.api_keys.url}
Partner webhook     ${stack.partner.callbackUrl}
Database            ${stack.dbPath}

Ctrl-C to stop.`);

stack.store.onAudit((e) => console.log(`[audit] ${e.at} ${e.signup_id ?? '-'} ${e.actor} ${e.action} ${JSON.stringify(e.detail)}`));

process.on('SIGINT', () => {
  void stack.close().then(() => process.exit(0));
});
