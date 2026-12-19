// ============================================================================
//  routes/sql/records.js — the production records endpoint on PostgreSQL.
//
//  The one table that carries 14 different station shapes. Its payload stays
//  in a JSONB column for the reasons set out in 002_migrate_from_mongo.sql, so
//  the filters below reach into JSON rather than into columns.
//
//  THREE PLACES WHERE THE OBVIOUS SQL IS THE WRONG SQL
//  ───────────────────────────────────────────────────
//  1. ORDER BY ... DESC NULLS LAST. Mongo sorts a missing field as null and
//     null sorts lowest, so a descending sort puts undated records at the END.
//     Postgres puts NULLs FIRST in a DESC sort. Without NULLS LAST every
//     undated record would jump to the top of every station list.
//
//  2. Projection is applied to the JSON object, not the SELECT list, and it
//     must keep only keys that actually exist. jsonb_build_object would
//     manufacture nulls for absent keys; Mongo's .select() simply omits them.
//
//  3. The free-text filter is ILIKE, not a regex. Mongo escaped the input as a
//     regex and matched unanchored, i.e. "contains, case-insensitive". The
//     equivalent needs LIKE-escaping (% _ \), which is a different set of
//     characters from regex-escaping.
// ============================================================================

import express from 'express';

import { authenticate } from '../../middleware/auth.js';
import { parseListQuery, respondList } from '../../middleware/pagination.js';
import { parseBulk } from '../../middleware/recordsBulk.js';
import { query } from '../../db/pool.js';
import { escapeLike } from '../../db/repo.js';
import {
  VALID_STATION_KEYS, SEARCHABLE_FIELDS, RECORD_DIRECT_FIELDS,
} from '../../db/schemaMap.js';

const router = express.Router();
router.use(authenticate);

function assertValidKey(key, res) {
  if (!VALID_STATION_KEYS.has(key)) {
    res.status(400).json({ error: `Unknown stationKey: ${key}` });
    return false;
  }
  return true;
}

// Build the WHERE clause and its bound parameters from the query string.
// Mirrors buildRecordFilter() in the Mongo route, filter for filter.
function buildWhere(stationKey, q) {
  const clauses = ['station_key = $1'];
  const params = [stationKey];
  const add = (sql, value) => {
    params.push(value);
    clauses.push(sql.replace('$?', `$${params.length}`));
  };

  // Dates are 'YYYY-MM-DD' strings and compare correctly as text.
  if (q.dateFrom) add(`data->>'date' >= $?`, String(q.dateFrom));
  if (q.dateTo) add(`data->>'date' <= $?`, String(q.dateTo));

  for (const f of RECORD_DIRECT_FIELDS) {
    if (q[f] !== undefined && q[f] !== '') add(`data->>'${f}' = $?`, String(q[f]));
  }

  if (q.search && String(q.search).trim()) {
    const fields = SEARCHABLE_FIELDS[stationKey] || [];
    if (fields.length) {
      params.push(`%${escapeLike(String(q.search).trim())}%`);
      const i = params.length;
      clauses.push(
        '(' + fields.map((f) => `data->>'${f}' ILIKE $${i}`).join(' OR ') + ')',
      );
    }
  }

  return { where: clauses.join(' AND '), params };
}

// SELECT expression for the payload, honouring ?fields=.
// See note 2 at the top for why this is not jsonb_build_object.
//
// Returns the expression plus the FULL parameter list for the SELECT. The
// caller keeps the shorter WHERE-only list for the COUNT query, because the
// count has no projection parameter to bind and passing an extra one is an
// error in Postgres, not something it ignores.
function payloadExpr(fields, whereParams) {
  if (!fields || !fields.length) return { expr: 'data', params: whereParams };
  const keep = [...new Set(['id', ...fields])];
  const params = [...whereParams, keep];
  return {
    expr:
      `COALESCE((SELECT jsonb_object_agg(k, v) FROM jsonb_each(data) AS e(k, v) ` +
      `WHERE k = ANY($${params.length})), '{}'::jsonb)`,
    params,
  };
}

// GET /api/records/:stationKey
router.get('/:stationKey', async (req, res) => {
  try {
    const stationKey = req.params.stationKey;
    if (!assertValidKey(stationKey, res)) return;

    const q = parseListQuery(req);
    const { where, params: whereParams } = buildWhere(stationKey, req.query);
    const { expr, params } = payloadExpr(q.fields, whereParams);

    // See note 1: NULLS LAST is what matches Mongo's ordering.
    const order = `ORDER BY data->>'date' DESC NULLS LAST, created_at DESC`;

    if (q.paginated) {
      const [page, count] = await Promise.all([
        query(
          `SELECT ${expr} AS payload FROM records WHERE ${where} ${order} ` +
          `LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
          [...params, q.limit, q.offset],
        ),
        query(`SELECT count(*)::int AS n FROM records WHERE ${where}`, whereParams),
      ]);
      return respondList(res, page.rows.map((r) => r.payload || {}), count.rows[0].n, q);
    }

    const { rows } = await query(
      `SELECT ${expr} AS payload FROM records WHERE ${where} ${order}`, params);
    const items = rows.map((r) => r.payload || {});
    return respondList(res, items, items.length, q);
  } catch (err) {
    console.error('Get records error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// POST /api/records/:stationKey — upsert, echoing the payload back.
router.post('/:stationKey', async (req, res) => {
  try {
    const stationKey = req.params.stationKey;
    if (!assertValidKey(stationKey, res)) return;

    const recordData = req.body || {};
    if (!recordData.id) return res.status(400).json({ error: 'record.id is required' });

    const { rows } = await query(
      `INSERT INTO records (id, station_key, data) VALUES ($1, $2, $3)
       ON CONFLICT (station_key, id) DO UPDATE SET data = EXCLUDED.data
       RETURNING data`,
      [String(recordData.id), stationKey, JSON.stringify(recordData)],
    );
    res.json(rows[0].data);
  } catch (err) {
    console.error('Save record error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// Bulk save — see the Mongo route for what it is for. One INSERT for all the
// rows, so a chunk lands whole or not at all.
router.post('/:stationKey/bulk', async (req, res) => {
  try {
    const stationKey = req.params.stationKey;
    if (!assertValidKey(stationKey, res)) return;
    const body = parseBulk(stationKey, req, res);
    if (!body) return;

    if (body.rows.length) {
      await query(
        `INSERT INTO records (id, station_key, data)
         SELECT e->>'id', $1, e FROM jsonb_array_elements($2::jsonb) AS e
         ON CONFLICT (station_key, id) DO UPDATE SET data = EXCLUDED.data`,
        [stationKey, JSON.stringify(body.rows)],
      );
    }
    let removed = 0;
    if (body.remove.length) {
      const r = await query(
        'DELETE FROM records WHERE station_key = $1 AND id = ANY($2)',
        [stationKey, body.remove],
      );
      removed = r.rowCount || 0;
    }
    res.json({ saved: body.rows.length, removed });
  } catch (err) {
    console.error('Bulk save error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

router.delete('/:stationKey/:id', async (req, res) => {
  try {
    if (!assertValidKey(req.params.stationKey, res)) return;
    await query('DELETE FROM records WHERE station_key = $1 AND id = $2',
      [req.params.stationKey, req.params.id]);
    res.json({ success: true });
  } catch (err) {
    console.error('Delete record error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

// ============================================================================
//  Batch archive. Flips data.archived on many rows at once.
//
//  Returns { modified, matched }. Postgres reports one number for an UPDATE,
//  and the Mongo route's own `modified` came from modifiedCount — which also
//  counts only rows whose value actually changed. To match, the UPDATE skips
//  rows that already hold the target value, and `matched` is counted
//  separately.
// ============================================================================
router.post('/:stationKey/archive-batch', async (req, res) => {
  try {
    const stationKey = req.params.stationKey;
    if (!assertValidKey(stationKey, res)) return;

    const { before, ids, archived } = req.body || {};
    const setArchived = archived === false ? false : true;

    let where;
    let params;
    if (before) {
      where = `station_key = $1 AND data->>'date' <= $2`;
      params = [stationKey, String(before)];
    } else if (Array.isArray(ids) && ids.length) {
      where = 'station_key = $1 AND id = ANY($2)';
      params = [stationKey, ids.map(String)];
    } else {
      return res.status(400).json({
        error: "Either 'before' (YYYY-MM-DD) or 'ids' (string[]) is required",
      });
    }

    const matched = await query(`SELECT count(*)::int AS n FROM records WHERE ${where}`, params);
    const updated = await query(
      `UPDATE records SET data = jsonb_set(data, '{archived}', $${params.length + 1}::jsonb)
        WHERE ${where} AND COALESCE(data->>'archived', '') IS DISTINCT FROM $${params.length + 2}`,
      [...params, JSON.stringify(setArchived), String(setArchived)],
    );

    res.json({ modified: updated.rowCount, matched: matched.rows[0].n });
  } catch (err) {
    console.error('Archive batch error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

export default router;
