# Sicherheit und Wiederherstellung

## Zugang und lokale Daten

Neue Einrichtungsvorlagen verwenden den gemeinsamen Linkzugang. Passkeys bleiben ein bewusst wählbarer zusätzlicher Modus; bestehende Konfigurationen, Tokens und Sitzungen werden durch die Vorlagenänderung nicht verändert.

Die öffentliche App-Shell enthält keine Einkaufsdaten. Fachliche APIs erfordern eine serverseitige Sitzung; Rollen werden im Worker geprüft. Mutierende Browseranfragen benötigen die konfigurierte Origin und JSON. SQL nutzt Bind-Parameter, Nutzereingaben bleiben Text. CSP und feste Anbieter-Allowlisten begrenzen externe Inhalte. Anmeldung und Tokenendpunkte besitzen persistente Rate-Limits.

Produktiv sind Cookies Secure, HttpOnly und SameSite mit etwa 30 Tagen Laufzeit. D1 speichert nur Sitzungshashes. HTTP ist ausschließlich für eng begrenzte localhost-Entwicklung vorgesehen. Abmelden widerruft die Sitzung, erhält aber benutzergetrennte Einkaufsdaten und ungesendete Änderungen in IndexedDB. Browserprofile und IndexedDB sind keine verschlüsselte Ablage; Website-Daten erst nach Synchronisierung löschen.

Secrets gehören nur in ignorierte `.dev.vars` beziehungsweise Worker-Secrets. Setup-, Einladungs-, Recovery- und Zugangslinks privat halten: Zwischenablage, QR-Bilder, Browserprofile und Screenshots können sie offenlegen. Roh-Tokens, Cookies und Authenticator-Antworten nicht protokollieren. JSON-Backups enthalten keine Authentifizierung; vollständige SQL-Sicherungen enthalten dagegen vertrauliche Konto- und Authentifizierungsdaten.

## Passkeys und Recovery

WebAuthn prüft einmalige, kurzlebige browsergebundene Challenges, genaue Origin, RP-ID, Signatur und Benutzerverifikation. Private Schlüssel und biometrische Daten verlassen den Authentifikator nicht. Der Setup-Link enthält einen zufälligen 256-Bit-Token; gespeichert wird nur der Hash. Erst eine erfolgreiche Registrierung verbraucht die Einrichtung. Ein dauerhafter Datenbankmarker verhindert erneuten Bootstrap, auch wenn ein neues Setup-Secret gesetzt wird. Diesen Marker nicht als Recovery-Abkürzung löschen.

Mindestens zwei unabhängige Passkeys für Administratoren registrieren und Anmeldung testen. Der letzte Passkey lässt sich nicht entfernen. Im Passkey-Modus sind höchstens fünf aktive Personen vorgesehen; die reservierte Linkidentität zählt nicht mit. Administratoren können Einladungen widerrufen, Benutzer deaktivieren und für **andere** aktive Benutzer einen einmaligen, eine Stunde gültigen Recovery-Link ausstellen. Er registriert nur einen neuen Passkey und erzeugt keine Sitzung; anschließend normal mit diesem Passkey anmelden und alte Schlüssel/Sitzungen prüfen.

Sind sämtliche Administrator-Passkeys verloren, gibt es keinen E-Mail-/Passwort-Reset. Vorhandene zweite Administratoren beziehungsweise unabhängige Passkeys nutzen; sonst ist eine kontrollierte betreiberseitige Wiederherstellung mit vorheriger Sicherung erforderlich. Ein Datenbankbackup erzeugt keinen verlorenen privaten Schlüssel neu. Nicht beiläufig die Datenbank oder Bootstrap-Marker löschen.

## Gemeinsamer Link

`AUTH_MODE="shared-link"` verwendet eine getrennte gemeinsame Identität mit Verwaltungsrechten. Persönliche Passkey-, Einladungs-, Recovery- und Benutzerendpunkte sind deaktiviert; vorhandene Konten bleiben gespeichert. Link- und Passkey-Sitzungen gelten jeweils nur im passenden Modus. Vor einem Moduswechsel alle Offline-Queues synchronisieren: Sie werden nicht auf die andere Identität übertragen.

Der Zufallstoken hat 256 Bit; der Worker erhält nur `SHARED_ACCESS_TOKEN_HASH`. Das Fragment wird aus der Adressleiste entfernt und an den eigenen Worker übertragen. Auf ausdrücklichen Wunsch speichert die App den vollständigen Link unter `private-access-link` im **Local Storage im Klartext**. Zugriff auf Browserprofil oder Origin erlaubt das Auslesen. Er liegt nicht im Einkaufsbackup oder Service-Worker-Cache und kann nicht aus dem Serverhash rekonstruiert werden.

QR, Kopieren, natives Teilen und Bilddownload werden bewusst ausgelöst und lokal erzeugt. Online prüft die QR-Ansicht den Link gegen den Worker. Netzwerkfehler oder bloßer Sitzungsablauf löschen einen gemerkten Link nicht; ausdrücklich abgewiesene beziehungsweise ersetzte Tokens werden entfernt. Akzeptiert werden der vollständige Link zur eigenen Origin oder der genaue 43-stellige Code, keine beliebigen Texte oder fremden Hosts.

Rotation: `npm run access:remote -- --origin $appOrigin --rotate` beziehungsweise lokal `npm run access:local -- --rotate`. Das ist eine bewusste Änderung für die ganze Gruppe: Alte Links **und Link-Sitzungen** verlieren Zugriff. Den neuen Link privat verteilen; lokal Worker neu starten. Zugang auf einem einzelnen Gerät entfernen widerruft nur dessen Sitzung, nicht den Gruppenlink.

## Domainwechsel

Passkeys sind an die RP-ID gebunden. `ORIGIN`/`RP_ID` zu ändern migriert keine Schlüssel. Vor einem Wechsel Daten sichern, alle Queues synchronisieren und eine kontrollierte Wiederregistrierung planen; die alte Adresse bis zur geprüften Anmeldung auf der neuen RP-ID erhalten. Bereits abgeschlossene Einrichtung bleibt gesperrt; das Setup-Skript ersetzt diesen Migrationsweg nicht.

Bei einer frischen Installation unter anderer Domain eine neue leere D1-Datenbank und neue Passkeys verwenden. Fachliche Daten können per JSON übertragen werden. Cookies, lokale Queues und installierte PWAs bleiben an ihrer bisherigen Origin; den neuen Zugang zuerst online prüfen und die PWA neu installieren. Einen alten Zugangslink nicht durch bloßen Austausch des Hosts umschreiben.

## Vollständige D1-Wiederherstellung

Für gewöhnliche Einkaufsdaten den geprüften JSON-Import aus der [README](../README.md#daten-und-backups) verwenden. Time Travel und SQL-Restores setzen auch Sequenzen, Schema und Authentifizierung zurück. Erforderlich sind ein Wartungsfenster mit technisch gesperrtem Clientzugriff, aktuelle vollständige Sicherung und Kontrolle des passenden Worker-/Migrationsstands. Ein Bookmark ist nur innerhalb des [Time-Travel-Fensters](https://developers.cloudflare.com/d1/reference/time-travel/) nutzbar und ersetzt keine externe Sicherung.

Den Wiederherstellungspunkt zunächst prüfen. Nur im vorbereiteten Wartungsfenster bewusst wiederherstellen:

```powershell
npx wrangler d1 time-travel info DB
$bookmark = Read-Host "Geprüfter Time-Travel-Bookmark"
npx wrangler d1 time-travel restore DB --bookmark $bookmark
```

Vor erneutem Clientzugriff notwendige Migrationen wieder anwenden. Dann eine **neue fachliche Generation** erzeugen und wiederhergestellte Sitzungen, Challenges, Einladungen und Recovery-Links widerrufen:

```powershell
npm run db:migrate:remote
npx wrangler d1 execute DB --remote --command="UPDATE application_settings SET value=lower(hex(randomblob(16))) WHERE key='generation'; UPDATE shopping_items SET generation=(SELECT value FROM application_settings WHERE key='generation'); UPDATE products SET generation=(SELECT value FROM application_settings WHERE key='generation'); DELETE FROM product_lookup_cache; DELETE FROM sessions; DELETE FROM auth_challenges; UPDATE invitations SET revoked_at=CAST(strftime('%s','now') AS INTEGER)*1000; UPDATE recovery_tokens SET revoked_at=CAST(strftime('%s','now') AS INTEGER)*1000;"
```

Im Linkmodus zusätzlich den Gruppenlink rotieren. Im Passkey-Modus einen wiederhergestellten gültigen Passkey prüfen. Bei Restore vor der Administratorregistrierung auch Bootstrap-Marker und Setup-Secret prüfen. Erst danach Zugriff freigeben; alte Offline-Operationen müssen als Generationenkonflikte sichtbar bleiben. SQL-Exporte bevorzugt in eine separate Datenbank zur Prüfung einspielen, niemals blind über aktive Daten legen.

## Kamera, Produktquellen und Lizenzen

Kameraframes werden auf dem Gerät ausgewertet; nur Produktkennungen gehen an den Worker. Kamera startet auf Benutzeraktion und endet beim Schließen/Hintergrundwechsel. WASM wird ausschließlich von der eigenen Origin geladen; CSP erlaubt dafür `wasm-unsafe-eval`, kein JavaScript-eval. Manuelle Barcodeeingabe bleibt ohne Kamera möglich.

Produktabfrage und Bildproxy verlangen eine Sitzung. Nur feste HTTPS-Anbieter sind erlaubt, mit Typ-/Größenprüfung, Zeitlimits und kontrollierten Weiterleitungen. Anbieter erhalten Barcode und App-User-Agent, keine Browsercookies. Optional kann der Betreiber `PRODUCT_API_USER_AGENT` mit eigener Kontaktangabe konfigurieren. Produktdaten sind nicht als überprüfte Gesundheitsinformation geeignet.

Open-Food-/Beauty-/Pet-Facts-Datenbanken verwenden ODbL, einzelne Inhalte DbCL, Bilder CC BY-SA. Herkunft bleibt bei Korrekturen erhalten; die UI nennt Quellen und Lizenzen. Bei öffentlicher Weitergabe die [offiziellen Bedingungen](https://openfoodfacts.github.io/openfoodfacts-server/api/tutorials/license-be-on-the-legal-side/) beachten. Die App lädt keine Beiträge in diese Datenbanken hoch. Decoder-Lizenzhinweise liegen unter `public/licenses/`; die MIT-Projektlizenz ersetzt keine Drittanbieterbedingungen.

Automatisierte Prüfungen und Geräteprüfgrenzen stehen in [DEVELOPMENT.md](DEVELOPMENT.md#grenzen-der-automatischen-abnahme). Die Anwendung ist kein unabhängig auditiertes Authentifizierungssystem.
