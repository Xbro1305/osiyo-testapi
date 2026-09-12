// ============================================================================
//  services/rollCodes.js — minting and reading the codes printed on rolls.
//
//  WHAT IS ON THE LABEL
//  ────────────────────
//  The QR carries ONE thing: the code. No URL, no JSON, no order number —
//  as specified. Scanning therefore only means something inside the app
//  (in-page camera, or a hardware scanner typing into the code field).
//
//  WHY NOT PRINT THE SERIAL IN THE QR
//  ──────────────────────────────────
//  Serials are sequential by requirement (000 000 001, 000 000 002, ...).
//  If the QR carried the serial, anyone could print a valid label for a roll
//  that was never ordered simply by incrementing — and a surplus roll with a
//  plausible label is precisely the failure this system exists to prevent.
//  So the label carries an opaque code derived from the serial with a keyed
//  hash. Without QR_CODE_SECRET you cannot produce a code that resolves.
//
//  The derivation is deterministic, so codes are reproducible from the serial
//  if the table is ever rebuilt, and the serial stays in the database for
//  human-readable audit.
// ============================================================================

import crypto from 'node:crypto';

import { query, withTransaction } from '../db/pool.js';

// Crockford base32: no I, L, O or U. Removes the 1/I/L and 0/O confusions that
// matter when a warehouseman reads a smudged label aloud or types it in, and
// dropping U keeps accidental words out of the codes.
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

// 10 symbols x 5 bits = 50 bits of entropy per code.
const CODE_LENGTH = 10;

const SECRET = process.env.QR_CODE_SECRET;
if (!SECRET) {
  console.warn(
    '⚠ QR_CODE_SECRET is not set. Roll codes cannot be issued or verified.\n' +
    '  Generate one with: node -e "console.log(require(\'crypto\').randomBytes(32).toString(\'hex\'))"',
  );
} else if (SECRET.length < 32) {
  console.warn(`⚠ QR_CODE_SECRET is only ${SECRET.length} characters. 32+ recommended.`);
}

function requireSecret() {
  if (!SECRET) {
    throw new Error('QR_CODE_SECRET is not configured — refusing to mint roll codes');
  }
}

// serial -> opaque code. `attempt` exists only to step off a unique-index
// collision; it is 0 for essentially every code ever minted.
export function deriveCode(serial, attempt = 0) {
  requireSecret();
  const digest = crypto
    .createHmac('sha256', SECRET)
    .update(`roll:${serial}:${attempt}`)
    .digest();

  let out = '';
  let bits = 0;
  let acc = 0;
  for (const byte of digest) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 5 && out.length < CODE_LENGTH) {
      bits -= 5;
      out += ALPHABET[(acc >> bits) & 0x1f];
    }
    if (out.length >= CODE_LENGTH) break;
  }
  return out;
}

// 9-digit zero-padded form of the serial — the canonical, machine-friendly one.
export function formatSerial(serial) {
  return String(serial).padStart(9, '0');
}

// Same number grouped in threes for print: "000 000 172". Easier to read back
// over the phone or copy into a report than an unbroken run of nine digits.
export function formatSerialGrouped(serial) {
  return formatSerial(serial).replace(/(\d{3})(?=\d)/g, '$1 ');
}

// Human-readable grouping for the text under the QR: ABCDE-FGHJK.
export function formatCode(code) {
  return `${code.slice(0, 5)}-${code.slice(5)}`;
}

// Accept what a scanner or a human actually produces: lower case, stray
// spaces, the grouping dash, and the Crockford-standard confusions (O for 0,
// I or L for 1). Returns null for anything that cannot be a code, so callers
// never run a pointless query.
export function normalizeCode(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw
    .trim()
    .toUpperCase()
    .replace(/[\s\-_]/g, '')
    .replace(/O/g, '0')
    .replace(/[IL]/g, '1');
  if (cleaned.length !== CODE_LENGTH) return null;
  for (const ch of cleaned) {
    if (!ALPHABET.includes(ch)) return null;
  }
  return cleaned;
}

// ---------------------------------------------------------------------------
//  Issue the full set of codes for an order — exactly planned_rolls of them.
//
//  All-or-nothing inside one transaction: a partial set is worse than none,
//  because the loading bay would count against a manifest that does not match
//  the labels actually stuck on the rolls.
//
//  Idempotent. Called twice, the second call returns the existing set rather
//  than minting a second batch — the PDF can be re-downloaded and reprinted
//  any number of times without changing what is valid.
// ---------------------------------------------------------------------------
export async function issueCodesForOrder(orderId, issuedBy = null) {
  requireSecret();

  return withTransaction(async (client) => {
    // FOR UPDATE serialises two operators pressing "generate" at once.
    const { rows: orderRows } = await client.query(
      'SELECT id, order_no, planned_rolls, status FROM qr_orders WHERE id = $1 FOR UPDATE',
      [orderId],
    );
    const order = orderRows[0];
    if (!order) {
      const err = new Error('Order not found');
      err.status = 404;
      throw err;
    }
    if (order.status === 'cancelled') {
      const err = new Error('Order is cancelled — cannot issue codes');
      err.status = 409;
      throw err;
    }

    const { rows: existing } = await client.query(
      `SELECT id, serial, code, roll_index, status
         FROM roll_codes WHERE order_id = $1 ORDER BY roll_index`,
      [orderId],
    );
    if (existing.length) {
      return { order, codes: existing, alreadyIssued: true };
    }

    // Expand the order's lines into one entry per physical roll, in line
    // order. A 12-roll order of design A followed by 8 of design B mints
    // roll_index 1..12 against line A and 13..20 against line B, so the
    // printed stack comes off in the order the rolls will be produced.
    //
    // An order with no lines is a legacy one (created before 003) — fall back
    // to planned_rolls with no line attribution, which is exactly how those
    // codes already behave.
    const { rows: lines } = await client.query(
      `SELECT id, rolls FROM qr_order_lines WHERE order_id = $1 ORDER BY line_index`,
      [orderId],
    );
    const lineIds = [];
    for (const l of lines) for (let i = 0; i < l.rolls; i++) lineIds.push(l.id);

    // The header is the authority on how many codes exist; 003's trigger keeps
    // it equal to the sum of the lines. If they ever disagree, stop rather than
    // mint a set that does not match the manifest the loading bay counts on.
    const total = order.planned_rolls;
    if (lineIds.length && lineIds.length !== total) {
      const err = new Error(
        `Order lines total ${lineIds.length} rolls but the order says ${total}`);
      err.status = 409;
      throw err;
    }

    // One nextval() call per code, taken in a single round trip.
    const { rows: serialRows } = await client.query(
      "SELECT nextval('roll_serial_seq')::bigint AS serial FROM generate_series(1, $1)",
      [total],
    );
    const serials = serialRows.map((r) => Number(r.serial));

    // Derive, then insert the whole batch in one statement. On the vanishingly
    // rare chance that a derived code collides with one already in the table,
    // we re-derive the entire batch at the next attempt index rather than try
    // to patch one row — simpler, and it runs at most a handful of times.
    for (let attempt = 0; attempt < 5; attempt++) {
      const codes = serials.map((s) => deriveCode(s, attempt));
      const values = [];
      const params = [];
      serials.forEach((serial, i) => {
        const base = i * 5;
        values.push(`($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5})`);
        params.push(serial, codes[i], orderId, i + 1, lineIds[i] ?? null);
      });

      try {
        const { rows: inserted } = await client.query(
          `INSERT INTO roll_codes (serial, code, order_id, roll_index, line_id)
           VALUES ${values.join(', ')}
           RETURNING id, serial, code, roll_index, status, line_id`,
          params,
        );
        await client.query(
          `UPDATE qr_orders SET status = 'codes_issued' WHERE id = $1 AND status = 'draft'`,
          [orderId],
        );
        return { order, codes: inserted, alreadyIssued: false, issuedBy };
      } catch (err) {
        // 23505 = unique_violation. Only a `code` clash is retryable; a clash
        // on serial or roll_index means something is wrong that retrying hides.
        if (err.code === '23505' && String(err.constraint || '').includes('code')) {
          continue;
        }
        throw err;
      }
    }

    throw new Error('Could not mint a collision-free code set after 5 attempts');
  });
}

// Look up a scanned code together with the order it belongs to. Used by the
// scan endpoint and by a plain "what is this roll?" lookup.
export async function findByCode(code) {
  const { rows } = await query(
    `SELECT rc.id, rc.serial, rc.code, rc.roll_index, rc.status,
            o.id AS order_id, o.order_no, o.planned_rolls, o.status AS order_status,
            o.customer_name, o.fabric_type,
            -- Prefer the line's design: an order can span several, so the
            -- header's design_number is only a fallback for legacy orders.
            COALESCE(l.design_number, o.design_number) AS design_number,
            l.design_id, l.roll_length
       FROM roll_codes rc
       JOIN qr_orders o ON o.id = rc.order_id
       LEFT JOIN qr_order_lines l ON l.id = rc.line_id
      WHERE rc.code = $1`,
    [code],
  );
  return rows[0] || null;
}
