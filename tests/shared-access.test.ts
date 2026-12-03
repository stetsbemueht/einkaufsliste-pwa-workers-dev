import { readFile } from 'node:fs/promises';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { verifyRegistrationResponse } from '@simplewebauthn/server';
import { authenticate, handleIdentity } from '../src/server/access';
import type { Env } from '../src/server/env';
import { hashToken, HttpError, randomToken } from '../src/server/security';
import { createSession } from '../src/server/session';
import { SHARED_USER_ID } from '../src/shared/access';

vi.mock('@simplewebauthn/server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@simplewebauthn/server')>();
  return { ...actual, verifyRegistrationResponse: vi.fn() };
});

const origin = 'https://shopping.example';
const setupToken = 'setup-token-for-future-passkey-registration';
let mf: Miniflare;
let env: Env;
let accessToken: string;
let credentialNumber: number;

beforeAll(async () => {
  mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: 'export default {fetch(){return new Response("ok")}}',
      d1Databases: ['DB'],
    }),
  );
  env = {
    DB: (await mf.getD1Database('DB')) as unknown as D1Database,
    ASSETS: {} as Fetcher,
    RP_ID: 'shopping.example',
    ORIGIN: origin,
  };
  for (const name of ['0001_initial.sql', '0003_auth_modes.sql']) {
    const migration = await readFile(new URL(`../migrations/${name}`, import.meta.url), 'utf8');
    const sql =
      name === '0001_initial.sql' ? migration.split('CREATE TABLE categories')[0] : migration;
    await env.DB.batch(
      sql
        .split(';')
        .map((part) => part.trim())
        .filter(Boolean)
        .map((part) => env.DB.prepare(part)),
    );
  }
});

afterAll(async () => mf?.dispose());

beforeEach(async () => {
  for (const table of [
    'auth_challenges',
    'sessions',
    'recovery_tokens',
    'invitations',
    'passkey_credentials',
    'users',
    'rate_limits',
  ]) {
    await env.DB.prepare(`DELETE FROM ${table}`).run();
  }
  await env.DB.prepare("DELETE FROM application_settings WHERE key='bootstrap_complete'").run();
  accessToken = randomToken();
  env.AUTH_MODE = 'shared-link';
  env.SHARED_ACCESS_TOKEN_HASH = await hashToken(accessToken);
  env.SETUP_TOKEN_HASH = await hashToken(setupToken);
  credentialNumber = 0;
  vi.mocked(verifyRegistrationResponse).mockImplementation(
    async () =>
      ({
        verified: true,
        registrationInfo: {
          credential: {
            id: `credential-${++credentialNumber}`,
            publicKey: new Uint8Array([1, 2, 3]),
            counter: 0,
            transports: ['internal'],
          },
        },
      }) as Awaited<ReturnType<typeof verifyRegistrationResponse>>,
  );
});

function request(
  path: string,
  body?: unknown,
  cookie?: string,
  method = 'POST',
  extraHeaders: Record<string, string> = {},
): Request {
  return new Request(`${origin}${path}`, {
    method,
    headers: {
      Origin: origin,
      'Content-Type': 'application/json',
      'CF-Connecting-IP': '192.0.2.17',
      ...(cookie ? { Cookie: cookie } : {}),
      ...extraHeaders,
    },
    body: ['GET', 'DELETE', 'HEAD'].includes(method) ? undefined : JSON.stringify(body ?? {}),
  });
}

async function call(
  path: string,
  body?: unknown,
  cookie?: string,
  method = 'POST',
  extraHeaders: Record<string, string> = {},
): Promise<Response> {
  try {
    return (
      (await handleIdentity(request(path, body, cookie, method, extraHeaders), env)) ??
      new Response('', { status: 404 })
    );
  } catch (error) {
    if (error instanceof HttpError) return new Response(error.message, { status: error.status });
    throw error;
  }
}

function cookie(response: Response, kind = 'session'): string {
  return (
    response.headers.get('set-cookie')?.match(new RegExp(`(__Host-einkauf_${kind}=[^;]+)`))?.[1] ??
    ''
  );
}

async function login(): Promise<{ response: Response; cookie: string; sessionId: string }> {
  const response = await call('/api/auth/shared-login', { token: accessToken });
  expect(response.status).toBe(200);
  const body = (await response.clone().json()) as { user: { sessionId: string } };
  return { response, cookie: cookie(response), sessionId: body.user.sessionId };
}

async function register(flow: 'setup' | 'invite', token: string, name: string): Promise<Response> {
  const options = await call('/api/auth/register/options', { flow, token, name });
  expect(options.status).toBe(200);
  return call('/api/auth/register/verify', { response: {} }, cookie(options, 'challenge'));
}

describe('privater Zugang ohne Passkeys', () => {
  it('bestätigt den privaten Link nur für angemeldete Geräte ohne neue Sitzung oder Tokenantwort', async () => {
    const session = await login();
    const sessionsBefore = await env.DB.prepare('SELECT * FROM sessions ORDER BY id').all();
    const usersBefore = await env.DB.prepare('SELECT * FROM users ORDER BY id').all();
    const hashBefore = env.SHARED_ACCESS_TOKEN_HASH;
    const response = await call('/api/access/verify', { token: accessToken }, session.cookie);
    expect(response.status).toBe(200);
    expect(response.headers.get('set-cookie')).toBeNull();
    const body = await response.text();
    expect(JSON.parse(body)).toEqual({ valid: true });
    expect(body).not.toContain(accessToken);
    expect(body).not.toContain(hashBefore);
    expect(env.SHARED_ACCESS_TOKEN_HASH).toBe(hashBefore);
    expect((await env.DB.prepare('SELECT * FROM sessions ORDER BY id').all()).results).toEqual(
      sessionsBefore.results,
    );
    expect((await env.DB.prepare('SELECT * FROM users ORDER BY id').all()).results).toEqual(
      usersBefore.results,
    );
  });

  it('verlangt für die Linkprüfung eine aktive Sitzung und schützt den Token vor falscher Herkunft', async () => {
    expect((await call('/api/access/verify', { token: accessToken })).status).toBe(401);
    const session = await login();
    const invalidOrigins: Record<string, string>[] = [
      { Origin: 'https://evil.example' },
      { Origin: '' },
      { 'Sec-Fetch-Site': 'cross-site' },
    ];
    for (const extraHeaders of invalidOrigins) {
      const response = await call(
        '/api/access/verify',
        { token: accessToken },
        session.cookie,
        'POST',
        extraHeaders,
      );
      expect(response.status).toBe(403);
      expect(await response.text()).not.toContain(accessToken);
    }
    await call('/api/auth/logout', {}, session.cookie);
    expect((await call('/api/access/verify', { token: accessToken }, session.cookie)).status).toBe(
      401,
    );
  });

  it('weist falsche Links, ungültige Nutzdaten, Methoden und den Passkey-Modus bei der Linkprüfung ab', async () => {
    const session = await login();
    for (const invalid of ['invalid', randomToken(), null, 123]) {
      const response = await call('/api/access/verify', { token: invalid }, session.cookie);
      expect(response.status).toBe(403);
      const text = await response.text();
      expect(text).toBe('Der private Zugangslink ist ungültig oder wurde ersetzt.');
      expect(text).not.toContain(accessToken);
    }
    expect((await call('/api/access/verify', [], session.cookie)).status).toBe(400);
    const malformed = new Request(`${origin}/api/access/verify`, {
      method: 'POST',
      headers: { Origin: origin, Cookie: session.cookie, 'Content-Type': 'application/json' },
      body: '{',
    });
    await expect(handleIdentity(malformed, env)).rejects.toMatchObject({ status: 400 });
    expect(
      (await call('/api/access/verify', { token: accessToken }, session.cookie, 'GET')).status,
    ).toBe(405);
    expect(
      (
        await call('/api/access/verify', { token: accessToken }, session.cookie, 'POST', {
          'Content-Type': 'text/plain',
        })
      ).status,
    ).toBe(415);
    env.AUTH_MODE = 'passkey';
    expect((await call('/api/access/verify', { token: accessToken }, session.cookie)).status).toBe(
      404,
    );
  });

  it('prüft nach einer Linkrotation weder alte Sitzungen noch den ersetzten Zugangslink positiv', async () => {
    const previous = await login();
    const oldToken = accessToken;
    accessToken = randomToken();
    env.SHARED_ACCESS_TOKEN_HASH = await hashToken(accessToken);
    expect((await call('/api/access/verify', { token: accessToken }, previous.cookie)).status).toBe(
      401,
    );
    expect((await call('/api/access/verify', { token: oldToken }, previous.cookie)).status).toBe(
      401,
    );
    const current = await login();
    expect((await call('/api/access/verify', { token: oldToken }, current.cookie)).status).toBe(
      403,
    );
    expect((await call('/api/access/verify', { token: accessToken }, current.cookie)).status).toBe(
      200,
    );
  });

  it('begrenzt die Linkprüfung getrennt von Anmeldungen dauerhaft auf 15 Versuche pro Gerät-IP und Haushalt', async () => {
    const session = await login();
    for (let attempt = 0; attempt < 15; attempt++) {
      expect((await call('/api/access/verify', { token: 'wrong' }, session.cookie)).status).toBe(
        403,
      );
    }
    expect((await call('/api/access/verify', { token: accessToken }, session.cookie)).status).toBe(
      429,
    );
    expect((await login()).response.status).toBe(200);
    expect(
      (
        await call('/api/access/verify', { token: accessToken }, session.cookie, 'POST', {
          'CF-Connecting-IP': '192.0.2.18',
        })
      ).status,
    ).toBe(200);
    await env.DB.prepare('UPDATE rate_limits SET window_end=0').run();
    expect((await call('/api/access/verify', { token: accessToken }, session.cookie)).status).toBe(
      200,
    );
  });

  it('meldet den Modus öffentlich und bleibt ohne Konfiguration beim bisherigen Passkey-Zugang', async () => {
    expect(await (await call('/api/access', undefined, undefined, 'GET')).json()).toEqual({
      mode: 'shared-link',
    });
    expect((await call('/api/access')).status).toBe(405);
    delete env.AUTH_MODE;
    expect(await (await call('/api/access', undefined, undefined, 'GET')).json()).toEqual({
      mode: 'passkey',
    });
    expect((await call('/api/auth/shared-login', { token: accessToken })).status).toBe(404);
    await expect(
      authenticate(request('/api/items', undefined, undefined, 'GET'), env),
    ).rejects.toMatchObject({ status: 401 });
  });

  it('schließt bei falschem Modus oder fehlendem Hash und erlaubt keinen anonymen Datenzugriff', async () => {
    await expect(
      authenticate(request('/api/items', undefined, undefined, 'GET'), env),
    ).rejects.toMatchObject({ status: 401 });
    env.AUTH_MODE = 'public';
    expect((await call('/api/access', undefined, undefined, 'GET')).status).toBe(503);
    await expect(authenticate(request('/api/items'), env)).rejects.toMatchObject({ status: 503 });
    env.AUTH_MODE = 'shared-link';
    for (const invalid of [undefined, accessToken, '0'.repeat(63)]) {
      env.SHARED_ACCESS_TOKEN_HASH = invalid;
      expect((await call('/api/auth/shared-login', { token: accessToken })).status).toBe(503);
      await expect(authenticate(request('/api/items'), env)).rejects.toMatchObject({ status: 503 });
    }
  });

  it('prüft Herkunft, JSON und Token vor dem Anlegen eines Zugangs', async () => {
    expect(
      (
        await call('/api/auth/shared-login', { token: accessToken }, undefined, 'POST', {
          Origin: 'https://evil.example',
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call('/api/auth/shared-login', { token: accessToken }, undefined, 'POST', {
          Origin: '',
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call('/api/auth/shared-login', { token: accessToken }, undefined, 'POST', {
          'Sec-Fetch-Site': 'cross-site',
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call('/api/auth/shared-login', { token: accessToken }, undefined, 'POST', {
          'Content-Type': 'text/plain',
        })
      ).status,
    ).toBe(415);
    expect((await call('/api/auth/shared-login', { token: 'invalid' })).status).toBe(403);
    expect((await call('/api/auth/shared-login', { token: randomToken() })).status).toBe(403);
    expect(
      (await call('/api/auth/shared-login', { token: accessToken }, undefined, 'GET')).status,
    ).toBe(405);
    expect(
      (await env.DB.prepare('SELECT COUNT(*) AS n FROM users').first<{ n: number }>())?.n,
    ).toBe(0);
  });

  it('erstellt sichere erneuerbare Cookies und speichert nur Hashes bei einem begrenzten Haushaltskonto', async () => {
    const first = await login();
    const second = await login();
    expect(first.cookie).not.toBe(second.cookie);
    expect(first.response.headers.get('set-cookie')).toContain('HttpOnly');
    expect(first.response.headers.get('set-cookie')).toContain('SameSite=Strict');
    expect(first.response.headers.get('set-cookie')).toContain('Secure');
    expect(first.response.headers.get('set-cookie')).toContain('Max-Age=2592000');
    expect(await first.response.json()).toEqual({
      user: {
        id: SHARED_USER_ID,
        name: 'Gemeinsam',
        role: 'admin',
        sessionId: first.sessionId,
        authMode: 'shared-link',
      },
    });
    const user = await env.DB.prepare('SELECT id,role FROM users').first();
    expect(user).toEqual({ id: SHARED_USER_ID, role: 'member' });
    const rows = await env.DB.prepare(
      'SELECT token_hash,auth_method,provider_hash FROM sessions',
    ).all();
    expect(rows.results).toHaveLength(2);
    for (const row of rows.results) {
      expect(row.auth_method).toBe('shared-link');
      expect(row.provider_hash).toBe(env.SHARED_ACCESS_TOKEN_HASH);
      expect(row.token_hash).toMatch(/^[a-f0-9]{64}$/);
      expect(JSON.stringify(row)).not.toContain(accessToken);
      expect(JSON.stringify(row)).not.toContain(first.cookie.split('=')[1]);
    }
    expect(
      (await authenticate(request('/api/items', undefined, first.cookie, 'GET'), env)).role,
    ).toBe('admin');
  });

  it('hält Passkey-Verwaltung und Personenverwaltung auch bei angemeldetem Haushalt geschlossen', async () => {
    const session = await login();
    for (const [path, method] of [
      ['/api/auth/register/options', 'POST'],
      ['/api/auth/register/verify', 'POST'],
      ['/api/auth/login/options', 'POST'],
      ['/api/auth/login/verify', 'POST'],
      ['/api/passkeys', 'GET'],
      ['/api/passkeys/example', 'DELETE'],
      ['/api/admin/users', 'GET'],
      ['/api/admin/users/example', 'PATCH'],
      ['/api/admin/users/example/sessions', 'DELETE'],
      ['/api/admin/invitations', 'GET'],
      ['/api/admin/invitations', 'POST'],
      ['/api/admin/invitations/example', 'DELETE'],
      ['/api/admin/recovery', 'POST'],
    ]) {
      expect((await call(path, {}, session.cookie, method)).status, `${method} ${path}`).toBe(404);
    }
    expect(
      (await env.DB.prepare('SELECT COUNT(*) AS n FROM auth_challenges').first<{ n: number }>())?.n,
    ).toBe(0);
  });

  it('trennt Sitzungen beider Anmeldearten und bewahrt bestehende Benutzer sowie Passkeys', async () => {
    const shared = await login();
    env.AUTH_MODE = 'passkey';
    await expect(
      authenticate(request('/api/me', undefined, shared.cookie, 'GET'), env),
    ).rejects.toMatchObject({ status: 401 });
    const registered = await register('setup', setupToken, 'Alex');
    expect(registered.status).toBe(200);
    const passkeyCookie = cookie(registered);
    const passkeyUser = await authenticate(
      request('/api/me', undefined, passkeyCookie, 'GET'),
      env,
    );
    expect(passkeyUser).toMatchObject({ name: 'Alex', role: 'admin', authMode: 'passkey' });
    env.AUTH_MODE = 'shared-link';
    await expect(
      authenticate(request('/api/me', undefined, passkeyCookie, 'GET'), env),
    ).rejects.toMatchObject({ status: 401 });
    expect((await authenticate(request('/api/me', undefined, shared.cookie, 'GET'), env)).id).toBe(
      SHARED_USER_ID,
    );
    expect(
      (await env.DB.prepare('SELECT COUNT(*) AS n FROM passkey_credentials').first<{ n: number }>())
        ?.n,
    ).toBe(1);
    expect(
      (await env.DB.prepare('SELECT COUNT(*) AS n FROM users').first<{ n: number }>())?.n,
    ).toBe(2);
    env.AUTH_MODE = 'passkey';
    expect((await authenticate(request('/api/me', undefined, passkeyCookie, 'GET'), env)).id).toBe(
      passkeyUser.id,
    );
    await expect(createSession(request('/api/me'), env, SHARED_USER_ID)).rejects.toMatchObject({
      status: 403,
    });
  });

  it('widerruft bestehende gemeinsame Sitzungen nach Austausch des privaten Links', async () => {
    const session = await login();
    const oldToken = accessToken;
    accessToken = randomToken();
    env.SHARED_ACCESS_TOKEN_HASH = await hashToken(accessToken);
    await expect(
      authenticate(request('/api/me', undefined, session.cookie, 'GET'), env),
    ).rejects.toMatchObject({ status: 401 });
    expect((await call('/api/auth/shared-login', { token: oldToken })).status).toBe(403);
    expect((await login()).response.status).toBe(200);
  });

  it('erlaubt Profil, Sitzungsübersicht, Einzelwiderruf und Abmeldung ohne Passkey', async () => {
    const first = await login();
    const second = await login();
    const renamed = await call('/api/me', { name: 'Unser Haushalt' }, first.cookie, 'PATCH');
    expect(((await renamed.json()) as { user: { name: string } }).user.name).toBe('Unser Haushalt');
    const overview = await call('/api/sessions', undefined, first.cookie, 'GET');
    const sessions = ((await overview.json()) as { sessions: { id: string; current: boolean }[] })
      .sessions;
    expect(sessions).toHaveLength(2);
    expect(sessions.find((session) => session.id === first.sessionId)?.current).toBe(true);
    expect(
      (await call(`/api/sessions/${second.sessionId}`, undefined, first.cookie, 'DELETE')).status,
    ).toBe(200);
    await expect(
      authenticate(request('/api/me', undefined, second.cookie, 'GET'), env),
    ).rejects.toMatchObject({ status: 401 });
    const logout = await call('/api/auth/logout', {}, first.cookie);
    expect(logout.status).toBe(200);
    expect(logout.headers.get('set-cookie')).toContain('Max-Age=0');
    await expect(
      authenticate(request('/api/me', undefined, first.cookie, 'GET'), env),
    ).rejects.toMatchObject({ status: 401 });
  });

  it('reaktiviert ein ausdrücklich gesperrtes Haushaltskonto nicht durch den Zugangslink', async () => {
    const session = await login();
    await env.DB.prepare('UPDATE users SET active=0 WHERE id=?').bind(SHARED_USER_ID).run();
    expect((await call('/api/auth/shared-login', { token: accessToken })).status).toBe(401);
    await expect(
      authenticate(request('/api/me', undefined, session.cookie, 'GET'), env),
    ).rejects.toMatchObject({ status: 401 });
  });

  it('begrenzt falsche Anmeldungen dauerhaft auf 15 pro IP und Zeitfenster', async () => {
    for (let attempt = 0; attempt < 15; attempt++) {
      expect((await call('/api/auth/shared-login', { token: 'wrong' })).status).toBe(403);
    }
    expect((await call('/api/auth/shared-login', { token: accessToken })).status).toBe(429);
    expect((await call('/api/auth/shared-login', { token: 'wrong' })).status).toBe(429);
    const row = await env.DB.prepare('SELECT key,count,window_end FROM rate_limits').first<{
      key: string;
      count: number;
      window_end: number;
    }>();
    expect(row?.count).toBe(15);
    expect(row?.key).toMatch(/^[a-f0-9]{64}$/);
    expect(row!.window_end - Date.now()).toBeGreaterThan(14 * 60_000);
    expect(
      (
        await call('/api/auth/shared-login', { token: accessToken }, undefined, 'POST', {
          'CF-Connecting-IP': '192.0.2.18',
        })
      ).status,
    ).toBe(200);
    await env.DB.prepare('UPDATE rate_limits SET window_end=0').run();
    expect((await login()).response.status).toBe(200);
  });

  it('ermöglicht später den ersten Administrator und fünf echte Passkey-Benutzer zusätzlich zum Haushalt', async () => {
    await login();
    env.AUTH_MODE = 'passkey';
    const admin = await register('setup', setupToken, 'Alex');
    expect(admin.status).toBe(200);
    const adminCookie = cookie(admin);
    for (let number = 1; number <= 5; number++) {
      const invitation = await call('/api/admin/invitations', {}, adminCookie);
      const { url } = (await invitation.json()) as { url: string };
      const token = new URLSearchParams(new URL(url).hash.slice(1)).get('invite')!;
      expect((await register('invite', token, `Person ${number}`)).status).toBe(
        number < 5 ? 200 : 409,
      );
    }
    const listed = await call('/api/admin/users', undefined, adminCookie, 'GET');
    const { users } = (await listed.json()) as { users: { id: string }[] };
    expect(users).toHaveLength(5);
    expect(users.some((user) => user.id === SHARED_USER_ID)).toBe(false);
    expect(
      (await call(`/api/admin/users/${SHARED_USER_ID}`, { active: false }, adminCookie, 'PATCH'))
        .status,
    ).toBe(404);
    expect(
      (await call(`/api/admin/users/${SHARED_USER_ID}/sessions`, undefined, adminCookie, 'DELETE'))
        .status,
    ).toBe(404);
    expect(
      (await call('/api/admin/recovery', { userId: SHARED_USER_ID }, adminCookie)).status,
    ).toBe(404);
    expect(
      (await env.DB.prepare('SELECT COUNT(*) AS n FROM users').first<{ n: number }>())?.n,
    ).toBe(6);
  });
});
