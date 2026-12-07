import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULTS, NO_EDGES, objectBox, chooseFrame, targetSize, toGrayscale, scaleBox, padColor,
  rotateBox, rotatedSize,
  boxFromModel, modelBoxVerdict
} from '../lib/crop.js';

/**
 * Synthetic images only — no canvas, no DOM. `img()` paints a rectangle of `fg` onto a
 * background of `bg`, which is exactly the situation the object detection is built for:
 * a garment on a plain surface.
 */
function img(w, h, rect = null, { bg = 200, fg = 40, noise = 0 } = {}) {
  const px = new Uint8ClampedArray(w * h);
  // Deterministic pseudo-noise: a test that fails must fail the same way twice.
  let seed = 1;
  const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const inside = rect && x >= rect.x && x < rect.x + rect.w && y >= rect.y && y < rect.y + rect.h;
      px[y * w + x] = (inside ? fg : bg) + (noise ? Math.round((rnd() - 0.5) * 2 * noise) : 0);
    }
  }
  return px;
}

/** Does `frame` (crop mode) fully contain `box`? The one thing that must never fail. */
function contains(frame, box) {
  return frame.x <= box.x
    && frame.y <= box.y
    && frame.x + frame.w >= box.x + box.w
    && frame.y + frame.h >= box.y + box.h;
}

/**
 * Steht die Box mittig im Rahmen? Auf einer Achse, auf ein Pixel genau.
 *
 * Die Rechnung stand viermal fast gleich da — einmal senkrecht, einmal waagerecht, und die
 * Fehlermeldung sagte jedes Mal andere Worte für dieselbe Sache. Sie gehört neben
 * `contains`: die beiden sind die Zusagen, die dieses Modul über einen Rahmen macht.
 */
function assertCentred(frame, box, achse = 'x') {
  const [pos, len] = achse === 'x' ? ['x', 'w'] : ['y', 'h'];
  const davor = box[pos] - frame[pos];
  const dahinter = (frame[pos] + frame[len]) - (box[pos] + box[len]);
  assert.ok(Math.abs(davor - dahinter) <= 1, `${achse}: ${davor} davor, ${dahinter} dahinter`);
}

// ---------- objectBox ----------

test('objectBox: finds a rectangle on a plain background', () => {
  const rect = { x: 60, y: 40, w: 80, h: 120 };
  const box = objectBox(img(200, 250, rect), 200, 250);
  assert.equal(box.certain, true);
  assert.equal(box.touchesEdge, false);
  // The box never sits inside the object: safety margin grows it outwards only.
  assert.ok(box.x <= rect.x && box.y <= rect.y, `box ${JSON.stringify(box)} starts after the object`);
  assert.ok(box.x + box.w >= rect.x + rect.w && box.y + box.h >= rect.y + rect.h);
});

test('objectBox: adds the safety margin on every edge', () => {
  const rect = { x: 60, y: 60, w: 80, h: 80 };
  const w = 200, h = 200;
  const box = objectBox(img(w, h, rect), w, h);
  const margin = Math.round(w * DEFAULTS.safetyMarginPct);
  assert.ok(rect.x - box.x >= margin - 1, `left margin ${rect.x - box.x} < ${margin}`);
  assert.ok((box.x + box.w) - (rect.x + rect.w) >= margin - 1);
});

test('objectBox: a light object on a dark background is found too', () => {
  const rect = { x: 50, y: 50, w: 60, h: 60 };
  const box = objectBox(img(200, 200, rect, { bg: 30, fg: 230 }), 200, 200);
  assert.equal(box.certain, true);
  assert.ok(box.x <= rect.x && box.x + box.w >= rect.x + rect.w);
});

test('objectBox: object touching the image edge is flagged', () => {
  // Photographed too close: the item runs out of frame on the left.
  const box = objectBox(img(200, 250, { x: 0, y: 40, w: 90, h: 120 }), 200, 250);
  assert.equal(box.touchesEdge, true);
  assert.equal(box.certain, true, 'the claim is only allowed off a confident detection');
});

test('objectBox: die Kante wird seitenweise berichtet, und der Rand verwischt sie nicht', () => {
  // Links läuft der Artikel hinaus, rechts steht er 30 px vom Rand — weniger als der
  // Sicherheitsrand (4 % von 200 = 8 px … also hier reichlich). Nach Rand und Clamp sähen
  // beide Seiten gleich aus, sobald der Rand über die Bildkante hinausgriffe; die Auskunft
  // muss deshalb aus den Peel-Indizes kommen. Genau daran hing der bündig angelegte Rahmen.
  const box = objectBox(img(200, 250, { x: 0, y: 40, w: 170, h: 120 }), 200, 250);
  assert.deepEqual(box.edges, { top: false, right: false, bottom: false, left: true });
  assert.equal(box.touchesEdge, true, 'touchesEdge ist das Oder über die vier Seiten');
});

test('objectBox: eine unsichere Box behauptet auf keiner Seite etwas', () => {
  const box = objectBox(img(200, 200, { x: 1, y: 1, w: 198, h: 198 }), 200, 200);
  assert.equal(box.certain, false);
  assert.deepEqual(box.edges, NO_EDGES);
});

test('objectBox: an uncertain detection makes no claim about the edge', () => {
  // The peel finds no margin — that says "nothing to trim here", not "the object runs
  // out of the frame". A shadow or a fold stops it just as reliably as the article.
  const box = objectBox(img(200, 200, { x: 1, y: 1, w: 198, h: 198 }), 200, 200);
  assert.equal(box.certain, false);
  assert.equal(box.touchesEdge, false, 'an uncertain box must not warn about the edge');
});

test('objectBox: uniform image has no object — uncertain, no crash', () => {
  const box = objectBox(img(120, 150, null), 120, 150);
  assert.equal(box.certain, false);
  assert.deepEqual({ x: box.x, y: box.y, w: box.w, h: box.h }, { x: 0, y: 0, w: 120, h: 150 });
});

test('objectBox: object filling almost the whole image is uncertain', () => {
  const box = objectBox(img(200, 200, { x: 1, y: 1, w: 198, h: 198 }), 200, 200);
  assert.equal(box.certain, false);
});

test('objectBox: a textured background is still readable — the tolerances adapt to it', () => {
  // The real case this exists for: a garment on a wooden floor, a carpet, a bed sheet.
  // Against a fixed threshold every row of such a surface looks like an object, nothing
  // peels, and the studio wrongly reports "the object touches the edge".
  const rect = { x: 70, y: 70, w: 60, h: 60 };
  const box = objectBox(img(200, 200, rect, { noise: 90 }), 200, 200);
  assert.equal(box.certain, true);
  assert.ok(box.x <= rect.x && box.y <= rect.y, `box ${JSON.stringify(box)} starts inside the object`);
  assert.ok(box.x + box.w >= rect.x + rect.w && box.y + box.h >= rect.y + rect.h);
  assert.equal(box.touchesEdge, false);
});

test('objectBox: a background with no signal left falls back to uncertain', () => {
  const box = objectBox(img(200, 200, { x: 70, y: 70, w: 60, h: 60 }, { noise: 200 }), 200, 200);
  assert.equal(box.certain, false);
});

test('objectBox: reports how it decided, so a wrong threshold is diagnosable', () => {
  const box = objectBox(img(200, 250, { x: 60, y: 40, w: 80, h: 120 }), 200, 250);
  assert.equal(typeof box.stats.bg, 'number');
  assert.equal(typeof box.stats.colourTol, 'number');
  assert.equal(typeof box.stats.energyTol, 'number');
  // All four sides at zero is the signature of thresholds too strict for the surface.
  assert.ok(box.stats.peel.top > 0 && box.stats.peel.left > 0, JSON.stringify(box.stats));
  assert.ok(box.stats.fillPct > 0 && box.stats.fillPct < 100);
});

test('objectBox: the tolerance never drops below the configured floor', () => {
  // A perfectly clean backdrop must not get a tolerance of nearly zero, or JPEG noise
  // alone would look like an object.
  const box = objectBox(img(200, 200, { x: 70, y: 70, w: 60, h: 60 }, { noise: 0 }), 200, 200);
  assert.equal(box.stats.colourTol, DEFAULTS.bgTolerance);
  assert.equal(box.stats.energyTol, DEFAULTS.edgeEnergy);
});

test('objectBox: mild sensor noise still leaves the detection certain', () => {
  const rect = { x: 70, y: 70, w: 60, h: 80 };
  const box = objectBox(img(200, 220, rect, { noise: 4 }), 200, 220);
  assert.equal(box.certain, true);
  assert.ok(box.x <= rect.x && box.y <= rect.y);
});

test('objectBox: never reports a box outside the image', () => {
  const w = 100, h = 100;
  const box = objectBox(img(w, h, { x: 2, y: 2, w: 96, h: 96 }), w, h);
  assert.ok(box.x >= 0 && box.y >= 0);
  assert.ok(box.x + box.w <= w && box.y + box.h <= h);
});

// ---------- chooseFrame ----------

test('chooseFrame: THE central guarantee — a crop frame never cuts into the object box', () => {
  const formats = [[200, 250], [250, 200], [300, 300], [400, 200], [180, 320]];
  for (const [w, h] of formats) {
    for (const rect of [
      { x: 10, y: 10, w: 40, h: 40 },
      { x: Math.floor(w / 3), y: Math.floor(h / 3), w: Math.floor(w / 4), h: Math.floor(h / 4) },
      { x: w - Math.floor(w / 5) - 5, y: 5, w: Math.floor(w / 6), h: Math.floor(h / 2) },
      { x: 2, y: h - Math.floor(h / 3) - 2, w: Math.floor(w / 2), h: Math.floor(h / 4) }
    ]) {
      const box = objectBox(img(w, h, rect), w, h);
      const frame = chooseFrame(box, w, h);
      if (frame.mode !== 'crop') continue;
      assert.ok(contains(frame, box),
        `${w}×${h} rect ${JSON.stringify(rect)}: frame ${JSON.stringify(frame)} cuts box ${JSON.stringify(box)}`);
      assert.ok(frame.x >= 0 && frame.y >= 0 && frame.x + frame.w <= w && frame.y + frame.h <= h,
        `frame ${JSON.stringify(frame)} leaves the image ${w}×${h}`);
    }
  }
});

test('chooseFrame: box plus margin fits a 4:5 frame → crop', () => {
  const w = 400, h = 500;
  const box = objectBox(img(w, h, { x: 140, y: 180, w: 120, h: 150 }), w, h);
  const frame = chooseFrame(box, w, h);
  assert.equal(frame.mode, 'crop');
  assert.ok(contains(frame, box));
  // 4:5 within a pixel of rounding
  assert.ok(Math.abs(frame.w / frame.h - DEFAULTS.aspect) < 0.01, `${frame.w}×${frame.h} is not 4:5`);
});

test('chooseFrame: kein 4:5-Rahmen passt → gefüllt, und der Artikel steht mittig darin', () => {
  // Früher wurde hier das GANZE Bild mittig auf eine 4:5-Leinwand gelegt. Jetzt sitzt der
  // Rahmen mittig auf dem OBJEKT und wird gefüllt, wo das Foto nicht mehr reicht — was
  // außerhalb der Objektbox liegt, ist Hintergrund und darf wegfallen.
  const w = 400, h = 200; // wide format, wide object: any 4:5 frame would cut it
  const box = objectBox(img(w, h, { x: 20, y: 40, w: 360, h: 120 }), w, h);
  const frame = chooseFrame(box, w, h);
  assert.equal(frame.mode, 'pad');
  assert.ok(Math.abs(frame.w / frame.h - DEFAULTS.aspect) < 0.01);
  assert.ok(contains(frame, box), 'das Objekt bleibt vollständig drin — das ist die Zusage');
  assert.ok(frame.h > h, 'senkrecht reicht das Foto nicht, dort wird gefüllt');
  // `offsetX/offsetY` sagen weiterhin, wo der Originalpixel 0 auf der Leinwand liegt.
  assert.equal(frame.offsetX, -frame.x);
  assert.equal(frame.offsetY, -frame.y);
});

test('chooseFrame: der Artikel steht mittig — auch wenn er dafür nicht ganz ins Bild passt', () => {
  // Gemessen am 2026-08-23 an einem 3024×4032-Foto mit flach liegendem Pullover: in der
  // Bildmitte 317 px über und 318 unter der Box, im unteren Drittel aber 1355 oben und 41
  // unten. Der Rahmen wurde an die Bildkante geschoben, sobald er zentriert nicht mehr
  // hineinpasste — der Bildinhalt gerettet, die Komposition geopfert.
  const w = 3024, h = 4032;
  const tief = { x: 300, y: 2600, w: 2400, h: 1200, certain: true, touchesEdge: false };
  const frame = chooseFrame(tief, w, h);

  assert.equal(frame.mode, 'pad', 'zentriert passt er nicht — also wird gefüllt');
  assert.ok(contains(frame, tief));
  assertCentred(frame, tief, 'y');
});

test('chooseFrame: an einer Kante, an der der Artikel hinausläuft, wird geklemmt statt gefüllt', () => {
  // Aus einem echten Log (2026-08-23, IMG_6320): `peel {top: 0, left: 0}`, also klebt die
  // Box in der oberen linken Ecke, und `touchesEdge: true` — der Artikel läuft dort schon
  // in der Aufnahme aus dem Bild. Die Box ist dann nicht der Artikel, sondern sein
  // sichtbarer Teil; ihr Mittelpunkt liegt außerhalb des Fotos. Auf sie zu zentrieren
  // schob den Rahmen ins Nichts und füllte die Lücke mit Farbe — genau dort, wo der
  // Artikel abgeschnitten war.
  const w = 3024, h = 4032;
  const inDerEcke = {
    x: 0, y: 0, w: 2616, h: 3247, certain: true, touchesEdge: true,
    edges: { top: true, right: false, bottom: false, left: true }
  };
  const frame = chooseFrame(inDerEcke, w, h);

  assert.equal(frame.mode, 'crop', 'oben und links gibt es nichts zu ergänzen');
  assert.equal(frame.x, 0);
  assert.equal(frame.y, 0);
  assert.ok(contains(frame, inDerEcke));
});

test('chooseFrame: eine Box NAHE der Kante wird zentriert, nicht bündig angelegt', () => {
  // Der Gegenfall zum Test darüber, und der Grund, warum `edges` überhaupt mitreist: nach
  // Sicherheitsrand und Clamp steht in beiden Fällen `x: 0`. Früher las `chooseFrame` genau
  // daraus „der Artikel läuft links hinaus" und legte den Rahmen bündig an die linke Kante
  // — mit dem ganzen Spielraum rechts. Hier ist links nur der RAND weggeklemmt worden; der
  // Artikel steht vollständig im Bild und gehört in die Mitte.
  const w = 3024, h = 4032;
  const knappDaneben = {
    x: 0, y: 1210, w: 2945, h: 2137, certain: true, touchesEdge: false,
    edges: NO_EDGES
  };
  const frame = chooseFrame(knappDaneben, w, h);

  assert.ok(contains(frame, knappDaneben));
  assertCentred(frame, knappDaneben, 'x');
});

test('chooseFrame: füllt eine Achse mittig, wenn der Artikel sie ganz ausfüllt', () => {
  // Berührt die Box beide Kanten einer Achse, gibt es dort keine Seite, die „richtiger"
  // wäre — dann liegt der Rahmen mittig auf dem Bild.
  const w = 3024, h = 4032;
  const volleBreite = {
    x: 0, y: 1200, w: 3024, h: 1600, certain: true, touchesEdge: true,
    edges: { top: false, right: true, bottom: false, left: true }
  };
  const frame = chooseFrame(volleBreite, w, h);
  assert.ok(contains(frame, volleBreite));
  assert.ok(Math.abs(frame.x - Math.round((w - frame.w) / 2)) <= 1, 'waagerecht mittig auf dem Bild');
});

test('chooseFrame: wo es zentriert hineinpasst, wird weiterhin geschnitten', () => {
  const w = 3024, h = 4032;
  const mittig = { x: 300, y: 1400, w: 2400, h: 1200, certain: true, touchesEdge: false };
  const frame = chooseFrame(mittig, w, h);

  assert.equal(frame.mode, 'crop', 'ohne Not wird nichts gefüllt');
  assert.ok(frame.x >= 0 && frame.y >= 0 && frame.x + frame.w <= w && frame.y + frame.h <= h);
  assertCentred(frame, mittig, 'y');
});

test('chooseFrame: uncertain detection always pads, even when a crop would fit', () => {
  const w = 400, h = 500;
  const certain = objectBox(img(w, h, { x: 140, y: 180, w: 120, h: 150 }), w, h);
  assert.equal(chooseFrame(certain, w, h).mode, 'crop');
  // Same geometry, detection flagged uncertain → the safe way out.
  const frame = chooseFrame({ ...certain, certain: false }, w, h);
  assert.equal(frame.mode, 'pad');
  assert.equal(frame.reason, 'uncertain');
});

test('chooseFrame: a source already in 4:5 is left alone', () => {
  const w = 1080, h = 1350;
  const box = objectBox(img(w, h, { x: 300, y: 400, w: 400, h: 500 }), w, h);
  const frame = chooseFrame(box, w, h);
  assert.equal(frame.mode, 'crop');
  assert.ok(contains(frame, box));
});

test('chooseFrame: carries the edge warning through to the caller', () => {
  const w = 400, h = 500;
  const box = objectBox(img(w, h, { x: 0, y: 100, w: 200, h: 200 }), w, h);
  assert.equal(box.touchesEdge, true);
  assert.equal(chooseFrame(box, w, h).touchesEdge, true);
});

test('chooseFrame: a nonsensical box pads rather than producing a broken frame', () => {
  // NaN passes every comparison, so without an explicit check it would reach the canvas.
  const frame = chooseFrame({ x: 10, y: 10, w: NaN, h: 10, certain: true, touchesEdge: false }, 400, 500);
  assert.equal(frame.mode, 'pad');
  assert.ok(Number.isFinite(frame.w) && Number.isFinite(frame.h));
});

test('chooseFrame: jeder gefüllte Rahmen trägt beide Koordinatenpaare', () => {
  // `x/y` für das Zurückrechnen einer Modellbox, `offsetX/offsetY` fürs Zeichnen. Sie sind
  // exakte Negative; hätte nur eines davon jeder Rahmen, bräuchte es wieder eine
  // Fallunterscheidung — und die hatte einmal ein falsches Vorzeichen.
  const w = 400, h = 200;
  const frame = chooseFrame(objectBox(img(w, h, { x: 20, y: 40, w: 360, h: 120 }), w, h), w, h);
  assert.equal(frame.mode, 'pad');
  assert.equal(frame.offsetX, -frame.x);
  assert.equal(frame.offsetY, -frame.y);
});

test('chooseFrame: pad frame is centred', () => {
  const w = 400, h = 200;
  const frame = chooseFrame({ x: 0, y: 0, w, h, certain: false, touchesEdge: false }, w, h);
  assert.equal(frame.mode, 'pad');
  assert.equal(frame.offsetX, Math.round((frame.w - w) / 2));
  assert.equal(frame.offsetY, Math.round((frame.h - h) / 2));
});

// ---------- targetSize ----------

test('targetSize: caps at 1080×1350', () => {
  assert.deepEqual(targetSize(2160, 2700), { w: 1080, h: 1350 });
});

test('targetSize: never upscales a small source', () => {
  assert.deepEqual(targetSize(800, 1000), { w: 800, h: 1000 });
  assert.deepEqual(targetSize(300, 375), { w: 300, h: 375 });
});

test('targetSize: keeps the aspect when scaling down', () => {
  const t = targetSize(4000, 5000);
  assert.equal(t.w, 1080);
  assert.equal(t.h, 1350);
});

test('targetSize: a non-4:5 frame still fits inside the bounds', () => {
  const t = targetSize(4000, 3000);
  assert.ok(t.w <= DEFAULTS.maxW && t.h <= DEFAULTS.maxH);
  assert.ok(Math.abs(t.w / t.h - 4000 / 3000) < 0.01);
});

// ---------- helpers used by the canvas adapter ----------

test('toGrayscale: reduces RGBA to one luminance byte per pixel', () => {
  const rgba = new Uint8ClampedArray([255, 255, 255, 255, 0, 0, 0, 255]);
  const gray = toGrayscale(rgba, 2, 1);
  assert.equal(gray.length, 2);
  assert.equal(gray[0], 255);
  assert.equal(gray[1], 0);
});

test('scaleBox: maps a box from the analysis image back to the source, rounding outwards', () => {
  const box = { x: 10, y: 20, w: 30, h: 40, certain: true, touchesEdge: false };
  const scaled = scaleBox(box, 4, 1000, 1000);
  // Rounding outwards is the point: a box rounded inwards would clip the object.
  assert.ok(scaled.x <= 40 && scaled.y <= 80);
  assert.ok(scaled.x + scaled.w >= 160 && scaled.y + scaled.h >= 240);
  assert.equal(scaled.certain, true);
});

test('padColor: pads with the background the photo was shot on', () => {
  // Plain grey surface, object in the middle: the pad must match the surface.
  const rgba = new Uint8ClampedArray(40 * 40 * 4);
  for (let i = 0; i < 40 * 40; i++) {
    const inside = (i % 40) > 10 && (i % 40) < 30 && Math.floor(i / 40) > 10 && Math.floor(i / 40) < 30;
    rgba.set(inside ? [20, 20, 20, 255] : [200, 195, 190, 255], i * 4);
  }
  assert.equal(padColor(rgba, 40, 40), 'rgb(200,195,190)');
});

test('padColor: falls back to white when the border is too busy to read', () => {
  const rgba = new Uint8ClampedArray(40 * 40 * 4);
  let seed = 7;
  for (let i = 0; i < 40 * 40; i++) {
    // Take the high bits — an LCG's low bits barely move and would produce a flat image.
    seed = (seed * 1103515245 + 12345) % 2147483648;
    const v = Math.floor((seed / 2147483648) * 256);
    rgba.set([v, v, v, 255], i * 4);
  }
  assert.equal(padColor(rgba, 40, 40), 'rgb(255,255,255)');
});

test('padColor: never throws on an empty or short buffer', () => {
  assert.equal(padColor(new Uint8ClampedArray(0), 0, 0), 'rgb(255,255,255)');
  assert.equal(padColor(new Uint8ClampedArray(8), 40, 40), 'rgb(255,255,255)');
});

test('scaleBox: clamps to the source bounds', () => {
  const box = { x: 0, y: 0, w: 50, h: 50, certain: true, touchesEdge: true };
  const scaled = scaleBox(box, 4, 200, 200);
  assert.equal(scaled.x, 0);
  assert.equal(scaled.y, 0);
  assert.ok(scaled.x + scaled.w <= 200 && scaled.y + scaled.h <= 200);
});

test('scaleBox: die Kantenauskunft überlebt den Maßstab', () => {
  // Die Analyse läuft auf einem verkleinerten Bild, der Zuschnitt auf dem großen. Ginge
  // `edges` hier verloren, käme die Box maßstabsgerecht, aber ohne Gedächtnis bei
  // `chooseFrame` an — und würde dort zentriert, obwohl links nichts mehr ist.
  const edges = { top: false, right: false, bottom: true, left: true };
  const scaled = scaleBox({ x: 0, y: 10, w: 50, h: 40, certain: true, touchesEdge: true, edges }, 4, 200, 200);
  assert.deepEqual(scaled.edges, edges);
});

// ---------- boxFromModel ----------
//
// The model's own article box, mapped back into the original's coordinates. This is where
// the photographer's shoes get removed — and where a mistake removes a sleeve instead, so
// every refusal below is deliberate.

/** A crop frame: the first pass took a 800×1000 window at (100, 50) out of a 1200×1600 photo. */
const CROP_FRAME = { mode: 'crop', x: 100, y: 50, w: 800, h: 1000 };
/** A pad frame: the whole 1200×1600 photo drawn into a 1280×1600 canvas, centred. */
// Wie `chooseFrame` ihn liefert: `x/y` sagen, wo der Rahmen im Original beginnt (bei einer
// Füllung negativ), `offsetX/offsetY` sind dasselbe mit umgekehrtem Vorzeichen und werden
// von `compose` gelesen. Eine Attrappe mit nur einem der beiden Paare gibt es nirgends.
const PAD_FRAME = { mode: 'pad', x: -40, y: 0, w: 1280, h: 1600, offsetX: 40, offsetY: 0 };

const IMG_W = 1200;
const IMG_H = 1600;
/** The margin boxFromModel grants itself, in pixels, for this image. */
// Der Zuschlag für eine mit dem Auge gezeichnete Box hängt an der BOX, nicht am Bild —
// siehe `modelMarginPct`. Die Tests rechnen damit, nicht mit einer festen Zahl.
const modelMargin = (len) => Math.round(len * DEFAULTS.modelMarginPct);

test('boxFromModel: a crop frame maps back by adding the frame origin', () => {
  // The article occupies the top 70% of the frame — below it are the shoes.
  const box = boxFromModel({ x: 0.1, y: 0.05, w: 0.8, h: 0.7 }, CROP_FRAME, IMG_W, IMG_H);
  // x: 100 + 0.1·800 = 180, minus den Zuschlag auf die Boxbreite (0.8·800 = 640).
  const mx = modelMargin(640), my = modelMargin(700);
  assert.equal(box.x, Math.max(0, 180 - mx));
  assert.equal(box.y, Math.max(0, 100 - my));
  assert.equal(box.x + box.w, Math.min(IMG_W, 180 + 640 + mx));
  assert.equal(box.y + box.h, Math.min(IMG_H, 100 + 700 + my));
  assert.equal(box.certain, true, 'the model looked — it does not need the peel to agree');
  assert.equal(box.source, 'model');
});

test('boxFromModel: a pad frame maps back by SUBTRACTING the offset', () => {
  // The original sits 40 px in from the left of the padded canvas, so a box at the
  // canvas's 40 px mark is the original's pixel 0 — getting this sign wrong shifts every
  // padded photo sideways.
  const box = boxFromModel({ x: 40 / 1280, y: 0.1, w: 0.5, h: 0.6 }, PAD_FRAME, IMG_W, IMG_H);
  assert.equal(box.x, Math.max(0, 0 - modelMargin(0.5 * PAD_FRAME.w)));
  assert.equal(box.y, 160 - modelMargin(0.6 * PAD_FRAME.h));
});

test('boxFromModel: the article is never cut — the box only ever grows by the margin', () => {
  const n = { x: 0.2, y: 0.2, w: 0.5, h: 0.5 };
  const box = boxFromModel(n, CROP_FRAME, IMG_W, IMG_H);
  const exactX = CROP_FRAME.x + n.x * CROP_FRAME.w;
  const exactY = CROP_FRAME.y + n.y * CROP_FRAME.h;
  assert.ok(box.x <= exactX, 'left edge must not move inwards');
  assert.ok(box.y <= exactY, 'top edge must not move inwards');
  assert.ok(box.x + box.w >= exactX + n.w * CROP_FRAME.w, 'right edge must not move inwards');
  assert.ok(box.y + box.h >= exactY + n.h * CROP_FRAME.h, 'bottom edge must not move inwards');
});

test('boxFromModel: the result always stays inside the image', () => {
  for (const n of [
    { x: 0, y: 0, w: 1, h: 0.5 },
    { x: 0.5, y: 0.5, w: 0.5, h: 0.5 },
    { x: 0.001, y: 0.001, w: 0.998, h: 0.6 }
  ]) {
    for (const frame of [CROP_FRAME, PAD_FRAME]) {
      const box = boxFromModel(n, frame, IMG_W, IMG_H);
      if (!box) continue;
      assert.ok(box.x >= 0 && box.y >= 0, JSON.stringify({ n, box }));
      assert.ok(box.x + box.w <= IMG_W, JSON.stringify({ n, box }));
      assert.ok(box.y + box.h <= IMG_H, JSON.stringify({ n, box }));
    }
  }
});

test('boxFromModel: a box that already fills the frame is not worth redrawing for', () => {
  assert.equal(boxFromModel({ x: 0, y: 0, w: 1, h: 1 }, CROP_FRAME, IMG_W, IMG_H), null);
  assert.equal(boxFromModel({ x: 0.005, y: 0.005, w: 0.99, h: 0.99 }, CROP_FRAME, IMG_W, IMG_H), null);
  // Just past the threshold on one side is enough — that is the shoes case.
  assert.ok(boxFromModel({ x: 0, y: 0, w: 1, h: 0.9 }, CROP_FRAME, IMG_W, IMG_H));
});

test('boxFromModel: an absurdly small box is a misunderstanding, not a crop', () => {
  // A model that boxed the logo instead of the garment. Cropping to it would destroy the
  // photo, so the heuristic's frame stands.
  assert.equal(boxFromModel({ x: 0.4, y: 0.4, w: 0.1, h: 0.1 }, CROP_FRAME, IMG_W, IMG_H), null);
});

test('boxFromModel: anything outside 0..1 is refused, with a hair of slack', () => {
  assert.equal(boxFromModel({ x: -0.2, y: 0, w: 0.8, h: 0.8 }, CROP_FRAME, IMG_W, IMG_H), null);
  assert.equal(boxFromModel({ x: 0.5, y: 0, w: 0.8, h: 0.8 }, CROP_FRAME, IMG_W, IMG_H), null);
  assert.equal(boxFromModel({ x: 0, y: 0.5, w: 0.8, h: 0.8 }, CROP_FRAME, IMG_W, IMG_H), null);
  // 1.002 means "to the edge", not "outside" — models round.
  assert.ok(boxFromModel({ x: 0, y: 0, w: 1.002, h: 0.8 }, CROP_FRAME, IMG_W, IMG_H));
});

test('boxFromModel: a malformed or inverted box is refused, never repaired', () => {
  for (const n of [
    null, undefined, {},
    { x: 0, y: 0, w: 0, h: 0.8 },
    { x: 0, y: 0, w: -0.5, h: 0.8 },
    { x: 0, y: 0, w: NaN, h: 0.8 },
    { x: '0.1', y: 0, w: 0.8, h: 0.8 },
    { x: Infinity, y: 0, w: 0.8, h: 0.8 }
  ]) {
    assert.equal(boxFromModel(n, CROP_FRAME, IMG_W, IMG_H), null, JSON.stringify(n));
  }
  assert.equal(boxFromModel({ x: 0.1, y: 0.1, w: 0.6, h: 0.6 }, null, IMG_W, IMG_H), null, 'no frame, no mapping');
});

test('boxFromModel: a box lying entirely in the padding yields nothing to crop to', () => {
  // Die linken 10 % einer gepolsterten Leinwand sind reine Füllfarbe — dort liegt kein
  // einziger Originalpixel, auch nicht nach dem Zuschlag von `modelMarginPct`.
  const narrow = { mode: 'pad', x: -400, y: 0, w: 2000, h: 1600, offsetX: 400, offsetY: 0 };
  assert.equal(boxFromModel({ x: 0, y: 0.1, w: 0.10, h: 0.8 }, narrow, IMG_W, IMG_H), null);
});

test('boxFromModel: what it returns is exactly what chooseFrame already eats', () => {
  // The point of matching objectBox's shape: no special case downstream.
  const box = boxFromModel({ x: 0.1, y: 0.02, w: 0.8, h: 0.65 }, CROP_FRAME, IMG_W, IMG_H);
  const frame = chooseFrame(box, IMG_W, IMG_H);
  assert.ok(['crop', 'pad'].includes(frame.mode));
  if (frame.mode === 'crop') {
    assert.ok(frame.x <= box.x && frame.y <= box.y);
    assert.ok(frame.x + frame.w >= box.x + box.w);
    assert.ok(frame.y + frame.h >= box.y + box.h);
  }
});

// ---------- modelBoxVerdict: the reason, not just the answer ----------

test('modelBoxVerdict: "the article fills the picture" is not a refusal', () => {
  // The real case from the 0.78.0 log: the model answered {0,0,1,1} for a photo that was
  // already framed. Logging that as "refused" trains the reader to skip the line that
  // actually matters.
  assert.equal(modelBoxVerdict({ x: 0, y: 0, w: 1, h: 1 }, CROP_FRAME, IMG_W, IMG_H).reason, 'full_frame');
  assert.equal(modelBoxVerdict({ x: 0, y: 0, w: 1, h: 1 }, CROP_FRAME, IMG_W, IMG_H).box, null);
});

test('modelBoxVerdict: each refusal names itself', () => {
  const cases = [
    [{ x: 0, y: 0, w: 0.9, h: 0.7 }, null, 'malformed'],
    [null, CROP_FRAME, 'malformed'],
    [{ x: 0, y: 0, w: NaN, h: 0.7 }, CROP_FRAME, 'malformed'],
    [{ x: 0, y: 0, w: -0.5, h: 0.7 }, CROP_FRAME, 'malformed'],
    [{ x: -0.3, y: 0, w: 0.9, h: 0.7 }, CROP_FRAME, 'outside'],
    [{ x: 0.5, y: 0, w: 0.9, h: 0.7 }, CROP_FRAME, 'outside'],
    [{ x: 0.4, y: 0.4, w: 0.1, h: 0.1 }, CROP_FRAME, 'too_small']
  ];
  for (const [n, frame, reason] of cases) {
    assert.equal(modelBoxVerdict(n, frame, IMG_W, IMG_H).reason, reason, JSON.stringify(n));
  }
});

test('modelBoxVerdict: a usable box reports ok and carries the box', () => {
  const v = modelBoxVerdict({ x: 0.05, y: 0.02, w: 0.9, h: 0.7 }, CROP_FRAME, IMG_W, IMG_H);
  assert.equal(v.reason, 'ok');
  assert.equal(v.box.source, 'model');
});

test('modelBoxVerdict: a box entirely in the padding says so', () => {
  const narrow = { mode: 'pad', x: -400, y: 0, w: 2000, h: 1600, offsetX: 400, offsetY: 0 };
  assert.equal(modelBoxVerdict({ x: 0, y: 0.1, w: 0.10, h: 0.8 }, narrow, IMG_W, IMG_H).reason, 'in_padding');
});

test('modelBoxVerdict: fehlende Bildmaße sind malformed, keine Box aus NaN', () => {
  // Gegen `undefined` geklemmt wird jede Zahl NaN — und NaN verletzt keinen der Vergleiche
  // darunter. Die Box käme durch alle Prüfungen und wäre trotzdem keine.
  const identity = { mode: 'crop', x: 0, y: 0, w: IMG_W, h: IMG_H };
  const n = { x: 0.1, y: 0.1, w: 0.6, h: 0.6 };
  assert.equal(modelBoxVerdict(n, identity, undefined, IMG_H).reason, 'malformed');
  assert.equal(modelBoxVerdict(n, identity, IMG_W, NaN).reason, 'malformed');
  assert.equal(modelBoxVerdict(n, identity, 0, IMG_H).reason, 'malformed');
});

test('modelBoxVerdict: die Box sagt selbst, an welchen Bildrand sie stößt', () => {
  const identity = { mode: 'crop', x: 0, y: 0, w: IMG_W, h: IMG_H };
  // Links steht der Artikel 2 % vom Rand — der Zuschlag greift darüber hinaus und wird
  // geklemmt. Das ist KEIN Bildrand des Artikels, und genau diese Verwechslung hat den
  // Rahmen früher bündig links angelegt.
  const knapp = modelBoxVerdict({ x: 0.02, y: 0.30, w: 0.90, h: 0.50 }, identity, IMG_W, IMG_H);
  assert.equal(knapp.box.x, 0, 'der Zuschlag ist links weggeklemmt — die Zahl allein sagt nichts');
  assert.deepEqual(knapp.box.edges, NO_EDGES);

  // Und der echte Fall: die Box liegt bündig an der linken Kante.
  const buendig = modelBoxVerdict({ x: 0, y: 0.30, w: 0.60, h: 0.50 }, identity, IMG_W, IMG_H);
  assert.deepEqual(buendig.box.edges, { top: false, right: false, bottom: false, left: true });
});

test('chooseFrame: eine Modellbox nahe der linken Kante landet mittig', () => {
  // Die beiden Schritte zusammen — das ist der Weg, den ein echtes Foto nimmt.
  const identity = { mode: 'crop', x: 0, y: 0, w: 3024, h: 4032 };
  const box = boxFromModel({ x: 0.02, y: 0.30, w: 0.90, h: 0.50 }, identity, 3024, 4032);
  const frame = chooseFrame(box, 3024, 4032);

  assert.ok(contains(frame, box));
  assertCentred(frame, box, 'x');
});

// ---------- the identity frame: the model now sees the whole photo ----------

test('boxFromModel: with the identity frame the box maps straight onto the original', () => {
  // Since 0.79.0 the recognition gets the UNCROPPED photo, so its coordinates are the
  // original's. That case has to be exactly as correct as the framed one — it is now the
  // only one that runs.
  const identity = { mode: 'crop', x: 0, y: 0, w: IMG_W, h: IMG_H };
  const box = boxFromModel({ x: 0.25, y: 0.1, w: 0.5, h: 0.6 }, identity, IMG_W, IMG_H);
  const mx = modelMargin(0.5 * IMG_W), my = modelMargin(0.6 * IMG_H);
  assert.equal(box.x, 300 - mx);
  assert.equal(box.y, 160 - my);
  assert.equal(box.x + box.w, 900 + mx);
  assert.equal(box.y + box.h, 1120 + my);
});

test('boxFromModel: eine mit dem Auge gezeichnete Box bekommt mehr Luft als eine gemessene', () => {
  // Beobachtet am 2026-08-23: im Titelbild eines eingestellten Inserats lief der rechte
  // Ärmel in die Bildkante. Der Rahmen kann die Box nicht anschneiden — also enthielt die
  // Box den Ärmel nicht. Eine zu weite Box kostet Hintergrund, eine zu enge den Ärmel.
  assert.ok(DEFAULTS.modelMarginPct > DEFAULTS.safetyMarginPct, 'sonst wäre der Zuschlag keiner');

  const w = 3024, h = 4032;
  const identity = { mode: 'crop', x: 0, y: 0, w, h };
  const drawn = { x: 0.20, y: 0.20, w: 0.60, h: 0.50 };
  const box = boxFromModel(drawn, identity, w, h);

  const grown = Math.round(drawn.w * w * DEFAULTS.modelMarginPct);
  assert.equal(box.x, Math.round(drawn.x * w) - grown);
  assert.equal(box.x + box.w, Math.round((drawn.x + drawn.w) * w) + grown);
});

test('modelBoxVerdict: ein Etikett von 1,5 % der Fläche ist ein Zuschnitt, kein Missverständnis', () => {
  // Der Prompt verlangt bei einem Etikettfoto ausdrücklich die Box um das ETIKETT. Ein
  // eingenähtes Nackenetikett ist im Handyfoto ein bis drei Prozent der Fläche — unter der
  // alten 5-%-Schwelle also garantiert verworfen, und zwar mit `too_small`, was nach einem
  // Fehler des Modells klingt. Genau das Foto, dessen Zuschnitt die Größe lesbar macht.
  const w = 3024, h = 4032;
  const identity = { mode: 'crop', x: 0, y: 0, w, h };
  const label = { x: 0.42, y: 0.30, w: 0.15, h: 0.10 }; // 1,5 % der Fläche
  const v = modelBoxVerdict(label, identity, w, h);
  assert.equal(v.reason, 'ok');
  assert.ok(v.box);
});

test('modelBoxVerdict: verworfen wird, was das Inseratsbild zu klein machen würde', () => {
  // Der Schaden an einem winzigen Ausschnitt ist nicht seine Größe, sondern dass
  // `targetSize` nie hochrechnet: aus einem schmalen Rahmen wird ein schmales Inseratsbild.
  // Also entscheidet die Rahmenbreite — und `too_small` meint seit 0.95.0 NUR noch das.
  const w = 3024, h = 4032;
  const identity = { mode: 'crop', x: 0, y: 0, w, h };

  // Die Grenze hängt an der Zielbreite, nicht an einem Flächenanteil: dieselbe Box ist im
  // kleinen Bild zu klein und im großen brauchbar.
  const tiny = { x: 0.35, y: 0.35, w: 0.12, h: 0.12 };
  assert.equal(modelBoxVerdict(tiny, { mode: 'crop', x: 0, y: 0, w: 900, h: 1200 }, 900, 1200).reason, 'too_small');
  assert.equal(modelBoxVerdict(tiny, identity, w, h).reason, 'ok');
});

test('modelBoxVerdict: „kein Ausschnitt" und „zu klein" sind zwei verschiedene Auskünfte', () => {
  // Beide meldeten einmal `too_small`, während der Kommentar behauptete, `too_small` stehe
  // nur noch für die Hochrechnung. Wer die Schwellen kalibriert, konnte aus dem Log dann
  // nicht ablesen, welche er anfassen muss — `minModelBoxPct` oder `maxUpscale`.
  const w = 3024, h = 4032;
  const identity = { mode: 'crop', x: 0, y: 0, w, h };

  // 0,04 % der Fläche: darunter ist es kein Ausschnitt mehr, unabhängig von der Bildgröße.
  assert.equal(modelBoxVerdict({ x: 0.49, y: 0.49, w: 0.02, h: 0.02 }, identity, w, h).reason, 'not_a_box');
  // 1 % der Fläche, quadratisch: eine ordentliche Box — der RAHMEN darum wäre nur zu schmal.
  assert.equal(modelBoxVerdict({ x: 0.4, y: 0.4, w: 0.1, h: 0.1 }, identity, w, h).reason, 'too_small');
});

test('modelBoxVerdict: die Grenze ist eine Rahmenbreite, keine Fläche', () => {
  // Gemessen, weil der Kommentar an `minModelBoxPct` einmal eine Fläche versprach, die die
  // Prüfung gar nicht abfragt: der Rahmen muss `maxW / maxUpscale` = 432 px breit werden.
  // Je nach Form der Box entspricht das sehr verschiedenen Flächenanteilen.
  const w = 3024, h = 4032;
  const identity = { mode: 'crop', x: 0, y: 0, w, h };
  const reason = (nw, nh) => modelBoxVerdict({ x: 0.2, y: 0.2, w: nw, h: nh }, identity, w, h).reason;

  // quadratisch: erst ab ~1,44 % der Fläche
  assert.equal(reason(0.115, 0.115), 'too_small');
  assert.equal(reason(0.125, 0.125), 'ok');
  // breites Etikett 4:1: schon ab ~0,50 % — weniger Fläche, breiterer Rahmen
  assert.equal(reason(0.15, 0.0375), 'ok');
  assert.ok(0.15 * 0.0375 < 0.115 * 0.115, 'und das bei kleinerer Fläche als die abgelehnte quadratische');
});

test('boxFromModel: the label case — a small box low in the frame survives intact', () => {
  // The regression this whole arrangement exists for: a size label in the lower third.
  // The background peel threw it away; the model's box must bring it back whole.
  const identity = { mode: 'crop', x: 0, y: 0, w: IMG_W, h: IMG_H };
  const label = { x: 0.30, y: 0.55, w: 0.40, h: 0.30 };
  const box = boxFromModel(label, identity, IMG_W, IMG_H);
  assert.ok(box, 'a 12 % box is above the too_small floor');
  assert.ok(box.x <= label.x * IMG_W && box.y <= label.y * IMG_H);
  assert.ok(box.x + box.w >= (label.x + label.w) * IMG_W);
  assert.ok(box.y + box.h >= (label.y + label.h) * IMG_H);
  const frame = chooseFrame(box, IMG_W, IMG_H);
  if (frame.mode === 'crop') assert.ok(contains(frame, box), 'and the frame still contains it');
});

// ---------- Drehen ----------

test('rotatedSize: eine Vierteldrehung tauscht die Kanten, eine halbe nicht', () => {
  assert.deepEqual(rotatedSize(300, 400, 0), { w: 300, h: 400 });
  assert.deepEqual(rotatedSize(300, 400, 90), { w: 400, h: 300 });
  assert.deepEqual(rotatedSize(300, 400, 180), { w: 300, h: 400 });
  assert.deepEqual(rotatedSize(300, 400, 270), { w: 400, h: 300 });
});

test('rotateBox: die Box wandert mit dem Bild', () => {
  // Eine Box in der linken oberen Ecke: oben links, breiter als hoch.
  const box = { x: 0.1, y: 0.2, w: 0.3, h: 0.1 };
  const close = (a, b) => ['x', 'y', 'w', 'h'].forEach(k => assert.ok(Math.abs(a[k] - b[k]) < 1e-9, k));

  assert.deepEqual(rotateBox(box, 0), box);
  close(rotateBox(box, 90), { x: 0.7, y: 0.1, w: 0.1, h: 0.3 });   // → oben rechts, hochkant
  close(rotateBox(box, 180), { x: 0.6, y: 0.7, w: 0.3, h: 0.1 });  // → unten rechts
  close(rotateBox(box, 270), { x: 0.2, y: 0.6, w: 0.1, h: 0.3 });  // → unten links, hochkant
});

test('rotateBox: vier Vierteldrehungen führen zurück', () => {
  const box = { x: 0.13, y: 0.27, w: 0.41, h: 0.19 };
  let turned = box;
  for (let i = 0; i < 4; i++) turned = rotateBox(turned, 90);
  for (const key of ['x', 'y', 'w', 'h']) assert.ok(Math.abs(turned[key] - box[key]) < 1e-9, key);
});
