**Vinted Relist: Vertrauensgrenzen und Rechte (ASVS V1/V4 / OWASP A01)**
- Öffentliche Chrome-Erweiterung (MV3) ohne Backend und ohne Laufzeitabhängigkeiten. Vinted-Seiten, Vinted-API-Antworten und KI-Antworten sind nicht vertrauenswürdig; vertrauenswürdig ist nur eigener Code in `background/`, `lib/`, `content/`, `popup/`, `studio/`.
- `manifest.json`: Neue `permissions`, `host_permissions`, `content_scripts.matches`, `externally_connectable`, `web_accessible_resources` oder eine gelockerte `content_security_policy` müssen begründet sein, sonst Fund.
- Nachrichten (`chrome.runtime.onMessage` in `background/service-worker.js`, `content/content.js`) kommen nur von eigenen Teilen, weil `externally_connectable` fehlt. Ein `window.postMessage`-Listener im Content-Script oder Nachrichten von Webseiten sind ein Fund.
- Der `api/call`-Proxy in `content/content.js` führt `fetch` mit den Vinted-Cookies aus (ADR-0001). Pfade baut nur `lib/page-api.js`; Ziele außerhalb der Vinted-API oder Pfade aus Seiten-, API- oder KI-Daten sind ein Fund.
- Eingegebene Artikel-URLs nur über `lib/item.js`/`lib/domains.js` (`isVintedHost`, `VINTED_HOSTS`) annehmen; Lockerungen dieser Prüfung sind ein Fund.

**Vinted Relist: Anmeldung und Geheimnisse (ASVS V2/V6)**
- Keine gespeicherten Vinted-Zugangsdaten. CSRF-Token und Anon-ID nur aus dem `webRequest`-Listener auf `/api/*` bzw. aus `lib/auth.js` (ADR-0003); sie gehen nur an Vinted, nie in Logs (`lib/logger.js`), an die KI oder anderswohin.
- Der Anthropic-Key liegt nur verschlüsselt (PBKDF2 + AES-GCM, `lib/secret.js`) in `storage.local`, im Klartext nur in `storage.session`. Klartext in `storage.local`/`sync`, ein Schlüssel im Code, Weitergabe an den Service Worker oder in Logs ist ein Fund.
- KI-Aufrufe nur aus dem Studio an `https://api.anthropic.com/v1/messages` (`lib/ai.js`).

**Vinted Relist: KI-Funktionen (OWASP LLM01/LLM05/LLM06)**
- `lib/ai.js` erzwingt Tool-Use mit festem Schema (`tool_choice`, `ANALYSIS_SCHEMA`); eine Schemaverletzung verwirft die ganze Antwort. Das Modell füllt nur Felder, entscheiden tun `lib/title.js`, `resolve.js`, `draft-view.js`.
- Zustand und Größe nie raten (ADR-0005). KI-Ausgabe, die ohne diese Prüfungen in ein Inserat geht, Gates überspringt oder Aktionen auslöst, ist ein Fund.

**Vinted Relist: Zerstörende Aktionen (OWASP LLM06 / ASVS V11)**
- Erst anlegen, dann löschen, mit den Gates aus ADR-0002 (`verifyAfterCreate`); nur ein Schreibvorgang zugleich (`lib/write-lock.js`). Bestätigungen und Gates kommen aus `lib/gates.js` und `lib/confirmation.js`. Löschen vor erfolgreichem Anlegen oder ein Weg an den Gates vorbei ist ein Fund.

**Vinted Relist: Ausgabe (ASVS V5 / OWASP A03 XSS)**
- `innerHTML` nur mit eigenen festen Strings. Daten aus Vinted, KI, Fehlermeldungen oder Storage nur per `textContent` bzw. als Knoten (`createElement`, `replaceChildren`); `escapeHtml` gibt es seit 0.123.0 nicht mehr. Neue `innerHTML`/`insertAdjacentHTML` mit solchen Daten sind ein Fund, besonders in `content/content.js`, das im Vinted-DOM läuft.
- Kein `eval`, `new Function` oder nachgeladener Code (MV3-Verbot für Remote-Code).

**Vinted Relist: CI und Lieferkette (ASVS V14 / OWASP A08)**
- Derzeit keine Workflows und keine npm-Abhängigkeiten. Kommen Workflows dazu: keine `${{ github.event.* }}`/`${{ github.head_ref }}` direkt in `run:`, kein `pull_request_target`, Actions auf Commit-SHA, `permissions` minimal. Neue Laufzeitabhängigkeiten oder Skripte von CDNs sind ein Fund.

**Vinted Relist: Bekannte Ausnahmen (kein Fund)**
- Header `anthropic-dangerous-direct-browser-access` in `lib/ai.js` (bewusst, kein Backend).
- Breite Rechte `cookies`, `webRequest`, `scripting`, `tabs` auf den Vinted-Domains und `*.akamaized.net` (bestehend).
- Feste Markup-Strings per `innerHTML` in `content/content.js` (Button, Toast-Gerüst).
