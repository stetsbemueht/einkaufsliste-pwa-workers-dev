import { describe, expect, it } from 'vitest';
import worker from '../src/server/index';
import type { Env } from '../src/server/env';

const origin = 'https://einkaufsliste.example';
const env: Env = {
  ORIGIN: origin,
  RP_ID: 'einkaufsliste.example',
  DB: {
    prepare() {
      throw new Error('internal database secret must never be exposed');
    },
  } as unknown as D1Database,
  ASSETS: {
    fetch() {
      return Promise.resolve(
        new Response('<!doctype html><title>Einkaufsliste</title>', {
          headers: { 'Content-Type': 'text/html' },
        }),
      );
    },
  } as unknown as Fetcher,
};

describe('Autorisierung aller geschützten API-Endpunkte', () => {
  it.each([
    ['GET', '/api/me'],
    ['PATCH', '/api/me'],
    ['POST', '/api/auth/logout'],
    ['GET', '/api/passkeys'],
    ['DELETE', '/api/passkeys/example'],
    ['GET', '/api/sessions'],
    ['DELETE', '/api/sessions/example'],
    ['GET', '/api/admin/users'],
    ['PATCH', '/api/admin/users/example'],
    ['DELETE', '/api/admin/users/example/sessions'],
    ['GET', '/api/admin/invitations'],
    ['POST', '/api/admin/invitations'],
    ['DELETE', '/api/admin/invitations/example'],
    ['POST', '/api/admin/recovery'],
    ['GET', '/api/sync'],
    ['POST', '/api/sync'],
    ['POST', '/api/products/lookup'],
    ['GET', '/api/products/image?barcode=04006381333931'],
    ['GET', '/api/categories'],
    ['POST', '/api/categories'],
    ['PATCH', '/api/categories/example'],
    ['DELETE', '/api/categories/example'],
    ['GET', '/api/stores'],
    ['POST', '/api/stores'],
    ['PATCH', '/api/stores/example'],
    ['DELETE', '/api/stores/example'],
    ['GET', '/api/backup'],
    ['POST', '/api/backup/preview'],
    ['POST', '/api/backup/import'],
  ])('%s %s verweigert Zugriff ohne Sitzung', async (method, path) => {
    const response = await worker.fetch(
      new Request(`${origin}${path}`, {
        method,
        headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: method === 'POST' || method === 'PATCH' ? '{}' : undefined,
      }),
      env,
    );
    expect(response.status).toBe(401);
    expect(response.headers.get('Cache-Control')).toBe('no-store');
  });
});

describe('Worker-Sicherheitsgrenzen', () => {
  it('verweigert mutierende Requests mit fremder oder fehlender Origin vor jedem Datenbankzugriff', async () => {
    const cases: HeadersInit[] = [
      {},
      { Origin: 'https://evil.example' },
      { Origin: origin, 'Sec-Fetch-Site': 'cross-site' },
    ];
    for (const headers of cases) {
      const response = await worker.fetch(
        new Request(`${origin}/api/sync`, { method: 'POST', headers }),
        env,
      );
      expect(response.status).toBe(403);
      expect(response.headers.get('Access-Control-Allow-Origin')).toBeNull();
    }
  });

  it('liefert CSP, Frame-Schutz und sichere Browser-Header auch auf statischen Seiten', async () => {
    const response = await worker.fetch(new Request(`${origin}/`), env);
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Security-Policy')).toContain("default-src 'self'");
    expect(response.headers.get('Content-Security-Policy')).toContain("frame-ancestors 'none'");
    expect(response.headers.get('X-Frame-Options')).toBe('DENY');
    expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(response.headers.get('Referrer-Policy')).toBe('no-referrer');
    expect(response.headers.get('Strict-Transport-Security')).toContain('max-age=');
  });

  it('gibt interne Fehler ohne SQL, Secrets oder Stacktrace aus', async () => {
    const response = await worker.fetch(
      new Request(`${origin}/api/auth/login/options`, {
        method: 'POST',
        headers: { Origin: origin, 'Content-Type': 'application/json' },
        body: '{}',
      }),
      env,
    );
    expect(response.status).toBe(500);
    const body = await response.text();
    expect(body).toContain('Die Anfrage konnte nicht verarbeitet werden.');
    expect(body).not.toContain('secret');
    expect(body).not.toContain('SELECT');
    expect(body).not.toContain('Error:');
  });
});
