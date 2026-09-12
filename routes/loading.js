// ============================================================================
//  routes/loading.js — the loading bay. Mounted at /api/qr/loading.
//
//  This is where the $10,000 actually gets saved. Everything else in the
//  feature exists so that this endpoint can answer one question per roll:
//  does this roll go on this truck, yes or no.
//
//  HTTP STATUS CONVENTION — read before changing
//  ─────────────────────────────────────────────
//  POST /scan returns 200 for every scan it successfully evaluated, including
//  rejections, with the verdict in `result`. A rejected scan is a BUSINESS
//  outcome, not a transport failure: the scanner UI must render "wrong order,
//  do not load" as a normal screen. Non-2xx is reserved for cases where the
//  request itself was wrong (bad session id, unparseable body) — the frontend
//  treats those as errors and, for 401, drops the user to the login screen.
//
//  CONCURRENCY
//  ───────────
//  Each scan takes `SELECT ... FOR UPDATE` on the session row first. Two
//  phones scanning the same order therefore queue behind one another instead
//  of both reading "49 of 50" and both inserting. Combined with the unique
//  index on (session_id, roll_code_id), the counter cannot overshoot.
// ============================================================================

import express from 'express';

import { authenticate } from '../middleware/auth.js';
import { isConfigured, query, withTransaction } from '../db/pool.js';
import { normalizeCode } from '../services/rollCodes.js';

const router = express.Router();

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

async function progressFor(client, sessionId, plannedRolls) {
  const { rows } = await client.query(
    'SELECT count(*)::int AS scanned FROM loading_scans WHERE session_id = $1',
    [sessionId],
  );
  const scanned = rows[0].scanned;
  return { scanned, total: plannedRolls, remaining: Math.max(0, plannedRolls - scanned) };
}

// ---------------------------------------------------------------------------
//  Put the order's status back in sync with the facts.
//
//  `status` on qr_orders is a cache of things the other tables already know, so
//  it must be RECOMPUTED whenever a session ends rather than nudged from
//  wherever it happens to be. Two bugs came from nudging it:
//
//    * aborting a session left the order stuck on 'loading' forever, so it
//      showed "Loading" on the orders screen with no session behind it;
//    * closing short did the same, because only a complete load set 'shipped'.
//
//  Resting states:
//    every roll loaded          -> 'shipped'
//    codes exist, some or none  -> 'codes_issued'  (still loadable; the
//                                  remaining rolls keep their valid labels)
//    no codes yet               -> 'draft'
//
//  'cancelled' is a human decision and is never overwritten here.
// ---------------------------------------------------------------------------
async function recomputeOrderStatus(client, orderId) {
  await client.query(
    `UPDATE qr_orders o
        SET status = CASE
              WHEN c.issued = 0                        THEN 'draft'
              WHEN c.loaded >= o.planned_rolls         THEN 'shipped'
              ELSE 'codes_issued'
            END
       FROM (
         SELECT count(*)                                      AS issued,
                count(*) FILTER (WHERE status = 'loaded')     AS loaded
           FROM roll_codes WHERE order_id = $1
       ) c
      WHERE o.id = $1 AND o.status <> 'cancelled'`,
    [orderId],
  );
}

async function logRejection(client, sessionId, rawCode, reason, detail, user) {
  await client.query(
    `INSERT INTO scan_rejections (session_id, raw_code, reason, detail, rejected_by)
     VALUES ($1, $2, $3, $4, $5)`,
    [sessionId, String(rawCode).slice(0, 200), reason, detail || null, user || null],
  );
}

// ---------------------------------------------------------------------------
//  POST /api/qr/loading/sessions — open a session for an order.
//
//  One truck = one order. A partial unique index allows only one OPEN session
//  per order, so a second phone joins the existing session rather than
//  starting a parallel count.
// ---------------------------------------------------------------------------
router.post('/sessions', async (req, res) => {
  try {
    const orderId = asInt(req.body?.order_id);
    if (orderId === null) return res.status(400).json({ error: 'order_id is required' });

    const { vehicle, driver } = req.body || {};

    const result = await withTransaction(async (client) => {
      const { rows: orderRows } = await client.query(
        'SELECT * FROM qr_orders WHERE id = $1 FOR UPDATE',
        [orderId],
      );
      const order = orderRows[0];
      if (!order) {
        const e = new Error('Order not found');
        e.status = 404;
        throw e;
      }
      if (order.status === 'cancelled') {
        const e = new Error('Order is cancelled');
        e.status = 409;
        throw e;
      }
      if (order.status === 'shipped') {
        const e = new Error('Order has already been shipped');
        e.status = 409;
        throw e;
      }

      const { rows: codeRows } = await client.query(
        'SELECT count(*)::int AS n FROM roll_codes WHERE order_id = $1',
        [orderId],
      );
      if (codeRows[0].n !== order.planned_rolls) {
        const e = new Error(
          `Codes are not ready: ${codeRows[0].n} issued of ${order.planned_rolls} planned. ` +
          'Issue the labels before loading.',
        );
        e.status = 409;
        throw e;
      }

      // Reuse an already-open session instead of failing — the second loader
      // joining mid-load is the normal case, not an error.
      const { rows: open } = await client.query(
        `SELECT * FROM loading_sessions WHERE order_id = $1 AND status = 'open'`,
        [orderId],
      );
      if (open[0]) {
        return { session: open[0], order, joined: true };
      }

      const { rows: created } = await client.query(
        `INSERT INTO loading_sessions (order_id, vehicle, driver, opened_by)
         VALUES ($1, $2, $3, $4) RETURNING *`,
        [orderId, vehicle || null, driver || null, req.user?.login || null],
      );
      await client.query(
        `UPDATE qr_orders SET status = 'loading' WHERE id = $1 AND status <> 'loading'`,
        [orderId],
      );
      return { session: created[0], order, joined: false };
    });

    res.status(result.joined ? 200 : 201).json({
      session: result.session,
      order: result.order,
      joined: result.joined,
      progress: { scanned: 0, total: result.order.planned_rolls, remaining: result.order.planned_rolls },
    });
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error('Open loading session error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// ---------------------------------------------------------------------------
//  GET /api/qr/loading/sessions/:id — live state for the scanner screen.
// ---------------------------------------------------------------------------
router.get('/sessions/:id', async (req, res) => {
  try {
    const id = asInt(req.params.id);
    if (id === null) return res.status(400).json({ error: 'Bad session id' });

    const { rows } = await query(
      `SELECT s.*, o.order_no, o.planned_rolls, o.customer_name, o.design_number, o.fabric_type
         FROM loading_sessions s JOIN qr_orders o ON o.id = s.order_id
        WHERE s.id = $1`,
      [id],
    );
    const session = rows[0];
    if (!session) return res.status(404).json({ error: 'Session not found' });

    const { rows: scans } = await query(
      `SELECT ls.roll_code_id, ls.scanned_at, ls.scanned_by,
              rc.serial, rc.code, rc.roll_index
         FROM loading_scans ls JOIN roll_codes rc ON rc.id = ls.roll_code_id
        WHERE ls.session_id = $1
        ORDER BY ls.scanned_at`,
      [id],
    );
    const { rows: missing } = await query(
      `SELECT rc.id, rc.serial, rc.code, rc.roll_index
         FROM roll_codes rc
        WHERE rc.order_id = $1
          AND rc.id NOT IN (SELECT roll_code_id FROM loading_scans WHERE session_id = $2)
        ORDER BY rc.roll_index`,
      [session.order_id, id],
    );
    const { rows: rejections } = await query(
      `SELECT raw_code, reason, detail, rejected_at, rejected_by
         FROM scan_rejections WHERE session_id = $1 ORDER BY rejected_at DESC LIMIT 50`,
      [id],
    );

    res.json({
      session,
      progress: {
        scanned: scans.length,
        total: session.planned_rolls,
        remaining: Math.max(0, session.planned_rolls - scans.length),
      },
      scans,
      missing,
      rejections,
    });
  } catch (err) {
    console.error('Get loading session error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// ---------------------------------------------------------------------------
//  POST /api/qr/loading/sessions/:id/scan — the one that matters.
//  Body: { code }
// ---------------------------------------------------------------------------
router.post('/sessions/:id/scan', async (req, res) => {
  const sessionId = asInt(req.params.id);
  if (sessionId === null) return res.status(400).json({ error: 'Bad session id' });

  const raw = req.body?.code;
  if (typeof raw !== 'string' || !raw.trim()) {
    return res.status(400).json({ error: 'code is required' });
  }
  const user = req.user?.login || null;

  try {
    const outcome = await withTransaction(async (client) => {
      // Serialises concurrent scans on this session — see the header comment.
      const { rows: sessionRows } = await client.query(
        `SELECT s.*, o.planned_rolls, o.order_no
           FROM loading_sessions s JOIN qr_orders o ON o.id = s.order_id
          WHERE s.id = $1
          FOR UPDATE OF s`,
        [sessionId],
      );
      const session = sessionRows[0];
      if (!session) {
        const e = new Error('Session not found');
        e.status = 404;
        throw e;
      }

      const progress = () => progressFor(client, sessionId, session.planned_rolls);

      if (session.status !== 'open') {
        return {
          ok: false,
          result: 'session_closed',
          message: `This loading session is ${session.status}.`,
          progress: await progress(),
        };
      }

      const code = normalizeCode(raw);
      if (!code) {
        await logRejection(client, sessionId, raw, 'unreadable', 'Not a roll code format', user);
        return {
          ok: false,
          result: 'unreadable',
          message: 'That is not a roll label.',
          progress: await progress(),
        };
      }

      const { rows: rollRows } = await client.query(
        `SELECT rc.*, o.order_no AS owner_order_no
           FROM roll_codes rc JOIN qr_orders o ON o.id = rc.order_id
          WHERE rc.code = $1`,
        [code],
      );
      const roll = rollRows[0];

      if (!roll) {
        await logRejection(client, sessionId, code, 'unknown_code', null, user);
        return {
          ok: false,
          result: 'unknown_code',
          message: 'Unknown label — this roll is not in the system. Do not load.',
          progress: await progress(),
        };
      }

      if (roll.status === 'void') {
        await logRejection(client, sessionId, code, 'void', `serial ${roll.serial}`, user);
        return {
          ok: false,
          result: 'void',
          message: 'This label has been voided. Do not load.',
          roll: { serial: roll.serial, code: roll.code, roll_index: roll.roll_index },
          progress: await progress(),
        };
      }

      if (roll.order_id !== session.order_id) {
        await logRejection(
          client, sessionId, code, 'wrong_order',
          `belongs to order ${roll.owner_order_no}`, user,
        );
        return {
          ok: false,
          result: 'wrong_order',
          message: `This roll belongs to order ${roll.owner_order_no}, not ${session.order_no}. Do not load.`,
          roll: { serial: roll.serial, code: roll.code, roll_index: roll.roll_index },
          belongsToOrderNo: roll.owner_order_no,
          progress: await progress(),
        };
      }

      if (roll.status === 'loaded') {
        await logRejection(client, sessionId, code, 'already_shipped', `serial ${roll.serial}`, user);
        return {
          ok: false,
          result: 'already_shipped',
          message: 'This roll was already shipped on an earlier load. Do not load.',
          roll: { serial: roll.serial, code: roll.code, roll_index: roll.roll_index },
          progress: await progress(),
        };
      }

      // ON CONFLICT DO NOTHING turns a double-scan into a no-op. The absence of
      // a returned row is how we detect it — the counter never moves twice for
      // the same physical roll.
      const { rows: inserted } = await client.query(
        `INSERT INTO loading_scans (session_id, roll_code_id, scanned_by)
         VALUES ($1, $2, $3)
         ON CONFLICT (session_id, roll_code_id) DO NOTHING
         RETURNING id`,
        [sessionId, roll.id, user],
      );

      if (!inserted.length) {
        return {
          ok: false,
          result: 'duplicate',
          message: `Roll ${roll.roll_index} is already on the truck — scanned twice.`,
          roll: { serial: roll.serial, code: roll.code, roll_index: roll.roll_index },
          progress: await progress(),
        };
      }

      return {
        ok: true,
        result: 'accepted',
        message: 'Load it.',
        roll: { serial: roll.serial, code: roll.code, roll_index: roll.roll_index },
        progress: await progress(),
      };
    });

    res.json(outcome);
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error('Scan error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// ---------------------------------------------------------------------------
//  DELETE /api/qr/loading/sessions/:id/scans/:rollCodeId — undo one scan.
//  A roll scanned and then taken back off the truck has to be un-counted, or
//  the session can never legitimately close.
// ---------------------------------------------------------------------------
router.delete('/sessions/:id/scans/:rollCodeId', async (req, res) => {
  try {
    const sessionId = asInt(req.params.id);
    const rollCodeId = asInt(req.params.rollCodeId);
    if (sessionId === null || rollCodeId === null) {
      return res.status(400).json({ error: 'Bad id' });
    }

    const outcome = await withTransaction(async (client) => {
      const { rows: sessionRows } = await client.query(
        `SELECT s.*, o.planned_rolls FROM loading_sessions s
           JOIN qr_orders o ON o.id = s.order_id
          WHERE s.id = $1 FOR UPDATE OF s`,
        [sessionId],
      );
      const session = sessionRows[0];
      if (!session) {
        const e = new Error('Session not found');
        e.status = 404;
        throw e;
      }
      if (session.status !== 'open') {
        const e = new Error(`Session is ${session.status} — cannot change scans`);
        e.status = 409;
        throw e;
      }

      const { rowCount } = await client.query(
        'DELETE FROM loading_scans WHERE session_id = $1 AND roll_code_id = $2',
        [sessionId, rollCodeId],
      );
      return {
        removed: rowCount > 0,
        progress: await progressFor(client, sessionId, session.planned_rolls),
      };
    });

    res.json(outcome);
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error('Undo scan error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// ---------------------------------------------------------------------------
//  POST /api/qr/loading/sessions/:id/close
//
//  Closing an incomplete load requires { force: true, reason } — an explicit,
//  attributed decision rather than a quiet default. Closing a COMPLETE load
//  marks every roll 'loaded' and the order 'shipped', which is what makes a
//  second attempt to load the same roll fail later.
// ---------------------------------------------------------------------------
router.post('/sessions/:id/close', async (req, res) => {
  try {
    const sessionId = asInt(req.params.id);
    if (sessionId === null) return res.status(400).json({ error: 'Bad session id' });

    const force = req.body?.force === true;
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';

    const outcome = await withTransaction(async (client) => {
      const { rows: sessionRows } = await client.query(
        `SELECT s.*, o.planned_rolls, o.order_no FROM loading_sessions s
           JOIN qr_orders o ON o.id = s.order_id
          WHERE s.id = $1 FOR UPDATE OF s`,
        [sessionId],
      );
      const session = sessionRows[0];
      if (!session) {
        const e = new Error('Session not found');
        e.status = 404;
        throw e;
      }
      if (session.status !== 'open') {
        const e = new Error(`Session is already ${session.status}`);
        e.status = 409;
        throw e;
      }

      const progress = await progressFor(client, sessionId, session.planned_rolls);

      if (progress.remaining > 0 && !force) {
        const e = new Error(
          `${progress.scanned} of ${progress.total} rolls scanned — ${progress.remaining} missing. ` +
          'Send { force: true, reason } to close an incomplete load.',
        );
        e.status = 409;
        throw e;
      }
      if (progress.remaining > 0 && !reason) {
        const e = new Error('reason is required when force-closing an incomplete load');
        e.status = 400;
        throw e;
      }

      await client.query(
        `UPDATE loading_sessions
            SET status = 'closed', closed_at = now(), closed_by = $2
          WHERE id = $1`,
        [sessionId, req.user?.login || null],
      );

      // Only the rolls actually scanned become 'loaded'. Anything not scanned
      // stays 'issued' and is still valid for a later shipment.
      await client.query(
        `UPDATE roll_codes SET status = 'loaded'
          WHERE id IN (SELECT roll_code_id FROM loading_scans WHERE session_id = $1)`,
        [sessionId],
      );

      // Recompute rather than only handling the complete case — a short close
      // must drop the order out of 'loading' too.
      await recomputeOrderStatus(client, session.order_id);

      if (reason) {
        await logRejection(
          client, sessionId, '-', 'force_closed',
          `${progress.scanned}/${progress.total}: ${reason}`, req.user?.login || null,
        );
      }

      return { closed: true, complete: progress.remaining === 0, progress };
    });

    res.json(outcome);
  } catch (err) {
    if (err.status) return res.status(err.status).json({ error: err.message });
    console.error('Close loading session error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// ---------------------------------------------------------------------------
//  POST /api/qr/loading/sessions/:id/abort — throw the session away.
//  Scans are discarded; no roll is marked loaded. For "wrong truck, start over".
// ---------------------------------------------------------------------------
router.post('/sessions/:id/abort', async (req, res) => {
  try {
    const sessionId = asInt(req.params.id);
    if (sessionId === null) return res.status(400).json({ error: 'Bad session id' });

    // One transaction: marking the session aborted and putting the order's
    // status back must not be separable, or a crash between them leaves the
    // order showing "Loading" with no session behind it.
    const aborted = await withTransaction(async (client) => {
      const { rows } = await client.query(
        `UPDATE loading_sessions
            SET status = 'aborted', closed_at = now(), closed_by = $2
          WHERE id = $1 AND status = 'open'
        RETURNING order_id`,
        [sessionId, req.user?.login || null],
      );
      if (!rows.length) return null;
      await recomputeOrderStatus(client, rows[0].order_id);
      return true;
    });
    if (!aborted) return res.status(409).json({ error: 'No open session with that id' });

    res.json({ aborted: true });
  } catch (err) {
    console.error('Abort loading session error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

export default router;
