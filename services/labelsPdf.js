// ============================================================================
//  services/labelsPdf.js — the printable roll labels.
//
//  ONE LABEL PER PAGE. The page size IS the label size (40 x 30 mm by
//  default), which is what a label printer expects: it advances one die-cut
//  sticker per page. There is no sheet header and no cut guide — on label
//  stock the die-cut is the boundary, and a border would just put ink at the
//  very edge where it smears.
//
//  Each label carries:
//    * the QR — containing ONLY the code, nothing else
//    * the same code in text, so a scuffed QR can still be typed in
//    * "3 / 50" — the loader sees at a glance that this belongs to a 50-roll
//      order, without looking at a screen
//    * the 9-digit serial and the order number, so a label found on the floor
//      is traceable
//
//  WHY THE TEXT IS AUTO-FITTED
//  ───────────────────────────
//  40 mm is not much once a 21 mm QR has taken the left half: the text column
//  is about 15 mm wide. "3 / 12" fits there at a comfortable size, but
//  "500 / 500" at the same size would run off the sticker — and a label that
//  silently truncates the roll number is worse than a small one. So every line
//  is shrunk until it fits its column, rather than set at a fixed size that
//  only happens to work for small orders.
//
//  QR ERROR CORRECTION
//  ───────────────────
//  Level 'H' (~30% recoverable) costs nothing here: the payload is 10
//  uppercase alphanumeric characters, which still fits QR version 1 (21x21
//  modules) at that level. At 21 mm that is a ~1 mm module — chunky enough to
//  survive dust, creases and the curve of a roll.
// ============================================================================

import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';

import { formatCode, formatSerialGrouped } from './rollCodes.js';

const MM = 2.834645669; // points per millimetre

// Default sticker stock. Overridable per request — see streamLabelsPdf.
export const DEFAULT_LABEL_MM = { width: 40, height: 30 };

// Roll length comes out of Postgres NUMERIC as a string like "30.00"; nobody
// wants to read "30.00 m" on a sticker that has 15 mm of room.
function trimNum(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return String(v);
  return String(Math.round(n * 100) / 100);
}

const PAD = 2 * MM;   // keep ink off the die-cut edge
const GAP = 1.5 * MM; // between the QR and the text column

// Render the QR ahead of drawing; pdfkit's image() is synchronous.
async function qrBuffer(code) {
  return QRCode.toBuffer(code, {
    type: 'png',
    errorCorrectionLevel: 'H',
    margin: 0,
    // Rendered far larger than it prints so the downscale stays crisp.
    width: 600,
  });
}

// Shrink `text` until it fits `maxWidth`, then draw it. Returns the height
// used, so the caller can stack lines without hardcoded offsets.
function fitLine(doc, text, { font, max, min, x, y, maxWidth, color }) {
  doc.font(font);
  let size = max;
  while (size > min) {
    doc.fontSize(size);
    if (doc.widthOfString(text) <= maxWidth) break;
    size -= 0.25;
  }
  doc.fontSize(size).fillColor(color);
  // `lineBreak: false` keeps an over-long string on one line (clipped at the
  // column edge) instead of wrapping onto the next, which would push the rest
  // of the label off the sticker.
  doc.text(text, x, y, { width: maxWidth, lineBreak: false, ellipsis: true });
  return size * 1.18;
}

// ---------------------------------------------------------------------------
//  Layout, on a 40 x 30 mm sticker:
//
//      ┌──────────────────────────────┐
//      │ ▓▓▓▓▓▓▓▓▓   3 / 9            │   QR + the two SHORT strings
//      │ ▓▓ QR  ▓▓   JANDH-J9NM7      │   that fit a ~14 mm column
//      │ ▓▓▓▓▓▓▓▓▓                    │
//      │ ENG# 1078-9  ·  30 m         │   FULL-WIDTH strip: the long ones
//      │ ORD-2026-100  ·  000 000 001 │
//      └──────────────────────────────┘
//
//  The design and length live in the full-width strip rather than beside the
//  QR for a concrete reason: next to a 21 mm QR the text column is only about
//  12 mm, and "ENG# 1078-9 · 30 m" does not fit there even at the minimum font
//  size — the first attempt silently ellipsised the length away, which on a
//  multi-design order is exactly the information the picker needs. Across the
//  full 40 mm it fits at a readable size with room to spare.
// ---------------------------------------------------------------------------
function drawLabel(doc, png, roll, order, page) {
  const innerW = page.width - PAD * 2;

  // The design / fabric / length line only exists when the order has lines;
  // legacy single-design orders fall back to the header and may have none of
  // the three. Fabric is per LINE now (one order can mix piqué and jersey),
  // with the header as the fallback for orders written before that existed.
  const designBits = [
    roll.design_number || order.design_number,
    roll.fabric_type || order.fabric_type,
    roll.roll_length ? `${trimNum(roll.roll_length)} m` : null,
  ].filter(Boolean);

  const footer = [
    designBits.length
      ? { text: designBits.join('  ·  '), font: 'Helvetica-Bold', max: 7, min: 4, color: '#000000' }
      : null,
    { text: `${order.order_no}  ·  ${formatSerialGrouped(roll.serial)}`,
      font: 'Helvetica', max: 5.5, min: 3.2, color: '#444444' },
  ].filter(Boolean);

  const footerH = footer.reduce((h, l) => h + l.max * 1.2, 0);

  // The QR takes the height left above the footer, capped so it never eats
  // more than half the width and leaves the count/code column unreadable.
  const qrSize = Math.min(page.height - PAD * 2 - footerH, page.width * 0.5);
  doc.image(png, PAD, PAD, { width: qrSize, height: qrSize });

  // Right-hand column: the two things a loader reads at arm's length.
  const tx = PAD + qrSize + GAP;
  const tw = page.width - tx - PAD;
  let y = PAD + 1;
  y += fitLine(doc, `${roll.roll_index} / ${order.planned_rolls}`, {
    font: 'Helvetica-Bold', max: 14, min: 6, x: tx, y, maxWidth: tw, color: '#000000',
  });
  fitLine(doc, formatCode(roll.code), {
    font: 'Courier-Bold', max: 8, min: 4, x: tx, y: y + 1, maxWidth: tw, color: '#000000',
  });

  // Full-width footer strip.
  let fy = PAD + qrSize + 1;
  for (const l of footer) {
    fy += fitLine(doc, l.text, { ...l, x: PAD, y: fy, maxWidth: innerW });
  }
}

// Lay the whole set out into an open pdfkit document. Shared by both outputs
// below so a label in the ZIP is byte-for-byte the label on the print sheet —
// two renderers would drift apart the first time one of them was tweaked.
async function paintLabels(doc, order, rolls, page, size) {
  const pngs = await Promise.all(rolls.map((r) => qrBuffer(r.code)));

  // One sticker per page, in roll order, so the stack comes off the printer in
  // the same order the rolls come off folding.
  rolls.forEach((roll, i) => {
    doc.addPage({ size, margin: 0 });
    drawLabel(doc, pngs[i], roll, order, page);
  });

  // An order with no codes would otherwise produce a zero-page PDF, which most
  // viewers reject as corrupt.
  if (!rolls.length) {
    doc.addPage({ size, margin: 0 });
    doc.font('Helvetica').fontSize(6).fillColor('#000000')
      .text('No labels issued', PAD, page.height / 2 - 4,
        { width: page.width - PAD * 2, align: 'center', lineBreak: false });
  }
}

// Sticker geometry from the request's ?w= / ?h=, falling back to the 40x30
// stock. Kept in one place so the stream and the buffer cannot disagree.
function pageGeometry(opts = {}) {
  const widthMm = Number(opts.widthMm) || DEFAULT_LABEL_MM.width;
  const heightMm = Number(opts.heightMm) || DEFAULT_LABEL_MM.height;
  const page = { width: widthMm * MM, height: heightMm * MM };
  return { page, size: [page.width, page.height] };
}

// Streams the labels into `res`.
//   opts.widthMm / opts.heightMm — sticker size, defaults to 40 x 30.
export async function streamLabelsPdf(res, order, rolls, opts = {}) {
  const { page, size } = pageGeometry(opts);

  const doc = new PDFDocument({ size, margin: 0, autoFirstPage: false });
  doc.pipe(res);
  await paintLabels(doc, order, rolls, page, size);
  doc.end();

  await new Promise((resolve, reject) => {
    res.on('finish', resolve);
    doc.on('error', reject);
  });
}

// Same labels, returned as a Buffer instead of streamed. This is what the ZIP
// export packs: each design/fabric/length group becomes its own file, so the
// print room can send one group to the printer without paging through an
// eighty-page sheet looking for where the next design starts.
export async function renderLabelsPdfBuffer(order, rolls, opts = {}) {
  const { page, size } = pageGeometry(opts);

  const doc = new PDFDocument({ size, margin: 0, autoFirstPage: false });
  const chunks = [];
  doc.on('data', (c) => chunks.push(c));
  const done = new Promise((resolve, reject) => {
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);
  });

  await paintLabels(doc, order, rolls, page, size);
  doc.end();
  return done;
}

export default { streamLabelsPdf, renderLabelsPdfBuffer, DEFAULT_LABEL_MM };
