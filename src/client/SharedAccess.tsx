import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link as LinkIcon, LoaderCircle, ShoppingCart, WifiOff } from 'lucide-react';
import type { AuthUser } from '../server/env';
import { api, ApiError } from './api';
import { accessLinkFromInput } from '../shared/access';

export function takeAccessLink(): string | null {
  const parameters = new URLSearchParams(window.location.hash.slice(1));
  if (!parameters.has('access')) return null;
  const token = parameters.get('access');
  history.replaceState(null, '', window.location.pathname + window.location.search);
  return token;
}

function accessToken(input: string): string {
  const url = new URL(accessLinkFromInput(input, window.location.origin));
  return new URLSearchParams(url.hash.slice(1)).get('access')!;
}

function errorMessage(error: unknown): string {
  return error instanceof ApiError
    ? error.message
    : 'Der Zugang konnte gerade nicht geöffnet werden. Prüfe deine Verbindung und versuche es erneut.';
}

export function SharedAccess({
  token,
  onLogin,
  compact = false,
  onRejectedToken,
}: {
  token?: string | null;
  onLogin: (user: AuthUser, token: string) => void;
  compact?: boolean;
  onRejectedToken?: (token: string) => void;
}) {
  const [input, setInput] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(Boolean(token));
  const [online, setOnline] = useState(navigator.onLine);
  const callback = useRef(onLogin);
  callback.current = onLogin;
  const rejection = useRef(onRejectedToken);
  rejection.current = onRejectedToken;
  const request = useRef<{ token: string; promise: Promise<{ user: AuthUser }> } | null>(null);
  const submitting = useRef(false);
  const mounted = useRef(false);

  useEffect(() => {
    mounted.current = true;
    const connected = () => setOnline(true);
    const disconnected = () => setOnline(false);
    window.addEventListener('online', connected);
    window.addEventListener('offline', disconnected);
    return () => {
      mounted.current = false;
      window.removeEventListener('online', connected);
      window.removeEventListener('offline', disconnected);
    };
  }, []);

  useEffect(() => {
    if (!token) {
      submitting.current = false;
      setBusy(false);
      return;
    }
    let active = true;
    let parsed: string;
    try {
      parsed = accessToken(token);
    } catch (error) {
      setError(error instanceof Error ? error.message : 'Der Zugangslink ist unvollständig.');
      setBusy(false);
      return;
    }
    // Reuse the request during React Strict Mode's effect replay. Its first
    // subscription is cancelled, while the second receives the same result.
    if (request.current?.token !== parsed)
      request.current = {
        token: parsed,
        promise: api('/api/auth/shared-login', { token: parsed }),
      };
    submitting.current = true;
    setBusy(true);
    setError('');
    void request.current.promise
      .then(({ user }) => {
        if (active) {
          setInput('');
          callback.current(user, parsed);
        }
      })
      .catch((error: unknown) => {
        if (active) {
          if (error instanceof ApiError && error.status === 403) rejection.current?.(parsed);
          setError(errorMessage(error));
        }
      })
      .finally(() => {
        if (active) {
          submitting.current = false;
          setBusy(false);
        }
      });
    return () => {
      active = false;
    };
  }, [token]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (submitting.current) return;
    setError('');
    let parsed: string;
    try {
      parsed = accessToken(input.trim() || token || '');
    } catch (error) {
      setError(error instanceof Error ? error.message : 'Der Zugangslink ist unvollständig.');
      return;
    }
    submitting.current = true;
    setBusy(true);
    try {
      const { user } = await api<{ user: AuthUser }>('/api/auth/shared-login', { token: parsed });
      if (mounted.current) {
        setInput('');
        callback.current(user, parsed);
      }
    } catch (error) {
      if (mounted.current) {
        if (error instanceof ApiError && error.status === 403) rejection.current?.(parsed);
        setError(errorMessage(error));
      }
    } finally {
      submitting.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  return (
    <main className={`auth-page ${compact ? 'auth-compact' : ''}`}>
      <div className="app-mark">
        <ShoppingCart size={38} strokeWidth={1.8} />
      </div>
      <h1>Eure Einkaufsliste</h1>
      <p className="auth-intro">
        Füge den privaten Link oder den Zugangscode ein und wähle „Zugang öffnen“.
      </p>
      <form className="auth-form" onSubmit={(event) => void submit(event)}>
        <label className="field">
          Privater Zugangslink
          <input
            aria-label="Privater Zugangslink"
            type="text"
            inputMode="url"
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            maxLength={2048}
            value={input}
            onChange={(event) => setInput(event.target.value)}
            placeholder="Privaten Link oder Zugangscode einfügen"
            disabled={busy}
          />
        </label>
        {error && (
          <p className="error-banner" role="alert">
            {error}
          </p>
        )}
        <button className="primary-button" disabled={busy || !online || !(input.trim() || token)}>
          {busy ? <LoaderCircle size={20} /> : <LinkIcon size={20} />}
          {busy ? 'Liste wird geöffnet …' : 'Zugang öffnen'}
        </button>
        {!online && (
          <p className="muted">
            <WifiOff size={16} /> Zum Öffnen des Zugangs brauchst du eine Internetverbindung.
          </p>
        )}
      </form>
      <p className="auth-footnote">
        Wer den Link hat, kann die Liste ansehen und bearbeiten. Teile ihn nur mit Personen, die
        dazugehören.
      </p>
    </main>
  );
}
