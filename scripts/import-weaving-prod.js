// ============================================================================
//  scripts/import-weaving-prod.js — bring a "Производства <month>.xlsx"
//  workbook into Weaving → Production.
//
//    node scripts/import-weaving-prod.js "../Производства октябр 2026.xlsx"
//    node scripts/import-weaving-prod.js <file.xlsx> --apply
//
//  Reads the "Дневной" sheet — one row per weaver per loom per day:
//    Дата | № цеха | Станок | Табель | Метр | Артикуль | Метр рулона | Сорт
//  The other sheets are pivots of it and are rebuilt by the Reports tab.
//
//  WITHOUT --apply NOTHING IS WRITTEN. The default run checks every row and
//  prints what it would import. --apply writes to whichever store
//  DATA_BACKEND selects, the same switch server.js uses.
//
//  SAFE TO RE-RUN. Ids come from the row's content — wp_<date>_<loom>_<tabel>,
//  with _2, _3 … when one weaver has more than one row on a loom in a day —
//  and the write is an upsert. Importing a corrected workbook for the same
//  month rewrites those rows in place. It never deletes.
// ============================================================================

import '../load-env.js';
import fs from 'node:fs';
import JSZip from 'jszip';

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith('--'));
const APPLY = args.includes('--apply');
const SHEET = 'Дневной';
const STATION = 'weave_prod';

if (!file) {
  console.error('usage: node scripts/import-weaving-prod.js <file.xlsx> [--apply]');
  process.exit(1);
}

// ----------------------------------------------------------------------------
//  Minimal xlsx reader: shared strings + one sheet's cells. Enough for a
//  plain data sheet; formulas are read through their cached value.
// ----------------------------------------------------------------------------
const unxml = (s) =>
  s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n))
    .replace(/&amp;/g, '&');

async function readSheet(path, name) {
  const zip = await JSZip.loadAsync(fs.readFileSync(path));
  const text = async (p) => (zip.file(p) ? zip.file(p).async('string') : '');

  const wbXml = await text('xl/workbook.xml');
  const sheetTag = [...wbXml.matchAll(/<sheet\b[^>]*>/g)]
    .map((m) => m[0])
    .find((tag) => unxml(/name="([^"]*)"/.exec(tag)?.[1] || '') === name);
  if (!sheetTag) throw new Error(`Sheet "${name}" not found`);
  const rid = /r:id="([^"]+)"/.exec(sheetTag)[1];
  const rels = await text('xl/_rels/workbook.xml.rels');
  const relTag = [...rels.matchAll(/<Relationship\b[^>]*>/g)].map((m) => m[0])
    .find((tag) => tag.includes(`Id="${rid}"`));
  let target = /Target="([^"]+)"/.exec(relTag)[1];
  target = target.startsWith('/') ? target.slice(1) : `xl/${target}`;

  const shared = [...(await text('xl/sharedStrings.xml')).matchAll(/<si>([\s\S]*?)<\/si>/g)]
    .map((m) => unxml([...m[1].matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((t) => t[1]).join('')));

  const rows = [];
  for (const rm of (await text(target)).matchAll(/<row\b[^>]*r="(\d+)"[^>]*>([\s\S]*?)<\/row>/g)) {
    const cells = {};
    for (const cm of rm[2].matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = cm[1];
      const ref = /r="([A-Z]+)\d+"/.exec(attrs)?.[1];
      const type = /t="([^"]+)"/.exec(attrs)?.[1];
      const body = cm[2] || '';
      const v = /<v>([\s\S]*?)<\/v>/.exec(body)?.[1];
      let val = null;
      if (type === 's') val = shared[+v];
      else if (type === 'inlineStr') val = unxml([...body.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((t) => t[1]).join(''));
      else if (type === 'str') val = v == null ? null : unxml(v);
      else if (v != null) val = Number(v);
      cells[ref] = val;
    }
    rows.push({ n: +rm[1], cells });
  }
  return rows;
}

// Excel serial day → YYYY-MM-DD (1900 date system).
const serialToISO = (n) => new Date(Math.round((n - 25569) * 86400000)).toISOString().slice(0, 10);
const shiftOfTabel = (t) => (/^[123]\d\d$/.test(t) ? t[0] : '');

// ----------------------------------------------------------------------------
const sheet = await readSheet(file, SHEET);
const header = sheet[0]?.cells || {};
const expected = ['Дата', '№ цеха', 'Станок', 'Табель', 'Метр', 'Артикуль', 'Метр рулона', 'Сорт'];
const got = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'].map((c) => String(header[c] ?? '').trim());
if (got.join('|') !== expected.join('|')) {
  console.error(`✗ Unexpected header in "${SHEET}":\n  got      ${got.join(' | ')}\n  expected ${expected.join(' | ')}`);
  process.exit(1);
}

const now = new Date().toISOString();
const seen = new Map();
const out = [];
const problems = [];

for (const { n, cells: c } of sheet.slice(1)) {
  if (Object.values(c).every((v) => v == null || v === '')) continue;
  const bad = (why) => problems.push(`row ${n}: ${why}`);
  if (typeof c.A !== 'number') { bad(`date is not a date (${c.A})`); continue; }
  const date = serialToISO(c.A);
  const workshop = Number(c.B);
  const loom = Number(c.C);
  const tabel = String(c.D ?? '').trim();
  const meters = Number(c.E);
  const article = String(c.F ?? '').trim();
  const roll = c.G == null || c.G === '' ? null : Number(c.G);
  const grade = String(c.H ?? '').trim();
  if (!Number.isInteger(workshop) || workshop <= 0) { bad(`workshop "${c.B}"`); continue; }
  if (!Number.isInteger(loom) || loom <= 0) { bad(`loom "${c.C}"`); continue; }
  if (!tabel) { bad('no tabel'); continue; }
  if (!Number.isFinite(meters) || meters < 0) { bad(`metres "${c.E}"`); continue; }
  if (!article) { bad('no article'); continue; }
  if (roll != null && !Number.isFinite(roll)) { bad(`roll metres "${c.G}"`); continue; }

  const base = `wp_${date}_${loom}_${tabel}`;
  const k = (seen.get(base) || 0) + 1;
  seen.set(base, k);
  out.push({
    id: k === 1 ? base : `${base}_${k}`,
    date, workshop, loom, tabel,
    shift: shiftOfTabel(tabel),
    meters,
    article,
    rollMeters: roll && roll > 0 ? roll : null,
    grade: roll && roll > 0 ? grade : '',
    notes: '',
    operator: 'import',
    createdAt: now,
    source: `xlsx:${SHEET}:${n}`,
  });
}

// Summary — the same totals as the workbook's pivot sheets, to compare by eye.
const dates = out.map((r) => r.date).sort();
const sum = (f) => out.reduce((s, r) => s + f(r), 0);
const byArticle = {};
for (const r of out) byArticle[r.article] = (byArticle[r.article] || 0) + r.meters;
console.log(`File:      ${file}`);
console.log(`Rows:      ${out.length}  (${dates[0]} … ${dates[dates.length - 1]})`);
console.log(`Metres:    ${sum((r) => r.meters).toLocaleString('ru-RU')}`);
for (const [a, m] of Object.entries(byArticle)) console.log(`           ${a}: ${m.toLocaleString('ru-RU')}`);
console.log(`Rolls:     ${out.filter((r) => r.rollMeters).length}`);
console.log(`Multi-row: ${[...seen.values()].filter((k) => k > 1).length} weaver/loom/day keys with more than one row`);
if (problems.length) {
  console.log(`\n✗ ${problems.length} row(s) skipped:`);
  for (const p of problems.slice(0, 30)) console.log(`  ${p}`);
}

if (!APPLY) {
  console.log('\nDry run — nothing written. Re-run with --apply to import.');
  process.exit(0);
}

// ----------------------------------------------------------------------------
//  Write. Mirrors the upsert in routes/records.js and routes/sql/records.js.
// ----------------------------------------------------------------------------
const backend = (process.env.DATA_BACKEND || 'mongo').toLowerCase();
let written = 0;

if (backend === 'sql') {
  const { query, closePool } = await import('../db/pool.js');
  for (const row of out) {
    await query(
      `INSERT INTO records (id, station_key, data) VALUES ($1, $2, $3)
       ON CONFLICT (station_key, id) DO UPDATE SET data = EXCLUDED.data`,
      [row.id, STATION, JSON.stringify(row)],
    );
    written++;
  }
  await closePool();
} else {
  const { default: mongoose } = await import('mongoose');
  const { default: Record } = await import('../models/Record.js');
  await mongoose.connect(process.env.MONGODB_URI);
  for (let i = 0; i < out.length; i += 500) {
    const res = await Record.bulkWrite(out.slice(i, i + 500).map((row) => ({
      updateOne: {
        filter: { stationKey: STATION, id: row.id },
        update: { $set: { id: row.id, stationKey: STATION, data: row } },
        upsert: true,
      },
    })));
    written += (res.upsertedCount || 0) + (res.matchedCount || 0);
  }
  await mongoose.disconnect();
}

console.log(`\n✓ Imported ${written} rows into ${backend === 'sql' ? 'PostgreSQL' : 'MongoDB'} (${STATION}).`);
