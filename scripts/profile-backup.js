// ============================================================================
//  scripts/profile-backup.js — what is ACTUALLY in the database.
//
//  Run with:  node scripts/profile-backup.js [backupDir]
//
//  WHY THIS EXISTS
//  ───────────────
//  The Mongoose models are not the source of truth for this database:
//    * `Record.data` is a free-form object shared by 18 different stations
//    * `CashTx` and all six Qc models are declared with strict:false
//  So fields can exist in production that appear nowhere in the code. Designing
//  the SQL schema from the models alone would silently drop them.
//
//  This reads the verified backup (never production) and reports, per
//  collection and per stationKey, every field that actually occurs, how often,
//  and which JS types it takes. Fields whose type is inconsistent across
//  documents are called out, because those are the ones that break a typed
//  column.
// ============================================================================

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import zlib from 'node:zlib';

import { EJSON } from 'bson';

const BACKUP_DIR = process.argv[2] || latestBackup();

function latestBackup() {
  const root = path.join(process.cwd(), 'backups');
  if (!fs.existsSync(root)) {
    console.error('✗ No backups/ directory. Run `npm run backup:mongo` first.');
    process.exit(1);
  }
  const dirs = fs.readdirSync(root).filter((d) => fs.statSync(path.join(root, d)).isDirectory()).sort();
  if (!dirs.length) {
    console.error('✗ backups/ is empty. Run `npm run backup:mongo` first.');
    process.exit(1);
  }
  return path.join(root, dirs[dirs.length - 1]);
}

// Classify a value the way a schema designer cares about, not the way typeof
// does: an ObjectId and a Date are both "object" to typeof but need very
// different columns.
function kindOf(v) {
  if (v === null || v === undefined) return 'null';
  if (Array.isArray(v)) return 'array';
  if (v instanceof Date) return 'date';
  const ctor = v?._bsontype;
  if (ctor) return ctor.toLowerCase();
  const t = typeof v;
  if (t === 'number') return Number.isInteger(v) ? 'int' : 'float';
  if (t === 'object') return 'object';
  return t;
}

function record(map, key, value) {
  let e = map.get(key);
  if (!e) {
    e = { count: 0, kinds: new Map(), samples: [] };
    map.set(key, e);
  }
  e.count++;
  const k = kindOf(value);
  e.kinds.set(k, (e.kinds.get(k) || 0) + 1);
  if (e.samples.length < 2 && value !== null && value !== undefined && k !== 'object' && k !== 'array') {
    const s = String(value);
    if (!e.samples.includes(s)) e.samples.push(s.length > 40 ? s.slice(0, 40) + '…' : s);
  }
}

async function* readDocs(file) {
  const rl = readline.createInterface({
    input: fs.createReadStream(file).pipe(zlib.createGunzip()),
    crlfDelay: Infinity,
  });
  for await (const line of rl) {
    if (line.trim()) yield EJSON.parse(line, { relaxed: false });
  }
}

function renderFields(title, total, fields, indent = '') {
  console.log(`${indent}${title}  (${total} docs, ${fields.size} distinct fields)`);
  const rows = [...fields.entries()].sort((a, b) => b[1].count - a[1].count);
  for (const [name, e] of rows) {
    const kinds = [...e.kinds.entries()].sort((a, b) => b[1] - a[1]);
    const kindStr = kinds.map(([k, n]) => (kinds.length > 1 ? `${k}:${n}` : k)).join('|');
    const pct = Math.round((e.count / total) * 100);
    const mixed = kinds.filter(([k]) => k !== 'null').length > 1 ? '  ⚠ MIXED' : '';
    const sample = e.samples.length ? `  e.g. ${e.samples.join(', ')}` : '';
    console.log(
      `${indent}  ${name.padEnd(26)} ${String(pct).padStart(3)}%  ${kindStr.padEnd(22)}${sample}${mixed}`,
    );
  }
  console.log('');
}

async function main() {
  console.log(`Profiling: ${BACKUP_DIR}\n`);
  const manifest = JSON.parse(fs.readFileSync(path.join(BACKUP_DIR, 'manifest.json'), 'utf8'));

  const summary = [];

  for (const c of manifest.collections) {
    if (!c.countBefore) continue;
    const file = path.join(BACKUP_DIR, c.file);
    const fields = new Map();
    // `records` is the interesting one: one collection, 18 different shapes.
    const perStation = new Map();
    let total = 0;

    for await (const doc of readDocs(file)) {
      total++;
      for (const [k, v] of Object.entries(doc)) record(fields, k, v);

      if (c.name === 'records' && doc.stationKey) {
        let st = perStation.get(doc.stationKey);
        if (!st) {
          st = { n: 0, fields: new Map() };
          perStation.set(doc.stationKey, st);
        }
        st.n++;
        for (const [k, v] of Object.entries(doc.data || {})) record(st.fields, k, v);
      }
    }

    summary.push({ name: c.name, total, fields: fields.size, stations: perStation.size });

    console.log('═'.repeat(78));
    renderFields(`COLLECTION ${c.name}`, total, fields);

    if (perStation.size) {
      const ordered = [...perStation.entries()].sort((a, b) => b[1].n - a[1].n);
      for (const [station, st] of ordered) {
        renderFields(`  stationKey = ${station}`, st.n, st.fields, '  ');
      }
    }
  }

  console.log('═'.repeat(78));
  console.log('SUMMARY');
  for (const s of summary) {
    console.log(
      `  ${s.name.padEnd(22)} ${String(s.total).padStart(6)} docs  ` +
      `${String(s.fields).padStart(3)} fields` +
      (s.stations ? `  ${s.stations} stationKeys` : ''),
    );
  }
}

main().catch((err) => {
  console.error('✗ Profiling failed:', err);
  process.exit(1);
});
