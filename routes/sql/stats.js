// ============================================================================
//  routes/sql/stats.js — the home dashboard's single round trip, on SQL.
//
//  COERCION IS THE WHOLE PROBLEM HERE
//  ──────────────────────────────────
//  The Mongo pipeline summed with
//      $convert: { input: { $ifNull: [field, 0] }, to: 'double',
//                  onError: 0, onNull: 0 }
//  which matters because the quantities in `records.data` are STRINGS coming
//  straight off HTML inputs: "4024", but also "", "0 " with a trailing space,
//  and occasionally junk. Mongo turned anything it could not parse into 0 and
//  carried on.
//
//  Postgres has no such forgiveness: `('' )::double precision` raises and
//  aborts the whole statement. So every sum goes through a regex guard that
//  reproduces "parse it if it looks like a number, otherwise contribute 0".
//
//  A DELIBERATE BUG-FOR-BUG MATCH
//  ──────────────────────────────
//  STATION_KEYS below is 16 entries and omits `ombor_in` / `ombor_out`, even
//  though records.js accepts 18 and the warehouse has 140 rows between them.
//  The Mongo route has the same 16 (its own comment claims the list is kept
//  aligned with records.js — it is not), so the dashboard has never counted
//  Ombor. Reproducing that keeps this endpoint byte-identical during the
//  switch. It is listed as a follow-up rather than fixed here, because fixing
//  it changes numbers on screen and that is a separate, visible change.
// ============================================================================

import express from 'express';

import { authenticate } from '../../middleware/auth.js';
import { query } from '../../db/pool.js';

const router = express.Router();
router.use(authenticate);

// See the note above before "fixing" this list.
const STATION_KEYS = [
  'gray_store', 'gray_out',
  'input', 'bleach', 'dyeing', 'batching',
  'printing', 'curing', 'finishing', 'calendering', 'folding',
  'dispatch_in', 'dispatch_out',
  'maintenance', 'breakdown', 'dailycheck',
];

const SUM_FIELDS = {
  input: ['meters'],
  printing: ['printedQty'],
  finishing: ['finishedQty'],
  calendering: ['qty'],
  folding: ['totalMeters', 'firstQty', 'secondQty', 'rejectQty', 'incompleteQty'],
  dispatch_out: ['qty'],
};

// "Parse it if it looks like a number, otherwise 0" — the SQL equivalent of
// Mongo's $convert with onError/onNull both 0. The regex accepts an optional
// sign, digits, and an optional fractional part, with surrounding whitespace
// trimmed first so "0 " behaves the way the data expects.
function numExpr(jsonPath) {
  return `CASE WHEN btrim(${jsonPath}) ~ '^-?[0-9]+(\\.[0-9]+)?$'
               THEN btrim(${jsonPath})::double precision ELSE 0 END`;
}

async function sumsFor(stationKey, fields, range) {
  const params = [stationKey];
  let where = 'station_key = $1';
  if (range) {
    params.push(range.from, range.to);
    where += ` AND data->>'date' >= $2 AND data->>'date' <= $3`;
  }
  const selects = fields
    .map((f, i) => `COALESCE(SUM(${numExpr(`data->>'${f}'`)}), 0) AS f${i}`)
    .join(', ');

  const { rows } = await query(`SELECT ${selects} FROM records WHERE ${where}`, params);
  const out = {};
  fields.forEach((f, i) => { out[f] = Number(rows[0][`f${i}`]) || 0; });
  return out;
}

router.get('/', async (_req, res) => {
  try {
    // Current calendar month by the server clock, exactly as the Mongo route
    // computed it.
    const today = new Date();
    const yyyy = today.getFullYear();
    const mm = String(today.getMonth() + 1).padStart(2, '0');
    const lastDay = new Date(yyyy, today.getMonth() + 1, 0).getDate();
    const monthRange = {
      from: `${yyyy}-${mm}-01`,
      to: `${yyyy}-${mm}-${String(lastDay).padStart(2, '0')}`,
    };

    const [
      stationCounts, sumEntries, monthSumEntries, tallies, stockInAgg, salesAgg, paymentsAgg,
    ] = await Promise.all([
      // One grouped query instead of 16 counts.
      query(
        `SELECT station_key, count(*)::int AS n FROM records
          WHERE station_key = ANY($1) GROUP BY station_key`,
        [STATION_KEYS],
      ),
      Promise.all(Object.entries(SUM_FIELDS).map(([k, f]) => sumsFor(k, f).then((s) => [k, s]))),
      Promise.all(Object.entries(SUM_FIELDS).map(([k, f]) => sumsFor(k, f, monthRange).then((s) => [k, s]))),
      query(
        `SELECT
           (SELECT count(*)::int FROM customers)      AS customers,
           (SELECT count(*)::int FROM store_sales)    AS sales,
           (SELECT count(*)::int FROM store_payments) AS payments,
           (SELECT count(*)::int FROM store_stockins) AS "stockIn",
           (SELECT count(*)::int FROM designs)        AS designs,
           (SELECT count(*)::int FROM machines)       AS machines,
           (SELECT count(*)::int FROM programs)       AS programs`,
      ),
      // These columns are already double precision, so no coercion guard is
      // needed — the migration did that work once.
      query(
        `SELECT COALESCE(SUM(qty), 0) AS "stockInQty",
                COALESCE(SUM(qty * cost_per_meter), 0) AS "stockInCost"
           FROM store_stockins`,
      ),
      query(
        `SELECT COALESCE(SUM(qty), 0)          AS "salesQty",
                COALESCE(SUM(total_amount), 0) AS "salesValue",
                COALESCE(SUM(paid_amount), 0)  AS "paidAmount"
           FROM store_sales`,
      ),
      query(`SELECT COALESCE(SUM(amount), 0) AS "paymentsTotal" FROM store_payments`),
    ]);

    // Stations with no rows must still appear, as 0 — countDocuments returned
    // 0 for them, whereas GROUP BY simply omits them.
    const counts = Object.fromEntries(STATION_KEYS.map((k) => [k, 0]));
    for (const r of stationCounts.rows) counts[r.station_key] = r.n;

    const sums = Object.fromEntries(sumEntries);
    const monthSums = Object.fromEntries(monthSumEntries);
    const t = tallies.rows[0];

    res.json({
      counts,
      sums,
      monthSums,
      customers: t.customers,
      sales: t.sales,
      payments: t.payments,
      stockIn: t.stockIn,
      designs: t.designs,
      machines: t.machines,
      programs: t.programs,
      storeTotals: {
        stockInQty: Number(stockInAgg.rows[0].stockInQty) || 0,
        stockInCost: Number(stockInAgg.rows[0].stockInCost) || 0,
        salesQty: Number(salesAgg.rows[0].salesQty) || 0,
        salesValue: Number(salesAgg.rows[0].salesValue) || 0,
        paidAmount: Number(salesAgg.rows[0].paidAmount) || 0,
        paymentsTotal: Number(paymentsAgg.rows[0].paymentsTotal) || 0,
      },
    });
  } catch (err) {
    console.error('Stats error:', err);
    res.status(500).json({ error: 'Server error' });
  }
});

export default router;
