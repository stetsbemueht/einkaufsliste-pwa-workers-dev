import type { AuthMode } from '../shared/access';

export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  RP_ID: string;
  ORIGIN: string;
  SETUP_TOKEN_HASH?: string;
  PRODUCT_API_USER_AGENT?: string;
  AUTH_MODE?: string;
  SHARED_ACCESS_TOKEN_HASH?: string;
}

export interface AuthUser {
  id: string;
  name: string;
  role: 'admin' | 'member';
  sessionId: string;
  authMode?: AuthMode;
}
