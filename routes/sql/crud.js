// ============================================================================
//  routes/sql/crud.js — the CRUD shape shared by most collections.
//
//  Nine of the Mongo route files were the same three handlers over a different
//  model: list with pagination+projection, upsert on the client-supplied `id`,
//  delete by `id`. This is that shape once, driven by db/schemaMap.js.
//
//  It reproduces the old responses exactly, including the two compatibility
//  quirks in middleware/pagination.js:
//    * no `?limit=` → a bare JSON array (legacy shape)
//    * `?limit=`    → { items, total, limit, offset }
// ============================================================================

import express from 'express';

import { authenticate } from '../../middleware/auth.js';
import { parseListQuery, respondList } from '../../middleware/pagination.js';
import { listDocs, upsertDoc, deleteDoc, rowToDoc, projectDoc } from '../../db/repo.js';

export function sqlCrudRouter(def, name, opts = {}) {
  const r = express.Router();
  r.use(authenticate);

  // Rows can be scoped to the caller (the cash book is private per user).
  const scope = (req) =>
    def.ownerScoped
      ? { where: 'owner_id = $1', params: [req.user.sub] }
      : { where: '', params: [] };

  r.get('/', async (req, res) => {
    try {
      const q = parseListQuery(req);
      const { where, params } = scope(req);
      const { rows, total } = await listDocs(def, { where, params, ...q });
      const items = rows.map((row) => projectDoc(rowToDoc(row, def), q.fields));
      return respondList(res, items, q.paginated ? total : items.length, q);
    } catch (err) {
      console.error(`Get ${name} error:`, err);
      res.status(500).json({ error: 'Server error' });
    }
  });

  r.post('/', async (req, res) => {
    try {
      const body = req.body || {};
      if (!body.id) return res.status(400).json({ error: 'id is required' });

      // Owner-scoped collections force the caller's id onto the row, so a
      // client cannot hijack someone else's entry by guessing its id — the
      // same rule routes/cash.js enforced with a {id, ownerId} match.
      const doc = def.ownerScoped ? { ...body, ownerId: req.user.sub } : body;

      // The guard compares the EXISTING row's owner against the incoming one,
      // which we just forced to the caller. Expressing it with EXCLUDED keeps
      // the user id out of the SQL string entirely — it travels as a bound
      // parameter like every other column value.
      const row = await upsertDoc(def, doc, {
        conflict: opts.conflict || 'id',
        extraWhere: def.ownerScoped ? `${def.table}.owner_id = EXCLUDED.owner_id` : '',
      });
      if (!row) {
        // The conflict target matched a row the WHERE clause then rejected —
        // i.e. someone else's row with this id.
        return res.status(409).json({ error: 'id belongs to another user' });
      }
      res.json(rowToDoc(row, def));
    } catch (err) {
      if (err.code === '23505') {
        return res.status(409).json({ error: 'Duplicate key' });
      }
      console.error(`Save ${name} error:`, err);
      res.status(500).json({ error: 'Server error' });
    }
  });

  r.delete('/:id', async (req, res) => {
    try {
      if (def.ownerScoped) {
        await deleteDoc(def, 'id = $1 AND owner_id = $2', [req.params.id, req.user.sub]);
      } else {
        await deleteDoc(def, 'id = $1', [req.params.id]);
      }
      res.json({ success: true });
    } catch (err) {
      console.error(`Delete ${name} error:`, err);
      res.status(500).json({ error: 'Server error' });
    }
  });

  return r;
}

export default sqlCrudRouter;
