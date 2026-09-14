-- ============================================================================
--  004_line_delete_guard.sql — a BEFORE DELETE trigger was cancelling the
--  delete instead of allowing it.
--
--  THE BUG
--  -------
--  003 guards qr_order_lines with lock_lines_after_issue(), a BEFORE
--  INSERT/UPDATE/DELETE trigger that raises once the order has roll codes. It
--  ends with `RETURN NEW`.
--
--  In a BEFORE DELETE trigger NEW is NULL, and a row-level BEFORE trigger that
--  returns NULL SILENTLY CANCELS the operation. So every delete of an order
--  line did nothing at all — no error, no row removed, `DELETE 0`. It went
--  unnoticed because until now nothing ever deleted a line: the only writer
--  was order creation.
--
--  Editing an order needs it. The edit replaces the lines wholesale (delete,
--  then re-insert from index 1), and with deletes being dropped on the floor
--  the re-insert collided with the surviving rows on UNIQUE (order_id,
--  line_index) — surfacing as "an order with that order_no already exists",
--  because that is what the API maps a unique violation to.
--
--  THE FIX
--  -------
--  `RETURN COALESCE(NEW, OLD)` — NEW for insert and update, OLD for delete,
--  which is what lets the delete through. The guard itself is unchanged: an
--  order with issued codes still refuses every one of the three operations,
--  and refuses them loudly.
--
--  Nothing else in the schema uses this pattern; 003's other trigger function
--  (sync_planned_rolls) returns NULL from an AFTER trigger, where the return
--  value is ignored.
-- ============================================================================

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
  -- NEW on INSERT/UPDATE, OLD on DELETE. Returning NEW here (as 003 did)
  -- returns NULL on a delete, which cancels it without a word.
  RETURN COALESCE(NEW, OLD);
END;
$$ LANGUAGE plpgsql;
