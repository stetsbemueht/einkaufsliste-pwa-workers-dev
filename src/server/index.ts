import { authenticate, handleIdentity } from './access';
import { handleData } from './data';
import { handleProducts } from './products';
import { assertSameOrigin, HttpError, json, validateAuthConfiguration } from './security';
import type { Env } from './env';

const securityHeaders: Record<string, string> = {
  'Content-Security-Policy':
    "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'; worker-src 'self'; manifest-src 'self'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Permissions-Policy': 'camera=(self), microphone=(), geolocation=()',
  'Strict-Transport-Security': 'max-age=31536000',
};

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    let response: Response;
    const path = new URL(request.url).pathname;
    try {
      if (path.startsWith('/api/')) {
        validateAuthConfiguration(env);
        if (!['GET', 'HEAD'].includes(request.method)) assertSameOrigin(request, env);
        const authResponse = await handleIdentity(request, env);
        if (authResponse) response = authResponse;
        else {
          const user = await authenticate(request, env);
          response =
            (await handleProducts(request, env, user)) ??
            (await handleData(request, env, user)) ??
            json({ error: 'Endpunkt nicht gefunden.' }, 404);
        }
      } else response = await env.ASSETS.fetch(request);
    } catch (error) {
      response =
        error instanceof HttpError
          ? json({ error: error.message }, error.status)
          : json({ error: 'Die Anfrage konnte nicht verarbeitet werden.' }, 500);
    }
    const headers = new Headers(response.headers);
    for (const [key, value] of Object.entries(securityHeaders)) headers.set(key, value);
    if (path.startsWith('/api/')) headers.set('Cache-Control', 'no-store');
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  },
};
