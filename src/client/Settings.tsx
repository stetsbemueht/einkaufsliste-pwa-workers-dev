import { useEffect, useState, type FormEvent } from 'react';
import type { PublicKeyCredentialCreationOptionsJSON } from '@simplewebauthn/browser';
import {
  Check,
  ChevronDown,
  Copy,
  Download,
  Fingerprint,
  HardDriveDownload,
  Link,
  LogOut,
  Monitor,
  Plus,
  Smartphone,
  Store as StoreIcon,
  SunMoon,
  Trash2,
  Upload,
  UserRound,
  Users,
} from 'lucide-react';
import type { AuthUser } from '../server/env';
import type { Backup, Store } from '../shared/model';
import { api } from './api';
import { InvitationQr } from './InvitationQr';
import { SharedAccessShare } from './SharedAccessShare';

interface Props {
  user: AuthUser;
  onUserChange: (user: AuthUser) => void;
  onLogout: () => Promise<void>;
  notify: (message: string) => void;
  refresh: () => Promise<void>;
  onResetSuggestions: () => Promise<void>;
  sharedAccessLink: string | null;
  onSharedAccessLink: (value: string | null) => void;
  onRejectedAccessLink: (value: string) => void;
  onSignIn: () => void;
}
interface Passkey {
  id: string;
  name: string;
  created_at: number;
  last_used_at: number | null;
}
interface Session {
  id: string;
  created_at: number;
  expires_at: number;
  user_agent: string;
  current: boolean;
}
interface Member {
  id: string;
  name: string;
  role: 'admin' | 'member';
  active: number;
}
interface Invitation {
  id: string;
  expires_at: number;
  used_at: number | null;
  revoked_at: number | null;
}
interface Preview {
  digest: string;
  expectedGeneration: string;
  counts: {
    items: number;
    categories: number;
    stores: number;
    suggestions: number;
    products?: number;
  };
}
interface PendingImport {
  backup: unknown;
  preview: Preview;
  filename: string;
}
const date = (value: number) => new Date(value).toLocaleDateString('de-DE');
const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : 'Die Aktion ist fehlgeschlagen.';

export function Settings({
  user,
  onUserChange,
  onLogout,
  notify,
  refresh,
  onResetSuggestions,
  sharedAccessLink,
  onSharedAccessLink,
  onRejectedAccessLink,
  onSignIn,
}: Props) {
  const [name, setName] = useState(user.name);
  const [theme, setTheme] = useState(() => localStorage.getItem('theme') ?? 'system');
  const [passkeys, setPasskeys] = useState<Passkey[]>([]);
  const [sessions, setSessions] = useState<Session[]>([]);
  const [stores, setStores] = useState<Store[]>([]);
  const [members, setMembers] = useState<Member[]>([]);
  const [invitations, setInvitations] = useState<Invitation[]>([]);
  const [busy, setBusy] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [newStore, setNewStore] = useState('');
  const [editingStore, setEditingStore] = useState<{ id: string; name: string } | null>(null);
  const [deletingStore, setDeletingStore] = useState<string | null>(null);
  const [sharedLink, setSharedLink] = useState<{
    label: string;
    url: string;
    invitationId?: string;
    expiresAt?: number;
  } | null>(null);
  const [resetSuggestionsConfirm, setResetSuggestionsConfirm] = useState(false);
  const [pendingImport, setPendingImport] = useState<PendingImport | null>(null);
  const [importConfirmed, setImportConfirmed] = useState(false);
  const [logoutConfirm, setLogoutConfirm] = useState(false);
  const admin = user.role === 'admin';
  const shared = user.authMode === 'shared-link';

  async function load() {
    const results = await Promise.allSettled([
      api<Store[]>('/api/stores').then(setStores),
      ...(!shared
        ? [
            api<{ passkeys: Passkey[] }>('/api/passkeys').then((result) =>
              setPasskeys(result.passkeys),
            ),
            api<{ sessions: Session[] }>('/api/sessions').then((result) =>
              setSessions(result.sessions),
            ),
          ]
        : []),
      ...(admin && !shared
        ? [
            api<{ users: Member[] }>('/api/admin/users').then((result) => setMembers(result.users)),
            api<{ invitations: Invitation[] }>('/api/admin/invitations').then((result) =>
              setInvitations(result.invitations),
            ),
          ]
        : []),
    ]);
    const failed = results.find((result) => result.status === 'rejected');
    setLoadError(failed?.status === 'rejected' ? errorMessage(failed.reason) : '');
  }

  useEffect(() => {
    void load();
  }, [user.id, shared]); // Reload on account/mode changes, not on each parent render.

  async function run(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    try {
      await action();
    } catch (error) {
      notify(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  function changeTheme(value: string) {
    setTheme(value);
    localStorage.setItem('theme', value);
    document.documentElement.dataset.theme = value;
  }

  async function saveProfile(event: FormEvent) {
    event.preventDefault();
    await run(async () => {
      const result = await api<{ user: AuthUser }>('/api/me', { name: name.trim() }, 'PATCH');
      onUserChange(result.user);
      notify('Dein Anzeigename wurde gespeichert.');
    });
  }

  async function addPasskey() {
    await run(async () => {
      const { startRegistration } = await import('@simplewebauthn/browser');
      const optionsJSON = await api<PublicKeyCredentialCreationOptionsJSON>(
        '/api/auth/register/options',
        { flow: 'add' },
      );
      const response = await startRegistration({ optionsJSON });
      await api('/api/auth/register/verify', { response, label: 'Weiterer Passkey' });
      await load();
      notify('Dein neuer Passkey ist eingerichtet.');
    });
  }

  async function copyLink() {
    if (!sharedLink) return;
    try {
      await navigator.clipboard.writeText(sharedLink.url);
      notify('Link kopiert. Teile ihn nur mit der vorgesehenen Person.');
    } catch {
      notify('Bitte markiere und kopiere den Link im Feld.');
    }
  }

  async function exportBackup() {
    await run(async () => {
      const backup = await api<Backup>('/api/backup');
      const blob = new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `einkaufsliste-${new Date().toISOString().slice(0, 10)}.json`;
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      notify('Die Datensicherung wurde heruntergeladen.');
    });
  }

  async function previewBackup(file: File) {
    await run(async () => {
      setPendingImport(null);
      setImportConfirmed(false);
      if (file.size > 3_000_000) throw new Error('Die Sicherung darf höchstens 3 MB groß sein.');
      let backup: unknown;
      try {
        backup = JSON.parse(await file.text()) as unknown;
      } catch {
        throw new Error('Die Datei enthält keine gültige JSON-Sicherung.');
      }
      const preview = await api<Preview>('/api/backup/preview', { backup });
      setPendingImport({ backup, preview, filename: file.name });
    });
  }

  async function importBackup() {
    if (!pendingImport || !importConfirmed) return;
    await run(async () => {
      await api('/api/backup/import', {
        backup: pendingImport.backup,
        digest: pendingImport.preview.digest,
        expectedGeneration: pendingImport.preview.expectedGeneration,
        confirm: true,
      });
      setPendingImport(null);
      setImportConfirmed(false);
      await refresh();
      await load();
      notify('Sicherung wiederhergestellt. Vorhandene Offline-Änderungen bitte überprüfen.');
    });
  }

  return (
    <div className="settings-content">
      {loadError && (
        <div className="error-banner" role="alert">
          <span>{loadError}</span>
          <button
            className="secondary-button"
            onClick={() => {
              void load();
            }}
          >
            Erneut laden
          </button>
        </div>
      )}

      {shared ? (
        <section className="settings-section">
          <h2 className="section-heading">
            <Users size={19} /> Gemeinsamer Zugang
          </h2>
          <p className="muted">
            Ihr verwendet diese Liste gemeinsam über euren privaten Zugangslink. Auf einem weiteren
            Gerät genügt es, denselben Link zu öffnen.
          </p>
          <p className="muted">
            Wer den Link hat, kann die Liste ansehen und bearbeiten. Teile ihn nur mit Personen, die
            dazugehören.
          </p>
          <SharedAccessShare
            url={sharedAccessLink}
            onRemember={onSharedAccessLink}
            onRejected={onRejectedAccessLink}
            onSignIn={onSignIn}
            onNotice={notify}
          />
        </section>
      ) : (
        <section className="settings-section">
          <h2 className="section-heading">
            <UserRound size={19} /> Dein Profil
          </h2>
          <form
            onSubmit={(event) => {
              void saveProfile(event);
            }}
          >
            <label className="field">
              Anzeigename
              <input
                value={name}
                onChange={(event) => setName(event.target.value)}
                maxLength={60}
                required
                autoComplete="nickname"
              />
            </label>
            <div className="settings-row">
              <span className="muted">
                {admin ? 'Administrator' : 'Mitglied'} · Gemeinsame Liste
              </span>
              <button
                className="secondary-button"
                type="submit"
                disabled={busy || !name.trim() || name.trim() === user.name}
              >
                Speichern
              </button>
            </div>
          </form>
        </section>
      )}

      <section className="settings-section">
        <h2 className="section-heading">
          <SunMoon size={19} /> Erscheinungsbild
        </h2>
        <label className="settings-row" htmlFor="appearance">
          <span>Darstellung</span>
          <select
            id="appearance"
            className="select"
            value={theme}
            onChange={(event) => changeTheme(event.target.value)}
          >
            <option value="system">Wie das System</option>
            <option value="light">Hell</option>
            <option value="dark">Dunkel</option>
          </select>
        </label>
      </section>

      {!shared && (
        <>
          <section className="settings-section">
            <h2 className="section-heading">
              <Fingerprint size={19} /> Deine Passkeys
            </h2>
            <p className="muted">
              Face ID, Touch ID oder Sicherheitsschlüssel. Richte für den Notfall einen zweiten
              Passkey ein.
            </p>
            {passkeys.map((key) => (
              <div className="settings-row" key={key.id}>
                <div>
                  <strong>{key.name}</strong>
                  <small className="muted">Erstellt am {date(key.created_at)}</small>
                </div>
                <button
                  className="icon-button"
                  aria-label={`${key.name} entfernen`}
                  disabled={busy || passkeys.length <= 1}
                  title={
                    passkeys.length <= 1
                      ? 'Der letzte Passkey bleibt erhalten'
                      : 'Passkey entfernen'
                  }
                  onClick={() => {
                    void run(async () => {
                      await api(`/api/passkeys/${encodeURIComponent(key.id)}`, undefined, 'DELETE');
                      await load();
                      notify('Passkey entfernt.');
                    });
                  }}
                >
                  <Trash2 size={18} />
                </button>
              </div>
            ))}
            <button
              className="secondary-button"
              disabled={busy || passkeys.length >= 10}
              onClick={() => {
                void addPasskey();
              }}
            >
              <Plus size={17} /> Passkey hinzufügen
            </button>
          </section>

          <details className="settings-section">
            <summary className="section-heading">
              <Smartphone size={19} /> Aktive Sitzungen <ChevronDown size={16} />
            </summary>
            {sessions.map((session) => (
              <div className="settings-row" key={session.id}>
                <div>
                  <strong>{session.current ? 'Dieses Gerät' : 'Anderes Gerät'}</strong>
                  <small className="muted" style={{ overflowWrap: 'anywhere' }}>
                    {session.user_agent}
                  </small>
                  <small className="muted">Gültig bis {date(session.expires_at)}</small>
                </div>
                <button
                  className="icon-button"
                  aria-label={session.current ? 'Aktuelle Sitzung beenden' : 'Sitzung widerrufen'}
                  disabled={busy}
                  onClick={() => {
                    void run(async () => {
                      if (session.current) {
                        await onLogout();
                        return;
                      }
                      await api(
                        `/api/sessions/${encodeURIComponent(session.id)}`,
                        undefined,
                        'DELETE',
                      );
                      await load();
                      notify('Sitzung widerrufen.');
                    });
                  }}
                >
                  <LogOut size={18} />
                </button>
              </div>
            ))}
          </details>
        </>
      )}

      <section className="settings-section">
        <h2 className="section-heading">
          <StoreIcon size={19} /> Geschäfte
        </h2>
        <p className="muted">Dein Standardgeschäft ist beim Hinzufügen direkt ausgewählt.</p>
        {stores.map((store) => (
          <div key={store.id}>
            <div className="settings-row">
              {editingStore?.id === store.id ? (
                <form
                  className="settings-row"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void run(async () => {
                      await api(
                        `/api/stores/${encodeURIComponent(store.id)}`,
                        { name: editingStore.name },
                        'PATCH',
                      );
                      setEditingStore(null);
                      await load();
                      await refresh();
                    });
                  }}
                >
                  <input
                    aria-label="Geschäft umbenennen"
                    className="select"
                    required
                    maxLength={80}
                    autoFocus
                    value={editingStore.name}
                    onChange={(event) =>
                      setEditingStore({ id: store.id, name: event.target.value })
                    }
                  />
                  <button
                    type="submit"
                    className="icon-button"
                    aria-label="Geschäft speichern"
                    disabled={busy}
                  >
                    <Check size={18} />
                  </button>
                  <button
                    type="button"
                    className="secondary-button"
                    onClick={() => setEditingStore(null)}
                  >
                    Abbrechen
                  </button>
                </form>
              ) : (
                <button
                  className="store-name-button"
                  onClick={() => setEditingStore({ id: store.id, name: store.name })}
                >
                  {store.name}
                </button>
              )}
              {!editingStore && (
                <div className="settings-actions">
                  <button
                    className="secondary-button"
                    disabled={busy || store.isDefault}
                    onClick={() => {
                      void run(async () => {
                        await api(
                          `/api/stores/${encodeURIComponent(store.id)}`,
                          { isDefault: true },
                          'PATCH',
                        );
                        await load();
                        await refresh();
                      });
                    }}
                  >
                    {store.isDefault ? 'Standard' : 'Als Standard'}
                  </button>
                  <button
                    className="icon-button"
                    aria-label={`${store.name} löschen`}
                    disabled={busy}
                    onClick={() => setDeletingStore(deletingStore === store.id ? null : store.id)}
                  >
                    <Trash2 size={17} />
                  </button>
                </div>
              )}
            </div>
            {deletingStore === store.id && (
              <div className="inline-confirm">
                <p>„{store.name}“ löschen? Die Artikel bleiben erhalten.</p>
                <button
                  className="danger-button"
                  disabled={busy}
                  onClick={() => {
                    void run(async () => {
                      await api(`/api/stores/${encodeURIComponent(store.id)}`, undefined, 'DELETE');
                      setDeletingStore(null);
                      await load();
                      await refresh();
                    });
                  }}
                >
                  Geschäft löschen
                </button>
                <button className="secondary-button" onClick={() => setDeletingStore(null)}>
                  Abbrechen
                </button>
              </div>
            )}
          </div>
        ))}
        <form
          className="settings-row"
          onSubmit={(event) => {
            event.preventDefault();
            void run(async () => {
              await api('/api/stores', { name: newStore.trim(), icon: '🛒' });
              setNewStore('');
              await load();
              await refresh();
            });
          }}
        >
          <input
            className="select"
            aria-label="Neues Geschäft"
            placeholder="Geschäft hinzufügen"
            value={newStore}
            onChange={(event) => setNewStore(event.target.value)}
            maxLength={80}
            required
          />
          <button
            className="icon-button"
            aria-label="Geschäft hinzufügen"
            type="submit"
            disabled={busy || !newStore.trim()}
          >
            <Plus size={20} />
          </button>
        </form>
      </section>

      {admin && !shared && (
        <>
          <section className="settings-section">
            <h2 className="section-heading">
              <Users size={19} /> Mitglieder
            </h2>
            <p className="muted">
              Bis zu fünf Personen teilen diese Liste. Einladungen sind sieben Tage gültig.
            </p>
            {members.map((member) => (
              <div className="member-setting" key={member.id}>
                <div className="settings-row">
                  <div>
                    <strong>
                      {member.name}
                      {member.id === user.id ? ' (du)' : ''}
                    </strong>
                    <small className="muted">
                      {member.role === 'admin'
                        ? 'Administrator'
                        : member.active
                          ? 'Mitglied'
                          : 'Deaktiviert'}
                    </small>
                  </div>
                  {member.id !== user.id && (
                    <button
                      className="secondary-button"
                      disabled={busy}
                      onClick={() => {
                        void run(async () => {
                          await api(
                            `/api/admin/users/${encodeURIComponent(member.id)}`,
                            { active: !member.active },
                            'PATCH',
                          );
                          await load();
                          notify(member.active ? 'Benutzer deaktiviert.' : 'Benutzer aktiviert.');
                        });
                      }}
                    >
                      {member.active ? 'Deaktivieren' : 'Aktivieren'}
                    </button>
                  )}
                </div>
                {member.id !== user.id && member.active === 1 && (
                  <div className="settings-actions">
                    <button
                      className="secondary-button"
                      disabled={busy}
                      onClick={() => {
                        void run(async () => {
                          await api(
                            `/api/admin/users/${encodeURIComponent(member.id)}/sessions`,
                            undefined,
                            'DELETE',
                          );
                          notify(`Alle Sitzungen von ${member.name} wurden widerrufen.`);
                        });
                      }}
                    >
                      Sitzungen widerrufen
                    </button>
                    <button
                      className="secondary-button"
                      disabled={busy}
                      onClick={() => {
                        void run(async () => {
                          const result = await api<{ url: string }>('/api/admin/recovery', {
                            userId: member.id,
                          });
                          setSharedLink({
                            label: `Passkey-Wiederherstellung für ${member.name} · 1 Stunde gültig`,
                            url: result.url,
                          });
                        });
                      }}
                    >
                      Passkey wiederherstellen
                    </button>
                  </div>
                )}
              </div>
            ))}
            <button
              className="primary-button"
              disabled={busy || members.filter((member) => member.active).length >= 5}
              onClick={() => {
                void run(async () => {
                  const result = await api<{ id: string; url: string; expiresAt: number }>(
                    '/api/admin/invitations',
                    {},
                  );
                  setSharedLink({
                    label: 'Einladung · 7 Tage gültig · einmal verwendbar',
                    url: result.url,
                    invitationId: result.id,
                    expiresAt: result.expiresAt,
                  });
                  await load();
                });
              }}
            >
              <Plus size={17} /> Person einladen
            </button>
            {invitations
              .filter(
                (invitation) =>
                  !invitation.used_at &&
                  !invitation.revoked_at &&
                  invitation.expires_at > Date.now(),
              )
              .map((invitation) => (
                <div className="settings-row" key={invitation.id}>
                  <span className="muted">Einladung bis {date(invitation.expires_at)}</span>
                  <button
                    className="secondary-button"
                    disabled={busy}
                    onClick={() => {
                      void run(async () => {
                        await api(
                          `/api/admin/invitations/${encodeURIComponent(invitation.id)}`,
                          undefined,
                          'DELETE',
                        );
                        setSharedLink(null);
                        await load();
                        notify('Einladung widerrufen.');
                      });
                    }}
                  >
                    Widerrufen
                  </button>
                </div>
              ))}
          </section>
          {sharedLink && (
            <section className="settings-section link-box">
              <h2 className="section-heading">
                <Link size={19} /> Link teilen
              </h2>
              <p className="muted">{sharedLink.label}</p>
              {sharedLink.invitationId && sharedLink.expiresAt ? (
                <InvitationQr
                  url={sharedLink.url}
                  expiresAt={sharedLink.expiresAt}
                  inactive={
                    invitations.find((invitation) => invitation.id === sharedLink.invitationId)
                      ?.revoked_at
                      ? 'revoked'
                      : invitations.find((invitation) => invitation.id === sharedLink.invitationId)
                            ?.used_at
                        ? 'used'
                        : undefined
                  }
                  onNotice={notify}
                />
              ) : (
                <>
                  <input
                    aria-label="Link zum Teilen"
                    readOnly
                    value={sharedLink.url}
                    onFocus={(event) => event.currentTarget.select()}
                  />
                  <div className="settings-actions">
                    <button
                      className="secondary-button"
                      onClick={() => {
                        void copyLink();
                      }}
                    >
                      <Copy size={16} /> Link kopieren
                    </button>
                  </div>
                </>
              )}
              <button className="secondary-button" onClick={() => setSharedLink(null)}>
                Schließen
              </button>
              <p className="muted">
                Der Link wird nur hier angezeigt. Teile ihn privat mit der richtigen Person.
              </p>
            </section>
          )}
        </>
      )}

      <section className="settings-section">
        <h2 className="section-heading">
          <HardDriveDownload size={19} /> Datensicherung
        </h2>
        <p className="muted">
          Sichere Artikel, Produkte, Kategorien, Geschäfte und Vorschläge als JSON. Zugangsdaten
          sind nicht enthalten.
        </p>
        <button
          className="secondary-button"
          disabled={busy}
          onClick={() => {
            void exportBackup();
          }}
        >
          <Download size={17} /> Backup herunterladen
        </button>
        {admin && (
          <>
            <label className="secondary-button import-file">
              <Upload size={17} /> Sicherung auswählen
              <input
                type="file"
                accept=".json,application/json"
                disabled={busy}
                aria-label="JSON-Sicherung importieren"
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  event.target.value = '';
                  if (file) void previewBackup(file);
                }}
              />
            </label>
            {pendingImport && (
              <div className="inline-confirm" role="region" aria-label="Importvorschau">
                <h3>Importvorschau</h3>
                <p>{pendingImport.filename}</p>
                <dl className="backup-counts">
                  <div>
                    <dt>Artikel</dt>
                    <dd>{pendingImport.preview.counts.items}</dd>
                  </div>
                  <div>
                    <dt>Kategorien</dt>
                    <dd>{pendingImport.preview.counts.categories}</dd>
                  </div>
                  <div>
                    <dt>Geschäfte</dt>
                    <dd>{pendingImport.preview.counts.stores}</dd>
                  </div>
                  <div>
                    <dt>Vorschläge</dt>
                    <dd>{pendingImport.preview.counts.suggestions}</dd>
                  </div>
                  <div>
                    <dt>Produkte</dt>
                    <dd>{pendingImport.preview.counts.products ?? 0}</dd>
                  </div>
                </dl>
                <p>
                  Die aktuelle gemeinsame Liste wird ersetzt. Noch ausstehende Offline-Änderungen
                  bleiben zur Überprüfung erhalten.
                </p>
                <label className="settings-row">
                  <input
                    type="checkbox"
                    checked={importConfirmed}
                    onChange={(event) => setImportConfirmed(event.target.checked)}
                  />
                  <span>
                    Ich habe die Vorschau geprüft und möchte die aktuellen Daten ersetzen.
                  </span>
                </label>
                <div className="settings-actions">
                  <button
                    className="danger-button"
                    disabled={busy || !importConfirmed}
                    onClick={() => {
                      void importBackup();
                    }}
                  >
                    Sicherung wiederherstellen
                  </button>
                  <button
                    className="secondary-button"
                    disabled={busy}
                    onClick={() => setPendingImport(null)}
                  >
                    Abbrechen
                  </button>
                </div>
              </div>
            )}
          </>
        )}
      </section>

      <section className="settings-section">
        <h2 className="section-heading">Artikelvorschläge</h2>
        <p className="muted">
          Gelernte Artikelnamen und Häufigkeiten löschen. Grundvorschläge, die aktuelle Liste und
          gespeicherte Produkte bleiben erhalten.
        </p>
        {!resetSuggestionsConfirm ? (
          <button className="secondary-button" onClick={() => setResetSuggestionsConfirm(true)}>
            Artikelvorschläge zurücksetzen
          </button>
        ) : (
          <div
            className="inline-confirm"
            role="region"
            aria-label="Artikelvorschläge zurücksetzen bestätigen"
          >
            <p>Alle gespeicherten Artikelvorschläge zurücksetzen?</p>
            <button
              className="danger-button"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  await onResetSuggestions();
                  setResetSuggestionsConfirm(false);
                  notify('Artikelvorschläge zurückgesetzt.');
                })
              }
            >
              Vorschläge löschen
            </button>
            <button
              className="secondary-button"
              disabled={busy}
              onClick={() => setResetSuggestionsConfirm(false)}
            >
              Abbrechen
            </button>
          </div>
        )}
      </section>
      <section className="settings-section install-hint">
        <h2 className="section-heading">
          <Monitor size={19} /> Als App verwenden
        </h2>
        <p className="muted">
          Öffne die Liste in Safari, tippe auf „Teilen“ und dann auf „Zum Home-Bildschirm“. Lade die
          Liste einmal online, bevor du sie offline verwendest.
        </p>
      </section>

      <section className="settings-section">
        {!logoutConfirm ? (
          <button className="danger-button" disabled={busy} onClick={() => setLogoutConfirm(true)}>
            <LogOut size={17} /> {shared ? 'Zugang auf diesem Gerät entfernen' : 'Abmelden'}
          </button>
        ) : (
          <div className="inline-confirm">
            <p>
              {shared
                ? 'Zugang auf diesem Gerät entfernen? Deine lokal gespeicherten Änderungen bleiben erhalten. Du kannst den privaten Link später erneut öffnen.'
                : 'Abmelden? Deine lokal gespeicherten Änderungen bleiben für deine nächste Anmeldung erhalten.'}
            </p>
            <button
              className="danger-button"
              disabled={busy}
              onClick={() => {
                void run(onLogout);
              }}
            >
              {shared ? 'Zugang entfernen' : 'Jetzt abmelden'}
            </button>
            <button className="secondary-button" onClick={() => setLogoutConfirm(false)}>
              Abbrechen
            </button>
          </div>
        )}
      </section>
    </div>
  );
}
