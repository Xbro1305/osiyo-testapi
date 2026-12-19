// ============================================================================
//  middleware/recordsBulk.js — validation shared by both /records/:key/bulk
//  routes (Mongo and SQL), so the two accept exactly the same requests.
// ============================================================================

const BULK_STATIONS = new Set(['weave_prod', 'weave_wh_rolls']);
const MAX_ROWS = 2000;

const isId = (v) => typeof v === 'string' && v.length > 0 && v.length <= 200;

// Returns { rows, remove }, or null after answering with the error.
export function parseBulk(stationKey, req, res) {
  const fail = (code, error) => {
    res.status(code).json({ error });
    return null;
  };
  if (!BULK_STATIONS.has(stationKey)) return fail(400, 'Bulk save is not available here');

  const u = req.user || {};
  const mayEdit =
    u.role === 'admin' || (u.role === 'dept_admin' && u.departmentId === 'weaving');
  if (!mayEdit) return fail(403, 'Weaving admins only');

  const { rows = [], remove = [] } = req.body || {};
  if (!Array.isArray(rows) || !Array.isArray(remove)) {
    return fail(400, 'rows and remove must be arrays');
  }
  if (rows.length + remove.length > MAX_ROWS) {
    return fail(400, `At most ${MAX_ROWS} rows per request`);
  }
  if (!rows.every((r) => r && typeof r === 'object' && isId(r.id)) || !remove.every(isId)) {
    return fail(400, 'Every row needs an id');
  }
  // The same id twice in one request is a client bug; Postgres rejects it.
  if (new Set(rows.map((r) => r.id)).size !== rows.length) {
    return fail(400, 'Duplicate ids in one request');
  }
  return { rows, remove };
}
