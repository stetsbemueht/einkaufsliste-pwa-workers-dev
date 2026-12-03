import { useEffect, useRef, useState, type FormEvent } from 'react';
import { QrCode } from 'lucide-react';
import { accessLinkFromInput, sharedAccessUrl } from '../shared/access';
import { api, ApiError } from './api';
import { LinkQr } from './LinkQr';
import { readAccessLink } from './accessStorage';

export function SharedAccessShare({
  url,
  onRemember,
  onRejected,
  onSignIn,
  onNotice,
}: {
  url: string | null;
  onRemember: (value: string | null) => void;
  onRejected: (value: string) => void;
  onSignIn: () => void;
  onNotice: (message: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [input, setInput] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [online, setOnline] = useState(navigator.onLine);
  const [checking, setChecking] = useState(false);
  const [trustedUrl, setTrustedUrl] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const request = useRef(0);
  const justVerified = useRef<string | null>(null);
  const reauthAttempted = useRef(false);
  const waitingForAuth = useRef(false);
  const callbacks = useRef({ onRemember, onRejected, onSignIn });
  callbacks.current = { onRemember, onRejected, onSignIn };
  useEffect(() => {
    const connected = () => setOnline(true);
    const disconnected = () => setOnline(false);
    const authenticated = () => {
      if (waitingForAuth.current) {
        waitingForAuth.current = false;
        setRetry((value) => value + 1);
      }
    };
    window.addEventListener('online', connected);
    window.addEventListener('offline', disconnected);
    window.addEventListener('shopping-authenticated', authenticated);
    return () => {
      ++request.current;
      window.removeEventListener('online', connected);
      window.removeEventListener('offline', disconnected);
      window.removeEventListener('shopping-authenticated', authenticated);
    };
  }, []);
  useEffect(() => {
    if (open && !url) inputRef.current?.focus();
  }, [open, url]);
  useEffect(() => {
    const attempt = ++request.current;
    if (!open || !url || !online) {
      setChecking(false);
      return;
    }
    if (justVerified.current === url) {
      justVerified.current = null;
      setTrustedUrl(url);
      setChecking(false);
      return;
    }
    setChecking(true);
    setTrustedUrl(null);
    setError('');
    const token = new URLSearchParams(new URL(url).hash.slice(1)).get('access');
    void api('/api/access/verify', { token })
      .then(() => {
        if (attempt === request.current) setTrustedUrl(url);
      })
      .catch((cause: unknown) => {
        if (attempt !== request.current) return;
        setError(cause instanceof Error ? cause.message : 'Der Link konnte nicht geprüft werden.');
        if (cause instanceof ApiError && cause.status === 403) callbacks.current.onRejected(url);
        else if (cause instanceof ApiError && cause.status === 401 && !reauthAttempted.current) {
          reauthAttempted.current = true;
          waitingForAuth.current = true;
          callbacks.current.onSignIn();
        }
      })
      .finally(() => {
        if (attempt === request.current) setChecking(false);
      });
    return () => {
      if (attempt === request.current) ++request.current;
    };
  }, [open, url, online, retry]);

  function close() {
    ++request.current;
    setBusy(false);
    setInput('');
    setError('');
    setTrustedUrl(null);
    justVerified.current = null;
    reauthAttempted.current = false;
    waitingForAuth.current = false;
    setOpen(false);
  }

  async function verify(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const attempt = ++request.current;
    setError('');
    setBusy(true);
    try {
      const value = accessLinkFromInput(input, location.origin);
      const token = new URLSearchParams(new URL(value).hash.slice(1)).get('access');
      await api('/api/access/verify', { token });
      if (attempt !== request.current) return;
      justVerified.current = value;
      setTrustedUrl(value);
      setBusy(false);
      onRemember(value);
      setInput('');
    } catch (cause) {
      if (attempt === request.current)
        setError(cause instanceof Error ? cause.message : 'Der Link konnte nicht geprüft werden.');
    } finally {
      if (attempt === request.current) setBusy(false);
    }
  }

  return (
    <>
      <button
        className="secondary-button"
        aria-expanded={open}
        aria-controls="private-access-share"
        onClick={() => (open ? close() : setOpen(true))}
      >
        <QrCode size={18} /> Zugang teilen
      </button>
      {open && (
        <section
          id="private-access-share"
          className="access-share-panel"
          aria-labelledby="private-access-share-heading"
        >
          <h3 id="private-access-share-heading">Privaten Zugang teilen</h3>
          {url && (!online || (!checking && trustedUrl === url)) ? (
            <>
              <LinkQr
                url={sharedAccessUrl(url, location.origin)}
                kind="access"
                onNotice={onNotice}
              />
              <p className="muted">Wer diesen Link oder QR-Code hat, kann eure Liste verwalten.</p>
              <button
                className="text-button"
                onClick={() => {
                  ++request.current;
                  setError('');
                  setInput('');
                  setTrustedUrl(null);
                  onRemember(null);
                }}
              >
                Anderen Link verwenden
              </button>
            </>
          ) : url ? (
            <div>
              {checking || !error ? (
                <p role="status">Link wird geprüft …</p>
              ) : (
                <>
                  <p className="error-banner" role="alert">
                    {error}
                  </p>
                  <button
                    className="secondary-button"
                    onClick={() => {
                      reauthAttempted.current = false;
                      waitingForAuth.current = false;
                      setRetry((value) => value + 1);
                    }}
                  >
                    Erneut prüfen
                  </button>
                </>
              )}
            </div>
          ) : (
            <form onSubmit={(event) => void verify(event)}>
              <p className="muted">
                Füge den privaten Link mit „#access=…“ oder deinen Zugangscode ein. Danach merkt
                sich die App den Zugang zum Teilen.
              </p>
              <label className="field">
                Privater Zugangslink
                <input
                  ref={inputRef}
                  type="text"
                  inputMode="url"
                  autoComplete="off"
                  autoCapitalize="off"
                  spellCheck={false}
                  maxLength={2048}
                  value={input}
                  onChange={(event) => {
                    setInput(event.target.value);
                    setError('');
                  }}
                  disabled={busy}
                  placeholder="Privaten Link oder Zugangscode einfügen"
                />
              </label>
              {error && (
                <p className="error-banner" role="alert">
                  {error}
                </p>
              )}
              <button className="primary-button" disabled={busy || !online || !input.trim()}>
                {busy ? 'Link wird geprüft …' : 'QR-Code anzeigen'}
              </button>
              {!online && (
                <p className="muted">Zum Prüfen des Links brauchst du eine Internetverbindung.</p>
              )}
            </form>
          )}
          <p className="muted access-share-note">
            {url && readAccessLink() !== url
              ? 'Der Browser konnte den Link nicht dauerhaft speichern. Er bleibt für diese geöffnete App verfügbar.'
              : 'Ein bestätigter Link wird in diesem Browser gespeichert. „Zugang auf diesem Gerät entfernen“ löscht ihn wieder.'}
          </p>
          <button className="secondary-button" onClick={close}>
            Schließen
          </button>
        </section>
      )}
    </>
  );
}
