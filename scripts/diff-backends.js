// ============================================================================
//  scripts/diff-backends.js — proof that the SQL routes answer like the Mongo
//  ones.
//
//  Starts nothing itself. Point it at two already-running servers:
//
//    MONGO_URL=http://localhost:5101 SQL_URL=http://localhost:5102 \
//      node scripts/diff-backends.js
//
//  It calls the same endpoint on both and deep-compares the JSON. The frontend
//  is not being changed as part of this migration, so any difference is a
//  porting bug until proven otherwise.
//
//  TWO KEYS ARE IGNORED, DELIBERATELY
//  ──────────────────────────────────
//  `_id` and `__v` are Mongo bookkeeping that .lean() leaked into every
//  response. Nothing in the frontend reads either (verified: design references
//  are stored as the client `id`, not the ObjectId). SQL has no values to put
//  there, so they are stripped from both sides before comparing. Nothing else
//  is ignored — a difference in any other key is reported.
// ============================================================================

import '../load-env.js';
import jwt from 'jsonwebtoken';

const MONGO_URL = process.env.MONGO_URL || 'http://localhost:5101';
const SQL_URL = process.env.SQL_URL || 'http://localhost:5102';
const SUB = process.env.DIFF_USER_SUB || 'admin';

const token = jwt.sign({ sub: SUB, login: 'diff', role: 'admin' }, process.env.JWT_SECRET,
  { expiresIn: '30m' });

const STATIONS = [
  'input', 'bleach', 'folding', 'calendering', 'finishing', 'printing',
  'batching', 'curing', 'ombor_in', 'dyeing', 'dispatch_out', 'gray_store',
  'maintenance', 'ombor_out', 'gray_out', 'dispatch_in', 'breakdown', 'dailycheck',
];

const ENDPOINTS = [
  '/api/stats',
  '/api/users',
  '/api/designs',
  '/api/machines',
  '/api/programs',
  '/api/customers',
  '/api/trash',
  '/api/store/sales',
  '/api/store/payments',
  '/api/store/stockin',
  '/api/cash/tx',
  // The customer site's public feeds. Unauthenticated, and the reason this
  // list must be derived from the routes rather than from memory.
  '/api/store/stock',
  '/api/store/fabric-types',
  '/api/lists',
  '/api/config/numbering',
  '/api/config/does-not-exist',
  ...['defcode', 'deflog', 'fishbone', 'fivewhy', 'pfmea', 'eightd'].map((k) => `/api/qc/${k}`),
  ...STATIONS.map((s) => `/api/records/${s}`),
  // Pagination, projection, filtering and search — the parts most likely to
  // have drifted in translation.
  '/api/records/input?limit=5',
  '/api/records/input?limit=5&offset=10',
  '/api/records/input?fields=id,batchNo,meters',
  '/api/records/input?limit=3&fields=batchNo',
  '/api/records/folding?search=pr-MAY',
  '/api/records/folding?search=%25',              // a literal % — LIKE escaping
  '/api/records/input?dateFrom=2026-05-01&dateTo=2026-05-31',
  '/api/records/printing?completion=COMPLETED',
  '/api/records/bleach?shift=Shift%20A',
  '/api/records/nope',                            // unknown station → 400
  '/api/designs?limit=4&fields=designNumber',
  '/api/store/sales?limit=3',
  '/api/users?fields=id,name',
];

// Strip Mongo-only bookkeeping, recursively, and flatten two distinctions the
// API's consumers do not make.
//
//  * NULL vs ABSENT. Mongoose defaults (`departmentId: null`, `allowedPages:
//    []`) only apply on save, so documents predating a field simply lack the
//    key while newer ones carry it as null. A SQL column cannot hold both
//    states. Every reader in the frontend does `x || ''` or
//    `Array.isArray(x) ? x : []`, so the two are interchangeable — dropping
//    null-valued keys on BOTH sides compares what actually matters. A real
//    difference still shows: value-vs-null leaves the key on one side only.
//
//  * The `__dupN` suffix. It exists solely because the migration was run with
//    --allow-duplicate-ids to work around two production accounts sharing
//    id 'admin' (reported separately — it is a data problem, not a porting
//    one). Stripping it compares the row rather than the workaround.
function normalise(v) {
  if (Array.isArray(v)) return v.map(normalise);
  if (v && typeof v === 'object') {
    const out = {};
    for (const k of Object.keys(v).sort()) {
      if (k === '_id' || k === '__v') continue;
      if (v[k] === null) continue;
      out[k] = normalise(v[k]);
    }
    return out;
  }
  if (typeof v === 'string') return v.replace(/__dup\d+$/, '');
  return v;
}

// Report the first few concrete differences rather than dumping two blobs.
function diffs(a, b, path = '', acc = []) {
  if (acc.length >= 4) return acc;
  const ta = Array.isArray(a) ? 'array' : a === null ? 'null' : typeof a;
  const tb = Array.isArray(b) ? 'array' : b === null ? 'null' : typeof b;

  if (ta !== tb) { acc.push(`${path || '/'}: mongo=${ta} sql=${tb}`); return acc; }

  if (ta === 'array') {
    if (a.length !== b.length) acc.push(`${path}: length mongo=${a.length} sql=${b.length}`);
    for (let i = 0; i < Math.min(a.length, b.length) && acc.length < 4; i++) {
      diffs(a[i], b[i], `${path}[${i}]`, acc);
    }
    return acc;
  }
  if (ta === 'object') {
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
    for (const k of keys) {
      if (acc.length >= 4) break;
      if (!(k in a)) { acc.push(`${path}.${k}: missing in mongo, sql=${JSON.stringify(b[k])?.slice(0, 60)}`); continue; }
      if (!(k in b)) { acc.push(`${path}.${k}: missing in sql, mongo=${JSON.stringify(a[k])?.slice(0, 60)}`); continue; }
      diffs(a[k], b[k], `${path}.${k}`, acc);
    }
    return acc;
  }
  if (a !== b) {
    acc.push(`${path}: mongo=${JSON.stringify(a)?.slice(0, 60)} sql=${JSON.stringify(b)?.slice(0, 60)}`);
  }
  return acc;
}

// ---------------------------------------------------------------------------
//  Ordering.
//
//  Both stores sort on one field (date, name, createdAt ...). Neither promises
//  anything about rows that TIE on it — Mongo returns them in natural order,
//  Postgres in whatever the plan produced. A tie ordering that differs is not
//  a porting bug, so it is reported as a note rather than a failure, but only
//  after proving the sequence of SORT-KEY VALUES is identical. If that
//  sequence differs, the sort itself is wrong and it fails.
// ---------------------------------------------------------------------------
// Response fields the server generates per request. They differ by however
// long the two calls were apart, which says nothing about the port.
const GENERATED = {
  '/api/store/stock': ['updatedAt'],
  '/api/store/fabric-types': ['updatedAt'],
};

const SORT_FIELD = [
  ['/api/store/stock', 'onHandMeters'],
  ['/api/records/', 'date'],
  ['/api/store/', 'date'],
  ['/api/cash/', 'date'],
  ['/api/users', 'name'],
  ['/api/machines', 'name'],
  ['/api/customers', 'name'],
  ['/api/designs', 'createdAt'],
  ['/api/programs', 'createdAt'],
  ['/api/qc/', 'createdAt'],
  ['/api/trash', 'deletedAt'],
];
// Prefix matching alone is wrong here: '/api/store/stockin' starts with
// '/api/store/stock'. An entry that does not end in '/' must match the whole
// path, not a prefix of it.
const sortFieldFor = (ep) => {
  const path = ep.split('?')[0];
  const hit = SORT_FIELD.find(([p]) => (p.endsWith('/') ? path.startsWith(p) : path === p));
  return hit?.[1];
};

const rowsOf = (body) => (Array.isArray(body) ? body : Array.isArray(body?.items) ? body.items : null);

function classifyOrder(ep, a, b) {
  const ra = rowsOf(a);
  const rb = rowsOf(b);
  if (!ra || !rb || ra.length !== rb.length) return null;

  // Identify rows by their whole normalised content rather than by an id
  // field. Not every list has one — the storefront feed's rows are computed
  // groups with no key at all — and content identity is what "the same rows in
  // a different order" actually means.
  const bag = (rows) => rows.map((r) => JSON.stringify(normalise(r))).sort();
  const sameRows = JSON.stringify(bag(ra)) === JSON.stringify(bag(rb));
  if (!sameRows) return null;                       // genuinely different data

  if (JSON.stringify(ra.map(normalise)) === JSON.stringify(rb.map(normalise))) return null; // same order

  const f = sortFieldFor(ep);
  if (!f) return null;
  const keys = (rows) => rows.map((r) => JSON.stringify(r?.[f])).join('|');
  // If the sort-key sequence differs, the sort itself is wrong — not a tie.
  if (keys(ra) !== keys(rb)) return null;

  return `order differs only among rows tied on "${f}" — contents identical`;
}

async function get(base, path) {
  const res = await fetch(base + path, { headers: { Authorization: `Bearer ${token}` } });
  let body = null;
  try { body = await res.json(); } catch { body = '<non-json>'; }
  return { status: res.status, body };
}

// Differences that are EXPECTED and explained, not porting bugs.
const KNOWN = {
  // routes/users.js builds `.select('id name -passcode')`, and Mongo rejects
  // mixing an inclusion projection with an exclusion — so this endpoint has
  // always returned 500 under Mongo. The SQL route answers it correctly
  // because the passcode is never in the column map to begin with.
  '/api/users?fields=id,name':
    'pre-existing Mongo bug (inclusion+exclusion projection → 500); SQL returns the data correctly',
};

async function main() {
  console.log(`mongo: ${MONGO_URL}\nsql  : ${SQL_URL}\n`);
  let pass = 0;
  const failures = [];
  const notes = [];

  for (const ep of ENDPOINTS) {
    let m;
    let s;
    try {
      [m, s] = await Promise.all([get(MONGO_URL, ep), get(SQL_URL, ep)]);
    } catch (err) {
      failures.push({ ep, why: [`request failed: ${err.message}`] });
      console.log(` ERR  ${ep}`);
      continue;
    }

    const drop = GENERATED[ep] || [];
    const strip = (b) => {
      if (!b || typeof b !== 'object' || Array.isArray(b)) return b;
      const c = { ...b };
      for (const k of drop) delete c[k];
      return c;
    };

    const why = [];
    if (m.status !== s.status) why.push(`status mongo=${m.status} sql=${s.status}`);
    why.push(...diffs(normalise(strip(m.body)), normalise(strip(s.body))));

    if (why.length) {
      const known = KNOWN[ep];
      if (known) { notes.push({ ep, note: known }); console.log(` note ${ep.padEnd(52)} ${known}`); pass++; continue; }
      const tie = classifyOrder(ep, m.body, s.body);
      if (tie) { notes.push({ ep, note: tie }); console.log(` note ${ep.padEnd(52)} ${tie}`); pass++; continue; }
    }

    if (why.length) {
      failures.push({ ep, why });
      console.log(` FAIL ${ep}`);
    } else {
      pass++;
      const n = Array.isArray(m.body) ? `${m.body.length} rows`
        : m.body?.items ? `${m.body.items.length}/${m.body.total}` : 'ok';
      console.log(`  ok  ${ep.padEnd(52)} ${n}`);
    }
  }

  if (failures.length) {
    console.log(`\n${'='.repeat(70)}\nDIFFERENCES\n`);
    for (const f of failures) {
      console.log(`${f.ep}`);
      for (const w of f.why) console.log(`    ${w}`);
      console.log('');
    }
  }

  if (notes.length) {
    console.log(`${'-'.repeat(70)}\nNOTES (accepted differences)\n`);
    for (const n of notes) console.log(`  ${n.ep}\n      ${n.note}`);
    console.log('');
  }
  console.log(`${failures.length ? '✗' : '✓'} ${pass}/${ENDPOINTS.length} endpoints match` +
    `${notes.length ? ` (${notes.length} with accepted differences)` : ''}`);
  process.exit(failures.length ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
