import type { IncomingMessage, ServerResponse, Server } from 'node:http';

export type CallResult =
  | { kind: 'ok'; status: number; body: Record<string, unknown>; headers: Headers }
  | { kind: 'http_error'; status: number; body: unknown }
  | { kind: 'network_error'; message: string };

/** POST JSON with a hard timeout. Never throws: every outcome is a value. */
export async function postJson(
  url: string,
  body: unknown,
  headers: Record<string, string>,
  timeoutMs: number,
): Promise<CallResult> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const e = err as Error;
    if (e.name === 'TimeoutError') return { kind: 'network_error', message: `timed out after ${timeoutMs}ms` };
    return { kind: 'network_error', message: 'connection closed before a response' };
  }
  let parsed: unknown = null;
  try {
    const text = await res.text();
    parsed = text ? JSON.parse(text) : null;
  } catch {
    // A body that is not JSON is still a response; keep the status.
  }
  if (res.ok && typeof parsed === 'object' && parsed !== null) {
    return { kind: 'ok', status: res.status, body: parsed as Record<string, unknown>, headers: res.headers };
  }
  return { kind: 'http_error', status: res.status, body: parsed };
}

export async function readBody(req: IncomingMessage, limit = 64 * 1024): Promise<string | null> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) return null;
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = JSON.stringify(body, null, 2);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers });
  res.end(text);
}

export function listen(server: Server, port = 0): Promise<string> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      const addr = server.address();
      if (addr && typeof addr === 'object') resolve(`http://127.0.0.1:${addr.port}`);
      else reject(new Error('server has no address'));
    });
  });
}

export function closeServer(server: Server): Promise<void> {
  return new Promise((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });
}
