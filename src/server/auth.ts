import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type AuthenticatorTransportFuture,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import type { AuthUser, Env } from './env';
import { SHARED_USER_ID } from '../shared/access';
import {
  authenticate,
  cookie,
  cookieName,
  createSession,
  getAuthMode,
  getCookie,
  rateLimit,
} from './session';
export { authenticate } from './session';
import {
  assertSameOrigin,
  fromBase64url,
  hashToken,
  HttpError,
  json,
  object,
  randomToken,
  readJson,
  textField,
  toBase64url,
} from './security';

const CHALLENGE_AGE = 5 * 60 * 1000;
const INVITATION_AGE = 7 * 24 * 60 * 60 * 1000;

interface Credential {
  id: string;
  user_id: string;
  public_key: string;
  counter: number;
  transports: string;
}
interface Challenge {
  id: string;
  challenge: string;
  kind: 'register' | 'login';
  user_id: string | null;
  context: string;
}
interface RegistrationContext {
  flow: 'setup' | 'invite' | 'recovery' | 'add';
  name: string;
  tokenId?: string;
  sessionId?: string;
  setupHash?: string;
}

function requireAdmin(user: AuthUser): void {
  if (user.role !== 'admin')
    throw new HttpError(403, 'Nur Administratoren können diese Funktion verwenden.');
}

async function saveChallenge(
  env: Env,
  challenge: string,
  kind: Challenge['kind'],
  userId: string | null,
  context: unknown,
): Promise<string> {
  const binding = randomToken();
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare('DELETE FROM auth_challenges WHERE expires_at<=?').bind(now),
    env.DB.prepare(
      `INSERT INTO auth_challenges (id,binding_hash,challenge,kind,user_id,context,expires_at)
      VALUES (?,?,?,?,?,?,?)`,
    ).bind(
      crypto.randomUUID(),
      await hashToken(binding),
      challenge,
      kind,
      userId,
      JSON.stringify(context),
      now + CHALLENGE_AGE,
    ),
  ]);
  return binding;
}

async function consumeChallenge(
  request: Request,
  env: Env,
  kind: Challenge['kind'],
): Promise<Challenge> {
  const binding = getCookie(request, cookieName(env, 'challenge'));
  if (!binding || !/^[A-Za-z0-9_-]{43}$/.test(binding))
    throw new HttpError(400, 'Die Passkey-Anfrage ist abgelaufen. Bitte erneut beginnen.');
  // DELETE RETURNING atomically prevents concurrent reuse of the same challenge.
  const row = await env.DB.prepare(
    `DELETE FROM auth_challenges
    WHERE binding_hash=? AND expires_at>? AND kind=? RETURNING *`,
  )
    .bind(await hashToken(binding), Date.now(), kind)
    .first<Challenge>();
  if (!row)
    throw new HttpError(400, 'Die Passkey-Anfrage ist abgelaufen oder wurde bereits verwendet.');
  return row;
}

async function registrationOptions(request: Request, env: Env): Promise<Response> {
  await rateLimit(request, env, 'register', 15, 15 * 60_000);
  const body = object(await readJson(request));
  const flow = body.flow;
  if (!['setup', 'invite', 'recovery', 'add'].includes(String(flow)))
    throw new HttpError(400, 'Ungültige Registrierung.');
  let userId: string = crypto.randomUUID();
  let name = flow === 'recovery' || flow === 'add' ? '' : textField(body.name, 'Anzeigename', 60);
  let tokenId: string | undefined;
  let sessionId: string | undefined;
  let setupHash: string | undefined;
  if (flow === 'add') {
    const user = await authenticate(request, env);
    userId = user.id;
    name = user.name;
    sessionId = user.sessionId;
    const count = await env.DB.prepare(
      'SELECT COUNT(*) AS n FROM passkey_credentials WHERE user_id=?',
    )
      .bind(userId)
      .first<{ n: number }>();
    if ((count?.n ?? 0) >= 10)
      throw new HttpError(409, 'Pro Benutzer sind höchstens zehn Passkeys erlaubt.');
  } else {
    const token = textField(body.token, 'Token', 200);
    const hash = await hashToken(token);
    if (flow === 'setup') {
      const initialized = await env.DB.prepare(
        "SELECT value FROM application_settings WHERE key='bootstrap_complete'",
      ).first();
      if (!env.SETUP_TOKEN_HASH || hash !== env.SETUP_TOKEN_HASH || initialized) {
        throw new HttpError(403, 'Der Einrichtungslink ist ungültig oder wurde bereits verwendet.');
      }
      setupHash = hash;
    } else {
      const table = flow === 'invite' ? 'invitations' : 'recovery_tokens';
      const tokenRow = await env.DB.prepare(
        `SELECT * FROM ${table}
        WHERE token_hash=? AND expires_at>? AND used_at IS NULL AND revoked_at IS NULL`,
      )
        .bind(hash, Date.now())
        .first<{ id: string; user_id?: string }>();
      if (!tokenRow)
        throw new HttpError(403, 'Der Link ist ungültig, abgelaufen oder wurde widerrufen.');
      tokenId = tokenRow.id;
      if (flow === 'recovery') {
        const user = await env.DB.prepare('SELECT id,name FROM users WHERE id=? AND active=1')
          .bind(tokenRow.user_id)
          .first<{ id: string; name: string }>();
        if (!user) throw new HttpError(403, 'Das Benutzerkonto ist nicht aktiv.');
        userId = user.id;
        name = user.name;
      }
    }
  }
  const credentials = await env.DB.prepare(
    'SELECT id,transports FROM passkey_credentials WHERE user_id=?',
  )
    .bind(userId)
    .all<Credential>();
  const options = await generateRegistrationOptions({
    rpName: 'Gemeinsame Einkaufsliste',
    rpID: env.RP_ID,
    userID: new TextEncoder().encode(userId),
    userName: name,
    userDisplayName: name,
    attestationType: 'none',
    supportedAlgorithmIDs: [-7, -257],
    authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    excludeCredentials: credentials.results.map((credential) => ({
      id: credential.id,
      transports: JSON.parse(credential.transports) as AuthenticatorTransportFuture[],
    })),
  });
  const binding = await saveChallenge(env, options.challenge, 'register', userId, {
    flow,
    name,
    tokenId,
    sessionId,
    setupHash,
  });
  return json(options, 200, { 'Set-Cookie': cookie(env, 'challenge', binding, CHALLENGE_AGE) });
}

async function registrationVerify(request: Request, env: Env): Promise<Response> {
  await rateLimit(request, env, 'register-verify', 30, 15 * 60_000);
  const body = object(await readJson(request));
  const response = object(body.response) as unknown as RegistrationResponseJSON;
  const label =
    body.label === undefined ? 'Mein Passkey' : textField(body.label, 'Passkey-Name', 60);
  const challenge = await consumeChallenge(request, env, 'register');
  const context = JSON.parse(challenge.context) as RegistrationContext;
  const userId = challenge.user_id;
  if (!userId) throw new HttpError(400, 'Ungültige Passkey-Anfrage.');
  if (context.flow === 'add') {
    const current = await authenticate(request, env);
    if (current.id !== userId || current.sessionId !== context.sessionId)
      throw new HttpError(403, 'Die Sitzung hat sich geändert. Bitte erneut beginnen.');
  } else if (
    context.flow === 'setup' &&
    (!env.SETUP_TOKEN_HASH || context.setupHash !== env.SETUP_TOKEN_HASH)
  ) {
    throw new HttpError(
      403,
      'Der Einrichtungslink wurde inzwischen ersetzt. Bitte den neuen Link verwenden.',
    );
  }
  let verification;
  try {
    verification = await verifyRegistrationResponse({
      response,
      expectedChallenge: challenge.challenge,
      expectedOrigin: env.ORIGIN,
      expectedRPID: env.RP_ID,
      requireUserVerification: true,
    });
  } catch {
    throw new HttpError(
      400,
      'Der Passkey konnte nicht verifiziert werden. Bitte erneut versuchen.',
    );
  }
  if (!verification.verified || !verification.registrationInfo)
    throw new HttpError(400, 'Passkey-Verifikation fehlgeschlagen.');
  const credential = verification.registrationInfo.credential;
  const now = Date.now();
  const insertCredential = (guard = '', guardValues: (string | number)[] = []) =>
    env.DB.prepare(
      `INSERT INTO passkey_credentials
    (id,user_id,public_key,counter,transports,name,created_at) SELECT ?,?,?,?,?,?,? ${guard}`,
    ).bind(
      credential.id,
      userId,
      toBase64url(credential.publicKey),
      credential.counter,
      JSON.stringify(credential.transports ?? []),
      label,
      now,
      ...guardValues,
    );
  let results: D1Result[];
  if (context.flow === 'setup') {
    // The first statement acts as a one-shot latch. changes() is scoped to this
    // transaction's immediately preceding statement, so a losing request creates nothing.
    results = await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO application_settings (key,value)
        SELECT 'bootstrap_complete','1' WHERE NOT EXISTS (SELECT 1 FROM users WHERE id<>?)
        ON CONFLICT(key) DO NOTHING`,
      ).bind(SHARED_USER_ID),
      env.DB.prepare(
        `INSERT INTO users (id,name,role,active,created_at)
        SELECT ?,?,'admin',1,? WHERE changes()=1`,
      ).bind(userId, context.name, now),
      insertCredential('WHERE changes()=1'),
    ]);
  } else if (context.flow === 'invite') {
    results = await env.DB.batch([
      env.DB.prepare(
        `UPDATE invitations SET used_at=? WHERE id=? AND used_at IS NULL
        AND revoked_at IS NULL AND expires_at>? AND (SELECT COUNT(*) FROM users WHERE active=1 AND id<>?)<5`,
      ).bind(now, context.tokenId, now, SHARED_USER_ID),
      env.DB.prepare(
        `INSERT INTO users (id,name,role,active,created_at)
        SELECT ?,?,'member',1,? WHERE changes()=1`,
      ).bind(userId, context.name, now),
      insertCredential('WHERE changes()=1'),
    ]);
  } else if (context.flow === 'recovery') {
    results = await env.DB.batch([
      env.DB.prepare(
        `UPDATE recovery_tokens SET used_at=? WHERE id=? AND user_id=? AND used_at IS NULL
        AND revoked_at IS NULL AND expires_at>? AND EXISTS (SELECT 1 FROM users WHERE id=? AND active=1)`,
      ).bind(now, context.tokenId, userId, now, userId),
      insertCredential('WHERE changes()=1'),
      env.DB.prepare('DELETE FROM sessions WHERE user_id=? AND changes()=1').bind(userId),
    ]);
    if (results[0]?.meta.changes !== 1 || results[1]?.meta.changes !== 1) {
      throw new HttpError(
        409,
        'Der Wiederherstellungslink wurde inzwischen verwendet oder widerrufen.',
      );
    }
    return json({ recovered: true }, 200, { 'Set-Cookie': cookie(env, 'challenge', '', 0) });
  } else {
    results = await env.DB.batch([
      insertCredential(
        `WHERE EXISTS (SELECT 1 FROM users WHERE id=? AND active=1)
        AND EXISTS (SELECT 1 FROM sessions WHERE id=? AND user_id=? AND expires_at>?)
        AND (SELECT COUNT(*) FROM passkey_credentials WHERE user_id=?)<10`,
        [userId, context.sessionId!, userId, now, userId],
      ),
    ]);
  }
  if (!results.at(-1)?.meta.changes)
    throw new HttpError(409, 'Die Registrierung ist nicht mehr möglich. Bitte erneut beginnen.');
  if (context.flow === 'add') {
    const user = await authenticate(request, env);
    return json({ user }, 200, { 'Set-Cookie': cookie(env, 'challenge', '', 0) });
  }
  return createSession(request, env, userId);
}

async function loginOptions(request: Request, env: Env): Promise<Response> {
  await rateLimit(request, env, 'login', 30);
  const options = await generateAuthenticationOptions({
    rpID: env.RP_ID,
    userVerification: 'required',
  });
  const binding = await saveChallenge(env, options.challenge, 'login', null, {});
  return json(options, 200, { 'Set-Cookie': cookie(env, 'challenge', binding, CHALLENGE_AGE) });
}

async function loginVerify(request: Request, env: Env): Promise<Response> {
  await rateLimit(request, env, 'login-verify', 30);
  const body = object(await readJson(request));
  const response = object(body.response) as unknown as AuthenticationResponseJSON;
  const credentialId = textField(response.id, 'Passkey-ID', 2048);
  const challenge = await consumeChallenge(request, env, 'login');
  const credential = await env.DB.prepare(
    `SELECT c.* FROM passkey_credentials c
    JOIN users u ON u.id=c.user_id WHERE c.id=? AND u.active=1 AND u.id<>?`,
  )
    .bind(credentialId, SHARED_USER_ID)
    .first<Credential>();
  if (!credential) throw new HttpError(401, 'Anmeldung fehlgeschlagen.');
  let verification;
  try {
    verification = await verifyAuthenticationResponse({
      response,
      expectedChallenge: challenge.challenge,
      expectedOrigin: env.ORIGIN,
      expectedRPID: env.RP_ID,
      requireUserVerification: true,
      credential: {
        id: credential.id,
        publicKey: fromBase64url(credential.public_key),
        counter: credential.counter,
        transports: JSON.parse(credential.transports) as AuthenticatorTransportFuture[],
      },
    });
  } catch {
    throw new HttpError(401, 'Der Passkey konnte nicht verifiziert werden.');
  }
  if (!verification.verified) throw new HttpError(401, 'Anmeldung fehlgeschlagen.');
  return createSession(request, env, credential.user_id, {
    id: credential.id,
    previousCounter: credential.counter,
    newCounter: verification.authenticationInfo.newCounter,
  });
}

export async function handleAuth(request: Request, env: Env): Promise<Response | null> {
  const { pathname } = new URL(request.url);
  const method = request.method;
  const handled =
    pathname.startsWith('/api/auth/') ||
    pathname === '/api/me' ||
    pathname.startsWith('/api/passkeys') ||
    pathname.startsWith('/api/sessions') ||
    pathname.startsWith('/api/admin/users') ||
    pathname.startsWith('/api/admin/invitations') ||
    pathname === '/api/admin/recovery';
  if (!handled) return null;
  assertSameOrigin(request, env);
  if (
    getAuthMode(env) === 'shared-link' &&
    (pathname.startsWith('/api/passkeys') ||
      pathname.startsWith('/api/admin/') ||
      (pathname.startsWith('/api/auth/') && pathname !== '/api/auth/logout'))
  )
    throw new HttpError(404, 'Die Passkey-Anmeldung ist derzeit deaktiviert.');
  if (method === 'POST' && pathname === '/api/auth/register/options')
    return registrationOptions(request, env);
  if (method === 'POST' && pathname === '/api/auth/register/verify')
    return registrationVerify(request, env);
  if (method === 'POST' && pathname === '/api/auth/login/options')
    return loginOptions(request, env);
  if (method === 'POST' && pathname === '/api/auth/login/verify') return loginVerify(request, env);

  const user = await authenticate(request, env);
  if (method === 'GET' && pathname === '/api/me') return json({ user });
  if (method === 'PATCH' && pathname === '/api/me') {
    const body = object(await readJson(request));
    const name = textField(body.name, 'Anzeigename', 60);
    await env.DB.prepare('UPDATE users SET name=? WHERE id=?').bind(name, user.id).run();
    return json({ user: { ...user, name } });
  }
  if (method === 'POST' && pathname === '/api/auth/logout') {
    await env.DB.prepare('DELETE FROM sessions WHERE id=?').bind(user.sessionId).run();
    return json({ ok: true }, 200, { 'Set-Cookie': cookie(env, 'session', '', 0) });
  }
  if (pathname === '/api/passkeys' && method === 'GET') {
    const rows = await env.DB.prepare(
      'SELECT id,name,created_at,last_used_at FROM passkey_credentials WHERE user_id=? ORDER BY created_at',
    )
      .bind(user.id)
      .all();
    return json({ passkeys: rows.results });
  }
  if (pathname.startsWith('/api/passkeys/') && method === 'DELETE') {
    const id = decodeURIComponent(pathname.slice('/api/passkeys/'.length));
    const result = await env.DB.prepare(
      `DELETE FROM passkey_credentials WHERE id=? AND user_id=?
      AND (SELECT COUNT(*) FROM passkey_credentials WHERE user_id=?)>1 RETURNING id`,
    )
      .bind(id, user.id, user.id)
      .first();
    if (!result) throw new HttpError(409, 'Der letzte Passkey darf nicht entfernt werden.');
    return json({ ok: true });
  }
  if (pathname === '/api/sessions' && method === 'GET') {
    const rows = await env.DB.prepare(
      'SELECT id,created_at,expires_at,user_agent FROM sessions WHERE user_id=? AND expires_at>? ORDER BY created_at DESC',
    )
      .bind(user.id, Date.now())
      .all();
    return json({
      sessions: rows.results.map((row) => ({ ...row, current: row.id === user.sessionId })),
    });
  }
  if (pathname.startsWith('/api/sessions/') && method === 'DELETE') {
    const id = pathname.slice('/api/sessions/'.length);
    await env.DB.prepare('DELETE FROM sessions WHERE id=? AND user_id=?').bind(id, user.id).run();
    return json(
      { ok: true },
      200,
      id === user.sessionId ? { 'Set-Cookie': cookie(env, 'session', '', 0) } : undefined,
    );
  }
  if (pathname.startsWith('/api/admin/')) {
    requireAdmin(user);
    if (pathname === '/api/admin/users' && method === 'GET') {
      const rows = await env.DB.prepare(
        'SELECT id,name,role,active,created_at FROM users WHERE id<>? ORDER BY created_at',
      )
        .bind(SHARED_USER_ID)
        .all();
      return json({ users: rows.results });
    }
    const userSessions = pathname.match(/^\/api\/admin\/users\/([^/]+)\/sessions$/);
    if (userSessions && method === 'DELETE') {
      if (userSessions[1] === SHARED_USER_ID) throw new HttpError(404, 'Benutzer nicht gefunden.');
      if (userSessions[1] === user.id)
        throw new HttpError(400, 'Eigene Sitzungen bitte unter „Sitzungen“ verwalten.');
      await env.DB.prepare('DELETE FROM sessions WHERE user_id=?').bind(userSessions[1]).run();
      return json({ ok: true });
    }
    const targetUser = pathname.match(/^\/api\/admin\/users\/([^/]+)$/);
    if (targetUser && method === 'PATCH') {
      if (targetUser[1] === SHARED_USER_ID) throw new HttpError(404, 'Benutzer nicht gefunden.');
      const body = object(await readJson(request));
      if (typeof body.active !== 'boolean')
        throw new HttpError(400, 'Der Aktivierungsstatus fehlt.');
      if (targetUser[1] === user.id)
        throw new HttpError(409, 'Der Administrator darf sich nicht selbst deaktivieren.');
      const result = await env.DB.prepare(
        `UPDATE users SET active=? WHERE id=? AND role<>'admin'
        AND (?=0 OR active=1 OR (SELECT COUNT(*) FROM users WHERE active=1 AND id<>?)<5)`,
      )
        .bind(body.active ? 1 : 0, targetUser[1], body.active ? 1 : 0, SHARED_USER_ID)
        .run();
      if (!result.meta.changes)
        throw new HttpError(
          409,
          'Das Konto kann nicht geändert werden (höchstens fünf aktive Benutzer).',
        );
      if (!body.active) {
        await env.DB.batch([
          env.DB.prepare('DELETE FROM sessions WHERE user_id=?').bind(targetUser[1]),
          env.DB.prepare(
            'UPDATE recovery_tokens SET revoked_at=? WHERE user_id=? AND used_at IS NULL',
          ).bind(Date.now(), targetUser[1]),
        ]);
      }
      return json({ ok: true });
    }
    if (pathname === '/api/admin/invitations' && method === 'GET') {
      const rows = await env.DB.prepare(
        'SELECT id,expires_at,used_at,revoked_at FROM invitations ORDER BY expires_at DESC LIMIT 100',
      ).all();
      return json({ invitations: rows.results });
    }
    if (pathname === '/api/admin/invitations' && method === 'POST') {
      await rateLimit(request, env, `invite:${user.id}`, 10, 60 * 60_000);
      const token = randomToken();
      const id = crypto.randomUUID();
      const expiresAt = Date.now() + INVITATION_AGE;
      await env.DB.prepare(
        'INSERT INTO invitations (id,token_hash,created_by,expires_at) VALUES (?,?,?,?)',
      )
        .bind(id, await hashToken(token), user.id, expiresAt)
        .run();
      return json({ id, url: `${env.ORIGIN}/#invite=${token}`, expiresAt }, 201);
    }
    if (pathname.startsWith('/api/admin/invitations/') && method === 'DELETE') {
      await env.DB.prepare('UPDATE invitations SET revoked_at=? WHERE id=? AND used_at IS NULL')
        .bind(Date.now(), pathname.slice('/api/admin/invitations/'.length))
        .run();
      return json({ ok: true });
    }
    if (pathname === '/api/admin/recovery' && method === 'POST') {
      await rateLimit(request, env, `recovery:${user.id}`, 10, 60 * 60_000);
      const body = object(await readJson(request));
      const targetId = textField(body.userId, 'Benutzer-ID', 100);
      if (targetId === SHARED_USER_ID) throw new HttpError(404, 'Benutzer nicht gefunden.');
      if (targetId === user.id)
        throw new HttpError(409, 'Wiederherstellung ist nur für andere Benutzer möglich.');
      const target = await env.DB.prepare('SELECT id FROM users WHERE id=? AND active=1')
        .bind(targetId)
        .first();
      if (!target) throw new HttpError(404, 'Aktiver Benutzer nicht gefunden.');
      const token = randomToken();
      const expiresAt = Date.now() + 60 * 60_000;
      const id = crypto.randomUUID();
      await env.DB.batch([
        env.DB.prepare(
          'UPDATE recovery_tokens SET revoked_at=? WHERE user_id=? AND used_at IS NULL AND revoked_at IS NULL',
        ).bind(Date.now(), targetId),
        env.DB.prepare(
          'INSERT INTO recovery_tokens (id,token_hash,user_id,created_by,expires_at) VALUES (?,?,?,?,?)',
        ).bind(id, await hashToken(token), targetId, user.id, expiresAt),
      ]);
      return json({ id, url: `${env.ORIGIN}/#recovery=${token}`, expiresAt }, 201);
    }
  }
  throw new HttpError(404, 'Endpunkt nicht gefunden.');
}
