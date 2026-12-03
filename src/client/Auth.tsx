import { useState, type FormEvent } from 'react';
import { startAuthentication, startRegistration } from '@simplewebauthn/browser';
import { Fingerprint, ShoppingCart, WifiOff } from 'lucide-react';
import { api } from './api';
import type { AuthUser } from '../server/env';
import type { RegistrationLink } from './entryLinks';
export { takeRegistrationLink } from './entryLinks';

export function Auth({
  link,
  onLogin,
  compact = false,
}: {
  link: RegistrationLink | null;
  onLogin: (user: AuthUser) => void;
  compact?: boolean;
}) {
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [recovered, setRecovered] = useState(false);
  const register = link && !recovered;
  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      if (register) {
        const options = await api<Parameters<typeof startRegistration>[0]['optionsJSON']>(
          '/api/auth/register/options',
          { ...link, name },
        );
        const response = await startRegistration({ optionsJSON: options });
        const result = await api<{ user?: AuthUser; recovered?: boolean }>(
          '/api/auth/register/verify',
          { response, label: 'Mein Passkey' },
        );
        if (result.recovered) setRecovered(true);
        else if (result.user) onLogin(result.user);
      } else {
        const options = await api<Parameters<typeof startAuthentication>[0]['optionsJSON']>(
          '/api/auth/login/options',
          {},
        );
        const response = await startAuthentication({ optionsJSON: options });
        const result = await api<{ user: AuthUser }>('/api/auth/login/verify', { response });
        onLogin(result.user);
      }
    } catch (err) {
      setError(
        err instanceof Error && err.name === 'NotAllowedError'
          ? 'Die Passkey-Anfrage wurde abgebrochen. Du kannst es erneut versuchen.'
          : err instanceof Error
            ? err.message
            : 'Die Anmeldung ist fehlgeschlagen.',
      );
    } finally {
      setBusy(false);
    }
  }
  return (
    <main className={`auth-page ${compact ? 'auth-compact' : ''}`}>
      <div className="app-mark">
        <ShoppingCart size={38} strokeWidth={1.8} />
      </div>
      <h1>
        {register
          ? link.flow === 'setup'
            ? 'Einkaufsliste einrichten'
            : link.flow === 'recovery'
              ? 'Passkey ersetzen'
              : 'Einladung annehmen'
          : 'Anmelden'}
      </h1>
      <p className="auth-intro">
        {register
          ? link.flow === 'setup'
            ? 'Gib deinen Namen ein und erstelle einen Passkey für den Zugang zur Einkaufsliste.'
            : link.flow === 'recovery'
              ? 'Erstelle einen neuen Passkey und melde dich anschließend damit an.'
              : 'Gib deinen Namen ein und erstelle einen Passkey, um die Einladung anzunehmen.'
          : 'Melde dich mit deinem Passkey an.'}
      </p>
      <form onSubmit={(event) => void submit(event)} className="auth-form">
        {register && link.flow !== 'recovery' && (
          <label className="field">
            Dein Name
            <input
              required
              autoComplete="nickname"
              value={name}
              maxLength={60}
              onChange={(e) => setName(e.target.value)}
              placeholder="Wie heißt du?"
            />
          </label>
        )}
        {recovered && (
          <p className="success-banner">
            Dein neuer Passkey ist bereit. Melde dich jetzt damit an.
          </p>
        )}
        {error && (
          <p className="error-banner" role="alert">
            {error}
          </p>
        )}
        <button className="primary-button" disabled={busy || !navigator.onLine}>
          <Fingerprint size={21} />
          {busy ? 'Einen Moment …' : register ? 'Passkey erstellen' : 'Mit Passkey anmelden'}
        </button>
        {!navigator.onLine && (
          <p className="muted">
            <WifiOff size={16} /> Für die Anmeldung brauchst du eine Internetverbindung.
          </p>
        )}
      </form>
      <p className="auth-footnote">
        {register
          ? 'Der Browser führt dich durch die Passkey-Einrichtung.'
          : 'Für einen neuen Zugang benötigst du eine Einladung von einem Administrator.'}
      </p>
    </main>
  );
}
