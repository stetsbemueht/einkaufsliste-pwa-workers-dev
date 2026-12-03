import { readFile } from 'node:fs/promises';
import { convertV4MiniflareOptions, Miniflare } from 'miniflare';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { verifyAuthenticationResponse, verifyRegistrationResponse } from '@simplewebauthn/server';
import { authenticate, handleAuth } from '../src/server/auth';
import type { Env } from '../src/server/env';
import {
  assertSameOrigin,
  hashToken,
  HttpError,
  randomToken,
  readJson,
  validateAuthConfiguration,
} from '../src/server/security';

// Browser E2E tests cover real WebAuthn signatures. These tests keep the verifier
// boundary explicit and exercise actual SQLite constraints, sessions and races.
vi.mock('@simplewebauthn/server', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@simplewebauthn/server')>();
  return { ...actual, verifyRegistrationResponse: vi.fn(), verifyAuthenticationResponse: vi.fn() };
});

let mf: Miniflare;
let env: Env;
let credentialId = 'credential-admin';
const setupToken = 'setup-test-token-with-sufficient-test-entropy';
const origin = 'http://localhost:8787';

beforeAll(async () => {
  mf = new Miniflare(
    convertV4MiniflareOptions({
      modules: true,
      script: 'export default {fetch(){return new Response("ok")}}',
      d1Databases: ['DB'],
    }),
  );
  const db = await mf.getD1Database('DB');
  env = {
    DB: db as unknown as D1Database,
    ASSETS: {} as Fetcher,
    RP_ID: 'localhost',
    ORIGIN: origin,
    SETUP_TOKEN_HASH: await hashToken(setupToken),
  };
  const migration = await readFile(
    new URL('../migrations/0001_initial.sql', import.meta.url),
    'utf8',
  );
  const authSchema = migration.split('CREATE TABLE categories')[0];
  const statements = authSchema
    .split(';')
    .map((sql) => sql.trim())
    .filter(Boolean);
  await env.DB.batch(statements.map((sql) => env.DB.prepare(sql)));
  const authModes = await readFile(
    new URL('../migrations/0003_auth_modes.sql', import.meta.url),
    'utf8',
  );
  await env.DB.batch(
    authModes
      .split(';')
      .map((sql) => sql.trim())
      .filter(Boolean)
      .map((sql) => env.DB.prepare(sql)),
  );
});

afterAll(async () => {
  await mf?.dispose();
});

beforeEach(async () => {
  env.SETUP_TOKEN_HASH = await hashToken(setupToken);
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
  credentialId = 'credential-admin';
  vi.mocked(verifyRegistrationResponse).mockImplementation(
    async () =>
      ({
        verified: true,
        registrationInfo: {
          credential: {
            id: credentialId,
            publicKey: new Uint8Array([1, 2, 3]),
            counter: 0,
            transports: ['internal'],
          },
        },
      }) as Awaited<ReturnType<typeof verifyRegistrationResponse>>,
  );
  vi.mocked(verifyAuthenticationResponse).mockResolvedValue({
    verified: true,
    authenticationInfo: { newCounter: 1 },
  } as Awaited<ReturnType<typeof verifyAuthenticationResponse>>);
});

function request(path: string, body?: unknown, cookie?: string, method = 'POST'): Request {
  return new Request(`${origin}${path}`, {
    method,
    headers: {
      Origin: origin,
      'Content-Type': 'application/json',
      ...(cookie ? { Cookie: cookie } : {}),
    },
    body: method === 'GET' || method === 'DELETE' ? undefined : JSON.stringify(body ?? {}),
  });
}

async function call(
  path: string,
  body?: unknown,
  cookie?: string,
  method = 'POST',
): Promise<Response> {
  try {
    return (
      (await handleAuth(request(path, body, cookie, method), env)) ??
      new Response('', { status: 404 })
    );
  } catch (error) {
    if (error instanceof HttpError) return new Response(error.message, { status: error.status });
    throw error;
  }
}

function challengeCookie(response: Response): string {
  return response.headers.get('set-cookie')?.split(';')[0] ?? '';
}

function sessionCookie(response: Response): string {
  const token = response.headers.get('set-cookie')?.match(/einkauf_session=([^;]+)/)?.[1];
  return `einkauf_session=${token ?? ''}`;
}

async function setup(): Promise<{
  cookie: string;
  user: { id: string; name: string; role: string; sessionId: string };
}> {
  const options = await call('/api/auth/register/options', {
    flow: 'setup',
    token: setupToken,
    name: 'Alex',
  });
  expect(options.status).toBe(200);
  const verified = await call(
    '/api/auth/register/verify',
    { response: {} },
    challengeCookie(options),
  );
  expect(verified.status).toBe(200);
  return {
    cookie: sessionCookie(verified),
    ...((await verified.json()) as {
      user: { id: string; name: string; role: string; sessionId: string };
    }),
  };
}

describe('sichere Anmeldung und Registrierung', () => {
  it('schützt Bootstrap mit Token und deaktiviert ihn dauerhaft nach Erfolg', async () => {
    expect(
      (await call('/api/auth/register/options', { flow: 'setup', token: 'wrong', name: 'Alex' }))
        .status,
    ).toBe(403);
    const { cookie, user } = await setup();
    expect(user.role).toBe('admin');
    expect((await authenticate(request('/api/me', undefined, cookie, 'GET'), env)).id).toBe(
      user.id,
    );
    expect(
      (
        await call('/api/auth/register/options', {
          flow: 'setup',
          token: setupToken,
          name: 'Other',
        })
      ).status,
    ).toBe(403);
    const stored = await env.DB.prepare('SELECT token_hash FROM sessions').first<{
      token_hash: string;
    }>();
    expect(stored?.token_hash).toHaveLength(64);
    expect(stored?.token_hash).not.toContain(cookie.slice(cookie.indexOf('=') + 1));
  });

  it('legt bei zwei konkurrierenden Bootstrap-Verifikationen nur einen Administrator an', async () => {
    const first = await call('/api/auth/register/options', {
      flow: 'setup',
      token: setupToken,
      name: 'First',
    });
    const second = await call('/api/auth/register/options', {
      flow: 'setup',
      token: setupToken,
      name: 'Second',
    });
    const results = await Promise.all([
      call('/api/auth/register/verify', { response: {} }, challengeCookie(first)),
      call('/api/auth/register/verify', { response: {} }, challengeCookie(second)),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual([200, 409]);
    expect(
      (await env.DB.prepare('SELECT COUNT(*) AS n FROM users').first<{ n: number }>())?.n,
    ).toBe(1);
  });

  it('verbraucht Challenges genau einmal und bindet sie an ein HttpOnly-Cookie', async () => {
    const options = await call('/api/auth/register/options', {
      flow: 'setup',
      token: setupToken,
      name: 'Alex',
    });
    const challenge = challengeCookie(options);
    expect(options.headers.get('set-cookie')).toContain('HttpOnly');
    expect(options.headers.get('set-cookie')).toContain('SameSite=Strict');
    expect(
      (await call('/api/auth/register/verify', { response: {} }, 'einkauf_challenge=missing'))
        .status,
    ).toBe(400);
    expect((await call('/api/auth/register/verify', { response: {} }, challenge)).status).toBe(200);
    expect((await call('/api/auth/register/verify', { response: {} }, challenge)).status).toBe(400);
    const args = vi.mocked(verifyRegistrationResponse).mock.lastCall?.[0];
    expect(args).toMatchObject({
      expectedOrigin: origin,
      expectedRPID: 'localhost',
      requireUserVerification: true,
    });
  });

  it('weist abgelaufene Challenges und ungültige Passkey-Antworten zurück', async () => {
    const options = await call('/api/auth/register/options', {
      flow: 'setup',
      token: setupToken,
      name: 'Alex',
    });
    await env.DB.prepare('UPDATE auth_challenges SET expires_at=0').run();
    expect(
      (await call('/api/auth/register/verify', { response: {} }, challengeCookie(options))).status,
    ).toBe(400);
    const next = await call('/api/auth/register/options', {
      flow: 'setup',
      token: setupToken,
      name: 'Alex',
    });
    vi.mocked(verifyRegistrationResponse).mockRejectedValueOnce(new Error('bad signature'));
    expect(
      (await call('/api/auth/register/verify', { response: {} }, challengeCookie(next))).status,
    ).toBe(400);
    expect(
      (await env.DB.prepare('SELECT COUNT(*) AS n FROM users').first<{ n: number }>())?.n,
    ).toBe(0);
  });

  it('entwertet bereits ausgestellte Bootstrap-Challenges bei Rotation des Setup-Secrets', async () => {
    const options = await call('/api/auth/register/options', {
      flow: 'setup',
      token: setupToken,
      name: 'Alex',
    });
    env.SETUP_TOKEN_HASH = await hashToken('new-secret-after-rotation');
    expect(
      (await call('/api/auth/register/verify', { response: {} }, challengeCookie(options))).status,
    ).toBe(403);
    expect(
      (await env.DB.prepare('SELECT COUNT(*) AS n FROM users').first<{ n: number }>())?.n,
    ).toBe(0);
  });

  it('verifiziert Login mit RP-ID, Origin und Benutzerverifikation und widerruft Logout-Sitzungen', async () => {
    await setup();
    const options = await call('/api/auth/login/options');
    const loggedIn = await call(
      '/api/auth/login/verify',
      { response: { id: 'credential-admin' } },
      challengeCookie(options),
    );
    expect(loggedIn.status).toBe(200);
    const cookie = sessionCookie(loggedIn);
    expect(vi.mocked(verifyAuthenticationResponse).mock.lastCall?.[0]).toMatchObject({
      expectedRPID: 'localhost',
      expectedOrigin: origin,
      requireUserVerification: true,
    });
    expect((await call('/api/auth/logout', {}, cookie)).status).toBe(200);
    expect((await call('/api/me', undefined, cookie, 'GET')).status).toBe(401);
  });

  it('begrenzt Login-Versuche persistent', async () => {
    for (let count = 0; count < 30; count++)
      expect((await call('/api/auth/login/options')).status).toBe(200);
    for (let count = 0; count < 5; count++)
      expect((await call('/api/auth/login/options')).status).toBe(429);
    // Rejected attempts do not consume the D1 write quota by updating this row.
    const row = await env.DB.prepare('SELECT count FROM rate_limits WHERE key=?')
      .bind(await hashToken('login:local'))
      .first<{ count: number }>();
    expect(row?.count).toBe(30);
  });

  it('stellt keine Sitzung aus, wenn der Passkey während der Verifikation entfernt wurde', async () => {
    await setup();
    const options = await call('/api/auth/login/options');
    vi.mocked(verifyAuthenticationResponse).mockImplementationOnce(async () => {
      await env.DB.prepare('DELETE FROM passkey_credentials WHERE id=?')
        .bind('credential-admin')
        .run();
      return { verified: true, authenticationInfo: { newCounter: 1 } } as Awaited<
        ReturnType<typeof verifyAuthenticationResponse>
      >;
    });
    const verified = await call(
      '/api/auth/login/verify',
      { response: { id: 'credential-admin' } },
      challengeCookie(options),
    );
    expect(verified.status).toBe(401);
    expect(verified.headers.get('set-cookie')).toBeNull();
    expect(
      (await env.DB.prepare('SELECT COUNT(*) AS n FROM sessions').first<{ n: number }>())?.n,
    ).toBe(1);
  });

  it('unterstützt synchronisierte Passkeys mit dauerhaftem Signaturzähler null', async () => {
    await setup();
    vi.mocked(verifyAuthenticationResponse).mockResolvedValue({
      verified: true,
      authenticationInfo: { newCounter: 0 },
    } as Awaited<ReturnType<typeof verifyAuthenticationResponse>>);
    const cookies: string[] = [];
    for (let index = 0; index < 2; index++) {
      const options = await call('/api/auth/login/options');
      const loggedIn = await call(
        '/api/auth/login/verify',
        { response: { id: 'credential-admin' } },
        challengeCookie(options),
      );
      expect(loggedIn.status).toBe(200);
      cookies.push(sessionCookie(loggedIn));
    }
    expect(cookies[0]).not.toBe(cookies[1]);
    expect(
      (await env.DB.prepare('SELECT counter FROM passkey_credentials').first<{ counter: number }>())
        ?.counter,
    ).toBe(0);
  });
});

describe('Benutzer, Einladungen und Wiederherstellung', () => {
  async function inviteMember() {
    const admin = await setup();
    const inviteResponse = await call('/api/admin/invitations', {}, admin.cookie);
    const invite = (await inviteResponse.json()) as { id: string; url: string };
    const token = new URL(invite.url).hash.slice('#invite='.length);
    credentialId = 'credential-member';
    const options = await call('/api/auth/register/options', {
      flow: 'invite',
      token,
      name: 'Sam',
    });
    const verified = await call(
      '/api/auth/register/verify',
      { response: {} },
      challengeCookie(options),
    );
    const member = (await verified.json()) as { user: { id: string } };
    return {
      admin,
      member: { cookie: sessionCookie(verified), user: member.user },
      token,
      invitationId: invite.id,
    };
  }

  it('speichert nur Token-Hashes, verbraucht Einladungen und erzwingt Adminrechte', async () => {
    const { admin, member, token } = await inviteMember();
    const invitation = await env.DB.prepare('SELECT token_hash,used_at FROM invitations').first<{
      token_hash: string;
      used_at: number;
    }>();
    expect(invitation?.token_hash).toBe(await hashToken(token));
    expect(invitation?.used_at).toBeGreaterThan(0);
    expect(
      (await call('/api/auth/register/options', { flow: 'invite', token, name: 'Duplicate' }))
        .status,
    ).toBe(403);
    expect((await call('/api/admin/users', undefined, member.cookie, 'GET')).status).toBe(403);
    expect((await call('/api/admin/users', undefined, admin.cookie, 'GET')).status).toBe(200);
    expect((await call('/api/admin/invitations', {})).status).toBe(401);
  });

  it('widerruft Einladungen und prüft deren Ablauf', async () => {
    const admin = await setup();
    const first = (await (await call('/api/admin/invitations', {}, admin.cookie)).json()) as {
      id: string;
      url: string;
    };
    await call(`/api/admin/invitations/${first.id}`, undefined, admin.cookie, 'DELETE');
    expect(
      (
        await call('/api/auth/register/options', {
          flow: 'invite',
          token: new URL(first.url).hash.slice('#invite='.length),
          name: 'Sam',
        })
      ).status,
    ).toBe(403);
    const second = (await (await call('/api/admin/invitations', {}, admin.cookie)).json()) as {
      id: string;
      url: string;
    };
    await env.DB.prepare('UPDATE invitations SET expires_at=0 WHERE id=?').bind(second.id).run();
    expect(
      (
        await call('/api/auth/register/options', {
          flow: 'invite',
          token: new URL(second.url).hash.slice('#invite='.length),
          name: 'Sam',
        })
      ).status,
    ).toBe(403);
  });

  it('verbraucht eine Einladung bei konkurrierenden Registrierungen nur einmal', async () => {
    const admin = await setup();
    const invitation = (await (await call('/api/admin/invitations', {}, admin.cookie)).json()) as {
      url: string;
    };
    const token = new URL(invitation.url).hash.slice('#invite='.length);
    const first = await call('/api/auth/register/options', {
      flow: 'invite',
      token,
      name: 'First',
    });
    const second = await call('/api/auth/register/options', {
      flow: 'invite',
      token,
      name: 'Second',
    });
    credentialId = 'credential-invited';
    const results = await Promise.all([
      call('/api/auth/register/verify', { response: {} }, challengeCookie(first)),
      call('/api/auth/register/verify', { response: {} }, challengeCookie(second)),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual([200, 409]);
    expect(
      (await env.DB.prepare('SELECT COUNT(*) AS n FROM users').first<{ n: number }>())?.n,
    ).toBe(2);
  });

  it('erzwingt höchstens fünf aktive Benutzer bei atomarer Einladungsverarbeitung', async () => {
    const admin = await setup();
    for (let index = 0; index < 4; index++) {
      await env.DB.prepare(
        "INSERT INTO users (id,name,role,active,created_at) VALUES (?,?,'member',1,?)",
      )
        .bind(crypto.randomUUID(), `Mitglied ${index}`, Date.now())
        .run();
    }
    const invitation = (await (await call('/api/admin/invitations', {}, admin.cookie)).json()) as {
      url: string;
    };
    const options = await call('/api/auth/register/options', {
      flow: 'invite',
      token: new URL(invitation.url).hash.slice('#invite='.length),
      name: 'Sixth',
    });
    credentialId = 'credential-sixth';
    expect(
      (await call('/api/auth/register/verify', { response: {} }, challengeCookie(options))).status,
    ).toBe(409);
    expect(
      (await env.DB.prepare('SELECT COUNT(*) AS n FROM users').first<{ n: number }>())?.n,
    ).toBe(5);
    expect(
      (await env.DB.prepare('SELECT used_at FROM invitations').first<{ used_at: number | null }>())
        ?.used_at,
    ).toBeNull();
  });

  it('verhindert das Entfernen des letzten Passkeys auch bei konkurrierenden Löschungen', async () => {
    const { cookie, user } = await setup();
    expect((await call('/api/passkeys/credential-admin', undefined, cookie, 'DELETE')).status).toBe(
      409,
    );
    credentialId = 'credential-second';
    const options = await call('/api/auth/register/options', { flow: 'add' }, cookie);
    await call(
      '/api/auth/register/verify',
      { response: {} },
      `${cookie}; ${challengeCookie(options)}`,
    );
    const results = await Promise.all([
      call('/api/passkeys/credential-admin', undefined, cookie, 'DELETE'),
      call('/api/passkeys/credential-second', undefined, cookie, 'DELETE'),
    ]);
    expect(results.map((response) => response.status).sort()).toEqual([200, 409]);
    expect(
      (
        await env.DB.prepare('SELECT COUNT(*) AS n FROM passkey_credentials WHERE user_id=?')
          .bind(user.id)
          .first<{ n: number }>()
      )?.n,
    ).toBe(1);
  });

  it('registriert keinen weiteren Passkey aus einer während der Verifikation widerrufenen Sitzung', async () => {
    const { cookie, user } = await setup();
    const options = await call('/api/auth/register/options', { flow: 'add' }, cookie);
    vi.mocked(verifyRegistrationResponse).mockImplementationOnce(async () => {
      await env.DB.prepare('DELETE FROM sessions WHERE id=?').bind(user.sessionId).run();
      return {
        verified: true,
        registrationInfo: {
          credential: {
            id: 'unauthorized-new-key',
            publicKey: new Uint8Array([1, 2, 3]),
            counter: 0,
          },
        },
      } as Awaited<ReturnType<typeof verifyRegistrationResponse>>;
    });
    const response = await call(
      '/api/auth/register/verify',
      { response: {} },
      `${cookie}; ${challengeCookie(options)}`,
    );
    expect(response.status).toBe(409);
    expect(
      (
        await env.DB.prepare('SELECT COUNT(*) AS n FROM passkey_credentials WHERE user_id=?')
          .bind(user.id)
          .first<{ n: number }>()
      )?.n,
    ).toBe(1);
  });

  it('erlaubt Recovery ausschließlich zur Registrierung und authentifiziert damit keine Sitzung', async () => {
    const { admin, member } = await inviteMember();
    const response = await call('/api/admin/recovery', { userId: member.user.id }, admin.cookie);
    const recovery = (await response.json()) as { url: string };
    credentialId = 'credential-recovered';
    const options = await call('/api/auth/register/options', {
      flow: 'recovery',
      token: new URL(recovery.url).hash.slice('#recovery='.length),
    });
    const verified = await call(
      '/api/auth/register/verify',
      { response: {} },
      challengeCookie(options),
    );
    expect(await verified.json()).toEqual({ recovered: true });
    expect(verified.headers.get('set-cookie')).not.toContain('einkauf_session=');
    expect((await call('/api/me', undefined, member.cookie, 'GET')).status).toBe(401);
    expect(
      (
        await env.DB.prepare('SELECT COUNT(*) AS n FROM passkey_credentials WHERE user_id=?')
          .bind(member.user.id)
          .first<{ n: number }>()
      )?.n,
    ).toBe(2);
  });

  it('sperrt deaktivierte Benutzer unmittelbar und schützt den Administrator', async () => {
    const { admin, member } = await inviteMember();
    expect(
      (await call(`/api/admin/users/${admin.user.id}`, { active: false }, admin.cookie, 'PATCH'))
        .status,
    ).toBe(409);
    expect(
      (await call(`/api/admin/users/${member.user.id}`, { active: false }, admin.cookie, 'PATCH'))
        .status,
    ).toBe(200);
    expect((await call('/api/me', undefined, member.cookie, 'GET')).status).toBe(401);
  });

  it('erlaubt das gezielte Widerrufen eigener Sitzungen und verweigert abgelaufene Sitzungen', async () => {
    const { cookie, user } = await setup();
    const options = await call('/api/auth/login/options');
    const next = await call(
      '/api/auth/login/verify',
      { response: { id: 'credential-admin' } },
      challengeCookie(options),
    );
    const secondCookie = sessionCookie(next);
    expect(secondCookie).not.toBe(cookie);
    expect(
      (await call(`/api/sessions/${user.sessionId}`, undefined, secondCookie, 'DELETE')).status,
    ).toBe(200);
    expect((await call('/api/me', undefined, cookie, 'GET')).status).toBe(401);
    expect((await call('/api/me', undefined, secondCookie, 'GET')).status).toBe(200);
    await env.DB.prepare('UPDATE sessions SET expires_at=0').run();
    expect((await call('/api/me', undefined, secondCookie, 'GET')).status).toBe(401);
  });
});

describe('Sicherheitsgrenzen', () => {
  it('verweigert produktive HTTP-Origins und ungültige RP-IDs vor der Cookie-Ausstellung', () => {
    const invalid = [
      { ORIGIN: 'http://einkaufsliste.example', RP_ID: 'einkaufsliste.example' },
      { ORIGIN: 'https://einkaufsliste.example/', RP_ID: 'einkaufsliste.example' },
      { ORIGIN: 'https://einkaufsliste.example?x=1', RP_ID: 'einkaufsliste.example' },
      { ORIGIN: 'https://name:password@einkaufsliste.example', RP_ID: 'einkaufsliste.example' },
      { ORIGIN: 'https://einkaufsliste.example', RP_ID: 'evil.example' },
      { ORIGIN: 'https://einkaufsliste.example', RP_ID: 'https://einkaufsliste.example' },
      { ORIGIN: 'http://localhost:8787', RP_ID: 'localhost:8787' },
    ];
    for (const configuration of invalid) {
      expect(() => validateAuthConfiguration(configuration)).toThrow(HttpError);
      try {
        validateAuthConfiguration(configuration);
      } catch (error) {
        expect(error).toMatchObject({ status: 503 });
      }
    }
  });

  it('akzeptiert kanonische HTTPS-Origins und die eng begrenzte localhost-Ausnahme', () => {
    for (const configuration of [
      {
        ORIGIN: 'https://einkaufsliste.konto.workers.dev',
        RP_ID: 'einkaufsliste.konto.workers.dev',
      },
      { ORIGIN: 'http://localhost:8787', RP_ID: 'localhost' },
      { ORIGIN: 'http://127.0.0.1:8787', RP_ID: '127.0.0.1' },
    ])
      expect(() => validateAuthConfiguration(configuration)).not.toThrow();
  });

  it('verweigert fremde oder fehlende Origins bei mutierenden Requests', () => {
    expect(() => assertSameOrigin(new Request(`${origin}/api/x`, { method: 'POST' }), env)).toThrow(
      HttpError,
    );
    expect(() =>
      assertSameOrigin(
        new Request(`${origin}/api/x`, {
          method: 'POST',
          headers: { Origin: 'https://evil.example' },
        }),
        env,
      ),
    ).toThrow(HttpError);
    expect(() => assertSameOrigin(request('/api/x'), env)).not.toThrow();
  });

  it('begrenzt auch JSON-Streams ohne Content-Length und erkennt ungültiges JSON', async () => {
    await expect(
      readJson(
        new Request(`${origin}/api/x`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: 'x'.repeat(100) }),
        }),
        10,
      ),
    ).rejects.toMatchObject({ status: 413 });
    await expect(
      readJson(
        new Request(`${origin}/api/x`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{',
        }),
      ),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('verwendet 256-Bit-Zufallstokens und SHA-256 statt Klartextspeicherung', async () => {
    const a = randomToken();
    const b = randomToken();
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a).not.toBe(b);
    expect(await hashToken('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    );
  });
});
