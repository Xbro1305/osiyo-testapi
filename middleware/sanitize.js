// ============================================================================
//  middleware/sanitize.js — strip MongoDB query operators from user input.
//
//  WHY THIS EXISTS
//  ───────────────
//  Several routes build Mongo filters directly from request data, e.g.
//      User.findOne({ login, active: true })          (routes/auth.js)
//      Model.findOneAndUpdate({ id }, req.body, ...)  (routes/store.js)
//
//  Express's body parser and `qs` both happily produce NESTED OBJECTS from
//  client input:
//      POST {"login": {"$ne": null}}      → login is an object
//      GET  /api/records/input?id[$gt]=   → id is an object
//
//  Handed to Mongoose, `{ login: { $ne: null } }` stops meaning "the user
//  whose login is X" and starts meaning "any user at all" — the first active
//  account in the collection. That is a query-operator injection.
//
//  (In the login case bcrypt.compare() still rejects a non-string passcode,
//  so it is not a full auth bypass today. But it IS a way to enumerate and
//  probe accounts, and the same pattern in any future route that doesn't end
//  in a bcrypt check would be exploitable outright. We close the class of bug
//  rather than the single instance.)
//
//  WHAT IT DOES
//  ────────────
//  Walks req.body / req.query / req.params and DELETES any key that starts
//  with '$' or contains a '.'. Dotted keys matter too: { "data.role": ... }
//  reaches into a nested document in an update payload.
//
//  We delete rather than reject so that a stray key never 400s a legitimate
//  request. Anything removed is logged once per request so the behaviour is
//  visible in the server log instead of failing silently.
//
//  MUTATES IN PLACE — deliberately. In Express 4 `req.query` is a memoizing
//  getter; reassigning it does not reliably stick, but deleting keys from the
//  object it returns does.
// ============================================================================

const FORBIDDEN_KEY = /^\$|\./;

// Depth cap: a deeply nested payload is either a bug or an attempt to burn
// CPU. 12 is far beyond anything this app legitimately sends (the deepest
// real shape is roughly sale → rollLines → line → fields).
const MAX_DEPTH = 12;

function scrub(node, depth, removed) {
  if (depth > MAX_DEPTH) return;
  if (node === null || typeof node !== 'object') return;

  if (Array.isArray(node)) {
    for (const item of node) scrub(item, depth + 1, removed);
    return;
  }

  for (const key of Object.keys(node)) {
    if (FORBIDDEN_KEY.test(key)) {
      removed.push(key);
      delete node[key];
      continue;
    }
    scrub(node[key], depth + 1, removed);
  }
}

export function sanitizeRequest(req, res, next) {
  const removed = [];

  // req.params is populated per-router, so at app level it is usually empty.
  // Included anyway for routers that mount this locally.
  for (const source of [req.body, req.query, req.params]) {
    if (source && typeof source === 'object') scrub(source, 0, removed);
  }

  if (removed.length) {
    console.warn(
      `⚠ sanitize: stripped ${removed.length} operator-like key(s) from ${req.method} ${req.originalUrl}: ${removed.join(', ')}`,
    );
  }

  next();
}

export default sanitizeRequest;
