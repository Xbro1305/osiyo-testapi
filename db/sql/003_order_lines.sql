-- ============================================================================
--  003_order_lines.sql — an order is a set of LINES, not a single design.
--
--  WHAT CHANGED AND WHY
--  ────────────────────
--  The first cut assumed one design and one implicit roll length per order:
--  qr_orders carried a `design_number` string and a `planned_rolls` count.
--  Real orders are not like that — one order covers several designs, and the
--  roll length is chosen per design (30 m of one, 50 m of another).
--
--  So the order becomes a header plus lines:
--
--      qr_orders           ORD-2026-042, customer, status
--        qr_order_lines    design A · 30 m · 12 rolls
--                          design B · 50 m ·  8 rolls
--
--  and `planned_rolls` on the header is the SUM of the lines — still the
--  number the loading bay counts against, still exactly the number of codes
--  that get issued. The loading rule is unchanged: 20 codes for 20 rolls, and
--  a 21st roll has nothing to scan.
--
--  This mirrors a shape the codebase already uses: store_stockins.roll_lines
--  is `{length, qty, designId, ...}` per line. Same idea, promoted to a table
--  because roll codes have to point at individual lines.
--
--  DESIGNS COME FROM THE GALLERY
--  ─────────────────────────────
--  `design_id` is the client string id from the designs collection, not a
--  free-text number. `design_number` next to it is a SNAPSHOT of the label at
--  the time the order was written: labels are printed once and live on a roll
--  for months, so what is printed must not change if the gallery entry is
--  later renamed. There is no foreign key for the same reason the rest of this
--  app has none across datastores — designs still live in Mongo until the
--  route migration lands.
-- ============================================================================

CREATE TABLE qr_order_lines (
  id            BIGSERIAL   PRIMARY KEY,
  order_id      BIGINT      NOT NULL REFERENCES qr_orders (id) ON DELETE CASCADE,
  -- Position in the order, 1-based. Drives the order codes are minted in.
  line_index    INTEGER     NOT NULL CHECK (line_index > 0),

  design_id     TEXT,
  design_number TEXT,
  -- Metres per roll on this line. NUMERIC, not integer: half-metre stock is
  -- ordinary, and rounding it silently would misstate the shipment.
  roll_length   NUMERIC(10, 2) CHECK (roll_length IS NULL OR roll_length > 0),
  rolls         INTEGER     NOT NULL CHECK (rolls > 0 AND rolls <= 10000),
  fabric_type   TEXT,
  notes         TEXT,

  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (order_id, line_index)
);

CREATE INDEX qr_order_lines_order_idx ON qr_order_lines (order_id);

-- ---------------------------------------------------------------------------
--  Every roll code belongs to one line, so a scan can answer "which design is
--  this roll?" and the label can print it.
--
--  Nullable because orders created before this migration have codes but no
--  lines. Those keep working: the readers fall back to the header's
--  design_number, which is what they used before.
-- ---------------------------------------------------------------------------
ALTER TABLE roll_codes
  ADD COLUMN line_id BIGINT REFERENCES qr_order_lines (id) ON DELETE CASCADE;

CREATE INDEX roll_codes_line_idx ON roll_codes (line_id);

-- ---------------------------------------------------------------------------
--  planned_rolls must equal the sum of the lines.
--
--  It stays a stored column rather than becoming a view: the immutability
--  guard from 001 keys off it, the loading bay reads it on every scan, and a
--  header without lines (legacy rows) still needs a number. A trigger keeps it
--  honest instead of trusting every future caller to recompute it.
--
--  The recalculation deliberately does NOT run when the order already has
--  codes — 001's lock_planned_rolls would reject the write anyway, and the
--  clearer error comes from the guard on the line table below.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION sync_planned_rolls() RETURNS TRIGGER AS $$
DECLARE
  target BIGINT := COALESCE(NEW.order_id, OLD.order_id);
  total  INTEGER;
BEGIN
  SELECT COALESCE(SUM(rolls), 0) INTO total FROM qr_order_lines WHERE order_id = target;
  -- An order with no lines keeps whatever the header says, so a legacy order
  -- (or one being built line by line) is not forced to 0, which the CHECK on
  -- planned_rolls would reject.
  IF total > 0 THEN
    UPDATE qr_orders SET planned_rolls = total WHERE id = target;
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER qr_order_lines_sync_total
AFTER INSERT OR UPDATE OR DELETE ON qr_order_lines
FOR EACH ROW EXECUTE FUNCTION sync_planned_rolls();

-- ---------------------------------------------------------------------------
--  Lines are frozen once labels exist.
--
--  Codes are printed and stuck on physical rolls. Adding a line afterwards
--  would mean rolls with no code; removing one would mean codes with no roll.
--  Either way the loading count stops matching the truck, which is the exact
--  failure this whole feature exists to prevent — so the database refuses it
--  rather than leaving it to the API layer to remember.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION lock_lines_after_issue() RETURNS TRIGGER AS $$
DECLARE
  target BIGINT := COALESCE(NEW.order_id, OLD.order_id);
  issued INTEGER;
BEGIN
  SELECT count(*) INTO issued FROM roll_codes WHERE order_id = target;
  IF issued > 0 THEN
    RAISE EXCEPTION
      'Order % already has % issued label(s); its lines can no longer be changed',
      target, issued
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER qr_order_lines_locked
BEFORE INSERT OR UPDATE OR DELETE ON qr_order_lines
FOR EACH ROW EXECUTE FUNCTION lock_lines_after_issue();
