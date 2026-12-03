import type { Env } from './env';

export class HttpError extends Error {
  constructor(
    public readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

export function json(data: unknown, status = 200, headers?: HeadersInit): Response {
  const result = new Headers(headers);
  result.set('Content-Type', 'application/json; charset=utf-8');
  result.set('Cache-Control', 'no-store');
  return new Response(JSON.stringify(data), { status, headers: result });
}

/** Read a bounded JSON stream, including requests without Content-Length. */
export async function readJson(request: Request, maxBytes = 65_536): Promise<unknown> {
  if (!request.headers.get('Content-Type')?.toLowerCase().startsWith('application/json')) {
    throw new HttpError(415, 'JSON als Content-Type erforderlich.');
  }
  if (Number(request.headers.get('Content-Length')) > maxBytes) {
    throw new HttpError(413, 'Die Anfrage ist zu groß.');
  }
  const reader = request.body?.getReader();
  if (!reader) throw new HttpError(400, 'JSON-Anfrage fehlt.');
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      throw new HttpError(413, 'Die Anfrage ist zu groß.');
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  try {
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as unknown;
  } catch {
    throw new HttpError(400, 'Ungültiges JSON.');
  }
}

export function randomToken(): string {
  return toBase64url(crypto.getRandomValues(new Uint8Array(32)));
}

export async function hashToken(token: string): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function toBase64url(value: Uint8Array): string {
  return btoa(Array.from(value, (byte) => String.fromCharCode(byte)).join(''))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=/g, '');
}

export function fromBase64url(value: string): Uint8Array {
  return Uint8Array.from(atob(value.replace(/-/g, '+').replace(/_/g, '/')), (char) =>
    char.charCodeAt(0),
  );
}

/** Fail closed before issuing cookies when deployment identity is misconfigured.
 * This application deliberately uses the exact origin hostname as its RP ID;
 * parent-domain RP IDs would require public-suffix-list validation.
 */
export function validateAuthConfiguration(env: Pick<Env, 'ORIGIN' | 'RP_ID'>): void {
  let origin: URL;
  try {
    origin = new URL(env.ORIGIN);
  } catch {
    throw new HttpError(
      503,
      'Serverkonfiguration: ORIGIN muss eine vollständige HTTPS-Origin sein.',
    );
  }
  if (env.ORIGIN !== origin.origin || !['https:', 'http:'].includes(origin.protocol)) {
    throw new HttpError(
      503,
      'Serverkonfiguration: ORIGIN muss exakt Protokoll, Host und optional Port enthalten, ohne Pfad, Anmeldedaten oder Parameter.',
    );
  }
  const local = origin.hostname === 'localhost' || origin.hostname === '127.0.0.1';
  if (origin.protocol !== 'https:' && !local) {
    throw new HttpError(
      503,
      'Serverkonfiguration: HTTPS ist erforderlich. HTTP ist ausschließlich für localhost und 127.0.0.1 erlaubt.',
    );
  }
  const labels = origin.hostname.split('.');
  const validHostname =
    origin.hostname.length <= 253 &&
    labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label));
  if (!validHostname || env.RP_ID !== origin.hostname) {
    throw new HttpError(
      503,
      'Serverkonfiguration: RP_ID muss exakt dem Hostnamen von ORIGIN entsprechen, ohne Protokoll, Port oder Pfad.',
    );
  }
}

/** Cookie auth is same-origin only; Origin is mandatory for every API mutation. */
export function assertSameOrigin(request: Request, env: Pick<Env, 'ORIGIN'>): void {
  if (['GET', 'HEAD', 'OPTIONS'].includes(request.method)) return;
  if (request.headers.get('Origin') !== env.ORIGIN) {
    throw new HttpError(403, 'Diese Anfrage stammt nicht von der Anwendung.');
  }
  const site = request.headers.get('Sec-Fetch-Site');
  if (site && site !== 'same-origin' && site !== 'none') {
    throw new HttpError(403, 'Diese Anfrage stammt nicht von der Anwendung.');
  }
}

export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(400, 'Ein JSON-Objekt ist erforderlich.');
  }
  return value as Record<string, unknown>;
}

export function textField(value: unknown, label: string, maxLength = 100): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > maxLength) {
    throw new HttpError(400, `${label} ist ungültig (1–${maxLength} Zeichen).`);
  }
  return value.trim();
}
