/**
 * HTTP API.
 *
 *   POST /signups                  partner submits a sign-up event
 *   GET  /status/:id               partner status page (HTML for browsers, JSON otherwise)
 *   POST /signups/:id/approve      operator: {"approver": "..."}
 *   POST /signups/:id/reject       operator: {"approver": "...", "reason": "..."}
 *   POST /signups/:id/resume       operator: {"operator": "..."} after a blocked run
 *   GET  /signups/:id/audit        operator: the audit trail
 *
 * Operator routes have no authentication in this demo (see README limits).
 */
import { createServer, type Server } from 'node:http';
import { readBody, sendJson } from './http.ts';
import { partnerStatus, statusHtml } from './status.ts';
import type { DecisionResult, Orchestrator } from './workflow.ts';

export function createApi(getOrchestrator: () => Orchestrator): Server {
  return createServer((req, res) => {
    void (async () => {
      const orch = getOrchestrator();
      const url = new URL(req.url ?? '/', 'http://localhost');
      const parts = url.pathname.split('/').filter(Boolean);

      if (req.method === 'POST' && url.pathname === '/signups') {
        const raw = await readBody(req);
        if (raw === null) return sendJson(res, 413, { error: 'body too large' });
        let body: unknown;
        try {
          body = JSON.parse(raw);
        } catch {
          return sendJson(res, 400, { error: 'body must be JSON' });
        }
        const r = orch.submit(body);
        switch (r.kind) {
          case 'invalid':
            return sendJson(res, 422, { error: 'validation failed', fields: r.errors });
          case 'conflict':
            return sendJson(res, 409, { error: 'event_id was already used with a different payload', signup_id: r.id });
          case 'duplicate':
            return sendJson(res, 200, { signup_id: r.id, status: r.status, duplicate: true, status_url: `/status/${r.id}` });
          case 'accepted':
            return sendJson(
              res,
              202,
              { signup_id: r.id, status: r.status, status_url: `/status/${r.id}`, webhook_secret: r.webhookSecret },
              { location: `/status/${r.id}` },
            );
        }
      }

      if (req.method === 'GET' && parts[0] === 'status' && parts.length === 2) {
        const p = partnerStatus(orch.store, parts[1]!);
        if (!p) return sendJson(res, 404, { error: 'not found' });
        if ((req.headers.accept ?? '').includes('text/html')) {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          return res.end(statusHtml(p));
        }
        return sendJson(res, 200, p);
      }

      if (parts[0] === 'signups' && parts.length === 3) {
        const id = parts[1]!;
        const action = parts[2];
        if (req.method === 'GET' && action === 'audit') {
          if (!orch.store.getSignup(id)) return sendJson(res, 404, { error: 'not found' });
          return sendJson(res, 200, { signup_id: id, audit: orch.store.auditFor(id) });
        }
        if (req.method === 'POST' && (action === 'approve' || action === 'reject' || action === 'resume')) {
          const raw = await readBody(req);
          let b: Record<string, unknown> = {};
          try {
            b = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
          } catch {
            return sendJson(res, 400, { error: 'body must be JSON' });
          }
          const who = action === 'resume' ? b.operator : b.approver;
          if (typeof who !== 'string' || who.trim().length === 0 || who.length > 80) {
            return sendJson(res, 422, { error: `${action === 'resume' ? 'operator' : 'approver'} is required` });
          }
          let r: DecisionResult;
          if (action === 'approve') r = orch.approve(id, who.trim());
          else if (action === 'resume') r = orch.resume(id, who.trim());
          else {
            if (typeof b.reason !== 'string' || b.reason.trim().length === 0) return sendJson(res, 422, { error: 'reason is required' });
            r = orch.reject(id, who.trim(), b.reason.trim().slice(0, 500));
          }
          if (r.kind === 'not_found') return sendJson(res, 404, { error: 'not found' });
          if (r.kind === 'ignored') return sendJson(res, 409, { error: `cannot ${action} in status ${r.status}`, status: r.status });
          return sendJson(res, 200, { signup_id: id, status: r.status });
        }
      }

      sendJson(res, 404, { error: 'not found' });
    })().catch(() => {
      if (!res.headersSent) sendJson(res, 500, { error: 'internal error' });
    });
  });
}
