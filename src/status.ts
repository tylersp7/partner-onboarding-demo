/** The partner-facing view of a signup: no internal errors, no secrets. */
import type { Store, SignupStatus, SystemName } from './store.ts';

const LABELS: Record<SignupStatus, string> = {
  pending_approval: 'Received: waiting for review',
  approved: 'Approved: setting up your account',
  provisioning: 'Approved: setting up your account',
  blocked: 'Approved: setup is delayed and our team will follow up',
  active: 'Active',
  rejected: 'Not approved',
};

const STEP_NAMES: Record<SystemName, string> = {
  crm: 'Partner account created',
  billing: 'Billing account set up',
  api_keys: 'API access issued',
};

export interface PartnerStatus {
  signup_id: string;
  company: string;
  status: SignupStatus;
  label: string;
  steps: Array<{ name: string; done: boolean }>;
  updates: Array<{ at: string; type: string; delivered: boolean; state: 'sent' | 'queued' | 'failed' }>;
  updated_at: string;
}

export function partnerStatus(store: Store, id: string): PartnerStatus | null {
  const s = store.getSignup(id);
  if (!s) return null;
  return {
    signup_id: s.id,
    company: s.legal_name,
    status: s.status,
    label: LABELS[s.status],
    steps: store.getSteps(id).map((st) => ({ name: STEP_NAMES[st.system], done: st.status === 'succeeded' })),
    updates: store.outboxFor(id).map((o) => ({
      at: o.created_at,
      type: o.event_type,
      delivered: o.status === 'delivered',
      state: o.status === 'delivered' ? 'sent' : o.status === 'dead' ? 'failed' : 'queued',
    })),
    updated_at: s.updated_at,
  };
}

const esc = (v: string) =>
  v.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

export function statusHtml(p: PartnerStatus): string {
  const steps = p.steps.map((s) => `<li class="${s.done ? 'done' : ''}">${s.done ? '✓' : '○'} ${esc(s.name)}</li>`).join('');
  const updates = p.updates
    .map((u) => `<tr><td>${esc(u.at)}</td><td>${esc(u.type)}</td><td>${u.state}</td></tr>`)
    .join('');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Onboarding status: ${esc(p.company)}</title>
<style>
 body{font:16px/1.5 system-ui,sans-serif;max-width:40rem;margin:2rem auto;padding:0 1rem;color:#1d2433}
 .badge{display:inline-block;padding:.2rem .6rem;border-radius:1rem;background:#eef1f6}
 ul{list-style:none;padding:0} li{color:#6b7385} li.done{color:#1d2433}
 table{border-collapse:collapse;width:100%;font-size:14px} td{border-top:1px solid #e3e7ee;padding:.3rem .4rem}
 small{color:#6b7385}
</style></head><body>
<h1>${esc(p.company)}</h1>
<p><span class="badge">${esc(p.label)}</span></p>
<ul>${steps}</ul>
<h2>Updates sent to you</h2>
<table>${updates || '<tr><td>None yet</td></tr>'}</table>
<p><small>Signup ${esc(p.signup_id)} · last change ${esc(p.updated_at)} · synthetic demo data</small></p>
</body></html>`;
}
