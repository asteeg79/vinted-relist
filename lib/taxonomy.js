/**
 * Vinteds Taxonomie — Kategorien, Farben, Marken, Größen, Pflichtfelder, Preisspanne.
 *
 * Every path and every response shape in here was measured on `/items/new` during the
 * 0b spike (2026-08-14); they are written down in `docs/TECHNISCHE_DOKUMENTATION.md` §6.
 * Nothing is guessed — a wrong id in a public listing is a warranty case (ADR-0005).
 *
 * THE TRANSPORT IS INJECTED. The spike showed that reads from an extension page succeed
 * with the usual headers, so the studio can call Vinted directly and Stufe 2 needs no open
 * Vinted tab. That is a deployment fact, not a design one — this module takes `fetchJson`
 * and does not care whether it is a direct `fetch` or a `draft/lookup` message. Swapping
 * it back is one line at the wiring site (Entscheidung 15).
 *
 * WHAT IS CACHED AND WHY. The catalog tree is 486 KB and changes on the scale of months;
 * the colour list is 29 entries and just as stable. Sizes and conditions hang off a
 * category and arrive in one answer, so they are cached together, per category. Brands are deliberately NOT cached — the concept asks for live, and
 * the list is category-specific and short. The price range is never cached: it moves with
 * the condition, and a stale price is worse than one more call.
 */

/** One storage key for the whole taxonomy cache — it is read and written as a unit. */
export const TAXONOMY_KEY = 'taxonomy';

// `normaliseLabel` lebt in resolve.js — dieselbe Faltung wie überall sonst, sonst fände
// die Navigation andere Kategorien als die Auflösung.

import { normaliseLabel } from './resolve.js';

const DAY = 24 * 60 * 60 * 1000;

export const TTL = {
  catalogs: 30 * DAY,
  colors: 30 * DAY,
  categoryLists: 7 * DAY
};

// --- pure helpers ---------------------------------------------------------------------

/** Is a cache entry still inside its TTL? A missing or malformed entry never is. */
export function isFresh(entry, now, ttl) {
  return typeof entry?.ts === 'number' && now - entry.ts < ttl;
}

/**
 * Flatten the nested tree into `[{ id, title, path, isLeaf }]`.
 *
 * `path` is the readable trail ("Herren > Kleidung > Bedruckte T-Shirts") — that is what
 * the studio shows next to a suggested category, and what makes an ambiguous suggestion
 * ("Bedruckte" vs "Einfarbige T-Shirts") decidable at a glance.
 */
export function flattenCatalogs(tree) {
  const flat = [];
  (function walk(nodes, trail) {
    for (const node of nodes || []) {
      if (!node || node.id == null) continue;
      const title = node.title || '';
      const path = trail ? `${trail} > ${title}` : title;
      const children = Array.isArray(node.catalogs) ? node.catalogs : [];
      flat.push({ id: node.id, title, path, isLeaf: children.length === 0 });
      walk(children, path);
    }
  })(Array.isArray(tree) ? tree : [], '');
  return flat;
}

/**
 * Durch den Kategoriebaum navigieren, statt ihn zu erraten.
 *
 * WARUM. Vinteds Stichwortsuche antwortet auf „Sweatshirt" mit Herren-Blättern, und wenn
 * es genau eines ist, wird es übernommen — bei einem Kinderpullover ist das die falsche
 * Abteilung, und daran hängt die ganze Größenmenge. Zu tippen war bis dahin nur ein
 * zweiter Versuch derselben Suche; „Kinder" ist aber kein Kategoriename, sondern der
 * Anfang eines Weges.
 *
 * ZWEI ANTWORTEN, je nachdem wie eng der Begriff ist:
 *   matches  die Blätter selbst, wenn es wenige genug für ein Auswahlfeld sind
 *   steps    sonst die nächste Ebene darunter — „Kinder" führt zu „Kinder > Mädchen",
 *            „Kinder > Jungs", „Kinder > Schuhe", und jeder Schritt ist wieder ein Begriff
 *
 * Ein Schritt trägt bewusst KEINE id: er ist kein Ziel, sondern die nächste Eingabe. Der
 * Aufrufer schreibt ihn zurück ins Feld, und dann greift dieselbe Filterung eine Ebene
 * tiefer. So entsteht Navigation aus dem Auswahlfeld, das ohnehin schon da ist.
 *
 * Gesucht wird über den GANZEN Pfad, wortweise und als Wortanfang: „kinder pullover"
 * findet „Kinder > Mädchen > Pullover und Jäckchen > Pullover", weil beide Wörter
 * vorkommen — die Reihenfolge ist egal, und Teilwörter reichen.
 */
export function browseCatalogs(label, leaves, { maxMatches = 25 } = {}) {
  const typed = String(label ?? '');
  const words = normaliseLabel(typed).split(' ').filter(Boolean);
  const none = { matches: [], steps: [] };
  if (!words.length) return none;

  const segments = c => String(c?.path || c?.title || '').split('>').map(s => s.trim());
  // Enthält das Getippte ein „>", ist es ein Pfad und wird als solcher verankert: sonst
  // fände „Kinder > Mädchen" auch „Mädchen"-Blätter außerhalb von „Kinder".
  const prefix = typed.includes('>') ? typed.split('>').map(normaliseLabel).filter(Boolean) : null;

  const matches = (leaves || []).filter(c => {
    const parts = segments(c);
    if (prefix) return prefix.every((p, i) => normaliseLabel(parts[i] ?? '') === p);
    const pathWords = normaliseLabel(c?.path || c?.title).split(' ');
    return words.every(w => pathWords.some(pw => pw.startsWith(w)));
  });
  if (!matches.length) return none;
  if (matches.length <= maxMatches) return { matches, steps: [] };

  // Zu viele fürs Auswahlfeld: die nächste Ebene anbieten statt einer Wand aus Blättern.
  const first = segments(matches[0]);
  let depth = prefix ? prefix.length : 0;
  if (!prefix) {
    while (depth < first.length - 1 && matches.every(m => segments(m)[depth] === first[depth])) depth++;
  }

  const at = (m, d) => segments(m).slice(0, d + 1).join(' > ');
  const steps = [];
  for (const m of matches) {
    const step = at(m, depth);
    // EIN SCHRITT, DER DAS GETIPPTE WIEDERHOLT, IST KEINER. „Kinder" kommt auch in
    // „Bücher & andere Medien > Bücher > Kinder & junge Erwachsene" und unter „Sport" vor;
    // die gemeinsame Ebene ist deshalb die Wurzel, und einer der Schritte hieß wieder
    // „Kinder". Wer ihn wählte, bekam dieselbe Liste zurück — eine Schleife. Ein solcher
    // Schritt wird durch seine eigene nächste Ebene ersetzt.
    const next = normaliseLabel(step) === normaliseLabel(typed) ? at(m, depth + 1) : step;
    if (!steps.includes(next)) steps.push(next);
  }
  return { matches: [], steps };
}

/** A node by id, or null. Never a near miss — see ADR-0005. */
export function findCatalog(flat, id) {
  if (id == null) return null;
  return (flat || []).find(c => c.id === id) || null;
}

/**
 * The selectable options of one attribute, flattened.
 *
 * MEASURED 2026-11-01 on `/items/new`: `size_groups`, `conditions` and `/api/v2/statuses`
 * are gone (404 with the HTML page). Both lists now ride in the answer of
 * `POST /api/v2/item_upload/attributes`, as `configuration.options` — a tree whose entries
 * of `type: "group"` carry their own `options`. Everything else in there is a choice.
 */
function attributeOptions(attributes, code) {
  const attribute = (Array.isArray(attributes) ? attributes : []).find(a => a?.code === code);
  const seen = new Set();
  const flat = [];
  (function walk(options) {
    for (const option of options || []) {
      if (option?.options?.length) { walk(option.options); continue; }
      if (option?.id == null || seen.has(option.id)) continue;
      seen.add(option.id);
      flat.push(option);
    }
  })(attribute?.configuration?.options);
  return flat;
}

/**
 * The valid size set for a category.
 *
 * A category can offer several groups (a shirt has letters and collar sizes). All of them
 * are valid answers, so all of them are offered, deduplicated by id; `resolve.js` splits
 * "M / 38 / 10" on its own. A category without a `size` attribute simply has no sizes.
 */
export function sizesFromAttributes(attributes) {
  return attributeOptions(attributes, 'size')
    .map(o => ({ id: o.id, title: o.title ?? String(o.id), group: o.group_title ?? null }));
}

/**
 * The conditions a category offers.
 *
 * Deliberately NOT a hardcoded table of `status_id`s (ADR-0005) — even though they were
 * measured, and even though every category probed returned the same five.
 *
 * `explanation` rides along: it is Vinted's own definition of the stage, and the studio
 * shows it next to the choice so "Sehr gut" is judged by Vinted's yardstick, not by hope.
 * Vinted now calls that field `description`; the name in the draft stays.
 */
export function conditionsFromAttributes(attributes) {
  return attributeOptions(attributes, 'condition')
    .map(o => ({ id: o.id, title: o.title ?? String(o.id), explanation: o.description || null }));
}

const amount = value => {
  const n = Number(value?.amount);
  return Number.isFinite(n) ? n : null;
};

/**
 * Vinteds Preisvorschlag, oder null.
 *
 * Two things worth knowing, both measured: `similar_sold_items_present: false` means there
 * are no comparable sales, and then there is NO suggestion — not a weak one (KONZEPT §7.4,
 * "keine Spanne, kein automatischer Preis"). And `midpoint` is Vinted's own number, not
 * the arithmetic mean: for 4–9 € it says 6, not 6.5. It comes out of their sales data, so
 * it is taken as given rather than recomputed.
 */
export function parsePriceSuggestion(body) {
  if (!body || body.similar_sold_items_present !== true) return null;
  const s = body.price_suggestion;
  if (!s) return null;

  const min = amount(s.minimum);
  const max = amount(s.maximum);
  const midpoint = amount(s.midpoint);
  if (min == null || max == null || midpoint == null) return null;

  return { min, max, midpoint, price: amount(s.price), currency: s.currency || s.minimum?.currency_code || 'EUR', grounded: true };
}

/**
 * Label a handful of category ids from the tree already in the cache.
 *
 * Vinted's photo recognition answers with bare ids; turning them into something a user can
 * choose between needs the tree, and shipping 2910 entries across the message boundary per
 * publish would be absurd. Reads only — an empty answer is fine, `crossCheck` ignores ids
 * it cannot label rather than showing a bare number.
 */
export async function lookupCachedCatalogs(ids) {
  if (!ids?.length) return [];
  const { [TAXONOMY_KEY]: cache } = await chrome.storage.local.get(TAXONOMY_KEY);
  const flat = cache?.catalogs?.value || [];
  return ids.map(id => flat.find(c => c.id === id)).filter(Boolean);
}

// --- the adapter ----------------------------------------------------------------------

/**
 * Build a taxonomy client on an injected transport.
 *
 * `fetchJson(path, options?)` must return the parsed JSON body and throw on a non-2xx —
 * a hole in the taxonomy must surface, never turn into a silent default.
 *
 * `fetchAttributes(categoryId)` is a second transport because it is a POST: reads go
 * straight from the studio, but `item_upload/attributes` was never measured from an
 * extension origin, so it takes the content-script route of ADR-0001.
 */
export function createTaxonomy({ fetchJson, fetchAttributes, now = Date.now } = {}) {
  const readCache = async () => {
    const { [TAXONOMY_KEY]: cache } = await chrome.storage.local.get(TAXONOMY_KEY);
    return cache || {};
  };

  /**
   * Schreibvorgänge in Reihe. Der ganze Cache liegt unter EINEM Storage-Schlüssel, also
   * ist jedes Schreiben ein Lesen-Ändern-Schreiben — und `lookupDraft` löst gleich vier
   * davon nebenläufig aus (`Promise.all([brands, colors, sizes, conditions])`).
   *
   * Ohne diese Kette überschreibt der zweite Schreiber den ersten: liest `sizes` den Cache,
   * bevor `colors` geschrieben hat, geht die Farbliste beim `set` verloren. Sichtbar wäre
   * das nur als „wird jedes Mal neu geholt", und der 486 KB große Kategoriebaum kann
   * genauso verschwinden — aus einem Cache-Treffer wird ein voller Download.
   */
  let writes = Promise.resolve();
  const commit = (key, value) => {
    writes = writes.then(async () => {
      const fresh = await readCache();
      fresh[key] = { ts: now(), value };
      await chrome.storage.local.set({ [TAXONOMY_KEY]: fresh });
    }).catch(() => {}); // ein gescheiterter Schreibvorgang darf die Kette nicht abreißen
    return writes;
  };

  /** Fetch through the cache. Nothing is written when the fetch throws. */
  const cached = async (key, ttl, load) => {
    const cache = await readCache();
    if (isFresh(cache[key], now(), ttl)) return cache[key].value;

    const value = await load();
    await commit(key, value);
    return value;
  };

  /**
   * Sizes and conditions of a category, from one answer.
   *
   * `lookupDraft` asks for both in the same `Promise.all`, so a request already under way
   * is shared rather than sent twice. An answer with neither list is refused instead of
   * cached: the old body shape is answered `200 {"attributes":[]}`, and a week of empty
   * fields is exactly the silent failure this module exists to prevent.
   */
  const pending = new Map();
  const categoryLists = categoryId => {
    const key = `lists:${categoryId}`;
    if (!pending.has(key)) {
      pending.set(key, cached(key, TTL.categoryLists, async () => {
        const attributes = await fetchAttributes(categoryId);
        const lists = { sizes: sizesFromAttributes(attributes), conditions: conditionsFromAttributes(attributes) };
        if (!lists.sizes.length && !lists.conditions.length) {
          throw new Error(`Vinted liefert für Kategorie ${categoryId} weder Größen noch Zustände.`);
        }
        return lists;
      }).finally(() => pending.delete(key)));
    }
    return pending.get(key);
  };

  /** The conditions of one category. Split out because `statuses` falls back on it. */
  const conditions = async categoryId => (await categoryLists(categoryId)).conditions;

  /** The whole tree, flattened. 2910 nodes, cached for a month. */
  const catalogs = () => cached('catalogs', TTL.catalogs, async () =>
    flattenCatalogs((await fetchJson('/api/v2/item_upload/catalogs')).catalogs));

  return {
    catalogs,

    /** Category ids for a keyword. Names come from the tree — this returns ids only. */
    searchCatalogs: async keyword =>
      (await fetchJson(`/api/v2/item_upload/catalogs/search?keyword=${encodeURIComponent(keyword)}`)).catalog_ids || [],

    /** 29 colours, `{ id, title, hex, code }`. */
    colors: () => cached('colors', TTL.colors, async () =>
      (await fetchJson('/api/v2/item_upload/colors')).colors || []),

    /**
     * The popular brands for a category. Live on purpose: the list is short, it is
     * category-specific, and a stale brand id is exactly the mistake ADR-0005 is about.
     * `requires_authenticity_check` rides along — a brand that carries it makes Vinted
     * demand proof photos, and the user has to know before publishing, not after.
     */
    brands: async categoryId =>
      (await fetchJson(`/api/v2/item_upload/brands?category_id=${encodeURIComponent(categoryId)}`)).brands || [],

    /** The valid sizes for one category. */
    sizes: async categoryId => (await categoryLists(categoryId)).sizes,

    /** The conditions this category offers, with Vinted's own ids and explanations. */
    conditions,

    /**
     * The condition list without a category — the fallback for a draft whose category did
     * not resolve, so the field is at least usable while the category is being sorted out.
     *
     * `/api/v2/statuses` is gone and the attributes call has no category-free form (it
     * answers an empty list), so this asks for the first leaf of the tree. That is sound
     * because every category probed offers the same five stages, and `lookupDraft` drops a
     * chosen condition that the real per-category list does not contain, once there is one.
     */
    statuses: async () => {
      const leaf = (await catalogs()).find(c => c.isLeaf);
      return leaf ? conditions(leaf.id) : [];
    },

    // KEIN `requiredFields` MEHR. `/api/v2/offline_verification/criteria/{id}` sah nach der
    // Pflichtfeldliste der Kategorie aus und ist keine: gemessen am 2026-08-21 antwortet er
    // für elf verschiedene Kategorien — Kleidung, Schuhe, Bücher, Spielzeug — immer
    // `["brand","price"]`, während das Upload-Formular für ein Buch überhaupt kein
    // Markenfeld zeigt. Als Sperre hätte er also genau die Drafts angehalten, die in
    // Ordnung sind. Was eine Kategorie wirklich verlangt, beantwortet
    // `POST /api/v2/item_upload/attributes` — gefragt wird das in `draft.js`, vor dem
    // ersten Upload.

    /**
     * The price range. Needs all three ids — the spike showed an incomplete query is
     * answered with `200` and an empty suggestion, so an incomplete draft does not ask.
     * Never cached: the range moves with the condition (4–9 € vs 11–23 € for the same
     * article), which is why a changed condition has to refetch (Entscheidung W3).
     */
    priceSuggestion: async ({ catalogId, brandId, statusId } = {}) => {
      if (catalogId == null || brandId == null || statusId == null) return null;
      const query = new URLSearchParams({ catalog_id: catalogId, brand_id: brandId, status_id: statusId });
      return parsePriceSuggestion(await fetchJson(`/api/v2/item_price_suggestions?${query}`));
    }

    // KEIN `packageSize` MEHR — aus zwei Gründen, beide gemessen am 2026-08-21. Der
    // Versand-Dienst liegt nicht auf der Marktplatz-Domain (`www.vinted.de/shipping-…` ist
    // die 404-Seite, `api.vinted.de/shipping-…` antwortet), und er verträgt die
    // Auth-Header dieses Transports nicht — mit `X-CSRF-Token` scheitert schon der
    // CORS-Preflight. Dazu braucht er die `upload_session_id`, die es während der
    // Vorbereitung noch gar nicht gibt. Er gehört also in den Veröffentlichungsschritt:
    // `page-api.js#suggestPackageSizeViaPage`, gerufen von `draft.js`.
  };
}
