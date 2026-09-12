# MongoDB → PostgreSQL migration

## Status

| Stage | State |
|---|---|
| Verified backup of production Mongo | **done** — `npm run backup:mongo` |
| Field-level profiling of the real data | **done** — `npm run profile:backup` |
| PostgreSQL schema for every collection | **done** — `db/sql/002_migrate_from_mongo.sql` |
| Data migration + count verification | **done** — `npm run migrate:data` |
| Route layer ported to SQL | **done** — `routes/sql/`, selected by `DATA_BACKEND` |
| Reads verified against Mongo | **done** — 51/51 endpoints identical |
| Writes verified | **done** — 55/55 checks |
| **Deployed** | **not done** — see "Cutover" |

Everything is built and verified locally. Nothing has been deployed: production
still runs on MongoDB, and switching it over is the step below.

## Verification

Two scripts, run against two servers started side by side on the same data:

```bash
PORT=5101 DATA_BACKEND=mongo node server.js
PORT=5102 DATA_BACKEND=sql DATABASE_URL=postgres://localhost/textile_sql node server.js

MONGO_URL=http://localhost:5101 SQL_URL=http://localhost:5102 node scripts/diff-backends.js
SQL_URL=http://localhost:5102 node scripts/smoke-writes.js
```

`diff-backends` calls 51 endpoints on both and deep-compares the JSON —
listings, pagination, `?fields=` projection, date ranges, equality filters,
free-text search, the stats aggregation, and the error cases. `smoke-writes`
does create / read-back / update / delete on every collection plus the two
non-CRUD paths (records archive-batch, the owner-scoped cash book). Writes are
only ever run against SQL: the Mongo side is production.

Latest run: **6504/6504 rows migrated, 53/53 endpoints identical, 55/55 write
checks passed.**

### The endpoint list must come from the code

The first version of this test passed at 51/51 while the port was INCOMPLETE.
`GET /api/store/stock` and `/api/store/fabric-types` had not been ported at
all — they are read by the customer website, not the internal app, so nobody
listed them and the test never called them. The gap only surfaced because a
`computeOnHand()` helper turned up in a file that was supposed to be plain
CRUD.

Both are now ported and covered. Before trusting this test again, re-derive the
endpoint list from the route files rather than from memory:

```bash
grep -rhoE "(router|r)\.(get|post|put|delete)\(\s*['\"][^'\"]*" routes/
```

### Accepted differences

Five, all explained rather than ignored:

* **Tie ordering** (`trash`, `store/sales`, `store/stockin`). Both stores sort
  on one field and neither promises anything about rows that tie on it. The
  comparison proves the sort-key sequence and the row contents are identical
  before accepting a different order among equals.
* **`GET /api/users?fields=…`** returns 500 under Mongo and works under SQL.
  That is a pre-existing bug: `routes/users.js` builds `.select('id name
  -passcode')`, and Mongo rejects mixing an inclusion projection with an
  exclusion. The migration fixes it as a side effect.
* **`_id` / `__v`** are not emitted. Nothing reads them (design references are
  stored as the client `id`, not the ObjectId).
* **null vs absent.** Mongoose defaults only apply on save, so older documents
  lack keys that newer ones carry as null. A column cannot hold both states;
  every reader in the frontend treats them the same.
* **`admin__dup2`** — the suffix the migration adds when run with
  `--allow-duplicate-ids`. See the blocker below.

### Bugs this work found

* **Text sort order.** Mongo compares strings by UTF-8 bytes; Postgres uses the
  database locale. A machine list Mongo returned starting with "CALENDERING
  MACHINE" came back from Postgres starting with "Газапал". Fixed with
  `COLLATE "C"` on every text sort — without it every sorted screen would have
  reshuffled on the day of the cutover.
* **Missing column defaults.** Binding an absent field as `null` overrode
  `NOT NULL DEFAULT` on nine columns; five collections returned 500 on save
  until `docToRow` learned to omit the column instead.
* **A NUL byte** in `scripts/migrate-mongo-to-pg.js` (a key separator written
  raw) made the file "binary" to grep and diff. Escaped.

## Running it

```bash
npm run backup:mongo          # dump + verify production into backups/<timestamp>/
npm run profile:backup        # what fields actually exist, per collection & station
npm run db:migrate            # create the schema
npm run migrate:data          # load the backup into PostgreSQL and verify counts
```

`migrate:data` reads the **backup**, never production. That makes it repeatable,
rehearsable, and means the thing being verified is the thing you would restore
from. It runs in one transaction and is idempotent.

## What the profiling changed

Designing from the Mongoose models alone would have been wrong. Two findings:

**Numbers are stored as strings.** In `records.data`, `rolls` is `"11"`,
`meters` is `"4024"`, `qty` is sometimes `""` — they come straight off HTML
inputs and were never coerced. Typing those as numeric columns would mean
inventing a rule for every empty string and every `"0 "` with a trailing space,
and a wrong guess silently corrupts production numbers. `data` stays `JSONB`
with the values exactly as they are.

**Only 4 station keys of 18 are unused.** Live data has 14: `input` (819),
`bleach` (787), `folding` (673), `calendering` (511), `finishing` (480),
`printing` (433), `batching` (375), `curing` (343), `ombor_in` (138),
`dyeing` (104), `dispatch_out` (44), `gray_store` (20), `maintenance` (8),
`ombor_out` (2). `gray_out`, `dispatch_in`, `breakdown` and `dailycheck` have
never been written to.

**Type inconsistency is minimal.** Only 7 fields mix types, all of them
int-vs-double on money and meter totals. No string/number or date/string mixes
anywhere — which is why this migration is as clean as it is.

## Schema shape

Every table has typed columns for the fields the app filters, sorts or joins on,
plus one `extra JSONB` for anything left over. The migrator prints every field
it put in `extra`, so nothing is dropped and nothing is hidden. On the current
data exactly one field lands there: `machines.stationId`, which exists in
production but in no model.

Business dates stay `TEXT` in `YYYY-MM-DD` form. The frontend relies on lexical
ordering of those strings in its range filters; converting to `DATE` would
change the meaning of queries that already work.

`records` keeps its free-form payload:

```sql
records (id, station_key, data JSONB, created_at, updated_at)
PRIMARY KEY (station_key, id)
```

with a GIN index for the per-station `?search=` filters and a B-tree on
`(station_key, (data->>'date') DESC)` for the date-sorted listings.

Orphaned collections from an older version of the app — `rams`, `gazapals`,
`zrelniys`, `calanderstretchings` and a dozen more, 28 documents in total —
are carried into `legacy_docs` verbatim rather than dropped. Nothing in the
current code reads them, but deleting the only copy of data nobody can explain
is not a migration-time decision.

## ⚠ Blocker found in production data

**Two different user accounts share `id = 'admin'`:**

| `_id` | login | name | created |
|---|---|---|---|
| `69f5d6ad…be614` | `superadmin` | Super Admin | 2026-05-02 |
| `69f9badc…66b5a` | `admin` | Super Admin | 2026-05-05 |

The Mongoose schema declares `id` unique, but that index was evidently never
built, so Mongo accepted both. In SQL `id` is a primary key, so migrating
as-is would silently merge them and one account would vanish.

This matters beyond the user row: `cash_tx.owner_id` is `'admin'` for part of
the cash ledger, and the cash book is deliberately scoped so that only its
owner can see it. Which account owns those rows is ambiguous today.

`migrate:data` therefore **refuses to run** until this is resolved. Two ways
forward:

1. **Decide in MongoDB** which record keeps `id = 'admin'`, give the other a
   fresh id, repoint anything referencing it, re-run the backup, migrate. This
   is the right fix.
2. `npm run migrate:data -- --allow-duplicate-ids` keeps **both**, suffixing the
   later one as `admin__dup2`. Nothing is lost, but the cash-ledger ownership
   question is deferred, not answered.

## Cutover

Not done yet. The order matters, because `migrate:data` reads a BACKUP — every
write that lands in Mongo between the backup and the switch is lost.

1. **Rotate the secrets first.** `.env` is committed to GitHub with a live
   Atlas connection string and the real `JWT_SECRET`. Deploying more code does
   not fix that, and the new Postgres credentials must not join them.
2. Provision a production PostgreSQL and set `DATABASE_URL` on the server.
3. **Freeze writes** — a maintenance window, or simply out of hours. The
   factory enters data continuously; an unfrozen migration silently drops
   whatever arrives during it.
4. `npm run backup:mongo` → `npm run db:migrate` → `npm run migrate:data`.
   The last one refuses to run while the duplicate `admin` id exists (below).
5. Re-run `diff-backends.js` against the production pair before letting anyone
   in.
6. Set `DATA_BACKEND=sql` and restart. **Rollback is the same switch back** —
   leave Mongo running and untouched for a week.

`records`, `roll_codes` and the loading tables are already on PostgreSQL, so
after the switch there is one datastore instead of two.
