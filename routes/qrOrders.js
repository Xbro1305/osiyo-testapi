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
router.post('/orders', async (req, res) => {
  try {
    const {
      order_no, customer_name, fabric_type, notes, lines, planned_rolls,
    } = req.body || {};

    if (typeof order_no !== 'string' || !order_no.trim()) {
      return res.status(400).json({ error: 'order_no is required' });
    }

    // An order is a set of lines: one design (picked from the gallery) with
    // its own roll length and count. `planned_rolls` is derived from them and
    // is never taken from the client — it is the number the loading bay counts
    // against, so it has to equal what the lines actually add up to.
    const parsed = [];
    if (Array.isArray(lines) && lines.length) {
      for (const [i, raw] of lines.entries()) {
        const rolls = asInt(raw?.rolls);
        if (rolls === null || rolls < 1 || rolls > 10000) {
          return res.status(400).json({
            error: `Line ${i + 1}: rolls must be an integer between 1 and 10000`,
          });
        }
        const len = raw?.rollLength === '' || raw?.rollLength === null || raw?.rollLength === undefined
          ? null
          : Number(raw.rollLength);
        if (len !== null && (!Number.isFinite(len) || len <= 0)) {
          return res.status(400).json({ error: `Line ${i + 1}: rollLength must be a positive number` });
        }
        parsed.push({
          designId: raw?.designId ? String(raw.designId) : null,
          designNumber: raw?.designNumber ? String(raw.designNumber) : null,
          rollLength: len,
          rolls,
          fabricType: raw?.fabricType ? String(raw.fabricType) : null,
          notes: raw?.notes ? String(raw.notes) : null,
        });
      }
    }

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

      const out = [];
      for (const [i, l] of parsed.entries()) {
        const { rows: lr } = await client.query(
          `INSERT INTO qr_order_lines
             (order_id, line_index, design_id, design_number, roll_length, rolls, fabric_type, notes)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
          [order.id, i + 1, l.designId, l.designNumber, l.rollLength, l.rolls, l.fabricType, l.notes],
        );
        out.push(lr[0]);
      }
      return { ...order, planned_rolls: total, lines: out };
    });

    res.status(201).json(created);
  } catch (err) {
    if (err.code === '23505') {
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
                l.design_number, l.roll_length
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
//  POST /api/qr/orders/:id/codes — mint the code set.
//
//  Idempotent: calling it again returns the existing set instead of minting a
//  second batch, so the label sheet can be reprinted freely.
// ---------------------------------------------------------------------------
router.post('/orders/:id/codes', async (req, res) => {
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
              l.design_number, l.roll_length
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
