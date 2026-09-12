// ============================================================================
//  db/migrate.js — applies db/sql/*.sql in filename order, exactly once each.
//
//  Run with:  npm run db:migrate
//
//  Each file runs inside its own transaction together with the bookkeeping
//  INSERT, so a migration either lands completely and is recorded, or leaves
//  nothing behind. There is no "half applied" state to untangle by hand.
//
//  Migrations are immutable once applied: the runner stores a SHA-256 of each
//  file and refuses to continue if a previously-applied file has been edited.
//  Editing an applied migration is the classic way for two environments to
//  silently end up with different schemas.
// ============================================================================

import '../load-env.js';

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import pg from 'pg';

const { Client } = pg;

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SQL_DIR = path.join(HERE, 'sql');

const DATABASE_URL = process.env.DATABASE_URL;
if (!DATABASE_URL) {
  console.error('✗ DATABASE_URL is not set. Add it to .env before migrating.');
  process.exit(1);
}

const BOOTSTRAP = `
  CREATE TABLE IF NOT EXISTS schema_migrations (
    filename    TEXT        PRIMARY KEY,
    checksum    TEXT        NOT NULL,
    applied_at  TIMESTAMPTZ NOT NULL DEFAULT now()
  );
`;

function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

async function main() {
  const client = new Client({
    connectionString: DATABASE_URL,
    ssl: process.env.PGSSL === 'require' ? { rejectUnauthorized: false } : false,
  });
  await client.connect();

  try {
    await client.query(BOOTSTRAP);

    const { rows } = await client.query('SELECT filename, checksum FROM schema_migrations');
    const applied = new Map(rows.map((r) => [r.filename, r.checksum]));

    const files = fs
      .readdirSync(SQL_DIR)
      .filter((f) => f.endsWith('.sql'))
      .sort();

    if (!files.length) {
      console.log('No migration files found in db/sql.');
      return;
    }

    let ran = 0;
    for (const filename of files) {
      const sql = fs.readFileSync(path.join(SQL_DIR, filename), 'utf8');
      const checksum = sha256(sql);

      if (applied.has(filename)) {
        if (applied.get(filename) !== checksum) {
          throw new Error(
            `${filename} was modified after being applied.\n` +
            '  Migrations are immutable — add a NEW file with the change instead.',
          );
        }
        console.log(`  = ${filename} (already applied)`);
        continue;
      }

      console.log(`  + ${filename}`);
      await client.query('BEGIN');
      try {
        await client.query(sql);
        await client.query(
          'INSERT INTO schema_migrations (filename, checksum) VALUES ($1, $2)',
          [filename, checksum],
        );
        await client.query('COMMIT');
        ran++;
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`${filename} failed: ${err.message}`);
      }
    }

    console.log(ran ? `\n✓ Applied ${ran} migration(s).` : '\n✓ Database already up to date.');
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error(`\n✗ Migration failed.\n  ${err.message}`);
  process.exit(1);
});
