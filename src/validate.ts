/**
 * Schema check and normalization for an incoming partner sign-up event.
 *
 * Hand-written (no schema library) so the rules are readable in one place.
 * Unknown fields are ignored, so partners can send newer payloads safely.
 */

export const PLANS = ['starter', 'growth', 'enterprise'] as const;
export type Plan = (typeof PLANS)[number];

export interface NormalizedSignup {
  eventId: string;
  submittedAt: string;
  partner: {
    legalName: string;
    /** ISO 3166-1 alpha-2 format (format only; not checked against the list). */
    country: string;
    website: string | null;
    plan: Plan;
  };
  contact: {
    name: string;
    email: string;
    /** "+" followed by 8–15 digits. */
    phone: string | null;
  };
  callbackUrl: string;
}

export interface FieldError {
  field: string;
  message: string;
}

export type ValidationResult =
  | { ok: true; value: NormalizedSignup }
  | { ok: false; errors: FieldError[] };

type Obj = Record<string, unknown>;

const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);
const collapse = (s: string) => s.trim().replace(/\s+/g, ' ');

export function validateSignup(input: unknown): ValidationResult {
  const errors: FieldError[] = [];
  const fail = (field: string, message: string) => {
    errors.push({ field, message });
    return null;
  };

  if (!isObj(input)) {
    return { ok: false, errors: [{ field: '(body)', message: 'must be a JSON object' }] };
  }

  const text = (field: string, value: unknown, min: number, max: number, required = true): string | null => {
    if (value === undefined || value === null || value === '') {
      return required ? fail(field, 'is required') : null;
    }
    if (typeof value !== 'string') return fail(field, 'must be a string');
    const v = collapse(value);
    if (v.length < min || v.length > max) return fail(field, `must be ${min}–${max} characters`);
    return v;
  };

  const url = (field: string, value: unknown, required: boolean): string | null => {
    const raw = text(field, value, 1, 2048, required);
    if (raw === null) return null;
    let u: URL;
    try {
      u = new URL(raw);
    } catch {
      return fail(field, 'must be an absolute URL');
    }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return fail(field, 'must use http or https');
    return u.toString();
  };

  // event_id: the partner's own id for this event; the idempotency key for intake.
  let eventId: string | null = null;
  if (typeof input.event_id !== 'string' || !/^[A-Za-z0-9_-]{8,64}$/.test(input.event_id)) {
    fail('event_id', 'is required: 8–64 letters, digits, "_" or "-"');
  } else {
    eventId = input.event_id;
  }

  let submittedAt: string | null = null;
  if (typeof input.submitted_at !== 'string' || Number.isNaN(Date.parse(input.submitted_at))) {
    fail('submitted_at', 'is required: an ISO 8601 date-time');
  } else {
    submittedAt = new Date(input.submitted_at).toISOString();
  }

  const company = isObj(input.company) ? input.company : (fail('company', 'is required: an object'), {});
  const legalName = text('company.legal_name', company.legal_name, 2, 120);

  let country: string | null = null;
  const rawCountry = text('company.country', company.country, 1, 8);
  if (rawCountry !== null) {
    if (!/^[A-Za-z]{2}$/.test(rawCountry)) fail('company.country', 'must be a two-letter country code');
    else country = rawCountry.toUpperCase();
  }
  const website = url('company.website', company.website, false);

  const contact = isObj(input.contact) ? input.contact : (fail('contact', 'is required: an object'), {});
  const contactName = text('contact.name', contact.name, 1, 120);

  let email: string | null = null;
  const rawEmail = text('contact.email', contact.email, 3, 254);
  if (rawEmail !== null) {
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail)) fail('contact.email', 'must be an email address');
    else email = rawEmail.toLowerCase();
  }

  let phone: string | null = null;
  const rawPhone = text('contact.phone', contact.phone, 1, 32, false);
  if (rawPhone !== null) {
    const compact = rawPhone.replace(/[\s().-]/g, '');
    if (!/^\+\d{8,15}$/.test(compact)) fail('contact.phone', 'must start with + and a country code, 8–15 digits');
    else phone = compact;
  }

  let plan: Plan | null = null;
  if (typeof input.plan !== 'string' || !(PLANS as readonly string[]).includes(input.plan.trim().toLowerCase())) {
    fail('plan', `must be one of: ${PLANS.join(', ')}`);
  } else {
    plan = input.plan.trim().toLowerCase() as Plan;
  }

  const callbackUrl = url('callback_url', input.callback_url, true);

  if (errors.length > 0) return { ok: false, errors };

  return {
    ok: true,
    value: {
      eventId: eventId!,
      submittedAt: submittedAt!,
      partner: { legalName: legalName!, country: country!, website, plan: plan! },
      contact: { name: contactName!, email: email!, phone },
      callbackUrl: callbackUrl!,
    },
  };
}
