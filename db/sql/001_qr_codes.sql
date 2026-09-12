-- ============================================================================
--  001_qr_codes.sql — roll QR codes and loading control.
--
--  THE PROBLEM THIS SOLVES
--  ───────────────────────
--  The factory deliberately prints more fabric than the order needs, because
--  defects only surface at the last station. The surplus ends up on the same
--  pallets at the loading bay. On one shipment 42 surplus rolls went onto the
--  truck and the overload cost $10,000 in penalties.
--
--  THE INVARIANT THAT FIXES IT
--  ───────────────────────────
--  An order for N rolls gets EXACTLY N codes — never more, never fewer.
--  The code pool IS the shipping manifest. A surplus roll carries no label,
--  so there is physically nothing to scan it with, and the loader cannot
--  reach N+1 by accident.
--
--  Everything below exists to make that invariant impossible to violate,
--  including by a bug in the application layer:
--    * issue_roll_codes_guard  — blocks a code whose index exceeds the plan
--    * lock_planned_rolls      — blocks changing the plan after codes exist
--    * unique (order_id, roll_index) — blocks a duplicate index
--    * unique (session_id, roll_code_id) — blocks counting a roll twice
-- ============================================================================

-- ---------------------------------------------------------------------------
--  Serial numbers. 9 digits, global and monotonic across all orders, exactly
--  as specified (000 000 001, 000 000 002, ...). NO CYCLE plus the MAXVALUE
--  means the sequence errors out rather than silently wrapping to 1 and
--  minting a duplicate serial — at ~500 rolls/day that is 5000 years away.
-- ---------------------------------------------------------------------------
CREATE SEQUENCE roll_serial_seq
  START WITH 1
  INCREMENT BY 1
  MINVALUE 1
  MAXVALUE 999999999
  NO CYCLE;

-- ---------------------------------------------------------------------------
--  Orders. Created when the request is formulated on the site; codes are
--  issued against it afterwards.
-- ---------------------------------------------------------------------------
CREATE TABLE qr_orders (
  id             BIGSERIAL PRIMARY KEY,
  order_no       TEXT        NOT NULL UNIQUE,
  customer_name  TEXT,
  design_number  TEXT,
  fabric_type    TEXT,
  -- How many rolls the customer ordered. This is the number the loading bay
  -- counts against, and the number of codes that will be minted.
  planned_rolls  INTEGER     NOT NULL CHECK (planned_rolls > 0 AND planned_rolls <= 10000),
  notes          TEXT,
  status         TEXT        NOT NULL DEFAULT 'draft'
                 CHECK (status IN ('draft', 'codes_issued', 'loading', 'shipped', 'cancelled')),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  created_by     TEXT
);

CREATE INDEX qr_orders_status_idx ON qr_orders (status);

-- ---------------------------------------------------------------------------
--  One row per roll the order requires. `code` is what the QR actually
--  carries — an opaque string derived from `serial`, so a label cannot be
--  forged by guessing the next number. `serial` is kept for human-readable
--  audit and because the derivation is reproducible from it.
-- ---------------------------------------------------------------------------
CREATE TABLE roll_codes (
  id          BIGSERIAL   PRIMARY KEY,
  serial      BIGINT      NOT NULL UNIQUE,
  code        TEXT        NOT NULL UNIQUE,
  order_id    BIGINT      NOT NULL REFERENCES qr_orders (id) ON DELETE CASCADE,
  -- 1..planned_rolls. Printed on the label as "3 / 50" so the loader has a
  -- sanity check that does not depend on a screen.
  roll_index  INTEGER     NOT NULL CHECK (roll_index > 0),
  status      TEXT        NOT NULL DEFAULT 'issued'
              CHECK (status IN ('issued', 'loaded', 'void')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (order_id, roll_index)
);

CREATE INDEX roll_codes_order_idx ON roll_codes (order_id);

-- Guard: a code may never be issued beyond the order's planned roll count.
-- This is the "ни больше" half of the invariant, enforced in the database so
-- that no application bug or manual INSERT can break it.
CREATE OR REPLACE FUNCTION issue_roll_codes_guard() RETURNS TRIGGER AS $$
DECLARE
  planned INTEGER;
BEGIN
  SELECT planned_rolls INTO planned FROM qr_orders WHERE id = NEW.order_id;
  IF planned IS NULL THEN
    RAISE EXCEPTION 'order % does not exist', NEW.order_id;
  END IF;
  IF NEW.roll_index > planned THEN
    RAISE EXCEPTION
      'roll_index % exceeds planned_rolls % for order %',
      NEW.roll_index, planned, NEW.order_id;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER roll_codes_guard
  BEFORE INSERT OR UPDATE ON roll_codes
  FOR EACH ROW EXECUTE FUNCTION issue_roll_codes_guard();

-- Guard: once codes exist, the plan is frozen. Raising planned_rolls after
-- printing would let someone mint extra labels for an order already on the
-- floor — exactly the hole this whole feature closes.
CREATE OR REPLACE FUNCTION lock_planned_rolls() RETURNS TRIGGER AS $$
DECLARE
  issued INTEGER;
BEGIN
  IF NEW.planned_rolls <> OLD.planned_rolls THEN
    SELECT count(*) INTO issued FROM roll_codes WHERE order_id = OLD.id;
    IF issued > 0 THEN
      RAISE EXCEPTION
        'cannot change planned_rolls on order % — % code(s) already issued',
        OLD.id, issued;
    END IF;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER qr_orders_lock_plan
  BEFORE UPDATE ON qr_orders
  FOR EACH ROW EXECUTE FUNCTION lock_planned_rolls();

-- ---------------------------------------------------------------------------
--  Loading sessions. One truck = one order (confirmed with the factory), so a
--  session points at exactly one order.
-- ---------------------------------------------------------------------------
CREATE TABLE loading_sessions (
  id         BIGSERIAL   PRIMARY KEY,
  order_id   BIGINT      NOT NULL REFERENCES qr_orders (id) ON DELETE CASCADE,
  status     TEXT        NOT NULL DEFAULT 'open'
             CHECK (status IN ('open', 'closed', 'aborted')),
  vehicle    TEXT,
  driver     TEXT,
  opened_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  opened_by  TEXT,
  closed_at  TIMESTAMPTZ,
  closed_by  TEXT
);

-- At most one OPEN session per order — two loaders working the same order on
-- two phones must share one counter, otherwise each sees "25 of 50" and the
-- truck takes 100 rolls.
CREATE UNIQUE INDEX loading_sessions_one_open_idx
  ON loading_sessions (order_id)
  WHERE status = 'open';

-- ---------------------------------------------------------------------------
--  Accepted scans. The UNIQUE constraint is what makes a double-scan of the
--  same roll a harmless no-op instead of an extra unit on the counter.
-- ---------------------------------------------------------------------------
CREATE TABLE loading_scans (
  id            BIGSERIAL   PRIMARY KEY,
  session_id    BIGINT      NOT NULL REFERENCES loading_sessions (id) ON DELETE CASCADE,
  roll_code_id  BIGINT      NOT NULL REFERENCES roll_codes (id),
  scanned_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  scanned_by    TEXT,
  UNIQUE (session_id, roll_code_id)
);

CREATE INDEX loading_scans_session_idx ON loading_scans (session_id);

-- ---------------------------------------------------------------------------
--  Rejected scans. Kept deliberately: "someone tried to load a roll belonging
--  to order X onto order Y's truck" is exactly the signal that used to be
--  invisible and cost $10,000. raw_code is stored as scanned so an unknown or
--  damaged label can be investigated later.
-- ---------------------------------------------------------------------------
CREATE TABLE scan_rejections (
  id          BIGSERIAL   PRIMARY KEY,
  session_id  BIGINT      REFERENCES loading_sessions (id) ON DELETE CASCADE,
  raw_code    TEXT        NOT NULL,
  reason      TEXT        NOT NULL,
  detail      TEXT,
  rejected_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  rejected_by TEXT
);

CREATE INDEX scan_rejections_session_idx ON scan_rejections (session_id);
