/**
 * Canvas adapter — the only place that touches pixels.
 *
 * It holds NO decisions: where the object is, which frame to use, how big the output may
 * be and which colour to pad with all come from lib/crop.js. This file decodes, draws and
 * encodes. That split is why the guarantee "a frame never cuts into the object" hangs on
 * a unit test rather than on a click-through.
 *
 * NOT UNIT-TESTED (KONZEPT §9) — there is no canvas under Node. Click it through in the
 * dry run after every change.
 */
import {
  objectBox, chooseFrame, targetSize, toGrayscale, scaleBox, padColor, rotatedSize
} from '../lib/crop.js';
import { arrayBufferToBase64 } from '../lib/util.js';

/** Long edge of the image the object detection runs on. Small is the point: it is cheap. */
const ANALYSIS_EDGE = 200;

/**
 * Long edge of the copy that goes to the model.
 *
 * THIS NUMBER WAS WRONG, AND IT COST THE SIZE. It used to be 1024, with the note "more
 * resolution buys nothing there" — true for telling a hoodie from a sneaker, false for the
 * one job that actually needs pixels: reading four characters off a sewn-in label. And it
 * was worse than 1024 suggests, because the copy was rendered from the FINISHED listing
 * image, which `targetSize` already caps at 1080×1350. A neck label came out roughly 60 px
 * wide after two downscales and a q0.85 JPEG. No prompt can read that.
 *
 * 1568 is Anthropic's own threshold: images with a longer edge are downscaled server-side,
 * so anything above this costs bytes and buys nothing. Below it, every pixel counts — which
 * is why the model copy is now redrawn from the ORIGINAL bitmap instead of resampled from
 * the already-shrunken output. Same frame, same composition, 819×1024 → 1254×1568: half
 * again as many pixels per edge, 2.3× the area, and — the part that is hard to put a number
 * on but probably matters more — one resample and one JPEG pass instead of two.
 */
const AI_EDGE = 1568;
/** Output quality. No jitter: that exists only to defeat Vinted's duplicate hashing on a
 *  relist, and a new article is not a duplicate of anything. */
const QUALITY = 0.9;
/** Higher than the listing copy: this one is read, not looked at. */
const AI_QUALITY = 0.92;

/**
 * Turn one picked file into a listing-ready photo.
 *
 * `options.box` re-draws with a FERTIG ENTSCHIEDENEN Artikelbox in Originalkoordinaten,
 * statt sie hier zu suchen. So läuft der zweite Durchgang: die Erkennung hat die Box
 * gezeichnet, `crop.modelBoxVerdict` hat sie geprüft und in Bildkoordinaten gebracht, und
 * hier wird nur noch gezeichnet. Das ist es, was die Füße des Fotografen aus dem Bild
 * bringt — die Abschälung kann nicht wissen, dass sie nicht zum Artikel gehören.
 *
 * WARUM DIE BOX UND NICHT IHRE ZUTATEN. Hier stand einmal `modelBox` + `previousFrame`,
 * woraus diese Funktion das Urteil selbst bildete — ein zweites Mal, denn der Aufrufer
 * bildet es ohnehin, um sich bei einer Absage den Decode zu sparen. Zwei Rechnungen, die
 * übereinstimmen mussten, plus ein Zweig beim Aufrufer für den Fall, dass sie es nicht tun.
 * Wer entscheidet, entscheidet einmal.
 *
 * `options.rotate` dreht das Foto vorher im Uhrzeigersinn, und alles Weitere geschieht auf
 * dem gedrehten Bild — `options.box` muss also schon in dessen Koordinaten stehen. Auch das
 * ist ein zweiter Durchgang: die Modellkopie bleibt, wie sie aufgenommen wurde.
 *
 * Returns { url, blob, mediaType, width, height, mode, reason, touchesEdge, frame,
 * boxSource, boxReason, stats } plus, im ersten Durchgang, { modelBase64, modelUrl,
 * modelWidth, modelHeight, modelBytes }. `url` und `modelUrl` sind Object-URLs — der
 * Aufrufer gibt sie frei.
 *
 * IM ZWEITEN DURCHGANG ENTFÄLLT DIE MODELLKOPIE. Sie ist das ganze Foto in Originallage,
 * hängt also an keiner Zuschnitt-Entscheidung: erneut zu zeichnen und mit q=0.92 zu
 * kodieren ergäbe Byte für Byte dasselbe Bild — pro Foto ein voller Decode, ein Encode und
 * eine base64-Kodierung von ~800 KB, für nichts. Der Aufrufer behält die aus dem ersten
 * Durchgang.
 */
export async function prepare(file, options = {}) {
  // `from-image` is the whole point for phone photos: it applies the EXIF orientation to
  // the pixels. reencode() in the relist path does not set it, and does not need to —
  // Vinted's CDN images are already normalised.
  const original = await createImageBitmap(file, { imageOrientation: 'from-image' });
  const bitmap = options.rotate ? await rotated(original, options.rotate) : original;
  try {
    // NUR WENN JEMAND SIE BRAUCHT. Die Verkleinerung ist ein `drawImage` über das volle
    // Foto, das `getImageData` darunter ein Rückweg von der GPU — zusammen der teuerste
    // Schritt hier neben dem Kodieren. Gebraucht werden die Pixel an genau zwei Stellen:
    // von der Abschälung (nur ohne mitgegebene Box) und von der Füllfarbe (nur wenn gefüllt
    // wird). Im zweiten Durchgang trifft beides in der Regel nicht zu — dort ist die Box
    // schon entschieden, und meist wird geschnitten.
    let small = null;
    const analysisPixels = () => {
      small ??= draw(bitmap, ANALYSIS_EDGE);
      small.pixels ??= small.ctx.getImageData(0, 0, small.canvas.width, small.canvas.height).data;
      return small.pixels;
    };

    // Ohne mitgegebene Box sucht die Abschälung selbst. Sie ist genau so gut wie die
    // Annahme, dass alles Nicht-Hintergrund der Artikel IST — die Füße des Fotografen sind
    // kein Hintergrund. Deshalb der zweite Durchgang mit der Box der Erkennung.
    let found = null;
    let heuristic = null;
    if (!options.box) {
      const gray = toGrayscale(analysisPixels(), small.canvas.width, small.canvas.height);
      found = objectBox(gray, small.canvas.width, small.canvas.height);
      heuristic = scaleBox(found, bitmap.width / small.canvas.width, bitmap.width, bitmap.height);
    }

    const box = options.box || heuristic;

    const frame = chooseFrame(box, bitmap.width, bitmap.height);
    const target = targetSize(frame.w, frame.h);

    let fill = null;
    if (frame.mode !== 'crop') {
      const pixels = analysisPixels();
      fill = padColor(pixels, small.canvas.width, small.canvas.height);
    }

    // The listing copy: Vinted's size, the one that gets uploaded.
    const canvas = compose(bitmap, frame, target.w, target.h, fill);
    const blob = await toBlob(canvas, QUALITY);

    // Der zweite Durchgang braucht sie nicht — siehe oben. `sourceWidth/Height` fehlen hier
    // ebenfalls: sie sind mit `modelFrame` zusammen im ersten Durchgang entstanden und
    // stehen beim Aufrufer schon; sie noch einmal zu liefern hieße, dieselben zwei Zahlen
    // über den zweiten Weg zu schicken, damit sie sich selbst überschreiben.
    if (options.box || options.rotate != null) {
      return {
        url: URL.createObjectURL(blob),
        blob,
        mediaType: 'image/jpeg',
        width: target.w,
        height: target.h,
        mode: frame.mode,
        reason: frame.reason,
        touchesEdge: frame.touchesEdge,
        frame,
        boxSource: box.source || (options.box ? 'given' : 'heuristic'),
        boxReason: options.boxReason ?? null,
        // Die Abschälung lief hier gar nicht — es gibt keine `stats` von ihr. Was bleibt,
        // ist der Füllanteil.
        stats: { fillPct: Math.round((box.w * box.h * 100) / (bitmap.width * bitmap.height)) }
      };
    }

    // The model copy: THE WHOLE PHOTO, uncropped.
    //
    // It used to be the finished listing image, and that was the bug behind "die Größe
    // wird nicht erkannt". The crop is decided by a background peel that has no idea what
    // the article is — on one real photo it kept 26 % of the frame and the size label was
    // in the 74 % it threw away. The model then dutifully reported `size_label: null`,
    // because by the time it looked, the label was gone.
    //
    // Showing the recogniser our own guess is backwards. It gets the photo as taken; where
    // the article sits is ITS answer (`article_box`), and the crop follows from that.
    const modelFrame = { mode: 'crop', x: 0, y: 0, w: bitmap.width, h: bitmap.height };
    const model = modelSize(bitmap.width, bitmap.height);
    const modelCanvas = compose(bitmap, modelFrame, model.w, model.h, null);
    const modelBlob = await toBlob(modelCanvas, AI_QUALITY);

    return {
      url: URL.createObjectURL(blob),
      // Das Inseratsbild. NICHT base64 — das wird erst beim Veröffentlichen kodiert, aus
      // genau diesem Blob. Solange die beiden Kopien sich ein Feld namens `base64`
      // teilten, hing an einem Namen, welche von beiden bei Vinted landet: es war die
      // Modellkopie, also das ungeschnittene Foto. Der ganze Zuschnitt — Heuristik,
      // Artikelbox des Modells, zweiter Durchgang — kam nie am Inserat an. Sichtbar wurde
      // das erst am ersten echten Inserat, auf dem die Füße des Fotografen standen,
      // obwohl Vorschau und Download das Bild ohne sie zeigten.
      blob,
      // Die Modellkopie, fertig kodiert: sie geht sofort danach an die Erkennung.
      modelBase64: arrayBufferToBase64(await modelBlob.arrayBuffer()),
      mediaType: 'image/jpeg',
      width: target.w,
      height: target.h,
      mode: frame.mode,
      reason: frame.reason,
      touchesEdge: frame.touchesEdge,
      // The frame the model's normalised box refers to. Since the model copy is the whole
      // photo, this is the identity frame — but it is passed explicitly rather than
      // assumed, so the mapping keeps working if the model copy is ever framed again.
      modelFrame,
      // The listing frame. Kept for the log and for anyone wanting to know what was cut.
      frame,
      // DIE MASSE DES ORIGINALS, ausdrücklich. `modelBoxVerdict` klemmt und misst gegen sie,
      // und wer sein Urteil ausserhalb noch einmal bilden will, braucht deshalb genau diese
      // Zahlen — nicht die des Rahmens. Heute sind beide gleich, weil `modelFrame` der
      // Identitätsrahmen ist; genau das ist die Annahme, vor der der Absatz darüber warnt.
      // Sie hier zu liefern kostet zwei Zahlen und macht die Warnung überflüssig.
      sourceWidth: bitmap.width,
      sourceHeight: bitmap.height,
      // Der erste Durchgang bekommt keine Box mitgegeben — hier hat immer die Abschälung
      // entschieden. Die Box der Erkennung gibt es erst danach; sie kommt im zweiten.
      boxSource: 'heuristic',
      boxReason: 'not_offered',
      // What the model actually receives, so "hat es das Etikett überhaupt sehen können?"
      // is answerable by looking instead of by guessing. The studio offers this URL as a
      // link next to the photo; the caller revokes it with `url`.
      modelUrl: URL.createObjectURL(modelBlob),
      modelWidth: model.w,
      modelHeight: model.h,
      modelBytes: modelBlob.size,
      // Passed through for the log: which numbers led to this decision. The thresholds
      // are meant to be calibrated against real photos (KONZEPT §12.2), and without these
      // "nothing peeled" is indistinguishable from "the object really fills the frame".
      stats: found.stats
    };
  } finally {
    bitmap.close?.();
    original.close?.();
  }
}

/** The bitmap turned `degrees` clockwise. The pixels move; no EXIF flag does the work. */
function rotated(bitmap, degrees) {
  const { w, h } = rotatedSize(bitmap.width, bitmap.height, degrees);
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  ctx.translate(w / 2, h / 2);
  ctx.rotate(degrees * Math.PI / 180);
  ctx.drawImage(bitmap, -bitmap.width / 2, -bitmap.height / 2);
  return createImageBitmap(canvas);
}

/** Draw a bitmap onto a canvas scaled to fit `maxEdge`, never upscaled. */
function draw(bitmap, maxEdge) {
  const scale = Math.min(1, maxEdge / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  return { canvas, ctx };
}

/**
 * Draw the chosen frame onto a canvas of exactly w×h.
 *
 * One function for both copies, so the model never judges a composition the buyer will not
 * see. `fill` is the pad colour, or null for a crop.
 */
function compose(bitmap, frame, w, h, fill) {
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');

  if (fill == null) {
    ctx.drawImage(bitmap, frame.x, frame.y, frame.w, frame.h, 0, 0, w, h);
    return canvas;
  }
  // Pad: the source is drawn whole, centred, and the gap is filled — nothing is cut.
  const scale = w / frame.w;
  ctx.fillStyle = fill;
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(
    bitmap,
    Math.round(frame.offsetX * scale), Math.round(frame.offsetY * scale),
    Math.round(bitmap.width * scale), Math.round(bitmap.height * scale)
  );
  return canvas;
}

/**
 * The model copy's size: the frame at up to AI_EDGE on its long side, never upscaled.
 *
 * Never upscaled matters — inventing pixels the camera did not record makes the label
 * blurrier, not more legible, and costs tokens for the privilege.
 */
function modelSize(frameW, frameH) {
  const scale = Math.min(1, AI_EDGE / Math.max(frameW, frameH));
  return { w: Math.max(1, Math.round(frameW * scale)), h: Math.max(1, Math.round(frameH * scale)) };
}

function toBlob(canvas, quality) {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      blob => (blob ? resolve(blob) : reject(new Error('Bild konnte nicht kodiert werden.'))),
      'image/jpeg',
      quality
    );
  });
}
