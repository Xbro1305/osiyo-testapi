// ============================================================================
//  routes/qrOrders.js — orders, their code sets, and the printable labels.
//
//  Mounted at /api/qr.
//
//  This router is PostgreSQL-only. The rest of the app is still on Mongo; the
//  QR feature is the first piece on SQL and the two run side by side until the
//  full migration. If DATABASE_URL is missing every route here answers 503
//  with an explanation rather than the server failing to start.
// ============================================================================

import express from 'express';

import { authenticate } from '../middleware/auth.js';
import { isConfigured, query, withTransaction } from '../db/pool.js';
import { issueCodesForOrder, findByCode, normalizeCode } from '../services/rollCodes.js';
import { streamLabelsPdf } from '../services/labelsPdf.js';
import { buildLabelsZip } from '../services/labelsZip.js';

const router = express.Router();

// Every route needs a live Postgres. Answer clearly instead of throwing a
// connection error that looks like a bug to whoever is on the loading bay.
router.use((req, res, next) => {
  if (!isConfigured) {
    return res.status(503).json({
      error: 'QR module is not configured. Set DATABASE_URL and run `npm run db:migrate`.',
    });
  }
  next();
});

router.use(authenticate);

function asInt(v) {
  const n = Number(v);
  return Number.isInteger(n) ? n : null;
}

// ---------------------------------------------------------------------------
//  Who may do what.
//
//  READING an order is part of loading a truck, so any signed-in user can do
//  it. CHANGING one is not. The order is the manifest: a line edited after the
//  fact is exactly how the count on the ramp stops matching the truck, which
//  is the failure this whole module exists to prevent. The database already
//  refuses the dangerous edits (see 003_order_lines.sql); these checks decide
//  who is allowed to attempt the safe ones at all.
//
//    write  (create / edit) - admin, dept_admin, and the ombor storekeeper,
//                             who is the person actually holding the order
//    delete                 - super-admin only, because deleting an order
//                             destroys its codes and its loading history with
//                             it. Narrowest permission in the module.
// ---------------------------------------------------------------------------
function isSuperAdmin(user) {
  return user?.role === 'admin';
}

// The storekeeper is an operator sitting on the ombor station - either through
// the legacy single `stationId` or through the explicit multi-station
// whitelist the frontend writes into allowedPages.
function isOmborKeeper(user) {
  if (user?.role !== 'operator') return false;
  if (user.stationId === 'ombor') return true;
  return Array.isArray(user.allowedPages)
    && user.allowedPages.includes('printing.station.ombor');
}

function canWriteOrders(user) {
  return isSuperAdmin(user) || user?.role === 'dept_admin' || isOmborKeeper(user);
}

function requireOrderWrite(req, res, next) {
  if (!canWriteOrders(req.user)) {
    return res.status(403).json({
      error: 'Only an administrator or the ombor storekeeper can change orders',
    });
  }
  next();
}

// 23505 is "unique violation", and this module has two of them: order_no on
// the header, and (order_id, line_index) on the lines. Reporting both as a
// duplicate order number cost an afternoon — the real fault was a line clash,
// and the message sent us looking for an order that did not exist.
function isOrderNoClash(err) {
  return err?.code === '23505' && String(err.constraint || '').includes('order_no');
}

function requireSuperAdmin(req, res, next) {
  if (!isSuperAdmin(req.user)) {
    return res.status(403).json({ error: 'Only a super-admin can delete an order' });
  }
  next();
}

// ---------------------------------------------------------------------------
//  Validate the lines of an order. Shared by create and edit so the two cannot
//  drift into accepting different things - an order edited into a shape that
//  create would have rejected is still an order the loading bay has to count.
//
//  Returns { error } or { parsed }.
// ---------------------------------------------------------------------------
function parseOrderLines(lines) {
  const parsed = [];
  if (!Array.isArray(lines)) return { parsed };

  for (const [i, raw] of lines.entries()) {
    const rolls = asInt(raw?.rolls);
    if (rolls === null || rolls < 1 || rolls > 10000) {
      return { error: `Line ${i + 1}: rolls must be an integer between 1 and 10000` };
    }
    const len = raw?.rollLength === '' || raw?.rollLength === null || raw?.rollLength === undefined
      ? null
      : Number(raw.rollLength);
    if (len !== null && (!Number.isFinite(len) || len <= 0)) {
      return { error: `Line ${i + 1}: rollLength must be a positive number` };
    }
    parsed.push({
      designId: raw?.designId ? String(raw.designId) : null,
      designNumber: raw?.designNumber ? String(raw.designNumber) : null,
      rollLength: len,
      rolls,
      // Fabric is chosen per line and typed by hand: the gallery knows the
      // print, not what it is printed on, and the same design runs on several
      // fabrics. It ends up on the sticker, so it is frozen with the rest of
      // the line once labels exist.
      fabricType: raw?.fabricType ? String(raw.fabricType).trim() || null : null,
      notes: raw?.notes ? String(raw.notes) : null,
    });
  }
  return { parsed };
}

// Replace an order's lines wholesale inside an open transaction. Only ever
// called when the order has no codes yet - 003's trigger rejects it otherwise,
// and the callers check first so the user gets a sentence instead of a
// constraint name.
async function replaceOrderLines(client, orderId, parsed) {
  await client.query('DELETE FROM qr_order_lines WHERE order_id = $1', [orderId]);
  const out = [];
  for (const [i, l] of parsed.entries()) {
    const { rows } = await client.query(
      `INSERT INTO qr_order_lines
         (order_id, line_index, design_id, design_number, roll_length, rolls, fabric_type, notes)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
      [orderId, i + 1, l.designId, l.designNumber, l.rollLength, l.rolls, l.fabricType, l.notes],
    );
    out.push(rows[0]);
  }
  return out;
}

// ---------------------------------------------------------------------------
//  GET /api/qr/orders — list with live code / loading counts.
// ---------------------------------------------------------------------------
router.get('/orders', async (req, res) => {
  try {
    const limit = Math.min(Math.max(asInt(req.query.limit) || 100, 1), 500);
    const offset = Math.max(asInt(req.query.offset) || 0, 0);

    const { rows } = await query(
      `SELECT o.*,
              (SELECT count(*) FROM roll_codes rc WHERE rc.order_id = o.id)                         AS codes_issued,
              (SELECT count(*) FROM roll_codes rc WHERE rc.order_id = o.id AND rc.status = 'loaded') AS rolls_loaded
         FROM qr_orders o
        ORDER BY o.created_at DESC
        LIMIT $1 OFFSET $2`,
      [limit, offset],
    );
    // One extra query rather than N: the list screen shows each order's
    // designs, so fetch every line for the page and group them in memory.
    const ids = rows.map((r) => r.id);
    let byOrder = new Map();
    if (ids.length) {
      const { rows: lines } = await query(
        'SELECT * FROM qr_order_lines WHERE order_id = ANY($1) ORDER BY order_id, line_index',
        [ids],
      );
      byOrder = lines.reduce((m, l) => m.set(l.order_id, [...(m.get(l.order_id) || []), l]), new Map());
    }
    res.json({ items: rows.map((r) => ({ ...r, lines: byOrder.get(r.id) || [] })) });
  } catch (err) {
    console.error('List qr orders error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// ---------------------------------------------------------------------------
//  POST /api/qr/orders — create an order.
//
//  `planned_rolls` is the whole point of the record: it is the number the
//  loading bay counts against, and it becomes immutable the moment codes are
//  issued (enforced by a trigger, see 001_qr_codes.sql).
// ---------------------------------------------------------------------------
router.post('/orders', requireOrderWrite, async (req, res) => {
  try {
    const {
      order_no, customer_name, fabric_type, notes, lines, planned_rolls,
    } = req.body || {};

    if (typeof order_no !== 'string' || !order_no.trim()) {
      return res.status(400).json({ error: 'order_no is required' });
    }

    // An order is a set of lines: one design (picked from the gallery) with
    // its own fabric, roll length and count. `planned_rolls` is derived from
    // them and is never taken from the client - it is the number the loading
    // bay counts against, so it has to equal what the lines actually add up to.
    const { error: lineError, parsed } = parseOrderLines(lines);
    if (lineError) return res.status(400).json({ error: lineError });

    // Legacy callers that still post a bare planned_rolls keep working.
    const total = parsed.length
      ? parsed.reduce((a, l) => a + l.rolls, 0)
      : asInt(planned_rolls);
    if (total === null || total < 1 || total > 10000) {
      return res.status(400).json({
        error: 'Add at least one line, or send planned_rolls between 1 and 10000',
      });
    }

    const created = await withTransaction(async (client) => {
      const { rows } = await client.query(
        `INSERT INTO qr_orders
           (order_no, customer_name, design_number, fabric_type, planned_rolls, notes, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         RETURNING *`,
        [
          order_no.trim(),
          customer_name || null,
          // Header design is a convenience summary for single-design orders;
          // the lines are the truth.
          parsed.length === 1 ? parsed[0].designNumber : null,
          fabric_type || null,
          total,
          notes || null,
          req.user?.login || null,
        ],
      );
      const order = rows[0];

      const out = await replaceOrderLines(client, order.id, parsed);
      return { ...order, planned_rolls: total, lines: out };
    });

    res.status(201).json(created);
  } catch (err) {
    if (isOrderNoClash(err)) {
      return res.status(409).json({ error: 'An order with that order_no already exists' });
    }
    console.error('Create qr order error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// ---------------------------------------------------------------------------
//  GET /api/qr/orders/:id — order with its codes.
// ---------------------------------------------------------------------------
router.get('/orders/:id', async (req, res) => {
  try {
    const id = asInt(req.params.id);
    if (id === null) return res.status(400).json({ error: 'Bad order id' });

    const { rows } = await query('SELECT * FROM qr_orders WHERE id = $1', [id]);
    const order = rows[0];
    if (!order) return res.status(404).json({ error: 'Order not found' });

    const [{ rows: lines }, { rows: codes }] = await Promise.all([
      query('SELECT * FROM qr_order_lines WHERE order_id = $1 ORDER BY line_index', [id]),
      query(
        `SELECT rc.id, rc.serial, rc.code, rc.roll_index, rc.status,
                l.design_number, l.roll_length, l.fabric_type
           FROM roll_codes rc
           LEFT JOIN qr_order_lines l ON l.id = rc.line_id
          WHERE rc.order_id = $1 ORDER BY rc.roll_index`,
        [id],
      ),
    ]);
    res.json({ order: { ...order, lines }, codes });
  } catch (err) {
    console.error('Get qr order error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// ---------------------------------------------------------------------------
//  PATCH /api/qr/orders/:id - edit an order.
//
//  WHAT IS EDITABLE DEPENDS ON WHETHER LABELS EXIST.
//
//  Before the codes are minted an order is only paperwork: the designs, the
//  fabric, the lengths, the counts and the order number itself can all still
//  be fixed. That is what the draft state is for - the alternative is deleting
//  and retyping a twelve-line order because one length was wrong.
//
//  After the codes are minted the composition is frozen. The stickers are on
//  physical rolls; changing a line now means either rolls with no code or
//  codes with no roll, and the ramp counting against a manifest that no longer
//  describes the truck. The database refuses it as well (003's
//  lock_lines_after_issue) - this check exists so the operator gets a sentence
//  instead of a constraint name.
//
//  Customer and notes stay editable either way: neither is printed on a label,
//  and neither takes part in the count.
// ---------------------------------------------------------------------------
router.patch('/orders/:id', requireOrderWrite, async (req, res) => {
  try {
    const id = asInt(req.params.id);
    if (id === null) return res.status(400).json({ error: 'Bad order id' });

    const body = req.body || {};
    const wantsLines = Array.isArray(body.lines);

    const updated = await withTransaction(async (client) => {
      const { rows } = await client.query(
        'SELECT * FROM qr_orders WHERE id = $1 FOR UPDATE',
        [id],
      );
      const order = rows[0];
      if (!order) {
        const e = new Error('Order not found');
        e.status = 404;
        throw e;
      }

      const { rows: codeRows } = await client.query(
        'SELECT count(*)::int AS n FROM roll_codes WHERE order_id = $1',
        [id],
      );
      const issued = codeRows[0].n;

      // Only count a field as "touched" when it would actually change - the
      // edit form posts the whole order back, so an untouched frozen field
      // arriving unchanged must not be mistaken for an attempt to change it.
      const wantsOrderNo = typeof body.order_no === 'string'
        && body.order_no.trim() !== order.order_no;
      const wantsFabric = body.fabric_type !== undefined
        && (body.fabric_type || null) !== order.fabric_type;

      if (issued > 0 && (wantsLines || wantsOrderNo || wantsFabric)) {
        const e = new Error(
          `${issued} label(s) are already printed for this order. ` +
          'Its designs, quantities, fabric and order number can no longer be changed - ' +
          'only the customer and the notes.',
        );
        e.status = 409;
        throw e;
      }

      const sets = [];
      const params = [];
      const set = (col, val) => {
        params.push(val);
        sets.push(`${col} = $${params.length}`);
      };

      if (body.customer_name !== undefined) set('customer_name', body.customer_name || null);
      if (body.notes !== undefined) set('notes', body.notes || null);

      if (issued === 0) {
        if (body.order_no !== undefined) {
          if (typeof body.order_no !== 'string' || !body.order_no.trim()) {
            const e = new Error('order_no cannot be empty');
            e.status = 400;
            throw e;
          }
          set('order_no', body.order_no.trim());
        }
        if (body.fabric_type !== undefined) set('fabric_type', body.fabric_type || null);
      }

      let parsed = null;
      if (wantsLines && issued === 0) {
        const { error, parsed: p } = parseOrderLines(body.lines);
        if (error) {
          const e = new Error(error);
          e.status = 400;
          throw e;
        }
        if (!p.length) {
          const e = new Error('An order needs at least one design line');
          e.status = 400;
          throw e;
        }
        parsed = p;
        // Header design stays a convenience summary for single-design orders;
        // the lines are the truth. Recomputed here so it does not keep naming
        // a design the order no longer contains.
        set('design_number', parsed.length === 1 ? parsed[0].designNumber : null);
      }

      if (sets.length) {
        params.push(id);
        await client.query(
          `UPDATE qr_orders SET ${sets.join(', ')} WHERE id = $${params.length}`,
          params,
        );
      }

      // planned_rolls is not written here on purpose: 003's trigger recomputes
      // it from the lines as they are inserted. Setting it by hand as well is
      // how the header and the lines start disagreeing.
      if (parsed) await replaceOrderLines(client, id, parsed);

      const { rows: fresh } = await client.query('SELECT * FROM qr_orders WHERE id = $1', [id]);
      const { rows: lines } = await client.query(
        'SELECT * FROM qr_order_lines WHERE order_id = $1 ORDER BY line_index',
        [id],
      );
      return { ...fresh[0], lines };
    });

    res.json(updated);
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    if (isOrderNoClash(err)) {
      return res.status(409).json({ error: 'An order with that order_no already exists' });
    }
    // 003 and 001 raise check_violation from their guard triggers. Reaching
    // this means the checks above missed a path; pass the database's own
    // sentence through rather than turning it into "Server error".
    if (err.code === '23514' || err.message?.includes('already has')) {
      return res.status(409).json({ error: err.message });
    }
    console.error('Edit qr order error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// ---------------------------------------------------------------------------
//  DELETE /api/qr/orders/:id - super-admin only.
//
//  This removes the order, its codes and its loading history together. Any
//  label already stuck on a roll becomes an unknown code, which the scanner
//  refuses - the right outcome for an order that should not exist, and the
//  reason this is the narrowest permission in the module.
//
//  An OPEN loading session blocks the delete: someone is at the ramp scanning
//  against this order right now, and pulling it out from under them would turn
//  every remaining roll into "unknown label" mid-load. The session has to be
//  aborted first, deliberately, by the person holding the scanner.
//
//  The deletes are explicit and ordered rather than left to ON DELETE CASCADE.
//  loading_scans references roll_codes WITHOUT a cascade rule, and
//  qr_order_lines carries a BEFORE DELETE trigger that refuses while codes
//  exist - so the sequence matters, and writing it out here makes it visible
//  instead of depending on the order the planner fires cascades in.
// ---------------------------------------------------------------------------
router.delete('/orders/:id', requireSuperAdmin, async (req, res) => {
  try {
    const id = asInt(req.params.id);
    if (id === null) return res.status(400).json({ error: 'Bad order id' });

    const result = await withTransaction(async (client) => {
      const { rows } = await client.query(
        'SELECT * FROM qr_orders WHERE id = $1 FOR UPDATE',
        [id],
      );
      const order = rows[0];
      if (!order) {
        const e = new Error('Order not found');
        e.status = 404;
        throw e;
      }

      const { rows: openRows } = await client.query(
        `SELECT count(*)::int AS n FROM loading_sessions
          WHERE order_id = $1 AND status = 'open'`,
        [id],
      );
      if (openRows[0].n > 0) {
        const e = new Error(
          'A truck is being loaded against this order right now. ' +
          'Abort the loading session first, then delete.',
        );
        e.status = 409;
        throw e;
      }

      const { rows: counts } = await client.query(
        `SELECT (SELECT count(*)::int FROM roll_codes WHERE order_id = $1)       AS codes,
                (SELECT count(*)::int FROM loading_scans ls
                   JOIN loading_sessions s ON s.id = ls.session_id
                  WHERE s.order_id = $1)                                        AS scans`,
        [id],
      );

      await client.query(
        `DELETE FROM loading_scans
          WHERE session_id IN (SELECT id FROM loading_sessions WHERE order_id = $1)`,
        [id],
      );
      // scan_rejections cascades off the session rows.
      await client.query('DELETE FROM loading_sessions WHERE order_id = $1', [id]);
      // Must come before the lines: the line trigger refuses while codes exist.
      await client.query('DELETE FROM roll_codes WHERE order_id = $1', [id]);
      await client.query('DELETE FROM qr_orders WHERE id = $1', [id]);

      return {
        deleted: true,
        order_no: order.order_no,
        codes: counts[0].codes,
        scans: counts[0].scans,
      };
    });

    res.json(result);
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error('Delete qr order error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// ---------------------------------------------------------------------------
//  POST /api/qr/orders/:id/codes — mint the code set.
//
//  Idempotent: calling it again returns the existing set instead of minting a
//  second batch, so the label sheet can be reprinted freely.
// ---------------------------------------------------------------------------
router.post('/orders/:id/codes', requireOrderWrite, async (req, res) => {
  try {
    const id = asInt(req.params.id);
    if (id === null) return res.status(400).json({ error: 'Bad order id' });

    const result = await issueCodesForOrder(id, req.user?.login || null);
    res.json({
      order: result.order,
      codes: result.codes,
      alreadyIssued: result.alreadyIssued,
      count: result.codes.length,
    });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error('Issue roll codes error:', err);
    res.status(500).json({ error: err.message || 'Server error' });
  }
});

// ---------------------------------------------------------------------------
//  GET /api/qr/orders/:id/labels.pdf — the printable sheet.
// ---------------------------------------------------------------------------
router.get('/orders/:id/labels.pdf', async (req, res) => {
  try {
    const id = asInt(req.params.id);
    if (id === null) return res.status(400).json({ error: 'Bad order id' });

    const { rows } = await query('SELECT * FROM qr_orders WHERE id = $1', [id]);
    const order = rows[0];
    if (!order) return res.status(404).json({ error: 'Order not found' });

    const { rows: codes } = await query(
      `SELECT rc.id, rc.serial, rc.code, rc.roll_index,
              l.design_number, l.roll_length, l.fabric_type
         FROM roll_codes rc
         LEFT JOIN qr_order_lines l ON l.id = rc.line_id
        WHERE rc.order_id = $1 ORDER BY rc.roll_index`,
      [id],
    );
    if (!codes.length) {
      return res.status(409).json({ error: 'No codes issued for this order yet' });
    }

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `inline; filename="labels-${order.order_no.replace(/[^\w.-]/g, '_')}.pdf"`,
    );
    // Sticker size in millimetres, defaulting to the 40x30 stock. Exposed as
    // query params so switching to a different roll does not need a deploy.
    await streamLabelsPdf(res, order, codes, {
      widthMm: req.query.w,
      heightMm: req.query.h,
    });
  } catch (err) {
    console.error('Labels PDF error:', err);
    // Headers may already be on the wire once streaming has begun.
    if (!res.headersSent) res.status(500).json({ error: 'Server error' });
    else res.end();
  }
});

// ---------------------------------------------------------------------------
//  GET /api/qr/orders/:id/labels.zip - the same labels, split by unit.
//
//  One PDF per design / fabric / length combination instead of one sheet for
//  the whole order. See services/labelsZip.js for why that split is the one
//  that matters to the print room.
//
//  Sticker size is taken from the same ?w= / ?h= params as the sheet, so both
//  exports follow the stock currently loaded in the printer.
// ---------------------------------------------------------------------------
router.get('/orders/:id/labels.zip', async (req, res) => {
  try {
    const id = asInt(req.params.id);
    if (id === null) return res.status(400).json({ error: 'Bad order id' });

    const { rows } = await query('SELECT * FROM qr_orders WHERE id = $1', [id]);
    const order = rows[0];
    if (!order) return res.status(404).json({ error: 'Order not found' });

    const { rows: codes } = await query(
      `SELECT rc.id, rc.serial, rc.code, rc.roll_index,
              l.design_number, l.roll_length, l.fabric_type
         FROM roll_codes rc
         LEFT JOIN qr_order_lines l ON l.id = rc.line_id
        WHERE rc.order_id = $1 ORDER BY rc.roll_index`,
      [id],
    );
    if (!codes.length) {
      return res.status(409).json({ error: 'No codes issued for this order yet' });
    }

    // Built to a Buffer before a byte goes out, so a failure mid-render is a
    // clean 500 rather than a truncated archive that unzips into a partial
    // label set - which looks complete right up until a roll on the floor
    // turns out to have no sticker.
    const zip = await buildLabelsZip(order, codes, {
      widthMm: req.query.w,
      heightMm: req.query.h,
    });

    res.setHeader('Content-Type', 'application/zip');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="labels-${order.order_no.replace(/[^\w.-]/g, '_')}.zip"`,
    );
    res.setHeader('Content-Length', zip.length);
    res.end(zip);
  } catch (err) {
    console.error('Labels ZIP error:', err);
    if (!res.headersSent) res.status(500).json({ error: 'Server error' });
    else res.end();
  }
});

// ---------------------------------------------------------------------------
//  GET /api/qr/orders/:id/loading - what happened to this trip.
//
//  One trip is one order, so this is the trip's whole story in one response:
//  every session opened against it, every roll with whether and when it was
//  scanned, and every rejection. The loading screen shows it when you tap an
//  order, and the Excel export is built from exactly these rows.
//
//  Readable by any signed-in user, unlike the write routes above: knowing what
//  is on the truck is the job of everyone standing next to it.
// ---------------------------------------------------------------------------
router.get('/orders/:id/loading', async (req, res) => {
  try {
    const id = asInt(req.params.id);
    if (id === null) return res.status(400).json({ error: 'Bad order id' });

    const { rows } = await query('SELECT * FROM qr_orders WHERE id = $1', [id]);
    const order = rows[0];
    if (!order) return res.status(404).json({ error: 'Order not found' });

    const [{ rows: lines }, { rows: sessions }, { rows: rolls }, { rows: rejections }] =
      await Promise.all([
        query(
          'SELECT * FROM qr_order_lines WHERE order_id = $1 ORDER BY line_index',
          [id],
        ),
        query(
          `SELECT s.*,
                  (SELECT count(*)::int FROM loading_scans ls WHERE ls.session_id = s.id) AS scanned
             FROM loading_sessions s
            WHERE s.order_id = $1
            ORDER BY s.opened_at DESC`,
          [id],
        ),
        // LATERAL rather than a plain join: a roll can be scanned in one
        // session, undone, and scanned again in the next. The last scan is the
        // one that describes where the roll is now.
        //
        // The scan's SESSION STATUS comes with it, and it matters: aborting a
        // session does not delete its scans, so a roll scanned onto a truck
        // that was then sent away still carries a scan row. Counting that as
        // "on the truck" is how the headline and the per-design breakdown came
        // to disagree - 0 of 9 loaded, yet 1 of 4 on one design.
        query(
          `SELECT rc.id, rc.serial, rc.code, rc.roll_index, rc.status,
                  l.design_number, l.roll_length, l.fabric_type,
                  sc.scanned_at, sc.scanned_by, sc.session_id, sc.session_status
             FROM roll_codes rc
             LEFT JOIN qr_order_lines l ON l.id = rc.line_id
             LEFT JOIN LATERAL (
               SELECT ls.scanned_at, ls.scanned_by, ls.session_id,
                      s.status AS session_status
                 FROM loading_scans ls
                 JOIN loading_sessions s ON s.id = ls.session_id
                WHERE ls.roll_code_id = rc.id
                ORDER BY ls.scanned_at DESC
                LIMIT 1
             ) sc ON true
            WHERE rc.order_id = $1
            ORDER BY rc.roll_index`,
          [id],
        ),
        query(
          `SELECT r.raw_code, r.reason, r.detail, r.rejected_at, r.rejected_by, r.session_id
             FROM scan_rejections r
             JOIN loading_sessions s ON s.id = r.session_id
            WHERE s.order_id = $1
            ORDER BY r.rejected_at DESC
            LIMIT 200`,
          [id],
        ),
      ]);

    // Two different questions, and the screen asks the second one:
    //   loaded   - the roll shipped: a session closed with it counted.
    //   on_truck - it is physically on the truck NOW. That is the shipped
    //              ones plus whatever an OPEN session has already scanned,
    //              and deliberately NOT the leftovers of an aborted session.
    const isOnTruck = (r) =>
      r.status === 'loaded' || (!!r.scanned_at && r.session_status === 'open');
    const loaded = rolls.filter((r) => r.status === 'loaded').length;
    const onTruck = rolls.filter(isOnTruck).length;

    res.json({
      order: { ...order, lines },
      sessions,
      rejections,
      rolls: rolls.map((r) => ({ ...r, on_truck: isOnTruck(r) })),
      progress: {
        total: order.planned_rolls,
        loaded,
        on_truck: onTruck,
        remaining: Math.max(0, order.planned_rolls - onTruck),
      },
    });
  } catch (err) {
    console.error('Order loading status error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// ---------------------------------------------------------------------------
//  GET /api/qr/codes/:code — "what is this roll?" without a loading session.
//  Useful when someone finds a labelled roll in the wrong place.
// ---------------------------------------------------------------------------
router.get('/codes/:code', async (req, res) => {
  try {
    const code = normalizeCode(req.params.code);
    if (!code) return res.status(400).json({ error: 'Not a valid roll code' });

    const roll = await findByCode(code);
    if (!roll) return res.status(404).json({ error: 'Unknown roll code' });
    res.json(roll);
  } catch (err) {
    console.error('Lookup roll code error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

export default router;
