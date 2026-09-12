// ============================================================================
//  db/repo.js — turning SQL rows into the documents the API already returns,
//  and back again.
//
//  Everything here is driven by db/schemaMap.js. The point is that the port
//  from Mongoose is one generic implementation plus a description, rather than
//  fourteen hand-written route files that can each drift on their own.
// ============================================================================

import { query } from './pool.js';

// ---------------------------------------------------------------------------
//  Row → document
// ---------------------------------------------------------------------------
export function rowToDoc(row, def) {
  if (!row) return null;
  const out = {};
  const always = new Set(def.alwaysEmit || []);

  for (const [col, field] of Object.entries(def.columns)) {
    const v = row[col];
    // Mongo omits fields that were never set. Reproducing that keeps the
    // response shape identical for the (many) call sites that do `x.foo || ''`
    // and would otherwise start seeing an explicit null.
    if ((v === null || v === undefined) && !always.has(field)) continue;
    out[field] = v === undefined ? null : v;
  }

  // Whatever the migration could not place in a typed column.
  if (row.extra && typeof row.extra === 'object') Object.assign(out, row.extra);

  if (def.clientCreatedAt) {
    const v = row[def.clientCreatedAt];
    if (v !== null && v !== undefined) out.createdAt = v;
  } else if (def.timestamps && row.created_at) {
    out.createdAt = row.created_at.toISOString();
  }
  if (def.timestamps && row.updated_at) out.updatedAt = row.updated_at.toISOString();

  return out;
}

// ---------------------------------------------------------------------------
//  Document → row values, for INSERT ... ON CONFLICT DO UPDATE.
//
//  Anything the document carries that has no column becomes `extra`, mirroring
//  what the migration did. That is what keeps a client free to add a field
//  without a schema change, exactly as it was under Mongo.
// ---------------------------------------------------------------------------
// A FIELD THE DOCUMENT DOES NOT HAVE IS OMITTED FROM THE STATEMENT, not bound
// as null. This is the difference between working and not:
//
//   * On INSERT, omitting the column lets Postgres apply its DEFAULT. Binding
//     null instead violates `NOT NULL DEFAULT 0` on unit_price, program_type,
//     deleted_by and a dozen others — every one of those collections returned
//     500 on save until this was fixed. Mongoose applied the schema's defaults
//     on the way in; in SQL the defaults live on the column, and they only
//     fire when the column is left out.
//
//   * On UPDATE, omitting it leaves the stored value alone — which is exactly
//     what Mongoose did, because it wraps a plain update object in `$set` and
//     touches only the keys present.
export function docToRow(doc, def) {
  const values = {};
  const consumed = new Set(['_id', '__v', 'updatedAt']);

  for (const [col, field] of Object.entries(def.columns)) {
    consumed.add(field);
    if (!(field in doc)) continue;
    let v = doc[field];
    if (v === undefined) continue;
    // JSONB columns must be handed to pg as text, or an array value would be
    // sent as a Postgres array literal and rejected by a jsonb column.
    if ((def.jsonColumns || []).includes(col)) v = JSON.stringify(v);
    values[col] = v;
  }

  consumed.add('createdAt');
  if (def.clientCreatedAt && 'createdAt' in doc && doc.createdAt !== undefined) {
    values[def.clientCreatedAt] = doc.createdAt;
  }

  if (!def.noExtra) {
    const extra = {};
    for (const [k, v] of Object.entries(doc)) {
      if (!consumed.has(k)) extra[k] = v;
    }
    values.extra = JSON.stringify(extra);
  }

  return values;
}

// ---------------------------------------------------------------------------
//  Projection.
//
//  Mongo's .select('a b c') returns only those fields (plus _id). We apply the
//  same narrowing AFTER building the document, rather than trying to express
//  it as a SELECT list: the fields a caller names are document fields, which
//  may live in a typed column, in `extra`, or in neither. Filtering the
//  finished object is the only place all three are visible at once.
//
//  `id` is always kept — the pagination helper does the same — so a caller
//  that forgets to ask for it can still key the rows it gets back.
// ---------------------------------------------------------------------------
export function projectDoc(doc, fields) {
  if (!fields || !fields.length) return doc;
  const keep = new Set(['id', ...fields]);
  const out = {};
  for (const k of Object.keys(doc)) if (keep.has(k)) out[k] = doc[k];
  return out;
}

// ---------------------------------------------------------------------------
//  Generic list / upsert / delete
// ---------------------------------------------------------------------------

export async function listDocs(def, { where = '', params = [], sort, limit, offset, paginated }) {
  const table = def.table;
  const whereSql = where ? `WHERE ${where}` : '';
  const orderSql = `ORDER BY ${sort || def.sort || 'id'}`;

  if (!paginated) {
    const { rows } = await query(`SELECT * FROM ${table} ${whereSql} ${orderSql}`, params);
    return { rows, total: rows.length };
  }

  const [page, count] = await Promise.all([
    query(
      `SELECT * FROM ${table} ${whereSql} ${orderSql} LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
      [...params, limit, offset],
    ),
    query(`SELECT count(*)::int AS n FROM ${table} ${whereSql}`, params),
  ]);
  return { rows: page.rows, total: count.rows[0].n };
}

export async function upsertDoc(def, doc, { conflict = 'id', extraWhere = '' } = {}) {
  const values = docToRow(doc, def);
  // The conflict target has to be in the statement for ON CONFLICT to work,
  // and docToRow only emits columns the document actually carried.
  for (const c of conflict.split(',').map((x) => x.trim())) {
    if (!(c in values)) {
      const field = def.columns[c];
      values[c] = field !== undefined ? doc[field] ?? null : null;
    }
  }
  const cols = Object.keys(values);
  const placeholders = cols.map((_, i) => `$${i + 1}`);
  const conflictCols = conflict.split(',').map((s) => s.trim());
  const updates = cols
    .filter((c) => !conflictCols.includes(c))
    .map((c) => `${c} = EXCLUDED.${c}`);

  const sql =
    `INSERT INTO ${def.table} (${cols.join(', ')}) VALUES (${placeholders.join(', ')}) ` +
    `ON CONFLICT (${conflict}) DO UPDATE SET ${updates.join(', ')}` +
    (extraWhere ? ` WHERE ${extraWhere}` : '') +
    ' RETURNING *';

  const { rows } = await query(sql, cols.map((c) => values[c]));
  return rows[0];
}

export async function deleteDoc(def, where, params) {
  const { rowCount } = await query(`DELETE FROM ${def.table} WHERE ${where}`, params);
  return rowCount;
}

// ---------------------------------------------------------------------------
//  Free-text search.
//
//  Mongo did an unanchored, case-insensitive regex over a per-station list of
//  fields, with the user's input regex-escaped — which makes it a plain
//  "contains, ignoring case". ILIKE '%term%' is the same thing, but the
//  characters that need escaping are different: LIKE cares about % _ and the
//  escape character itself, not about regex metacharacters.
// ---------------------------------------------------------------------------
export function escapeLike(s) {
  return String(s).replace(/[\\%_]/g, (c) => `\\${c}`);
}

export default { rowToDoc, docToRow, projectDoc, listDocs, upsertDoc, deleteDoc, escapeLike };
