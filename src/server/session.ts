import { SHARED_USER_ID, type AuthMode } from '../shared/access';
import type { AuthUser, Env } from './env';
import { hashToken, HttpError, json, randomToken } from './security';

const SESSION_AGE = 30 * 24 * 60 * 60 * 1000;

export function getAuthMode(env: Pick<Env, 'AUTH_MODE'>): AuthMode {
  const mode = env.AUTH_MODE ?? 'passkey';
  if (mode !== 'passkey' && mode !== 'shared-link')
    throw new HttpError(503, 'Serverkonfiguration: AUTH_MODE muss passkey oder shared-link sein.');
  return mode;
}

export function sharedAccessHash(env: Pick<Env, 'SHARED_ACCESS_TOKEN_HASH'>): string {
  const value = env.SHARED_ACCESS_TOKEN_HASH?.trim();
  if (!value || !/^[a-f0-9]{64}$/u.test(value))
    throw new HttpError(503, 'Der private Zugangslink ist noch nicht eingerichtet.');
  return value;
}

export function cookieName(env: Env, kind: 'session' | 'challenge'): string {
  return `${env.ORIGIN.startsWith('https:') ? '__Host-' : ''}einkauf_${kind}`;
}

export function cookie(
  env: Env,
  kind: 'session' | 'challenge',
  token: string,
  age: number,
): string {
  return `${cookieName(env, kind)}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${Math.floor(age / 1000)}${env.ORIGIN.startsWith('https:') ? '; Secure' : ''}`;
}

export function getCookie(request: Request, name: string): string | undefined {
  return request.headers
    .get('Cookie')
    ?.split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${name}=`))
    ?.slice(name.length + 1);
}

/** Persistent limiter shared by the identity providers, never just isolate memory. */
export async function rateLimit(
  request: Request,
  env: Env,
  action: string,
  limit: number,
  duration = 60_000,
): Promise<void> {
  const now = Date.now();
  const source = request.headers.get('CF-Connecting-IP') ?? 'local';
  const key = await hashToken(`${action}:${source}`);
  const row = await env.DB.prepare(
    `INSERT INTO rate_limits (key,count,window_end) VALUES (?,1,?)
    ON CONFLICT(key) DO UPDATE SET count=CASE WHEN window_end<=? THEN 1 ELSE count+1 END,
    window_end=CASE WHEN window_end<=? THEN excluded.window_end ELSE window_end END
    WHERE window_end<=? OR count<? RETURNING count`,
  )
    .bind(key, now + duration, now, now, now, limit)
    .first<{ count: number }>();
  if (!row || row.count > limit)
    throw new HttpError(429, 'Zu viele Versuche. Bitte später erneut versuchen.');
  await env.DB.prepare(
    'DELETE FROM rate_limits WHERE key IN (SELECT key FROM rate_limits WHERE window_end < ? LIMIT 100)',
  )
    .bind(now - 86_400_000)
    .run();
}

export async function authenticate(request: Request, env: Env): Promise<AuthUser> {
  const mode = getAuthMode(env);
  const providerHash = mode === 'shared-link' ? sharedAccessHash(env) : null;
  const token = getCookie(request, cookieName(env, 'session'));
  if (!token || !/^[A-Za-z0-9_-]{43}$/u.test(token))
    throw new HttpError(
      401,
      mode === 'shared-link'
        ? 'Bitte den privaten Zugangslink öffnen.'
        : 'Bitte mit einem Passkey anmelden.',
    );
  const row = await env.DB.prepare(
    `SELECT u.id,u.name,u.role,s.id AS sessionId
    FROM sessions s JOIN users u ON u.id=s.user_id
    WHERE s.token_hash=? AND s.expires_at>? AND u.active=1 AND s.auth_method=?
    AND ${mode === 'shared-link' ? 'u.id=? AND s.provider_hash=?' : 'u.id<>?'}`,
  )
    .bind(
      await hashToken(token),
      Date.now(),
      mode,
      SHARED_USER_ID,
      ...(mode === 'shared-link' ? [providerHash] : []),
    )
    .first<AuthUser>();
  if (!row) throw new HttpError(401, 'Der Zugang ist abgelaufen. Bitte erneut anmelden.');
  return { ...row, role: mode === 'shared-link' ? 'admin' : row.role, authMode: mode };
}

export async function createSession(
  request: Request,
  env: Env,
  userId: string,
  loginCredential?: { id: string; previousCounter: number; newCounter: number },
  method: AuthMode = 'passkey',
): Promise<Response> {
  if (getAuthMode(env) !== method || (method === 'shared-link') !== (userId === SHARED_USER_ID))
    throw new HttpError(403, 'Diese Anmeldemethode ist derzeit nicht aktiv.');
  const providerHash = method === 'shared-link' ? sharedAccessHash(env) : null;
  const token = randomToken();
  const now = Date.now();
  const id = crypto.randomUUID();
  const statements = [env.DB.prepare('DELETE FROM sessions WHERE expires_at<=?').bind(now)];
  if (loginCredential)
    statements.push(
      env.DB.prepare(
        `UPDATE passkey_credentials SET counter=?,last_used_at=?
    WHERE id=? AND user_id=? AND counter=?`,
      ).bind(
        loginCredential.newCounter,
        now,
        loginCredential.id,
        userId,
        loginCredential.previousCounter,
      ),
    );
  statements.push(
    env.DB.prepare(
      `INSERT INTO sessions(id,token_hash,user_id,created_at,expires_at,user_agent,auth_method,provider_hash)
    SELECT ?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM users WHERE id=? AND active=1)
    ${loginCredential ? 'AND changes()=1' : ''}`,
    ).bind(
      id,
      await hashToken(token),
      userId,
      now,
      now + SESSION_AGE,
      (request.headers.get('User-Agent') ?? 'Unbekanntes Gerät').slice(0, 250),
      method,
      providerHash,
      userId,
    ),
  );
  const results = await env.DB.batch(statements);
  if (!results.at(-1)?.meta.changes)
    throw new HttpError(
      401,
      'Das Benutzerkonto oder der Passkey ist nicht mehr gültig. Bitte erneut anmelden.',
    );
  const user = await env.DB.prepare('SELECT id,name,role FROM users WHERE id=?')
    .bind(userId)
    .first<AuthUser>();
  const headers = new Headers();
  headers.append('Set-Cookie', cookie(env, 'session', token, SESSION_AGE));
  headers.append('Set-Cookie', cookie(env, 'challenge', '', 0));
  return json(
    {
      user: {
        ...user,
        role: method === 'shared-link' ? 'admin' : user!.role,
        sessionId: id,
        authMode: method,
      },
    },
    200,
    headers,
  );
}
