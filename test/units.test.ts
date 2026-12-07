import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { backoffDelay } from '../src/backoff.ts';
import { signWebhook, verifyWebhook } from '../src/signature.ts';
import { validateSignup } from '../src/validate.ts';

const valid = {
  event_id: 'evt_unit_0001',
  submitted_at: '2026-01-05T08:59:00+01:00',
  company: { legal_name: '  Example   Harbor Insurance Ltd ', country: 'gb', website: 'https://Harbor.Example.com' },
  contact: { name: 'Sam Example', email: 'Sam.Example@Example.com', phone: '+44 (20) 7946-0000' },
  plan: ' Growth ',
  callback_url: 'https://partner.example.com/hooks',
  some_future_field: 'ignored',
};

describe('validateSignup', () => {
  it('normalizes a valid event into partner and contact records', () => {
    const r = validateSignup(valid);
    assert.equal(r.ok, true);
    if (!r.ok) return;
    assert.deepEqual(r.value, {
      eventId: 'evt_unit_0001',
      submittedAt: '2026-01-05T07:59:00.000Z',
      partner: { legalName: 'Example Harbor Insurance Ltd', country: 'GB', website: 'https://harbor.example.com/', plan: 'growth' },
      contact: { name: 'Sam Example', email: 'sam.example@example.com', phone: '+442079460000' },
      callbackUrl: 'https://partner.example.com/hooks',
    });
  });

  it('reports every bad field at once, by path', () => {
    const r = validateSignup({
      event_id: 'x',
      submitted_at: 'yesterday',
      company: { legal_name: 'A', country: 'GBR', website: 'ftp://x.example' },
      contact: { name: '', email: 'not-an-email', phone: '12345' },
      plan: 'platinum',
      callback_url: 'nope',
    });
    assert.equal(r.ok, false);
    if (r.ok) return;
    assert.deepEqual(
      r.errors.map((e) => e.field),
      ['event_id', 'submitted_at', 'company.legal_name', 'company.country', 'company.website', 'contact.name', 'contact.email', 'contact.phone', 'plan', 'callback_url'],
    );
  });

  it('rejects a body that is not an object', () => {
    for (const body of [null, [], 'text', 42]) {
      const r = validateSignup(body);
      assert.equal(r.ok, false);
    }
  });

  it('treats website and phone as optional', () => {
    const r = validateSignup({ ...valid, company: { legal_name: 'Example Co', country: 'us' }, contact: { name: 'A', email: 'a@example.com' } });
    assert.equal(r.ok, true);
    if (r.ok) {
      assert.equal(r.value.partner.website, null);
      assert.equal(r.value.contact.phone, null);
    }
  });
});

describe('backoffDelay', () => {
  const policy = { baseMs: 200, maxMs: 2000, maxAttempts: 6 };

  it('doubles the ceiling per failed attempt and stays within [ceiling/2, ceiling]', () => {
    for (let attempt = 1; attempt <= 6; attempt++) {
      const ceiling = Math.min(2000, 200 * 2 ** (attempt - 1));
      assert.equal(backoffDelay(attempt, policy, () => 0), ceiling / 2);
      assert.equal(backoffDelay(attempt, policy, () => 0.999999), Math.round(ceiling / 2 + 0.999999 * (ceiling / 2)));
    }
  });

  it('never exceeds maxMs', () => {
    assert.equal(backoffDelay(20, policy, () => 0.999999), 2000);
  });
});

describe('webhook signatures', () => {
  it('verifies its own signature and rejects a tampered body', () => {
    const sig = signWebhook('whsec_test_x', '1767600000', '{"a":1}');
    assert.equal(verifyWebhook('whsec_test_x', '1767600000', '{"a":1}', sig), true);
    assert.equal(verifyWebhook('whsec_test_x', '1767600000', '{"a":2}', sig), false);
    assert.equal(verifyWebhook('whsec_test_other', '1767600000', '{"a":1}', sig), false);
  });
});
