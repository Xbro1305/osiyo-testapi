// ============================================================================
//  db/pool.js — PostgreSQL connection pool for the QR / loading module.
//
//  This module is INDEPENDENT of the Mongo side. The QR feature is being built
//  on SQL first; the rest of the app migrates later. Until then the two live
//  side by side and the server starts fine with only one of them configured.
//
//  If DATABASE_URL is absent the pool is never created and `isConfigured` is
//  false — the QR routes then answer 503 with an explanatory message instead
//  of the process refusing to boot. An existing Mongo-only deployment keeps
//  working unchanged after pulling this code.
// ============================================================================

import pg from 'pg';

const { Pool, types } = pg;

// BIGSERIAL/BIGINT arrive as strings by default because a 64-bit integer does
// not fit in a JS number. Our ids and serials are far below 2^53, and the API
// is cleaner with real numbers, so parse them. (OID 20 = int8.)
types.setTypeParser(20, (v) => (v === null ? null : Number(v)));

const DATABASE_URL = process.env.DATABASE_URL;

export const isConfigured = Boolean(DATABASE_URL);

let pool = null;

if (isConfigured) {
  pool = new Pool({
    connectionString: DATABASE_URL,
    // Managed Postgres (Neon, Supabase, RDS) terminates plaintext connections.
    // Local development almost never has TLS set up. PGSSL=require opts in.
    ssl: process.env.PGSSL === 'require' ? { rejectUnauthorized: false } : false,
    max: Number(process.env.PGPOOL_MAX || 10),
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
  });

  // A pool error is emitted for idle clients dropped by the server. Without a
  // listener Node treats it as an unhandled 'error' event and kills the
  // process — so this handler is required, not optional.
  pool.on('error', (err) => {
    console.error('✗ Postgres pool error:', err.message);
  });
} else {
  console.warn(
    '⚠ DATABASE_URL is not set — the QR / loading module is disabled.\n' +
    '  Set it to a PostgreSQL connection string and run `npm run db:migrate`.',
  );
}

// Run a single query. Throws if the module is not configured, so a caller that
// forgets the isConfigured check fails loudly rather than silently.
export function query(text, params) {
  if (!pool) throw new Error('DATABASE_URL is not configured');
  return pool.query(text, params);
}

// Run `fn` inside a transaction, with a dedicated client. Commits on success,
// rolls back on any throw, and always returns the client to the pool.
//
// Every multi-step write in this module goes through here — the scan path in
// particular must be atomic, or two phones scanning at once can both read
// "49 of 50" and both insert, putting 51 rolls on the truck.
export async function withTransaction(fn) {
  if (!pool) throw new Error('DATABASE_URL is not configured');
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (rollbackErr) {
      console.error('✗ ROLLBACK failed:', rollbackErr.message);
    }
    throw err;
  } finally {
    client.release();
  }
}

export async function closePool() {
  if (pool) await pool.end();
}

export default { query, withTransaction, isConfigured, closePool };
