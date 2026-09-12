// ============================================================================
//  routes/sql/index.js — the PostgreSQL implementations of the app's API.
//
//  Every router here answers on the same path, with the same request handling
//  and the same response shape, as its counterpart in routes/. server.js
//  mounts one set or the other according to DATA_BACKEND, so switching
//  datastores is a config change and rolling back is the same change again.
// ============================================================================

import express from 'express';
import bcrypt from 'bcryptjs';

import { authenticate, requireAdmin } from '../../middleware/auth.js';
import { parseListQuery, respondList } from '../../middleware/pagination.js';
import { query } from '../../db/pool.js';
import { listDocs, rowToDoc, projectDoc } from '../../db/repo.js';
import { COLLECTIONS, QC_KINDS } from '../../db/schemaMap.js';
import { sqlCrudRouter } from './crud.js';
import { computeOnHand, publicKeyOk } from '../../services/storeFeed.js';

// ---------------------------------------------------------------------------
//  Plain CRUD collections.
// ---------------------------------------------------------------------------
export const machinesRouter = sqlCrudRouter(COLLECTIONS.machines, 'machines');
export const programsRouter = sqlCrudRouter(COLLECTIONS.programs, 'programs');
export const customersRouter = sqlCrudRouter(COLLECTIONS.customers, 'customers');
export const trashRouter = sqlCrudRouter(COLLECTIONS.trash, 'trash');

// Cash book — owner-scoped, mounted at /api/cash/tx like the Mongo version.
export const cashRouter = express.Router();
cashRouter.use('/tx', sqlCrudRouter(COLLECTIONS.cash_tx, 'cash-tx'));

// Local market store.
//
// Three CRUD collections PLUS two public feeds that the customer website
// reads. Those two are NOT authenticated (only an optional
// STORE_STOCK_API_KEY gates them) and they nearly did not get ported — see
// services/storeFeed.js. They are declared before the CRUD sub-routers so
// /stock is not shadowed by /stockin's prefix matching.
export const storeRouter = express.Router();

storeRouter.get('/stock', async (req, res) => {
  try {
    if (!publicKeyOk(req, res)) return;
    const [ins, sales, designs] = await Promise.all([
      listDocs(COLLECTIONS.store_stockins, { paginated: false }),
      listDocs(COLLECTIONS.store_sales, { paginated: false }),
      listDocs(COLLECTIONS.designs, { paginated: false }),
    ]);
    const items = computeOnHand({
      stockIns: ins.rows.map((r) => rowToDoc(r, COLLECTIONS.store_stockins)),
      sales: sales.rows.map((r) => rowToDoc(r, COLLECTIONS.store_sales)),
      designs: designs.rows.map((r) => rowToDoc(r, COLLECTIONS.designs)),
    });
    res.set('Cache-Control', 'public, max-age=60');
    res.json({ updatedAt: new Date().toISOString(), count: items.length, items });
  } catch (err) {
    console.error('Public store stock error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

storeRouter.get('/fabric-types', async (req, res) => {
  try {
    if (!publicKeyOk(req, res)) return;
    const { rows } = await query('SELECT data FROM config_lists WHERE id = 1');
    const raw = rows[0]?.data?.stockFabricType || [];
    // v4 entries are { name, cost }; legacy ones are bare strings.
    const items = (Array.isArray(raw) ? raw : []).map((x) =>
      typeof x === 'string'
        ? { name: x, cost: null }
        : { name: x?.name ?? '', cost: x?.cost ?? null },
    );
    res.set('Cache-Control', 'public, max-age=60');
    res.json({ updatedAt: new Date().toISOString(), count: items.length, stockFabricType: items });
  } catch (err) {
    console.error('Public fabric-types error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

storeRouter.use('/sales', sqlCrudRouter(COLLECTIONS.store_sales, 'store-sales'));
storeRouter.use('/payments', sqlCrudRouter(COLLECTIONS.store_payments, 'store-payments'));
storeRouter.use('/stockin', sqlCrudRouter(COLLECTIONS.store_stockins, 'store-stockin'));

// ---------------------------------------------------------------------------
//  Designs. CRUD plus the multipart upload, which touches the filesystem
//  rather than the database and is therefore shared with the Mongo route.
// ---------------------------------------------------------------------------
export function designsRouter(uploadHandler) {
  const r = express.Router();
  // Mounted before the CRUD router so POST /upload is not swallowed by POST /.
  if (uploadHandler) r.post('/upload', authenticate, uploadHandler);
  r.use('/', sqlCrudRouter(COLLECTIONS.designs, 'designs'));
  return r;
}

// ---------------------------------------------------------------------------
//  Users. Not generic: writes are admin-only, non-admins see only themselves,
//  and the passcode has to be hashed here because there is no Mongoose
//  pre-save hook to do it.
// ---------------------------------------------------------------------------
export const usersRouter = express.Router();
usersRouter.use(authenticate);

const usersDef = COLLECTIONS.users;

usersRouter.get('/', async (req, res) => {
  try {
    const q = parseListQuery(req);
    const scoped = req.user.role === 'admin'
      ? { where: '', params: [] }
      : { where: 'id = $1', params: [req.user.sub] };

    const { rows, total } = await listDocs(usersDef, { ...scoped, ...q });
    // rowToDoc never maps `passcode` — it is not in the column map — so the
    // hash cannot leak through a `?fields=passcode` request either.
    const items = rows.map((row) => projectDoc(rowToDoc(row, usersDef), q.fields));
    return respondList(res, items, q.paginated ? total : items.length, q);
  } catch (err) {
    console.error('Get users error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

usersRouter.post('/', requireAdmin, async (req, res) => {
  try {
    const {
      id, name, login, passcode, role,
      departmentId, stationId, allowedDepartments, allowedPages, active,
    } = req.body || {};

    if (!id || !name || !login || !role) {
      return res.status(400).json({ error: 'id, name, login, and role are required' });
    }

    const { rows: existing } = await query('SELECT passcode FROM users WHERE id = $1', [id]);
    if (!existing.length && !passcode) {
      return res.status(400).json({ error: 'passcode is required for new users' });
    }

    // Hash only when a new passcode was supplied; otherwise keep the stored
    // hash. Re-hashing an existing hash would lock the account out.
    let hash = existing[0]?.passcode;
    if (passcode && String(passcode).trim()) {
      hash = /^\$2[aby]\$/.test(String(passcode))
        ? String(passcode)
        : await bcrypt.hash(String(passcode), 10);
    }

    const { rows } = await query(
      `INSERT INTO users
         (id, name, login, passcode, role, department_id, station_id,
          allowed_departments, allowed_pages, active)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       ON CONFLICT (id) DO UPDATE SET
         name = EXCLUDED.name, login = EXCLUDED.login, passcode = EXCLUDED.passcode,
         role = EXCLUDED.role, department_id = EXCLUDED.department_id,
         station_id = EXCLUDED.station_id,
         allowed_departments = EXCLUDED.allowed_departments,
         allowed_pages = EXCLUDED.allowed_pages, active = EXCLUDED.active
       RETURNING *`,
      [
        id, name, login, hash, role,
        departmentId ?? null, stationId ?? null,
        Array.isArray(allowedDepartments) ? allowedDepartments : [],
        Array.isArray(allowedPages) ? allowedPages : [],
        active !== false,
      ],
    );
    res.json(rowToDoc(rows[0], usersDef));
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'login already taken' });
    console.error('Save user error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

usersRouter.delete('/:id', requireAdmin, async (req, res) => {
  try {
    await query('DELETE FROM users WHERE id = $1', [req.params.id]);
    res.json({ success: true });
  } catch (err) {
    console.error('Delete user error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// ---------------------------------------------------------------------------
//  Dropdown lists — a singleton document.
// ---------------------------------------------------------------------------
export const listsRouter = express.Router();
listsRouter.use(authenticate);

listsRouter.get('/', async (req, res) => {
  try {
    const { rows } = await query('SELECT data FROM config_lists WHERE id = 1');
    res.json(rows[0]?.data || {});
  } catch (err) {
    console.error('Get lists error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

listsRouter.post('/', async (req, res) => {
  try {
    const { rows } = await query(
      `INSERT INTO config_lists (id, data) VALUES (1, $1)
       ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data RETURNING data`,
      [JSON.stringify(req.body || {})],
    );
    res.json(rows[0].data);
  } catch (err) {
    console.error('Save lists error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// ---------------------------------------------------------------------------
//  Key/value app config (numbering presets and friends).
// ---------------------------------------------------------------------------
export const configRouter = express.Router();
configRouter.use(authenticate);

configRouter.get('/:key', async (req, res) => {
  try {
    const { rows } = await query('SELECT data FROM app_config WHERE key = $1', [req.params.key]);
    // The Mongo route answered null (not 404) for an unknown key, and the
    // frontend's storage layer relies on that to mean "not configured yet".
    res.json(rows[0]?.data ?? null);
  } catch (err) {
    console.error('Get config error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

configRouter.post('/:key', async (req, res) => {
  try {
    const { rows } = await query(
      `INSERT INTO app_config (key, data) VALUES ($1, $2)
       ON CONFLICT (key) DO UPDATE SET data = EXCLUDED.data RETURNING data`,
      [req.params.key, JSON.stringify(req.body || {})],
    );
    res.json(rows[0].data);
  } catch (err) {
    console.error('Save config error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// ---------------------------------------------------------------------------
//  Quality & R&D — six schemaless collections in one table.
// ---------------------------------------------------------------------------
export const qcRouter = express.Router();
qcRouter.use(authenticate);

for (const kind of Object.keys(QC_KINDS)) {
  const sub = express.Router();

  sub.get('/', async (req, res) => {
    try {
      const q = parseListQuery(req);
      const order = 'ORDER BY created_at DESC';
      if (q.paginated) {
        const [page, count] = await Promise.all([
          query(`SELECT id, data, created_at, updated_at FROM qc_docs WHERE kind = $1 ${order} LIMIT $2 OFFSET $3`,
            [kind, q.limit, q.offset]),
          query('SELECT count(*)::int AS n FROM qc_docs WHERE kind = $1', [kind]),
        ]);
        return respondList(res, page.rows.map((r) => qcDoc(r, q.fields)), count.rows[0].n, q);
      }
      const { rows } = await query(
        `SELECT id, data, created_at, updated_at FROM qc_docs WHERE kind = $1 ${order}`, [kind]);
      const items = rows.map((r) => qcDoc(r, q.fields));
      return respondList(res, items, items.length, q);
    } catch (err) {
      console.error(`Get qc/${kind} error:`, err);
      res.status(500).json({ error: 'Server error' });
    }
  });

  sub.post('/', async (req, res) => {
    try {
      const body = req.body || {};
      if (!body.id) return res.status(400).json({ error: 'id is required' });
      const { id, _id, __v, createdAt, updatedAt, ...rest } = body;
      const { rows } = await query(
        `INSERT INTO qc_docs (id, kind, data) VALUES ($1, $2, $3)
         ON CONFLICT (kind, id) DO UPDATE SET data = EXCLUDED.data
         RETURNING id, data, created_at, updated_at`,
        [String(id), kind, JSON.stringify({ id, ...rest })],
      );
      res.json(qcDoc(rows[0], null));
    } catch (err) {
      console.error(`Save qc/${kind} error:`, err);
      res.status(500).json({ error: 'Server error' });
    }
  });

  sub.delete('/:id', async (req, res) => {
    try {
      await query('DELETE FROM qc_docs WHERE kind = $1 AND id = $2', [kind, req.params.id]);
      res.json({ success: true });
    } catch (err) {
      console.error(`Delete qc/${kind} error:`, err);
      res.status(500).json({ error: 'Server error' });
    }
  });

  qcRouter.use(`/${kind}`, sub);
}

function qcDoc(row, fields) {
  // `id` lives in its own column; the migration did not duplicate it into the
  // JSON body, so it has to be put back or every QC row loses its key.
  const doc = { id: row.id, ...(row.data || {}) };
  if (row.created_at) doc.createdAt = row.created_at.toISOString();
  if (row.updated_at) doc.updatedAt = row.updated_at.toISOString();
  return projectDoc(doc, fields);
}

export default {
  usersRouter, machinesRouter, programsRouter, customersRouter, trashRouter,
  cashRouter, storeRouter, designsRouter, listsRouter, configRouter, qcRouter,
};
