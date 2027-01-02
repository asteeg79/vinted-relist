import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { createFakeDocument } from './helpers/fake-dom.js';
import { installChromeMock } from './helpers/chrome-mock.js';

/**
 * Fremder Text landet als Text in der Oberfläche, nie als HTML.
 *
 * Fehlermeldungen tragen den Antworttext von Vinted (`ApiError`: „HTTP 400: <body>"), und
 * der kam im Toast und im Popup über `innerHTML` an. Diese Tests schicken genau so eine
 * Meldung durch den echten Ablauf und prüfen zweierlei: der Text steht wörtlich da, und
 * keine innerHTML-Zuweisung enthält ihn.
 */
const PAYLOAD = '<img src=x onerror=alert(1)>';
const API_ERROR = `HTTP 400: ${PAYLOAD}`;

const tick = () => new Promise(resolve => setImmediate(resolve));

// ---------- Toast auf der Vinted-Seite (content/content.js) ----------

/** Lädt das Content-Skript in einen frischen Kontext, klickt „Relist" und liefert den Toast. */
async function runToast(reply) {
  const document = createFakeDocument();
  const listeners = {};
  const card = { querySelector: () => null, appendChild: btn => { card.btn = btn; }, setAttribute() {} };
  document.cards = [card];
  const context = {
    document,
    location: { origin: 'https://www.vinted.de' },
    setTimeout: () => 0,
    MutationObserver: class { observe() {} },
    VintedCardPolicy: { CARD_SELECTOR: '*', BOOST_SELECTOR: '*', relistability: () => ({ ok: true, itemId: '42' }) },
    chrome: {
      runtime: { onMessage: { addListener() {} }, sendMessage: async msg => reply(msg) },
      storage: { onChanged: { addListener: fn => { listeners.storage = fn; } } }
    }
  };
  context.window = context;
  vm.createContext(context);
  vm.runInContext(readFileSync(new URL('../content/content.js', import.meta.url), 'utf8'), context);

  card.btn.listeners.click[0]({ preventDefault() {}, stopPropagation() {} });
  for (let i = 0; i < 5; i++) await tick();
  const toast = document.getElementById('vrToast');
  return { document, body: toast.querySelector('.vr-toast-body') };
}

test('Toast: eine Fehlermeldung von Vinted mit HTML darin erscheint wörtlich', async () => {
  const { document, body } = await runToast(msg => (msg.type === 'relist/preflight' ? { ok: false, error: API_ERROR } : null));
  assert.equal(body.textContent, `Fehler: ${API_ERROR}`);
  assert.equal(body.elements().some(e => e.tagName === 'IMG'), false);
  assert.ok(document.htmlWrites.every(html => !html.includes(PAYLOAD)), 'der Fehlertext lief durch innerHTML');
});

test('Toast: Ergebnis mit Link — Umbruch und Link sind Knoten, der Text bleibt Text', async () => {
  const message = { kind: 'warning', text: PAYLOAD, newId: '7', newUrl: 'https://www.vinted.de/items/7' };
  const { document, body } = await runToast(msg => (msg.type === 'relist/preflight'
    ? { ok: true, gates: [], steps: [] }
    : { message }));
  const [result] = body.elements();
  assert.equal(result.className, 'vr-toast-result warning');
  assert.deepEqual(result.elements().map(e => e.tagName), ['BR', 'A']);
  const link = result.elements()[1];
  assert.equal(link.href, message.newUrl);
  assert.equal(link.target, '_blank');
  assert.equal(result.textContent, `${PAYLOAD}Zum neuen Artikel #7`);
  assert.ok(document.htmlWrites.every(html => !html.includes(PAYLOAD)));
});

// ---------- Statuszeile im Popup (popup/popup.js) ----------

let popupRun = 0;

/** Importiert das Popup frisch, trägt eine gültige URL ein und drückt den Knopf. */
async function runPopup(reply) {
  const document = createFakeDocument({ autoIds: true });
  globalThis.document = document;
  installChromeMock();
  Object.assign(globalThis.chrome.runtime, { sendMessage: async msg => reply(msg), getURL: p => p });
  globalThis.chrome.storage.onChanged = { addListener() {} };
  globalThis.chrome.tabs = { query() {}, create() {} };

  await import(`../popup/popup.js?run=${++popupRun}`);
  document.getElementById('url').value = 'https://www.vinted.de/items/42-hose';
  await document.getElementById('go').listeners.click[0]();
  await tick();
  return { document, status: document.getElementById('status') };
}

test('Popup: eine Fehlermeldung von Vinted mit HTML darin erscheint wörtlich', async () => {
  const { document, status } = await runPopup(msg => (msg.type === 'relist/preflight' ? { ok: false, error: API_ERROR } : null));
  assert.equal(status.textContent, `Fehler: ${API_ERROR}`);
  assert.equal(status.className, 'status error');
  assert.equal(status.elements().length, 0);
  assert.ok(document.htmlWrites.every(html => !html.includes(PAYLOAD)), 'der Fehlertext lief durch innerHTML');
});

test('Popup: Ergebnis mit Links — Umbrüche und Links sind Knoten, der Text bleibt Text', async () => {
  const message = {
    kind: 'warning', text: PAYLOAD,
    newId: '7', newUrl: 'https://www.vinted.de/items/7',
    oldId: '42', oldUrl: 'https://www.vinted.de/items/42'
  };
  const { document, status } = await runPopup(msg => (msg.type === 'relist/preflight'
    ? { ok: true, gates: [] }
    : { message }));
  assert.deepEqual(status.elements().map(e => e.tagName), ['BR', 'A', 'BR', 'A']);
  const [, newLink, , oldLink] = status.elements();
  assert.equal(newLink.href, message.newUrl);
  assert.equal(oldLink.href, message.oldUrl);
  assert.equal(status.textContent, `${PAYLOAD}Neu: 7Original: 42`);
  assert.ok(document.htmlWrites.every(html => !html.includes(PAYLOAD)));
});
