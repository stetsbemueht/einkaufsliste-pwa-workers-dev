# Architektur

Eine Worker-Installation bedient genau eine gemeinsame Liste. Es gibt keinen zusätzlichen Server, keine externe KI und keinen Pflichtdienst neben Workers und D1.

```mermaid
flowchart LR
  UI[React-PWA] <--> IDB[IndexedDB: Serverbasis + Queue]
  UI <-->|HTTPS /api| Worker[Worker: Auth, Sync, Produkte, Backup]
  Worker <--> D1[(D1)]
  Worker -->|feste Anbieter| Products[Produktdatenbanken]
  SW[Service Worker: App-Dateien] --> UI
```

| Bereich                          | Aufgabe                                                                           |
| -------------------------------- | --------------------------------------------------------------------------------- |
| `src/client/`                    | React-Oberfläche, QR, Kamera, IndexedDB und Synchronisierung                      |
| `src/server/`                    | Worker-Routing, Berechtigungen, D1-Operationen und begrenzte Produktabfragen      |
| `src/shared/`                    | Datenverträge, Validierung, GTIN, Matching und allgemeiner Wortschatz             |
| `migrations/`                    | Fortlaufendes D1-Schema einschließlich atomarer Operationstrigger                 |
| `public/sw.js`, `vite.config.ts` | Offline-Shell mit inhaltsabhängiger Cache-Version und allen JS-/CSS-/WASM-Dateien |

## Daten und Synchronisierung

D1 ist die gemeinsame, bestätigte Datenbasis. IndexedDB speichert pro Benutzer Serverbasis, Cursor, Konfliktentwürfe und ausstehende Operationen. Die UI projiziert die Queue auf die Basis; Änderungen erscheinen sofort. Die Queue wird vor Übertragung dauerhaft geschrieben. HTTP 401 oder Netzwerkfehler verwerfen sie nicht.

Jede Operation hat UUID und Generation. Der Worker validiert sie und verarbeitet Mutation, Log und Empfangsbeleg atomar. Wiederholung nach Verbindungsabbruch wirkt nur einmal. Delta-Abfragen verwenden einen monotonen Servercursor und Seiten mit höchstens 100 Ereignissen; sichtbare Online-Clients pollen etwa alle fünf Sekunden. Der Cursor wird erst nach gespeichertem Empfang übernommen.

Unabhängige Feld-Patches bleiben kombinierbar; beim selben Feld gewinnt die zuletzt angenommene Änderung. Bedingte Bearbeitungen prüfen `baseVersion` und bewahren Konfliktentwürfe. Dubletten erfordern eine Entscheidung statt stiller Zusammenführung. Tombstones verhindern Wiederbelebung durch alte Offline-Clients; Undo benötigt Version und Ursprungsoperation. Die globale Kategorienreihenfolge ist eine eigene Queue-Operation. Neue Kategorien hängen hinten an; Artikelpositionen innerhalb der Kategorie bleiben unverändert.

Ein bestätigter JSON-Import ersetzt fachliche Daten atomar und erzeugt eine neue Generation. Alte Operationen bleiben in einer sichtbaren Prüfliste; sie werden nie automatisch auf die neue Generation umgeschrieben. Belege, Log und Tombstones werden zum Schutz lange offline gebliebener Geräte nicht automatisch gelöscht. D1-Speicher deshalb überwachen.

## Anmeldung und Grenzen

Standard neuer Einrichtungsvorlagen ist `shared-link`: Eine gemeinsame Identität mit Verwaltungsrechten verwendet den privaten Gruppenlink; persönliche Auth-Endpunkte sind deaktiviert. Link, QR-Code und Sitzungen verwenden unverändert die vorhandene Implementierung. Nur die Vorlagen und deren Benutzerführung legen den neuen Standard fest; bestehende Konfigurationen bleiben erhalten.

Optional prüft WebAuthn über SimpleWebAuthn Passkeys gegen genaue Origin und RP-ID. D1 hält öffentliche Schlüssel, einmalige Challenges und gehashte Sitzungstokens; private Schlüssel bleiben beim Authentifikator. Bootstrap und persönliche Einladungen gehören ausschließlich zu diesem optionalen Modus.

Der Worker erzwingt Rechte, Origin-Prüfung, Eingabegrenzen und persistente Rate-Limits. Produktabfragen und Bildproxy verwenden feste HTTPS-Anbieter. Barcodebilder bleiben auf dem Gerät; nur die Produktkennung geht zum Worker. API-Antworten werden nicht im Service-Worker-Cache abgelegt. Grenzen, Domainwechsel und Recovery stehen in [SECURITY.md](SECURITY.md), Entwicklungsregeln in [DEVELOPMENT.md](DEVELOPMENT.md).
