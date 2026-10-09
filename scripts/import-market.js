// ============================================================================
//  scripts/import-market.js — bring the old Market.exe warehouse ledger into
//  the Weaving → Warehouse.
//
//    node scripts/import-market.js "C:\Users\user\Desktop\Market\Mar_Base"
//    node scripts/import-market.js <dir> --out market.json
//    node scripts/import-market.js <dir> --apply
//
//  Market.exe is a Delphi/BDE program; its data is a folder of Paradox 7
//  tables. This reads them directly — no BDE, no ODBC driver — and turns them
//  into records for the four weave_wh_* station keys.
//
//  WITHOUT --apply NOTHING IS WRITTEN. The default run prints what it would
//  do. --apply writes to whichever store DATA_BACKEND selects, the same switch
//  server.js uses.
//
//  SAFE TO RE-RUN. Every id is derived from the legacy key (mkt_op_10685,
//  mkt_g_000001 …), and the write is an upsert, so a second run after more
//  entries were typed into Market.exe adds the new rows and rewrites the old
//  ones in place. It never deletes: a row removed in Market.exe after an
//  import stays here until someone deletes it in the app.
//
//  WHAT IS NOT CARRIED OVER
//  ────────────────────────
//  * Money. Market.exe can also record payments (operation types 3 and 4) and
//    keeps prices in sum and dollars with an exchange rate. The warehouse unit
//    counts fabric, not money, so those rows are skipped and reported.
//  * Good 000000 "PUL" — the pseudo-good the program books money against.
//  * USERS — passwords of a program that is being retired.
// ============================================================================

import '../load-env.js';
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const dir = args.find((a) => !a.startsWith('--'));
const APPLY = args.includes('--apply');
const outIdx = args.indexOf('--out');
const OUT = outIdx >= 0 ? args[outIdx + 1] : null;

if (!dir || (outIdx >= 0 && dir === OUT)) {
  console.error('usage: node scripts/import-market.js <Mar_Base dir> [--out file.json] [--apply]');
  process.exit(1);
}

// ----------------------------------------------------------------------------
//  Paradox reader. Only the field types Market.exe uses.
//
//  Numbers are stored big-endian with the sign bit FLIPPED, so that a plain
//  byte comparison sorts them correctly; a negative value has every bit
//  inverted. An all-zero field is NULL, not zero.
// ----------------------------------------------------------------------------
const text = new TextDecoder('windows-1251');
const isNull = (b) => b.every((x) => x === 0);

function double(buf) {
  if (isNull(buf)) return null;
  const b = Buffer.from(buf);
  if (b[0] & 0x80) b[0] &= 0x7f;
  else for (let i = 0; i < 8; i++) b[i] = ~b[i] & 0xff;
  return b.readDoubleBE(0);
}
const long = (buf) => (isNull(buf) ? null : (buf.readUInt32BE(0) ^ 0x80000000) | 0);
const pad = (n) => String(n).padStart(2, '0');

function decode(type, buf) {
  switch (type) {
    case 0x01: { // Alpha
      const z = buf.indexOf(0);
      return text.decode(z < 0 ? buf : buf.subarray(0, z)).trim();
    }
    case 0x02: { // Date — days since 0001-01-01
      const days = long(buf);
      if (days === null) return null;
      const d = new Date(Date.UTC(2000, 0, 1));
      d.setUTCFullYear(1, 0, days);
      return d.toISOString().slice(0, 10);
    }
    case 0x04: case 0x16: return long(buf); // Long, AutoInc
    case 0x05: case 0x06: return double(buf); // Currency, Number
    case 0x09: return buf[0] === 0 ? null : (buf[0] & 0x7f) === 1; // Logical
    case 0x14: { // Time — milliseconds since midnight
      const ms = long(buf);
      if (ms === null) return null;
      const s = Math.floor(ms / 1000);
      return `${pad(Math.floor(s / 3600))}:${pad(Math.floor(s / 60) % 60)}:${pad(s % 60)}`;
    }
    default: return null;
  }
}

function readTable(name) {
  // The files are upper-case on disk but the program opens them in mixed case.
  const file = fs.readdirSync(dir).find((f) => f.toLowerCase() === `${name.toLowerCase()}.db`);
  if (!file) throw new Error(`${name}.DB not found in ${dir}`);
  const b = fs.readFileSync(path.join(dir, file));

  const recSize = b.readUInt16LE(0x00);
  const hdrSize = b.readUInt16LE(0x02);
  const blockSize = b[0x05] * 0x400;
  const declared = b.readUInt32LE(0x06);
  const numFields = b.readUInt16LE(0x21);
  const version = b[0x39];

  let p = version >= 5 ? 0x78 : 0x58;
  const fields = [];
  for (let i = 0; i < numFields; i++) fields.push({ type: b[p + i * 2], size: b[p + i * 2 + 1] });
  p += numFields * 2 + 4 + 4 * numFields + (version >= 0x0c ? 261 : 79);
  for (const f of fields) {
    const z = b.indexOf(0, p);
    f.name = text.decode(b.subarray(p, z));
    p = z + 1;
  }

  const rows = [];
  let blockNo = b.readUInt16LE(0x0e);
  for (let guard = 0; blockNo && guard < 1e6; guard++) {
    const off = hdrSize + (blockNo - 1) * blockSize;
    if (off + 6 > b.length) break;
    const next = b.readUInt16LE(off);
    const addSize = b.readInt16LE(off + 4);
    const n = addSize < 0 ? 0 : addSize / recSize + 1;
    for (let r = 0; r < n; r++) {
      let q = off + 6 + r * recSize;
      const row = {};
      for (const f of fields) {
        row[f.name] = decode(f.type, b.subarray(q, q + f.size));
        q += f.size;
      }
      rows.push(row);
    }
    blockNo = next;
  }

  // The header carries its own row count. A mismatch means the block walk
  // above went wrong, and importing a partial ledger silently would be worse
  // than not importing at all.
  if (rows.length !== declared) {
    throw new Error(`${file}: header says ${declared} rows, read ${rows.length}`);
  }
  return rows;
}

// ----------------------------------------------------------------------------
//  Map to the app's shapes.
// ----------------------------------------------------------------------------
const MONEY_GOOD = '000000';
const round = (n) => Math.round((Number(n) || 0) * 1000) / 1000;

const goods = readTable('GOOD')
  .filter((g) => g.G_Code !== MONEY_GOOD)
  .map((g) => ({
    id: `mkt_g_${g.G_Code}`, code: g.G_Code, name: g.G_Name, unit: g.G_Yediz || 'metr',
  }));

const partners = readTable('CLIENT').map((c) => ({
  id: `mkt_c_${c.C_Code}`, code: c.C_Code, name: c.C_Name,
  address: c.C_Address || '', phone: c.C_Telefon || '',
}));

const stores = readTable('SKLAD').map((s) => ({
  id: `mkt_s_${s.S_Code}`, code: s.S_Code, name: s.S_Name, person: s.S_Person || '',
}));

// Market.exe operation types: 1 = goods out, 2 = goods in, 3/4 = money.
const TYPE = { 1: 'out', 2: 'in' };
const skipped = {};
const ops = [];
for (const o of readTable('OPERS')) {
  const type = TYPE[o.O_Oper_Type];
  if (!type || o.O_From_G_Code === MONEY_GOOD) {
    const why = `type ${o.O_Oper_Type}${o.O_From_G_Code === MONEY_GOOD ? ' (money)' : ''}`;
    skipped[why] = (skipped[why] || 0) + 1;
    continue;
  }
  ops.push({
    id: `mkt_op_${o.O_Number}`,
    date: o.O_Data,
    docNum: o.O_DocNum,
    type,
    partnerId: `mkt_c_${o.O_From_C_Code}`,
    goodId: `mkt_g_${o.O_From_G_Code}`,
    storeId: `mkt_s_${o.O_From_S_Code}`,
    qty: round(type === 'in' ? o.O_Kol_N_Pr : o.O_Kol_N_Ras),
    unit: o.O_Yediz_N || 'metr',
    notes: '',
    operator: o.O_UserName || '',
    createdAt: o.O_UserDate ? `${o.O_UserDate}T${o.O_UserTime || '00:00:00'}` : null,
    legacyNo: o.O_Number,
  });
}

// A movement pointing at a good, partner or warehouse that is not in the
// directories would import fine and then render as a blank cell forever.
const known = {
  goodId: new Set(goods.map((x) => x.id)),
  partnerId: new Set(partners.map((x) => x.id)),
  storeId: new Set(stores.map((x) => x.id)),
};
const dangling = ops.filter((o) => Object.keys(known).some((k) => !known[k].has(o[k])));
if (dangling.length) {
  console.error(`✗ ${dangling.length} operations reference a missing directory row, e.g.`, dangling[0]);
  process.exit(1);
}

const sets = {
  weave_wh_goods: goods,
  weave_wh_partners: partners,
  weave_wh_stores: stores,
  weave_wh_ops: ops,
};

// ----------------------------------------------------------------------------
//  Report.
// ----------------------------------------------------------------------------
const dates = ops.map((o) => o.date).sort();
console.log(`Source: ${path.resolve(dir)}`);
for (const [k, rows] of Object.entries(sets)) console.log(`  ${k.padEnd(20)} ${rows.length}`);
console.log(`  period               ${dates[0]} … ${dates[dates.length - 1]}`);
for (const [why, n] of Object.entries(skipped)) console.log(`  skipped              ${n} × ${why}`);

console.log('\nBalance by good (in − out):');
let totalIn = 0;
let totalOut = 0;
for (const g of goods) {
  const mine = ops.filter((o) => o.goodId === g.id);
  const inn = mine.filter((o) => o.type === 'in').reduce((s, o) => s + o.qty, 0);
  const out = mine.filter((o) => o.type === 'out').reduce((s, o) => s + o.qty, 0);
  totalIn += inn;
  totalOut += out;
  console.log(`  ${g.code}  ${g.name.padEnd(26)} ${String(round(inn)).padStart(10)} ${String(round(out)).padStart(10)} ${String(round(inn - out)).padStart(10)}`);
}
console.log(`  ${'TOTAL'.padEnd(34)} ${String(round(totalIn)).padStart(10)} ${String(round(totalOut)).padStart(10)} ${String(round(totalIn - totalOut)).padStart(10)}`);

if (OUT) {
  fs.writeFileSync(OUT, JSON.stringify(sets, null, 2));
  console.log(`\nWrote ${OUT}`);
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
  for (const [stationKey, rows] of Object.entries(sets)) {
    for (const row of rows) {
      await query(
        `INSERT INTO records (id, station_key, data) VALUES ($1, $2, $3)
         ON CONFLICT (station_key, id) DO UPDATE SET data = EXCLUDED.data`,
        [row.id, stationKey, JSON.stringify(row)],
      );
      written++;
    }
  }
  await closePool();
} else {
  const { default: mongoose } = await import('mongoose');
  const { default: Record } = await import('../models/Record.js');
  await mongoose.connect(process.env.MONGODB_URI);
  for (const [stationKey, rows] of Object.entries(sets)) {
    const res = await Record.bulkWrite(rows.map((row) => ({
      updateOne: {
        filter: { stationKey, id: row.id },
        update: { $set: { id: row.id, stationKey, data: row } },
        upsert: true,
      },
    })));
    written += (res.upsertedCount || 0) + (res.matchedCount || 0);
  }
  await mongoose.disconnect();
}

console.log(`\n✓ Imported ${written} records into ${backend === 'sql' ? 'PostgreSQL' : 'MongoDB'}.`);
