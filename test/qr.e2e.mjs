// ============================================================================
//  End-to-end check for the QR roll-labelling / loading module.
//
//  Runs against a REAL PostgreSQL database (TEST_DATABASE_URL), through the
//  REAL routers, with a REAL JWT — nothing is mocked. The point is to prove
//  the property the factory is paying for: a truck cannot take a roll that is
//  not on its manifest, and cannot take the same roll twice.
//
//  Usage:
//    TEST_DATABASE_URL=postgres://localhost/textile_qr_test node test/qr.e2e.mjs
// ============================================================================

import crypto from "node:crypto";

process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
process.env.QR_CODE_SECRET =
  process.env.QR_CODE_SECRET || crypto.randomBytes(32).toString("hex");
process.env.JWT_SECRET =
  process.env.JWT_SECRET || crypto.randomBytes(32).toString("hex");

const { default: express } = await import("express");
const { default: jwt } = await import("jsonwebtoken");
const { default: qrOrdersRoutes } = await import("../routes/qrOrders.js");
const { default: loadingRoutes } = await import("../routes/loading.js");
const { closePool, query } = await import("../db/pool.js");
const { normalizeCode, deriveCode, formatCode, formatSerial } = await import(
  "../services/rollCodes.js"
);

const app = express();
app.use(express.json());
app.use("/api/qr/loading", loadingRoutes);
app.use("/api/qr", qrOrdersRoutes);

const server = app.listen(0);
const base = `http://127.0.0.1:${server.address().port}`;
const TOKEN = jwt.sign(
  { sub: "u1", login: "tester", role: "admin" },
  process.env.JWT_SECRET
);

let failures = 0;
function check(name, cond, extra = "") {
  console.log(
    `${cond ? "  ok  " : " FAIL "} ${name}${cond ? "" : "  → " + extra}`
  );
  if (!cond) failures++;
}

async function api(method, path, body) {
  const res = await fetch(base + path, {
    method,
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${TOKEN}`,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* pdf or empty */
  }
  return { status: res.status, json, text, res };
}

const scan = (sid, code) =>
  api("POST", `/api/qr/loading/sessions/${sid}/scan`, { code });

try {
  // Clean slate so repeated runs are meaningful.
  await query(
    "TRUNCATE scan_rejections, loading_scans, loading_sessions, roll_codes, qr_orders RESTART IDENTITY CASCADE"
  );

  console.log("\n— codes —");
  const ord = await api("POST", "/api/qr/orders", {
    order_no: "ORD-2026-001",
    customer_name: "Acme",
    design_number: "D-771",
    fabric_type: "Cotton Satin",
    planned_rolls: 50,
  });
  check(
    "order created",
    ord.status === 201 && ord.json.planned_rolls === 50,
    JSON.stringify(ord.json)
  );
  const orderId = ord.json.id;

  const issued = await api("POST", `/api/qr/orders/${orderId}/codes`);
  check("exactly 50 codes issued", issued.json.count === 50, issued.json.count);
  check("not flagged as pre-existing", issued.json.alreadyIssued === false);

  const codes = issued.json.codes;
  check(
    "roll_index runs 1..50",
    codes[0].roll_index === 1 && codes[49].roll_index === 50
  );
  // Serials are global and monotonic and are never reused, so they do NOT
  // restart at 1 on a re-run — TRUNCATE ... RESTART IDENTITY does not touch a
  // standalone SEQUENCE. Assert the gap-free run, not the absolute start.
  check(
    "serials are a gap-free run",
    codes.every((c, i) => c.serial === codes[0].serial + i),
    `${codes[0].serial}..${codes[49].serial}`
  );
  check(
    "serials format to 9 digits",
    formatSerial(codes[0].serial).length === 9,
    formatSerial(codes[0].serial)
  );
  check("codes are unique", new Set(codes.map((c) => c.code)).size === 50);
  check(
    "code is opaque, not the serial",
    !codes[0].code.includes(String(codes[0].serial).padStart(9, "0")),
    codes[0].code
  );
  check(
    "code derivation is reproducible",
    deriveCode(codes[0].serial) === codes[0].code
  );

  const again = await api("POST", `/api/qr/orders/${orderId}/codes`);
  check(
    "re-issuing is idempotent",
    again.json.count === 50 && again.json.alreadyIssued === true
  );

  const total = await query(
    "SELECT count(*)::int AS n FROM roll_codes WHERE order_id = $1",
    [orderId]
  );
  check(
    "still exactly 50 rows in the table",
    total.rows[0].n === 50,
    total.rows[0].n
  );

  console.log("\n— label sheet —");
  const pdf = await api("GET", `/api/qr/orders/${orderId}/labels.pdf`);
  const isPdf = pdf.text.startsWith("%PDF-");
  check("PDF renders", pdf.status === 200 && isPdf, pdf.text.slice(0, 60));
  check(
    "PDF has 5 pages for 50 labels",
    (pdf.text.match(/\/Type\s*\/Page[^s]/g) || []).length === 5,
    (pdf.text.match(/\/Type\s*\/Page[^s]/g) || []).length
  );

  console.log("\n— normalisation —");
  const c0 = codes[0].code;
  check("dashed form normalises back", normalizeCode(formatCode(c0)) === c0);
  check(
    "lowercase + spaces normalise",
    normalizeCode(` ${c0.toLowerCase()} `) === c0
  );
  check("garbage rejected without a query", normalizeCode("hello") === null);

  console.log("\n— a second order, to test cross-contamination —");
  const other = await api("POST", "/api/qr/orders", {
    order_no: "ORD-2026-002",
    planned_rolls: 5,
  });
  await api("POST", `/api/qr/orders/${other.json.id}/codes`);
  const otherCodes = (await api("GET", `/api/qr/orders/${other.json.id}`)).json
    .codes;

  console.log("\n— loading —");
  const sess = await api("POST", "/api/qr/loading/sessions", {
    order_id: orderId,
    vehicle: "01 A 123 BC",
    driver: "Rustam",
  });
  check("session opened", sess.status === 201, JSON.stringify(sess.json));
  const sid = sess.json.session.id;

  const s1 = await scan(sid, codes[0].code);
  check(
    "first scan accepted",
    s1.json.ok === true && s1.json.result === "accepted",
    JSON.stringify(s1.json)
  );
  check(
    "progress reads 1 of 50",
    s1.json.progress.scanned === 1 && s1.json.progress.total === 50
  );

  await scan(sid, formatCode(codes[1].code)); // dashed, as a human would type
  const s3 = await scan(sid, codes[2].code.toLowerCase());
  check(
    "progress reads 3 of 50",
    s3.json.progress.scanned === 3,
    JSON.stringify(s3.json.progress)
  );

  const dup = await scan(sid, codes[0].code);
  check(
    "double-scan rejected",
    dup.json.ok === false && dup.json.result === "duplicate",
    JSON.stringify(dup.json)
  );
  check(
    "double-scan did NOT move the counter",
    dup.json.progress.scanned === 3,
    dup.json.progress.scanned
  );

  const wrong = await scan(sid, otherCodes[0].code);
  check(
    "roll from another order rejected",
    wrong.json.result === "wrong_order",
    JSON.stringify(wrong.json)
  );
  check(
    "rejection names the real order",
    wrong.json.belongsToOrderNo === "ORD-2026-002"
  );
  check(
    "wrong-order scan did NOT move the counter",
    wrong.json.progress.scanned === 3
  );

  const unknown = await scan(sid, "ZZZZZZZZZZ");
  check(
    "unknown label rejected",
    unknown.json.result === "unknown_code",
    JSON.stringify(unknown.json)
  );
  const junk = await scan(sid, "not-a-code");
  check(
    "unreadable input rejected",
    junk.json.result === "unreadable",
    JSON.stringify(junk.json)
  );

  console.log("\n— concurrency: two phones, same roll, same instant —");
  const race = await Promise.all([
    scan(sid, codes[3].code),
    scan(sid, codes[3].code),
  ]);
  const accepted = race.filter((r) => r.json.ok).length;
  check(
    "exactly one of two racing scans counted",
    accepted === 1,
    `accepted=${accepted}`
  );
  const after = await api("GET", `/api/qr/loading/sessions/${sid}`);
  check(
    "counter is 4, not 5",
    after.json.progress.scanned === 4,
    after.json.progress.scanned
  );

  console.log("\n— closing —");
  const early = await api("POST", `/api/qr/loading/sessions/${sid}/close`);
  check(
    "incomplete close refused",
    early.status === 409,
    `${early.status} ${JSON.stringify(early.json)}`
  );

  for (const c of codes.slice(4)) await scan(sid, c.code);
  const full = await api("GET", `/api/qr/loading/sessions/${sid}`);
  check(
    "all 50 scanned",
    full.json.progress.scanned === 50 && full.json.progress.remaining === 0,
    JSON.stringify(full.json.progress)
  );
  check(
    'nothing left in "missing"',
    full.json.missing.length === 0,
    full.json.missing.length
  );

  const closed = await api("POST", `/api/qr/loading/sessions/${sid}/close`);
  check(
    "complete close succeeds",
    closed.json.closed === true && closed.json.complete === true
  );

  const ordAfter = await query("SELECT status FROM qr_orders WHERE id = $1", [
    orderId,
  ]);
  check(
    "order marked shipped",
    ordAfter.rows[0].status === "shipped",
    ordAfter.rows[0].status
  );
  const loaded = await query(
    `SELECT count(*)::int AS n FROM roll_codes WHERE order_id=$1 AND status='loaded'`,
    [orderId]
  );
  check(
    "all 50 rolls marked loaded",
    loaded.rows[0].n === 50,
    loaded.rows[0].n
  );

  const afterClose = await scan(sid, codes[0].code);
  check(
    "scanning a closed session rejected",
    afterClose.json.result === "session_closed",
    JSON.stringify(afterClose.json)
  );

  console.log("\n— a shipped roll cannot ride again —");
  const sess2 = await api("POST", "/api/qr/loading/sessions", {
    order_id: other.json.id,
  });
  const reride = await scan(sess2.json.session.id, codes[0].code);
  check(
    "already-shipped roll rejected on a new truck",
    ["wrong_order", "already_shipped"].includes(reride.json.result),
    JSON.stringify(reride.json)
  );

  console.log("\n— partial load, then a second truck for the same order —");
  // This is the only path that reaches `already_shipped`: a roll loaded on an
  // earlier truck for THIS order. (A roll from a DIFFERENT order is caught one
  // step earlier as `wrong_order`, which is why the check above sees that.)
  const part = await api("POST", "/api/qr/orders", {
    order_no: "ORD-2026-003",
    planned_rolls: 3,
  });
  const partCodes = (await api("POST", `/api/qr/orders/${part.json.id}/codes`))
    .json.codes;
  const ps1 = (
    await api("POST", "/api/qr/loading/sessions", { order_id: part.json.id })
  ).json.session.id;
  await scan(ps1, partCodes[0].code);
  const forced = await api("POST", `/api/qr/loading/sessions/${ps1}/close`, {
    force: true,
    reason: "truck full, rest goes tomorrow",
  });
  check(
    "force-close with a reason succeeds",
    forced.json.closed === true && forced.json.complete === false,
    JSON.stringify(forced.json)
  );

  const partStatus = await query(
    `SELECT status, count(*)::int AS n FROM roll_codes WHERE order_id=$1 GROUP BY status ORDER BY status`,
    [part.json.id]
  );
  check(
    "only the scanned roll became loaded",
    JSON.stringify(partStatus.rows) ===
      '[{"status":"issued","n":2},{"status":"loaded","n":1}]',
    JSON.stringify(partStatus.rows)
  );

  const ps2 = (
    await api("POST", "/api/qr/loading/sessions", { order_id: part.json.id })
  ).json.session.id;
  const reload = await scan(ps2, partCodes[0].code);
  check(
    "roll from yesterday’s truck rejected",
    reload.json.result === "already_shipped",
    JSON.stringify(reload.json)
  );
  const stillGood = await scan(ps2, partCodes[1].code);
  check(
    "the rolls left behind are still loadable",
    stillGood.json.ok === true,
    JSON.stringify(stillGood.json)
  );

  console.log("\n— audit trail —");
  const rej = await query(
    "SELECT reason, count(*)::int AS n FROM scan_rejections GROUP BY reason ORDER BY reason"
  );
  const reasons = Object.fromEntries(rej.rows.map((r) => [r.reason, r.n]));
  // `duplicate` is deliberately NOT recorded: an operator scanning the same
  // roll twice is routine and harmless, and logging it would bury the entries
  // that actually matter.
  check(
    "unknown labels recorded",
    reasons.unknown_code === 1,
    JSON.stringify(reasons)
  );
  check(
    "wrong-order attempts recorded",
    reasons.wrong_order === 2,
    JSON.stringify(reasons)
  );
  check(
    "unreadable input recorded",
    reasons.unreadable === 1,
    JSON.stringify(reasons)
  );
  check(
    "already-shipped attempt recorded",
    reasons.already_shipped === 1,
    JSON.stringify(reasons)
  );
  check(
    "force-close recorded with its reason",
    reasons.force_closed === 1,
    JSON.stringify(reasons)
  );
  check(
    "routine double-scan NOT logged as a rejection",
    reasons.duplicate === undefined,
    JSON.stringify(reasons)
  );
  console.log("   ", rej.rows.map((r) => `${r.reason}=${r.n}`).join("  "));
} catch (err) {
  console.error("\nTest crashed:", err);
  failures++;
} finally {
  server.close();
  await closePool();
}

console.log(
  failures ? `\n✗ ${failures} check(s) FAILED\n` : "\n✓ All checks passed\n"
);
process.exit(failures ? 1 : 0);
