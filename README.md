# einkaufsliste-pwa-workers-dev

Eine private Einkaufsliste für bis zu fünf Personen, als installierbare PWA auf Cloudflare Workers mit D1. React, TypeScript und IndexedDB ermöglichen Änderungen ohne Verbindung; der eigene Worker synchronisiert sie anschließend.

- Artikel, Geschäfte, frei sortierbare Kategorien und gemeinsame Vorschläge.
- Einkaufsmodus, Barcode-Scanner, Produktzuordnung, Verlauf und Rückgängig.
- Passkeys und Einladungen mit QR-Code; alternativ ein gemeinsamer privater Zugangslink.
- Hell-/Dunkelmodus, JSON-Backups und Wiederherstellung.

## Voraussetzungen

[Node.js 26 LTS](https://nodejs.org/en/about/previous-releases) mit npm, Git und ein aktueller Browser. Unterstützt werden außerdem Node 22 ab 22.13 und Node 24. Für das Hosting genügt ein kostenloser Cloudflare-Account; eigene Domain, E-Mail-Dienst und kostenpflichtige Zusatzdienste sind nicht erforderlich. GitHub oder GitLab sind optional.

Die folgenden Befehle sind für PowerShell geschrieben. Unter anderen Shells die interaktiven Variablen entsprechend setzen.

## Lokal starten

```powershell
$repository = Read-Host "HTTPS-URL des Git-Repositories"
git clone $repository einkaufsliste-pwa-workers-dev
cd einkaufsliste-pwa-workers-dev
npm ci
npm run configure
npm run db:migrate
npm run setup:local
npm run dev
```

Den ausgegebenen vertraulichen **Einrichtungslink** für `http://localhost:8787` öffnen, Namen eingeben und den ersten Passkey erstellen. Eine erfolgreiche Registrierung richtet den Administrator ein und sperrt die Ersteinrichtung dauerhaft. Der Rechner benötigt dafür eine eingerichtete Gerätesperre beziehungsweise einen geeigneten Authentifikator.

`configure` legt nur fehlende `wrangler.jsonc` und `.dev.vars` an. Bestehende Dateien werden erhalten. Die lokale Datenbank liegt unter `.wrangler/`; weder sie noch die beiden Konfigurationsdateien werden versioniert. Den Setup-Befehl nur zur Ersteinrichtung ausführen. Für lokale Entwicklung mit bestehendem Setup direkt `npm run dev` verwenden.

## Auf Cloudflare einrichten

Diese Schritte einmal für eine **neue, leere Installation** ausführen. Lokale Testkonten werden nicht übernommen.

1. [Cloudflare-Account erstellen](https://dash.cloudflare.com/sign-up), **Workers Free** verwenden und unter **Workers & Pages → Your subdomain** eine neutrale `workers.dev`-Subdomain wählen. Die dauerhafte Adresse lautet `Workername.Subdomain.workers.dev`.
2. Im Projekt anmelden und eine eigene D1-Datenbank erstellen:

   ```powershell
   npx wrangler login
   npx wrangler d1 create einkaufsliste
   ```

   Im Browser den gewünschten Account bestätigen. Die ausgegebene `database_id` aufbewahren. Noch kein neues Binding automatisch in die Konfiguration übernehmen.

3. Eigene Konfiguration erzeugen:

   ```powershell
   $appOrigin = Read-Host "Vollständige App-Adresse: https://Workername.Subdomain.workers.dev"
   npm run configure -- --production --origin $appOrigin
   ```

   Die echte `database_id` eingeben und **passkey** mit Enter bestätigen. Der Befehl setzt Binding **DB**, `ORIGIN`, `RP_ID` und Worker-Namen. Eine vorhandene Konfiguration wird vorher unter `.wrangler/wrangler-before-configure.jsonc` gesichert. Er erstellt keine Cloudflare-Ressourcen. Account-ID, D1-ID, Origin und RP-ID sind Konfiguration, keine Secrets; sie bleiben hier zur Portabilität trotzdem lokal.

4. Schema anwenden, veröffentlichen und Setup-Secret setzen:

   ```powershell
   npm run db:migrate:remote
   npm run deploy
   npm run setup:remote -- --origin $appOrigin
   ```

   Die Migration verwendet ausschließlich die konfigurierte Datenbank. Das erste Deployment stellt die App bereit; ohne Einrichtung hat noch niemand Zugriff auf die Liste. `setup:remote` erzeugt einen Zufallstoken, setzt nur dessen Hash als Worker-Secret und gibt den einmaligen Einrichtungslink aus. Das Setzen des Secrets veröffentlicht eine neue Worker-Version. `.dev.vars` wird nicht hochgeladen.

5. Den ausgegebenen `#setup`-Link auf der gewählten HTTPS-Adresse öffnen und den **ersten Administrator samt Passkey** registrieren. Die App anschließend über die normale Adresse öffnen und die Anmeldung prüfen. Einen zweiten unabhängigen Passkey unter Einstellungen hinzufügen.
6. Unter **Einstellungen → Mitglieder → Person einladen** einen Link oder QR-Code privat teilen. Eingeladene Personen wählen einen Namen und registrieren einen eigenen Passkey. Einladungen gelten sieben Tage, sind einmalig verwendbar und widerrufbar.

Passkeys gehören zur konfigurierten RP-ID. Eine Neuinstallation verwendet eine neue Datenbank und neue Passkeys. Bei bestehenden Installationen weder Domain noch Anmeldemodus beiläufig ändern; siehe [Sicherheit und Wiederherstellung](docs/SECURITY.md).

### Alternativ: gemeinsamer privater Link

Bei Schritt 3 **shared-link** wählen und in Schritt 4 statt `setup:remote` Folgendes ausführen:

```powershell
npm run access:remote -- --origin $appOrigin
```

Den vollständigen `#access`-Link privat an die Gruppe geben. Jede Person damit hat Verwaltungsrechte; persönliche Konten und Einladungen sind in diesem Modus deaktiviert. **Einstellungen → Gemeinsamer Zugang → Zugang teilen** zeigt den QR-Code. Lokal ersetzt `npm run access:local` den Setup-Befehl und aktiviert den Linkmodus in `.dev.vars`. Rotation nur bewusst mit `--rotate`: Sie sperrt alte Links und Link-Sitzungen.

## Auf dem Handy

Die HTTPS-Adresse einmal online öffnen und synchronisieren. Auf dem iPhone in Safari **Teilen → Zum Home-Bildschirm**, auf Android im Browser **App installieren** wählen. Falls die installierte App eine eigene Sitzung verwendet, dort erneut anmelden. Nach einem Update den angebotenen Neustart übernehmen; Website-Daten bei ausstehenden Offline-Änderungen erhalten.

## Updates

Vor Änderungen eine aktuelle Sicherung erstellen. Im eingerichteten Projekt:

```powershell
git pull --ff-only
npm ci
npm run check
npm run db:migrate:remote
npm run deploy
```

Bereits angewendete Migrationen werden übersprungen. D1-Daten, Worker-Secrets und lokale Konfiguration bleiben erhalten; ein Deployment setzt die Liste nicht zurück. `configure --production`, `setup:*` und `access:*` sind keine regulären Update-Schritte.

## Daten und Backups

D1 enthält den gemeinsamen Datenbestand. IndexedDB hält je Identität einen lokalen Cache und ungesendete Änderungen; der Service Worker speichert nur die App-Dateien. Ungesendete Änderungen gehen bei gelöschten Browserdaten verloren.

Unter **Einstellungen → Backup** JSON exportieren. Zum Wiederherstellen die Datei auswählen, Vorschau prüfen und den ersetzenden Import ausdrücklich bestätigen; im Passkey-Modus ist ein Administrator erforderlich. Erfasst werden Einkaufsdaten einschließlich Produkte, Vorschläge und bestätigter Zuordnungen, **keine Passkeys oder Sitzungen**. Der Import erzeugt eine neue Generation; alte Offline-Änderungen bleiben zur Prüfung erhalten. Importgrenzen: 1.000 aktive Artikel, je 5.000 Produkte/Vorschläge, je 100 Kategorien/Geschäfte und 3 MB Anfragegröße. Größere Exporte benötigen eine andere vollständige Wiederherstellung.

Vollständige, vertrauliche D1-Sicherung einschließlich Authentifizierung:

```powershell
New-Item -ItemType Directory -Path backups -Force | Out-Null
$backupFile = Join-Path backups ("d1-" + (Get-Date -Format "yyyyMMdd-HHmmss") + ".sql")
npx wrangler d1 export DB --remote --output $backupFile
```

Backups zusätzlich außerhalb des Rechners geschützt aufbewahren. D1 bietet im Free-Tarif außerdem [sieben Tage Time Travel](https://developers.cloudflare.com/d1/reference/time-travel/). Ein vollständiger Restore benötigt Wartungsfenster, neue Generation und Sitzungswiderruf; der Ablauf steht in [SECURITY.md](docs/SECURITY.md#vollständige-d1-wiederherstellung). SQL nicht ungeprüft über eine aktive Datenbank einspielen.

## Kosten und Grenzen

Offizielle Free-Kontingente, geprüft am 3. Dezember 2026:

| Dienst                                                                 | Kostenloses Kontingent                                                                          |
| ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| [Workers](https://developers.cloudflare.com/workers/platform/pricing/) | 100.000 dynamische Anfragen/Tag, 10 ms CPU je Aufruf; statische Assets kostenlos und unbegrenzt |
| [D1-Nutzung](https://developers.cloudflare.com/d1/platform/pricing/)   | 5 Mio. gelesene und 100.000 geschriebene Zeilen/Tag                                             |
| [D1-Speicher](https://developers.cloudflare.com/d1/platform/limits/)   | 10 Datenbanken, insgesamt 5 GB, höchstens 500 MB je Datenbank; Time Travel 7 Tage               |

Die App ist für eine kleine private Gruppe und den Free-Tarif ausgelegt. Sichtbare Clients fragen etwa alle fünf Sekunden nach Änderungen; API-Aufrufe und SQL-Trigger verbrauchen Kontingente. Speicher und Nutzung im Dashboard beobachten, insbesondere bei dauerhaft geöffneten Geräten. Authentifizierung und große Importe können CPU-Grenzen erreichen; lokale Tests belegen keine Cloud-CPU-Laufzeit. **Workers Free beibehalten**, keine kostenpflichtigen Pläne oder Zusatzdienste aktivieren. Bei ausgeschöpften Free-Kontingenten kann die App vorübergehend ausfallen.

## Weiterentwicklung und Lizenz

[Architektur](docs/ARCHITECTURE.md) · [Entwicklung, Tests und Git](docs/DEVELOPMENT.md) · [Sicherheit und Recovery](docs/SECURITY.md)

Projektcode: [MIT](LICENSE). Abhängigkeiten behalten ihre jeweiligen Lizenzen; Decoder-Hinweise liegen unter `public/licenses/`. Externe Produktdaten und Bilder haben [eigene Lizenzbedingungen](https://openfoodfacts.github.io/openfoodfacts-server/api/tutorials/license-be-on-the-legal-side/), die auch bei Weitergabe zu beachten sind.
