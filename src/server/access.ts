import { SHARED_USER_ID } from '../shared/access';
import type { Env } from './env';
import { handleAuth } from './auth';
import { assertSameOrigin, hashToken, HttpError, json, object, readJson } from './security';
import { authenticate, createSession, getAuthMode, rateLimit, sharedAccessHash } from './session';

export { authenticate, getAuthMode } from './session';

/** Identity selection is server-side; shared links never enable passkey administration. */
export async function handleIdentity(request: Request, env: Env): Promise<Response | null> {
  const path = new URL(request.url).pathname;
  const mode = getAuthMode(env);
  if (path === '/api/access') {
    if (request.method !== 'GET') throw new HttpError(405, 'Methode nicht erlaubt.');
    return json({ mode });
  }
  const verify = path === '/api/access/verify';
  if (path !== '/api/auth/shared-login' && !verify) return handleAuth(request, env);
  assertSameOrigin(request, env);
  if (mode !== 'shared-link')
    throw new HttpError(404, 'Diese Anmeldemethode ist derzeit nicht aktiv.');
  if (request.method !== 'POST') throw new HttpError(405, 'Methode nicht erlaubt.');
  const user = verify ? await authenticate(request, env) : null;
  const expectedHash = sharedAccessHash(env);
  await rateLimit(
    request,
    env,
    user ? `shared-verify:${user.id}` : 'shared-login',
    15,
    15 * 60_000,
  );
  const body = object(await readJson(request));
  const token = typeof body.token === 'string' ? body.token.trim() : '';
  if (!/^[A-Za-z0-9_-]{43}$/u.test(token) || (await hashToken(token)) !== expectedHash)
    throw new HttpError(403, 'Der private Zugangslink ist ungültig oder wurde ersetzt.');
  if (verify) return json({ valid: true });
  await env.DB.prepare(
    `INSERT INTO users(id,name,role,active,created_at)
    VALUES(?,'Gemeinsam','member',1,?) ON CONFLICT(id) DO NOTHING`,
  )
    .bind(SHARED_USER_ID, Date.now())
    .run();
  return createSession(request, env, SHARED_USER_ID, undefined, 'shared-link');
}
