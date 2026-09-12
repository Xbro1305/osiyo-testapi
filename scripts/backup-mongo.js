// ============================================================================
//  scripts/backup-mongo.js — full, verified dump of the MongoDB database.
//
//  Run with:  npm run backup:mongo
//
//  WHY NOT mongodump
//  ─────────────────
//  The MongoDB Database Tools are not installed on this machine, and requiring
//  them would put the backup behind an install step at exactly the moment you
//  want a backup. This does the same job with the driver that is already a
//  dependency.
//
//  FORMAT
//  ──────
//  One gzipped NDJSON file per collection, each line an Extended JSON
//  (canonical) document. Canonical EJSON is the important part: it round-trips
//  ObjectId, Date, Decimal128, Long and Binary exactly. Plain JSON.stringify
//  would flatten an ObjectId to a string and a Date to an ISO string, and the
//  restore would silently produce documents of the wrong type.
//
//  Indexes are dumped separately so a restore can rebuild them.
//
//  READ-ONLY. This script never writes to MongoDB.
//
//  VERIFICATION
//  ────────────
//  After writing, every file is read back, decompressed, parsed line by line
//  and counted against a fresh countDocuments() on the source. A backup you
//  have not read back is not a backup.
// ============================================================================

import '../load-env.js';

import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import zlib from 'node:zlib';
import { pipeline } from 'node:stream/promises';

import { EJSON } from 'bson';
import { MongoClient } from 'mongodb';

const MONGODB_URI = process.env.MONGODB_URI;
if (!MONGODB_URI) {
  console.error('✗ MONGODB_URI is not set.');
  process.exit(1);
}

// Timestamped directory so successive backups never overwrite each other.
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const OUT_DIR = process.env.BACKUP_DIR || path.join(process.cwd(), 'backups', stamp);

function human(bytes) {
  const u = ['B', 'KB', 'MB', 'GB'];
  let i = 0;
  let n = bytes;
  while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
  return `${n.toFixed(n < 10 && i > 0 ? 1 : 0)} ${u[i]}`;
}

// Retry a read a few times with a growing pause. Only worth doing for the
// transient network faults Atlas throws; a genuine error still surfaces after
// the last attempt.
async function withRetry(fn, label, attempts = 4) {
  let lastErr;
  for (let i = 1; i <= attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (i === attempts) break;
      const pause = 2000 * i;
      console.warn(`  … ${label}: ${err.message} — retry ${i}/${attempts - 1} in ${pause / 1000}s`);
      await new Promise((r) => setTimeout(r, pause));
    }
  }
  throw lastErr;
}

async function dumpCollection(db, name, dir) {
  const file = path.join(dir, `${name}.ndjson.gz`);
  const gzip = zlib.createGzip({ level: 6 });
  const out = fs.createWriteStream(file);
  const done = pipeline(gzip, out);

  let written = 0;
  // Natural order, no sort — a sort on an unindexed field would force the
  // server to materialise the whole collection in memory.
  const cursor = db.collection(name).find({}, { noCursorTimeout: false }).batchSize(500);

  for await (const doc of cursor) {
    // canonical:true is what preserves the BSON types on the way back in.
    if (!gzip.write(EJSON.stringify(doc, { relaxed: false }) + '\n')) {
      await new Promise((r) => gzip.once('drain', r));
    }
    written++;
  }
  gzip.end();
  await done;

  return { file, written, bytes: fs.statSync(file).size };
}

// Read the gzipped file back and count the lines that actually parse. This is
// the check that turns "we wrote a file" into "we have a backup".
async function verifyFile(file) {
  const rl = readline.createInterface({
    input: fs.createReadStream(file).pipe(zlib.createGunzip()),
    crlfDelay: Infinity,
  });
  let lines = 0;
  let firstId = null;
  for await (const line of rl) {
    if (!line.trim()) continue;
    const doc = EJSON.parse(line, { relaxed: false });
    if (lines === 0) firstId = doc._id;
    lines++;
  }
  return { lines, firstId };
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });

  // Atlas over a home/office link drops idle sockets, and the default 30 s
  // server-selection window is not enough when the link stalls mid-dump — the
  // previous run died with "server monitor timeout" after writing most of the
  // collections. Longer windows plus per-collection retries turn a blip into a
  // pause instead of a lost backup.
  const client = new MongoClient(MONGODB_URI, {
    serverSelectionTimeoutMS: 120_000,
    socketTimeoutMS: 600_000,
    connectTimeoutMS: 60_000,
    maxIdleTimeMS: 0,
    retryReads: true,
  });
  await client.connect();

  try {
    const db = client.db();
    console.log(`Database : ${db.databaseName}`);
    console.log(`Output   : ${OUT_DIR}\n`);

    const collections = (await db.listCollections().toArray())
      .filter((c) => c.type === 'collection' && !c.name.startsWith('system.'))
      .map((c) => c.name)
      .sort();

    const manifest = {
      database: db.databaseName,
      startedAt: new Date().toISOString(),
      format: 'ndjson.gz, canonical Extended JSON, one document per line',
      collections: [],
    };
    const indexes = {};
    let totalDocs = 0;
    let totalBytes = 0;
    let mismatches = 0;

    for (const name of collections) {
      // Count BEFORE dumping. If the two disagree afterwards it means the
      // collection changed mid-dump, which is worth knowing about — this is a
      // live production database, not a frozen snapshot.
      const countBefore = await withRetry(() => db.collection(name).countDocuments(), name);
      // A collection that fails halfway leaves a truncated .gz; the retry
      // restarts it from scratch rather than appending to the partial file.
      const { file, written, bytes } = await withRetry(
        () => dumpCollection(db, name, OUT_DIR), name);
      const verified = await verifyFile(file);
      const countAfter = await withRetry(() => db.collection(name).countDocuments(), name);

      indexes[name] = await db.collection(name).indexes();

      const ok = verified.lines === written && written === countBefore;
      if (!ok) mismatches++;

      manifest.collections.push({
        name,
        countBefore,
        countAfter,
        written,
        verifiedLines: verified.lines,
        bytes,
        file: path.basename(file),
        ok,
      });

      totalDocs += written;
      totalBytes += bytes;

      const drift = countAfter !== countBefore ? `  (live: ${countBefore} → ${countAfter})` : '';
      console.log(
        `${ok ? '  ok  ' : ' WARN '} ${name.padEnd(22)} ${String(written).padStart(7)} docs  ` +
        `${human(bytes).padStart(9)}${drift}`,
      );
    }

    fs.writeFileSync(path.join(OUT_DIR, 'indexes.json'), JSON.stringify(indexes, null, 2));

    manifest.finishedAt = new Date().toISOString();
    manifest.totalDocuments = totalDocs;
    manifest.totalBytes = totalBytes;
    manifest.allVerified = mismatches === 0;
    fs.writeFileSync(path.join(OUT_DIR, 'manifest.json'), JSON.stringify(manifest, null, 2));

    console.log(
      `\n${mismatches ? '⚠' : '✓'} ${collections.length} collections, ` +
      `${totalDocs} documents, ${human(totalBytes)} on disk.`,
    );
    if (mismatches) {
      console.log(`  ${mismatches} collection(s) did not verify — see manifest.json.`);
      process.exitCode = 1;
    } else {
      console.log('  Every file was read back and its document count matched the source.');
    }
    console.log(`\n  ${OUT_DIR}`);
  } finally {
    await client.close();
  }
}

main().catch((err) => {
  console.error('\n✗ Backup failed:', err.message);
  process.exit(1);
});
