# Entwicklung

Einrichtung und Hosting stehen in der [README](../README.md). Änderungen an Produktion bleiben ein gesonderter, bewusster Schritt.

## Struktur und Befehle

Client, Worker und gemeinsame Verträge liegen unter `src/`; `scripts/` enthält Setup, Konfiguration, Testserver und reproduzierbare Bild-/Kamerafixtures. `tests/` enthält Unit-/D1-Tests, `tests/e2e/` Browserabläufe. Lokale Zustände und generierte Dateien bleiben ignoriert.

| Befehl                                   | Zweck                                                                  |
| ---------------------------------------- | ---------------------------------------------------------------------- |
| `npm run dev`                            | Build und lokaler Worker auf localhost:8787                            |
| `npm run dev:ui`                         | Vite mit Hot Reload auf localhost:5173, API-Proxy zu 8787              |
| `npm run db:migrate`                     | Nur lokale D1-Migrationen                                              |
| `npm run typecheck`, `npm run lint`      | Strict-TypeScript und ESLint                                           |
| `npm run format`, `npm run format:check` | Einheitliches Format schreiben beziehungsweise prüfen                  |
| `npm test`                               | Vitest einschließlich Worker-/D1-Integration                           |
| `npm run test:e2e`                       | Chromium sowie mobile WebKit-Kategoriesortierung                       |
| `npm run check`                          | Typecheck, Lint, Format, alle Vitest-Tests und Produktionsbuild        |
| `npm run deploy:check`                   | Build und Wrangler-Dry-Run; kein Deployment und keine Remote-Migration |

Für Browserprüfungen vorher `npx playwright install chromium webkit` ausführen; unter Linux gegebenenfalls `--with-deps` ergänzen. Playwright startet isolierte Worker und leere lokale Datenbanken auf 8788/8789. Kamera-Fixtures werden erzeugt, virtuelle Passkeys verwenden keine echten Konten. Echte Cloudflare-Zugangsdaten werden dafür nicht benötigt.

Neue Einrichtungsvorlagen wählen `shared-link`. Der bestehende serverseitige Fallback für ältere Konfigurationen und sämtliche Authentifizierungsabläufe bleiben unverändert. Passkeys werden ausschließlich bei bewusst gewähltem Modus eingerichtet.

## Anleitung und Demo-Bilder

`docs/index.html` direkt öffnen oder den Ordner `docs/` statisch ausliefern. Die Seite benötigt weder Build noch Backend. GitHub Pages verwendet `main` und `/docs`; die Aktivierung erfolgt bewusst nach eigener Freigabe, siehe README.

```powershell
npx playwright install chromium
npm run docs:screenshots
```

Der Befehl erzeugt echte, einheitliche WebP-Aufnahmen in `docs/screenshots/`. Er verwendet den vorhandenen Testserver mit einer neuen lokalen D1 auf Port 8790, künstliche Artikel, einen lokalen Produktkatalog und die vorhandene Kamera-Fixture. Die reservierte `.invalid`-Adresse wird nur im Demo-Browser auf Loopback abgebildet. Der öffentlich erkennbare Demo-Code ist kein Geheimnis und gewährt außerhalb dieses kurzlebigen Testservers keinen Zugang. Die echte Linkprüfung erzeugt den QR-Code aus genau diesem Demo-Link. Nach der Aufnahme wird der Server beendet; echte Konfiguration und Sessions bleiben unangetastet.

Die Kamera-Fixture zeigt zunächst einen unvollständigen und anschließend einen lesbaren Testbarcode. Das ist keine Aufnahme eines echten Produkts und kein Nachweis einer externen Produktdatenbankabfrage. Reale Geräteprüfgrenzen stehen unten. Temporäre Demo-Zustände bleiben ignoriert unter `.wrangler/`; nur die Demo-Screenshots gehören ins Repository. HTML, CSS und Bilder liegen vollständig unter `docs/`, ohne externe Ressourcen oder fest eingebauten Repository-/Produktionshost.

Für Hot Reload `ORIGIN` in `.dev.vars` auf `http://localhost:5173` setzen, `RP_ID="localhost"` erhalten und den lokalen Worker neu starten. Dann `dev:ui` in einem zweiten Terminal starten. Alle Browserzugriffe müssen dieselbe gewählte Origin verwenden; der Vite-Modus registriert keinen Service Worker. PWA-/Offline-Verhalten über `npm run dev` auf 8787 prüfen und dafür die Origin zurücksetzen.

## Migrationen und Sync-Regeln

- Bereits ausgelieferte SQL-Dateien erhalten. Neue Änderungen als nächste nummerierte Migration ergänzen; Binding heißt immer `DB`.
- Frischinstallationen in D1-Tests wenden automatisch alle Migrationen an. Historische Upgrade-Tests prüfen zusätzlich Belegerhalt und Triggerübergänge. Triggerbodies beim Aufteilen von SQL nicht an inneren Semikolons trennen.
- Mutation, Log und Beleg bleiben atomar. Quittierte Operations-IDs nicht erneut anwenden; Konfliktentwürfe vor Entfernen ihrer Queue-Einträge speichern. Delta-Seiten können dem Schreibbeleg hinterherlaufen.
- Tombstones und Belege nicht nach Alter löschen. Import verlangt neue Generation, Digest und bestätigte Ausgangsgeneration. Alte Queues bleiben zur Prüfung erhalten.
- Protokollversion 2 schützt Konflikt- und Undo-Antworten. Alte Clients erhalten gegebenenfalls HTTP 426. `worker_protocol` schützt zusätzlich den Übergang zwischen Schema- und Worker-Update; unsichere alte Restore-Operationen bleiben gesperrt.
- Undo prüft `baseVersion` **und** `undoOf`. Eine frisch geladene Version ersetzt niemals die ursprüngliche Undo-Berechtigung. Verlauf ausblenden entfernt keinen Tombstone.
- Kategorien werden global als ganze Reihenfolge gespeichert; keine Geschäftssortierung. Touch-/Tastatur-Handles bleiben zugänglich, der Bereich „Erledigt“ bleibt am Ende.

## Matching, Cache und Sicherheit

Der Grundwortschatz mit getrennten Suchaliasen liegt in `src/shared/groceryTerms.ts`; Barcode-/Merkmalsregeln in `matching.ts`. Bestätigte Kategorien desselben normalisierten Namens haben Vorrang. Gruppenkandidaten sind keine Produktidentität: Varianten, Eigenschaften und bestätigte Alternativen konservativ prüfen. Ein Vorschlagsreset darf historische Namen nicht wieder aus Artikeln erzeugen; der projizierte Vorschlagskatalog ist maßgeblich. Produkte und bestätigte Zuordnungen bleiben beim Reset erhalten.

Vite baut eine vollständige Offline-Assetliste einschließlich dynamischem Scanner und WASM. Nach Änderungen den gebauten Service Worker auf ersetzte Marker und vorhandene Assetpfade prüfen. Private API-Antworten, Tokens und Sitzungen gehören nicht in diesen Cache. Iconquellen lassen sich mit `npm run icons` reproduzieren; notwendige kleine App-Icons und Decoder-Lizenzhinweise bleiben versioniert.

Strict Mode beibehalten, `any` vermeiden und englische Kommentare auf Gründe, Grenzen und Sicherheitsannahmen beschränken. Authentifizierung, Generationen, SQL-Trigger, Backup und Queue-Verarbeitung benötigen Regressionstests. Konfiguration/Secrets nie in Testfixtures kopieren; HTTP-Header und Serverantworten dürfen keine Rohgeheimnisse protokollieren.

## Grenzen der automatischen Abnahme

Echte iPhone-Kamera, Face ID, iCloud-Passkey-Synchronisierung, Safari-PWA-Speicher, Bildschirmtastatur, Android-Ausfüllleiste und natives Teilen auf Zielgeräten prüfen. Virtuelle Authentifikatoren und Kamerabilder ersetzen diese Prüfung nicht. Lokale Worker belegen auch keine Einhaltung der Cloudflare-CPU-Grenze.

Der Wortschatz ist deutsch und begrenzt; allgemeine unscharfe Tippfehlersuche sowie Einheitenumrechnung wie „0,5 kg“ zu „500 g“ fehlen. Gleichzeitige Lernkorrekturen an derselben Artikelzeile erzeugen Konflikte. Bei verschiedenen gleichnamigen Zeilen entscheidet bisher die letzte Aktualisierung; dafür existiert kein übergreifender Regelkonfliktdialog.

## GitHub oder GitLab

Auf der gewählten Plattform ein **leeres Repository** anlegen: öffentlich oder privat, ohne zusätzliche README, Lizenz oder `.gitignore`. Im lokalen Projekt:

```powershell
$remote = Read-Host "HTTPS-URL des leeren GitHub-/GitLab-Repositories"
git remote add origin $remote
git push -u origin main
```

Für eigene spätere Commits eine lokale Git-Identität setzen; eine von der Plattform bereitgestellte Noreply-Adresse schützt die persönliche E-Mail-Adresse:

```powershell
git config user.name (Read-Host "Git-Anzeigename")
git config user.email (Read-Host "Git-E-Mail oder Noreply-Adresse")
git status --short
git add src docs README.md
git diff --cached
git commit -m "Beschreibe die Änderung"
git push
```

Nur tatsächlich geprüfte Änderungen stagen. Vor jedem Push Konfigurationsdateien und Backups ausgeschlossen halten. Klonen auf einem anderen Rechner: die ersten vier Befehle unter [Lokal starten](../README.md#lokal-starten), danach dort die eigene Konfiguration anlegen. Ein Git-Push veröffentlicht keinen Cloudflare-Worker.

## Referenzen

Konventionen orientieren sich am [offiziellen React-Template](https://github.com/cloudflare/templates/tree/main/react-starter-template) und [workers-sdk](https://github.com/cloudflare/workers-sdk), ohne deren Monorepo-Struktur zu übernehmen. Verbindlich für CLI und Betrieb: [Wrangler-Konfiguration](https://developers.cloudflare.com/workers/wrangler/configuration/), [Secrets](https://developers.cloudflare.com/workers/configuration/secrets/), [D1-Befehle](https://developers.cloudflare.com/d1/wrangler-commands/) und [Migrationen](https://developers.cloudflare.com/d1/reference/migrations/).
