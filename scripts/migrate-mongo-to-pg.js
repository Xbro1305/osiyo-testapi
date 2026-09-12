// ============================================================================
//  scripts/migrate-mongo-to-pg.js — move the data from the Mongo backup into
//  PostgreSQL.
//
//  Run with:  npm run db:migrate && npm run migrate:data
//             npm run migrate:data -- backups/<dir>     (a specific backup)
//
//  IT READS THE BACKUP, NOT PRODUCTION. That is deliberate:
//    * the backup is a fixed point, so the migration is repeatable and gives
//      the same result every time it is run against the same input;
//    * it can be rehearsed as many times as you like with production
//      untouched;
//    * the thing being verified is the thing you would restore from.
//
//  NO FIELD IS DROPPED SILENTLY. Each table declares which document fields map
//  to columns. Anything left over goes into that row's `extra` JSONB. At the
//  end the script prints every field it put in `extra`, so an unexpected one
//  is visible rather than buried.
//
//  Idempotent: every insert is ON CONFLICT DO UPDATE, so a re-run converges
//  instead of erroring.
// ============================================================================

import '../load-env.js';

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import zlib from 'node:zlib';

import { EJSON } from 'bson';
import pg from 'pg';

const { Client } = pg;

// The positional argument is the backup directory; skip any --flags so that
// `migrate:data -- --allow-duplicate-ids` isn't read as a path.
const BACKUP_DIR = process.argv.slice(2).find((a) => !a.startsWith('--')) || latestBackup();
const DATABASE_URL = process.env.DATABASE_URL;

if (!DATABASE_URL) {
  console.error('✗ DATABASE_URL is not set.');
  process.exit(1);
}

function latestBackup() {
  const root = path.join(process.cwd(), 'backups');
  const dirs = fs.existsSync(root)
    ? fs.readdirSync(root).filter((d) => fs.statSync(path.join(root, d)).isDirectory()).sort()
    : [];
  if (!dirs.length) {
    console.error('✗ No backup found. Run `npm run backup:mongo` first.');
    process.exit(1);
  }
  return path.join(root, dirs[dirs.length - 1]);
}

// Mongo bookkeeping that has no place in the SQL rows.
const IGNORED = new Set(['_id', '__v', 'createdAt', 'updatedAt']);

// Every field seen in `extra`, so the run can report them.
const extraSeen = new Map();

// Split a document into mapped column values and the JSONB remainder.
//   map: { columnName: 'documentField' | (doc) => value }
function split(doc, map, tableName, consumes = []) {
  const values = {};
  const consumed = new Set([...IGNORED, ...consumes]);
  for (const [col, src] of Object.entries(map)) {
    if (typeof src === 'function') {
      // A function mapping reads whatever it likes, so it cannot tell us which
      // document fields it consumed — that is what the table's `consumes` list
      // is for. Without merging it in (above), every mapped field would ALSO be
      // copied into `extra`, duplicating the entire document.
      values[col] = src(doc);
    } else {
      values[col] = doc[src];
      consumed.add(src);
    }
  }
  const extra = {};
  for (const [k, v] of Object.entries(doc)) {
    if (consumed.has(k)) continue;
    extra[k] = v;
    const key = `${tableName}.${k}`;
    extraSeen.set(key, (extraSeen.get(key) || 0) + 1);
  }
  return { values, extra };
}

const asText = (v) => (v === undefined || v === null ? null : String(v));
const asNum = (v) => {
  if (v === undefined || v === null || v === '') return 0;
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const asBool = (v, dflt = false) => (typeof v === 'boolean' ? v : dflt);
const asArr = (v) => (Array.isArray(v) ? v.map(String) : []);
const asJson = (v) => JSON.stringify(v ?? null);
// Mongo timestamps become real TIMESTAMPTZ.
//
// Not everything called `createdAt` in this database is a Date: CashTx stores
// the client's Date.now() there, which canonical EJSON restores as a BSON Long
// (an OBJECT, so `new Date(long)` yields Invalid Date and Postgres rejects the
// "0NaN-NaN-NaN…" that produces). Handle every shape, and return null rather
// than an invalid Date so the column falls back to its default.
const ts = (v) => {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return v;
  let d;
  if (typeof v?.toNumber === 'function') d = new Date(v.toNumber()); // BSON Long / Int32
  else if (typeof v === 'number' || typeof v === 'string') d = new Date(v);
  else return null;
  return Number.isNaN(d.getTime()) ? null : d;
};

async function* readDocs(file) {
  if (!fs.existsSync(file)) return;
  const rl = readline.createInterface({
    input: fs.createReadStream(file).pipe(zlib.createGunzip()),
    crlfDelay: Infinity,
  });
  for await (const line of rl) {
    if (line.trim()) yield EJSON.parse(line, { relaxed: false });
  }
}

// ---------------------------------------------------------------------------
//  Table definitions: source collection -> target table + field mapping.
// ---------------------------------------------------------------------------
const TABLES = [
  {
    collection: 'users',
    table: 'users',
    conflict: 'id',
    map: {
      id: 'id',
      name: (d) => asText(d.name),
      login: (d) => asText(d.login),
      passcode: (d) => asText(d.passcode),
      role: (d) => asText(d.role),
      department_id: (d) => asText(d.departmentId),
      station_id: (d) => asText(d.stationId),
      // null when the key was absent, [] when it was genuinely empty. Mongoose's
      // `default: []` only fires on save, so accounts predating these fields
      // have no key at all and Mongo omits them from the response — coercing
      // to [] here would make every one of those users grow two keys.
      allowed_departments: (d) => (Array.isArray(d.allowedDepartments) ? d.allowedDepartments.map(String) : null),
      allowed_pages: (d) => (Array.isArray(d.allowedPages) ? d.allowedPages.map(String) : null),
      active: (d) => asBool(d.active, true),
    },
    consumes: ['name', 'login', 'passcode', 'role', 'departmentId', 'stationId',
      'allowedDepartments', 'allowedPages', 'active'],
  },
  {
    collection: 'records',
    table: 'records',
    conflict: 'station_key, id',
    map: {
      id: 'id',
      station_key: (d) => asText(d.stationKey),
      data: (d) => asJson(d.data ?? {}),
    },
    consumes: ['stationKey', 'data'],
    // `data` already IS the whole payload, so there is nothing an `extra`
    // column could hold — the table deliberately does not have one.
    noExtra: true,
  },
  {
    collection: 'designs',
    table: 'designs',
    conflict: 'id',
    map: {
      id: 'id',
      design_number: (d) => asText(d.designNumber),
      name: (d) => asText(d.name),
      image_url: (d) => asText(d.imageUrl),
      image_data: (d) => asText(d.imageData),
      notes: (d) => asText(d.notes),
    },
    consumes: ['designNumber', 'name', 'imageUrl', 'imageData', 'notes'],
  },
  {
    collection: 'machines',
    table: 'machines',
    conflict: 'id',
    map: {
      id: 'id',
      name: (d) => asText(d.name),
      model: (d) => asText(d.model),
      specs: (d) => asText(d.specs),
      purchase_date: (d) => asText(d.purchaseDate),
      notes: (d) => asText(d.notes),
    },
    consumes: ['name', 'model', 'specs', 'purchaseDate', 'notes'],
  },
  {
    collection: 'programs',
    table: 'programs',
    conflict: 'id',
    map: {
      id: 'id',
      name: (d) => asText(d.name),
      program_type: (d) => (d.programType === 'dyeing' ? 'dyeing' : 'printing'),
      status: (d) => asText(d.status) || 'Active',
      lines: (d) => asJson(Array.isArray(d.lines) ? d.lines : []),
      notes: (d) => asText(d.notes),
      created_at_client: (d) => asText(d.createdAt),
    },
    // createdAt here is the CLIENT's string, not Mongo's timestamp — it is
    // mapped to its own column, so remove it from the ignore set for this table.
    keepCreatedAt: true,
    consumes: ['name', 'programType', 'status', 'lines', 'notes', 'createdAt'],
  },
  {
    collection: 'customers',
    table: 'customers',
    conflict: 'id',
    map: {
      id: 'id',
      code: (d) => asText(d.code),
      name: (d) => asText(d.name),
      type: (d) => asText(d.type),
      phone: (d) => asText(d.phone),
      address: (d) => asText(d.address),
      notes: (d) => asText(d.notes),
      created_at_client: (d) => asText(d.createdAt),
    },
    keepCreatedAt: true,
    consumes: ['code', 'name', 'type', 'phone', 'address', 'notes', 'createdAt'],
  },
  {
    collection: 'storestockins',
    table: 'store_stockins',
    conflict: 'id',
    map: {
      id: 'id',
      date: (d) => asText(d.date),
      source: (d) => asText(d.source),
      lot_number: (d) => asText(d.lotNumber),
      unit: (d) => asText(d.unit),
      fabric_type: (d) => asText(d.fabricType),
      stock_fabric_type: (d) => asText(d.stockFabricType),
      fabric_state: (d) => asText(d.fabricState),
      design_id: (d) => asText(d.designId),
      hex_color: (d) => asText(d.hexColor),
      color_name: (d) => asText(d.colorName),
      roll_lines: (d) => asJson(Array.isArray(d.rollLines) ? d.rollLines : []),
      extra_meters: (d) => asNum(d.extraMeters),
      qty: (d) => asNum(d.qty),
      cost_per_meter: (d) => asNum(d.costPerMeter),
      cost_price: (d) => asNum(d.costPrice),
      notes: (d) => asText(d.notes),
      operator: (d) => asText(d.operator),
    },
    consumes: ['date', 'source', 'lotNumber', 'unit', 'fabricType', 'stockFabricType',
      'fabricState', 'designId', 'hexColor', 'colorName', 'rollLines', 'extraMeters',
      'qty', 'costPerMeter', 'costPrice', 'notes', 'operator'],
  },
  {
    collection: 'storesales',
    table: 'store_sales',
    conflict: 'id',
    map: {
      id: 'id',
      date: (d) => asText(d.date),
      customer_id: (d) => asText(d.customerId),
      fabric_type: (d) => asText(d.fabricType),
      stock_fabric_type: (d) => asText(d.stockFabricType),
      fabric_state: (d) => asText(d.fabricState),
      design_id: (d) => asText(d.designId),
      hex_color: (d) => asText(d.hexColor),
      color_name: (d) => asText(d.colorName),
      qty: (d) => asNum(d.qty),
      unit: (d) => asText(d.unit),
      unit_price: (d) => asNum(d.unitPrice),
      total_amount: (d) => asNum(d.totalAmount),
      paid_amount: (d) => asNum(d.paidAmount),
      payment_method: (d) => asText(d.paymentMethod),
      invoice_number: (d) => asText(d.invoiceNumber),
      roll_lines: (d) => asJson(Array.isArray(d.rollLines) ? d.rollLines : []),
      extra_meters: (d) => asNum(d.extraMeters),
      discounts_by_fabric: (d) => asJson(d.discountsByFabric ?? {}),
      notes: (d) => asText(d.notes),
      operator: (d) => asText(d.operator),
    },
    consumes: ['date', 'customerId', 'fabricType', 'stockFabricType', 'fabricState',
      'designId', 'hexColor', 'colorName', 'qty', 'unit', 'unitPrice', 'totalAmount',
      'paidAmount', 'paymentMethod', 'invoiceNumber', 'rollLines', 'extraMeters',
      'discountsByFabric', 'notes', 'operator'],
  },
  {
    collection: 'storepayments',
    table: 'store_payments',
    conflict: 'id',
    map: {
      id: 'id',
      date: (d) => asText(d.date),
      customer_id: (d) => asText(d.customerId),
      amount: (d) => asNum(d.amount),
    },
    consumes: ['date', 'customerId', 'amount'],
  },
  {
    collection: 'cashtxes',
    table: 'cash_tx',
    conflict: 'id',
    map: {
      id: 'id',
      owner_id: (d) => asText(d.ownerId),
      date: (d) => asText(d.date),
      direction: (d) => (['in', 'out', 'opening'].includes(d.direction) ? d.direction : 'in'),
      category: (d) => asText(d.category) ?? '',
      note: (d) => asText(d.note) ?? '',
      sum: (d) => asNum(d.sum),
      usd: (d) => asNum(d.usd),
      card: (d) => asNum(d.card),
      operator: (d) => asText(d.operator) ?? '',
      // A client Date.now() number, not a Mongo timestamp — and canonical
      // EJSON restores it as a BSON Long, which is an OBJECT. A plain
      // `typeof === 'number'` test silently dropped every one of these.
      created_at_client: (d) => {
        const v = d.createdAt;
        if (typeof v === 'number') return v;
        if (typeof v?.toNumber === 'function') return v.toNumber();
        return null;
      },
    },
    keepCreatedAt: true,
    consumes: ['ownerId', 'date', 'direction', 'category', 'note', 'sum', 'usd', 'card',
      'operator', 'createdAt'],
  },
  {
    collection: 'trashes',
    table: 'trash',
    conflict: 'id',
    map: {
      id: 'id',
      type: (d) => asText(d.type),
      record_id: (d) => asText(d.recordId),
      item: (d) => asJson(d.item ?? {}),
      deleted_at: (d) => asText(d.deletedAt),
      deleted_by: (d) => asText(d.deletedBy) ?? 'system',
    },
    consumes: ['type', 'recordId', 'item', 'deletedAt', 'deletedBy'],
  },
  {
    collection: 'appconfigs',
    table: 'app_config',
    conflict: 'key',
    map: {
      key: (d) => asText(d.key),
      data: (d) => asJson(d.data ?? {}),
    },
    consumes: ['key', 'data'],
    noExtra: true,
  },
];

// The six QC collections all land in qc_docs, discriminated by `kind`.
const QC_COLLECTIONS = {
  qcdefectcodes: 'defcode',
  qcdefectlogs: 'deflog',
  qcfishbones: 'fishbone',
  qcfivewhies: 'fivewhy',
  qcpfmeas: 'pfmea',
  qceightds: 'eightd',
};

// Collections belonging to the current app. Everything else in the backup is
// an orphan from an older schema and goes to legacy_docs verbatim.
const KNOWN = new Set([
  ...TABLES.map((t) => t.collection),
  ...Object.keys(QC_COLLECTIONS),
  'configlists',
]);

async function migrateTable(client, def, dir) {
  const file = path.join(dir, `${def.collection}.ndjson.gz`);
  const cols = Object.keys(def.map);
  const allCols = def.noExtra ? cols : [...cols, 'extra'];
  // Every target table carries created_at/updated_at — including the ones with
  // no `extra` column. These two are independent; do not merge the flags.
  const insertCols = [...allCols, 'created_at', 'updated_at'];

  const placeholders = insertCols.map((_, i) => `$${i + 1}`).join(', ');
  const updates = insertCols
    .filter((c) => !def.conflict.split(',').map((s) => s.trim()).includes(c))
    .map((c) => `${c} = EXCLUDED.${c}`)
    .join(', ');
  const sql =
    `INSERT INTO ${def.table} (${insertCols.join(', ')}) VALUES (${placeholders}) ` +
    `ON CONFLICT (${def.conflict}) DO UPDATE SET ${updates}`;

  let n = 0;
  const usedIds = new Set();
  for await (const doc of readDocs(file)) {
    if (ALLOW_DUPES && doc.id !== undefined && def.table !== 'records') {
      let id = String(doc.id);
      if (usedIds.has(id)) {
        let k = 2;
        while (usedIds.has(`${id}__dup${k}`)) k++;
        console.log(`    ⚠ ${def.table}: duplicate id "${id}" kept as "${id}__dup${k}"`);
        id = `${id}__dup${k}`;
        doc.id = id;
      }
      usedIds.add(id);
    }
    if (def.keepCreatedAt) IGNORED.delete('createdAt');
    const { values, extra } = split(doc, def.map, def.table, def.consumes);
    if (def.keepCreatedAt) IGNORED.add('createdAt');

    const params = cols.map((c) => values[c]);
    if (!def.noExtra) params.push(JSON.stringify(extra));
    params.push(ts(doc.createdAt) || new Date(), ts(doc.updatedAt) || new Date());

    await client.query(sql, params);
    n++;
  }
  return n;
}

async function migrateQc(client, dir) {
  let n = 0;
  for (const [collection, kind] of Object.entries(QC_COLLECTIONS)) {
    for await (const doc of readDocs(path.join(dir, `${collection}.ndjson.gz`))) {
      const { _id, __v, createdAt, updatedAt, id, ...rest } = doc;
      await client.query(
        `INSERT INTO qc_docs (id, kind, data, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5)
         ON CONFLICT (kind, id) DO UPDATE
           SET data = EXCLUDED.data, updated_at = EXCLUDED.updated_at`,
        [String(id), kind, JSON.stringify(rest), ts(createdAt) || new Date(), ts(updatedAt) || new Date()],
      );
      n++;
    }
  }
  return n;
}

async function migrateConfigLists(client, dir) {
  let n = 0;
  for await (const doc of readDocs(path.join(dir, 'configlists.ndjson.gz'))) {
    // Singleton: the first document wins, matching how the Mongo route reads it.
    await client.query(
      `INSERT INTO config_lists (id, data, created_at, updated_at)
       VALUES (1, $1, $2, $3)
       ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, updated_at = EXCLUDED.updated_at`,
      [JSON.stringify(doc.data ?? {}), ts(doc.createdAt) || new Date(), ts(doc.updatedAt) || new Date()],
    );
    n++;
    break;
  }
  return n;
}

async function migrateLegacy(client, dir, manifest) {
  let n = 0;
  for (const c of manifest.collections) {
    if (KNOWN.has(c.name) || !c.countBefore) continue;
    for await (const doc of readDocs(path.join(dir, c.file))) {
      await client.query(
        `INSERT INTO legacy_docs (collection, mongo_id, doc) VALUES ($1, $2, $3)
         ON CONFLICT (collection, mongo_id) DO UPDATE SET doc = EXCLUDED.doc`,
        [c.name, String(doc._id), JSON.stringify(doc)],
      );
      n++;
    }
  }
  return n;
}

// ---------------------------------------------------------------------------
//  Pre-flight: the source must not contain duplicate business ids.
//
//  Mongo declares `id` unique on these models, but a unique index that was
//  never actually built does not enforce anything — and this database turned
//  out to contain two different user accounts sharing id 'admin'. In Mongo
//  that is survivable (lookups just return whichever comes first). In SQL the
//  id is a primary key, so an ON CONFLICT DO UPDATE would silently collapse
//  the two rows into one and an account would disappear.
//
//  Refusing to migrate is the right default: which of two real accounts to
//  keep is a business decision, not something a script should guess —
//  especially when rows elsewhere (cash_tx.owner_id) point at that id.
//  --allow-duplicate-ids keeps BOTH, suffixing the later one, for when the
//  operator has decided that is what they want.
// ---------------------------------------------------------------------------
const ALLOW_DUPES = process.argv.includes('--allow-duplicate-ids');

async function preflight(dir) {
  const problems = [];
  for (const def of TABLES) {
    if (!Object.keys(def.map).includes('id')) continue;
    if (def.table === 'records') continue; // keyed by (station_key, id), checked below
    const seen = new Map();
    for await (const doc of readDocs(path.join(dir, `${def.collection}.ndjson.gz`))) {
      const key = String(doc.id);
      if (!seen.has(key)) seen.set(key, []);
      seen.get(key).push(doc);
    }
    for (const [id, docs] of seen) {
      if (docs.length > 1) problems.push({ collection: def.collection, id, docs });
    }
  }
  // records are keyed by (stationKey, id), so only that pair must be unique.
  const recSeen = new Set();
  for await (const doc of readDocs(path.join(dir, 'records.ndjson.gz'))) {
    const key = `${doc.stationKey}\u0000${doc.id}`;
    if (recSeen.has(key)) problems.push({ collection: 'records', id: key.replace('\u0000', ' / '), docs: [] });
    recSeen.add(key);
  }
  return problems;
}

async function main() {
  const manifest = JSON.parse(fs.readFileSync(path.join(BACKUP_DIR, 'manifest.json'), 'utf8'));
  console.log(`Source : ${BACKUP_DIR}`);
  console.log(`Target : ${DATABASE_URL.replace(/:[^:@/]*@/, ':***@')}\n`);

  const dupes = await preflight(BACKUP_DIR);
  if (dupes.length) {
    console.log('Duplicate business ids in the source:\n');
    for (const p of dupes) {
      console.log(`  ${p.collection}: id "${p.id}" appears ${p.docs.length || 2} times`);
      for (const d of p.docs) {
        console.log(`      _id=${d._id}  login=${d.login ?? '-'}  name=${d.name ?? '-'}  created=${d.createdAt ?? '-'}`);
      }
    }
    if (!ALLOW_DUPES) {
      console.error(
        '\n✗ Refusing to migrate.\n' +
        '  In SQL these ids are primary keys, so migrating would silently merge the\n' +
        '  rows above and lose one of them. Decide in MongoDB which record keeps the\n' +
        '  id (and repoint anything referencing it), then re-run.\n' +
        '  To migrate anyway, keeping BOTH with the later one suffixed:\n' +
        '      npm run migrate:data -- --allow-duplicate-ids\n');
      process.exit(2);
    }
    console.log('\n⚠ --allow-duplicate-ids: keeping both, later rows get a "__dupN" suffix.\n');
  }

  const client = new Client({
    connectionString: DATABASE_URL,
    ssl: process.env.PGSSL === 'require' ? { rejectUnauthorized: false } : false,
  });
  await client.connect();

  const counts = {};
  try {
    // One transaction for the whole migration: either the database ends up
    // fully migrated or completely untouched. There is no useful half-state.
    await client.query('BEGIN');

    for (const def of TABLES) {
      counts[def.table] = await migrateTable(client, def, BACKUP_DIR);
      console.log(`  ${def.collection.padEnd(16)} -> ${def.table.padEnd(16)} ${String(counts[def.table]).padStart(6)}`);
    }
    counts.qc_docs = await migrateQc(client, BACKUP_DIR);
    console.log(`  ${'qc* (6)'.padEnd(16)} -> ${'qc_docs'.padEnd(16)} ${String(counts.qc_docs).padStart(6)}`);
    counts.config_lists = await migrateConfigLists(client, BACKUP_DIR);
    console.log(`  ${'configlists'.padEnd(16)} -> ${'config_lists'.padEnd(16)} ${String(counts.config_lists).padStart(6)}`);
    counts.legacy_docs = await migrateLegacy(client, BACKUP_DIR, manifest);
    console.log(`  ${'(orphans)'.padEnd(16)} -> ${'legacy_docs'.padEnd(16)} ${String(counts.legacy_docs).padStart(6)}`);

    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK');
    console.error('\n✗ Migration rolled back:', err.message);
    if (err.detail) console.error('  ', err.detail);
    process.exit(1);
  }

  // ---- Verification: every source document must be accounted for ----------
  console.log('\nVerifying row counts against the backup manifest…');
  const srcCount = (name) => manifest.collections.find((c) => c.name === name)?.countBefore || 0;

  const checks = [];
  for (const def of TABLES) {
    const { rows } = await client.query(`SELECT count(*)::int AS n FROM ${def.table}`);
    checks.push([def.table, srcCount(def.collection), rows[0].n]);
  }
  const qcSrc = Object.keys(QC_COLLECTIONS).reduce((a, c) => a + srcCount(c), 0);
  checks.push(['qc_docs', qcSrc, (await client.query('SELECT count(*)::int AS n FROM qc_docs')).rows[0].n]);
  const legacySrc = manifest.collections
    .filter((c) => !KNOWN.has(c.name)).reduce((a, c) => a + c.countBefore, 0);
  checks.push(['legacy_docs', legacySrc,
    (await client.query('SELECT count(*)::int AS n FROM legacy_docs')).rows[0].n]);
  // config_lists is a singleton: many source docs would collapse to one row, so
  // it is checked as "at most 1" rather than against the source count. Included
  // here so the headline total accounts for it.
  checks.push(['config_lists', Math.min(srcCount('configlists'), 1),
    (await client.query('SELECT count(*)::int AS n FROM config_lists')).rows[0].n]);

  let bad = 0;
  let migrated = 0;
  for (const [table, src, got] of checks) {
    const ok = src === got;
    if (!ok) bad++;
    migrated += got;
    console.log(`${ok ? '  ok  ' : ' FAIL '} ${table.padEnd(18)} source ${String(src).padStart(6)}  →  pg ${String(got).padStart(6)}`);
  }

  // Per-station spot check on the big one.
  const { rows: stations } = await client.query(
    'SELECT station_key, count(*)::int AS n FROM records GROUP BY station_key ORDER BY n DESC');
  console.log(`\n  records by station: ${stations.map((s) => `${s.station_key}=${s.n}`).join('  ')}`);

  if (extraSeen.size) {
    console.log('\nFields captured in `extra` (not lost — review that each belongs there):');
    for (const [k, n] of [...extraSeen.entries()].sort()) console.log(`    ${k.padEnd(36)} ${n}`);
  } else {
    console.log('\n  Every field mapped to a column; `extra` is empty everywhere.');
  }

  await client.end();

  const srcTotal = manifest.totalDocuments;
  console.log(
    `\n${bad ? '✗' : '✓'} ${migrated} rows in PostgreSQL from ${srcTotal} source documents` +
    `${bad ? ` — ${bad} table(s) MISMATCHED` : ' — all counts match'}.`,
  );
  process.exit(bad ? 1 : 0);
}

main().catch((err) => {
  console.error('\n✗ Migration failed:', err);
  process.exit(1);
});
