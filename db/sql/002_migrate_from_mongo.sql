-- ============================================================================
--  002_migrate_from_mongo.sql — the SQL home for everything currently in Mongo.
--
--  SHAPE OF THIS SCHEMA, AND WHY
--  ─────────────────────────────
--  Every table follows the same rule: columns for the fields the application
--  actually filters, sorts or joins on, and one `extra JSONB` column for
--  everything else. Nothing is dropped — the migrator fails loudly if a field
--  it saw is neither mapped to a column nor captured in `extra`.
--
--  This is not laziness about modelling. The profiling pass over the live data
--  (scripts/profile-backup.js) found two things that rule out a fully typed
--  schema:
--
--   1. `records.data` carries 14 different station shapes, and its numeric
--      fields are stored as STRINGS — rolls "11", meters "4024", qty "" —
--      because they come straight off HTML inputs. Typing those columns would
--      mean guessing a coercion for every empty string and every "0 " with a
--      trailing space, and guessing wrong silently corrupts production
--      numbers. The data stays JSONB and keeps its exact original values.
--
--   2. CashTx and all six Qc collections are declared strict:false in
--      Mongoose, so production can legitimately contain fields that appear
--      nowhere in the code.
--
--  Dates: the app stores business dates as 'YYYY-MM-DD' TEXT and relies on
--  lexical ordering. That is preserved as TEXT on purpose — converting to DATE
--  would change the semantics of every existing range query in the frontend.
--  Mongo's own createdAt/updatedAt become real TIMESTAMPTZ.
-- ============================================================================

-- ---------------------------------------------------------------------------
--  Users. `passcode` holds a bcrypt hash, never plaintext.
-- ---------------------------------------------------------------------------
CREATE TABLE users (
  id                   TEXT        PRIMARY KEY,
  name                 TEXT        NOT NULL,
  login                TEXT        NOT NULL UNIQUE,
  passcode             TEXT        NOT NULL,
  role                 TEXT        NOT NULL
                       CHECK (role IN ('admin', 'dept_admin', 'operator', 'guest')),
  department_id        TEXT,
  station_id           TEXT,
  -- Nullable ON PURPOSE. Mongoose's `default: []` only fires on save, so the
  -- six accounts that predate these fields have no such key at all and Mongo
  -- omits them from the response. NOT NULL DEFAULT '{}' would turn "absent"
  -- into "empty", and every one of those users would silently gain two keys.
  allowed_departments  TEXT[],
  allowed_pages        TEXT[],
  active               BOOLEAN     NOT NULL DEFAULT true,
  extra                JSONB       NOT NULL DEFAULT '{}',
  created_at           TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
--  Production records — one row per station entry, 14 station shapes.
--  Mirrors the Mongo `records` collection one-for-one.
-- ---------------------------------------------------------------------------
CREATE TABLE records (
  id           TEXT        NOT NULL,
  station_key  TEXT        NOT NULL,
  data         JSONB       NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (station_key, id)
);

-- Matches the Mongo indexes: list-by-station and the date-sorted listing.
-- `data->>'date'` is the YYYY-MM-DD string, so DESC ordering is chronological.
CREATE INDEX records_station_date_idx ON records (station_key, (data->>'date') DESC);
-- Backs the per-station `?search=` filters, which regex-match arbitrary keys.
CREATE INDEX records_data_gin ON records USING gin (data jsonb_path_ops);
-- The archived flag lives inside data and is read on nearly every listing.
CREATE INDEX records_archived_idx ON records (station_key, (data->>'archived'));

-- ---------------------------------------------------------------------------
--  Catalogue tables.
-- ---------------------------------------------------------------------------
CREATE TABLE designs (
  id             TEXT        PRIMARY KEY,
  design_number  TEXT        NOT NULL,
  name           TEXT,
  -- Path under /uploads/designs/. The legacy base64 dataURL lives in
  -- image_data and is kept only so old records keep rendering.
  image_url      TEXT,
  image_data     TEXT,
  notes          TEXT,
  extra          JSONB       NOT NULL DEFAULT '{}',
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX designs_number_idx ON designs (design_number);

CREATE TABLE machines (
  id             TEXT        PRIMARY KEY,
  name           TEXT        NOT NULL,
  model          TEXT,
  specs          TEXT,
  purchase_date  TEXT,
  notes          TEXT,
  extra          JSONB       NOT NULL DEFAULT '{}',
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE programs (
  id            TEXT        PRIMARY KEY,
  name          TEXT        NOT NULL,
  program_type  TEXT        NOT NULL DEFAULT 'printing'
                CHECK (program_type IN ('printing', 'dyeing')),
  status        TEXT        NOT NULL DEFAULT 'Active',
  -- [{ id, designNumber, designName, qty, foldingPlan }]
  lines         JSONB       NOT NULL DEFAULT '[]',
  notes         TEXT,
  -- Client-supplied string, distinct from the row's own created_at.
  created_at_client TEXT,
  extra         JSONB       NOT NULL DEFAULT '{}',
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE customers (
  id          TEXT        PRIMARY KEY,
  code        TEXT,
  name        TEXT        NOT NULL,
  type        TEXT,
  phone       TEXT,
  address     TEXT,
  notes       TEXT,
  created_at_client TEXT,
  extra       JSONB       NOT NULL DEFAULT '{}',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
--  Local market store.
--
--  Money is `double precision` rather than numeric because that is exactly
--  what the existing data is — the profiler found these fields stored as a mix
--  of int32 and double in Mongo, and every total in the frontend is computed
--  in JS floats today. Switching to numeric here would make SQL-side sums
--  disagree with the UI. Revisit as a separate, deliberate change.
-- ---------------------------------------------------------------------------
CREATE TABLE store_stockins (
  id                 TEXT        PRIMARY KEY,
  date               TEXT        NOT NULL,
  source             TEXT,
  lot_number         TEXT,
  unit               TEXT,
  fabric_type        TEXT,
  stock_fabric_type  TEXT,
  fabric_state       TEXT,
  design_id          TEXT,          -- Design.id | 'mix' | 'remainder'
  hex_color          TEXT,
  color_name         TEXT,
  roll_lines         JSONB       NOT NULL DEFAULT '[]',
  extra_meters       DOUBLE PRECISION NOT NULL DEFAULT 0,
  qty                DOUBLE PRECISION NOT NULL DEFAULT 0,
  cost_per_meter     DOUBLE PRECISION NOT NULL DEFAULT 0,
  cost_price         DOUBLE PRECISION NOT NULL DEFAULT 0,
  notes              TEXT,
  operator           TEXT,
  extra              JSONB       NOT NULL DEFAULT '{}',
  created_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX store_stockins_date_idx ON store_stockins (date DESC);

CREATE TABLE store_sales (
  id                  TEXT        PRIMARY KEY,
  date                TEXT        NOT NULL,
  customer_id         TEXT        NOT NULL,
  fabric_type         TEXT,
  stock_fabric_type   TEXT,
  fabric_state        TEXT,
  design_id           TEXT,
  hex_color           TEXT,
  color_name          TEXT,
  qty                 DOUBLE PRECISION NOT NULL DEFAULT 0,
  unit                TEXT,
  unit_price          DOUBLE PRECISION NOT NULL DEFAULT 0,
  total_amount        DOUBLE PRECISION NOT NULL DEFAULT 0,
  paid_amount         DOUBLE PRECISION NOT NULL DEFAULT 0,
  payment_method      TEXT,
  invoice_number      TEXT,
  roll_lines          JSONB       NOT NULL DEFAULT '[]',
  extra_meters        DOUBLE PRECISION NOT NULL DEFAULT 0,
  discounts_by_fabric JSONB       NOT NULL DEFAULT '{}',
  notes               TEXT,
  operator            TEXT,
  extra               JSONB       NOT NULL DEFAULT '{}',
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX store_sales_customer_idx ON store_sales (customer_id);
CREATE INDEX store_sales_date_idx ON store_sales (date DESC);

CREATE TABLE store_payments (
  id           TEXT        PRIMARY KEY,
  date         TEXT        NOT NULL,
  customer_id  TEXT        NOT NULL,
  amount       DOUBLE PRECISION NOT NULL DEFAULT 0,
  extra        JSONB       NOT NULL DEFAULT '{}',
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX store_payments_customer_idx ON store_payments (customer_id);

-- ---------------------------------------------------------------------------
--  Cash book. Rows are scoped to their owner at the application layer: a
--  cashier sees only their own ledger. That scoping is preserved here as a
--  plain column plus the index every query uses.
--
--  created_at_client is the client's Date.now() as a number — used purely as a
--  sort tiebreaker, which is why it is not a timestamp.
-- ---------------------------------------------------------------------------
CREATE TABLE cash_tx (
  id                TEXT        PRIMARY KEY,
  owner_id          TEXT,
  date              TEXT        NOT NULL,
  direction         TEXT        NOT NULL DEFAULT 'in'
                    CHECK (direction IN ('in', 'out', 'opening')),
  category          TEXT        NOT NULL DEFAULT '',
  note              TEXT        NOT NULL DEFAULT '',
  sum               DOUBLE PRECISION NOT NULL DEFAULT 0,  -- UZS cash
  usd               DOUBLE PRECISION NOT NULL DEFAULT 0,
  card              DOUBLE PRECISION NOT NULL DEFAULT 0,  -- UZS card
  operator          TEXT        NOT NULL DEFAULT '',
  created_at_client BIGINT,
  extra             JSONB       NOT NULL DEFAULT '{}',
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX cash_tx_owner_date_idx ON cash_tx (owner_id, date DESC);

-- ---------------------------------------------------------------------------
--  Quality & R&D. Six Mongo collections with genuinely different, evolving
--  shapes (fishbone's 6M object, the 5-Whys array, the 8D discipline object),
--  all declared strict:false. One table discriminated by `kind` keeps the
--  route layer as thin as it is today.
-- ---------------------------------------------------------------------------
CREATE TABLE qc_docs (
  id          TEXT        NOT NULL,
  kind        TEXT        NOT NULL
              CHECK (kind IN ('defcode', 'deflog', 'fishbone', 'fivewhy', 'pfmea', 'eightd')),
  data        JSONB       NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (kind, id)
);
CREATE INDEX qc_docs_kind_idx ON qc_docs (kind);

-- ---------------------------------------------------------------------------
--  Soft-delete bin and singleton config.
-- ---------------------------------------------------------------------------
CREATE TABLE trash (
  id          TEXT        PRIMARY KEY,
  type        TEXT        NOT NULL,   -- 'rec_input', 'user', 'design', ...
  record_id   TEXT        NOT NULL,
  item        JSONB       NOT NULL,   -- frozen copy of the original
  deleted_at  TEXT        NOT NULL,
  deleted_by  TEXT        NOT NULL DEFAULT 'system',
  extra       JSONB       NOT NULL DEFAULT '{}',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX trash_type_idx ON trash (type);

CREATE TABLE app_config (
  key         TEXT        PRIMARY KEY,   -- 'numbering', 'prefs', ...
  data        JSONB       NOT NULL DEFAULT '{}',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- The dropdown lists. Singleton in Mongo; a one-row table here, pinned by the
-- CHECK so a second row cannot appear and make "the first document" ambiguous.
CREATE TABLE config_lists (
  id          INTEGER     PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  data        JSONB       NOT NULL DEFAULT '{}',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------
--  Orphaned collections from an earlier version of the app (rams, gazapals,
--  zrelniys, calanderstretchings and a dozen more — about 30 documents in
--  total). Nothing in the current code reads them.
--
--  They are carried over verbatim rather than dropped: they are tiny, and
--  "we deleted the only copy of data nobody could explain" is not a decision
--  to make during a migration. Drop this table once someone confirms they are
--  genuinely dead.
-- ---------------------------------------------------------------------------
CREATE TABLE legacy_docs (
  collection  TEXT        NOT NULL,
  mongo_id    TEXT        NOT NULL,
  doc         JSONB       NOT NULL,
  migrated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (collection, mongo_id)
);

-- ---------------------------------------------------------------------------
--  updated_at maintenance. Mongoose set these via { timestamps: true }; in SQL
--  it has to be a trigger, or every UPDATE in the route layer has to remember.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION touch_updated_at() RETURNS TRIGGER AS $$
BEGIN
  NEW.updated_at = now();
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DO $$
DECLARE t TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'users', 'records', 'designs', 'machines', 'programs', 'customers',
    'store_stockins', 'store_sales', 'store_payments', 'cash_tx',
    'qc_docs', 'trash', 'app_config', 'config_lists'
  ] LOOP
    EXECUTE format(
      'CREATE TRIGGER %I_touch BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION touch_updated_at()',
      t, t);
  END LOOP;
END $$;
