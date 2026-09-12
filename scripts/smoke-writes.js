// ============================================================================
//  scripts/smoke-writes.js — exercise every WRITE path on a backend.
//
//    SQL_URL=http://localhost:5102 node scripts/smoke-writes.js
//
//  The differential test only compares reads, because writing to the Mongo
//  side would mean writing to production. So the write paths need their own
//  check: create, read back, update, delete, for each collection shape —
//  plus the two that are not plain CRUD (records archive-batch, and the
//  owner-scoped cash book).
//
//  POINT IT AT A THROWAWAY DATABASE. It creates and deletes rows.
// ============================================================================

import '../load-env.js';
import jwt from 'jsonwebtoken';

const BASE = process.env.SQL_URL || 'http://localhost:5102';
const SUB = process.env.SMOKE_USER_SUB || 'admin';
const token = jwt.sign({ sub: SUB, login: 'smoke', role: 'admin' }, process.env.JWT_SECRET,
  { expiresIn: '20m' });

let pass = 0;
const failures = [];

async function call(method, path, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let json = null;
  try { json = await res.json(); } catch { /* empty body */ }
  return { status: res.status, body: json };
}

function check(name, cond, detail = '') {
  if (cond) { pass++; console.log(`  ok   ${name}`); }
  else { failures.push(`${name} — ${detail}`); console.log(` FAIL  ${name}  ${detail}`); }
}

const uid = () => `smoke_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

// A collection that follows the standard upsert-by-id / delete-by-id shape.
async function crud(label, path, make, mutate) {
  const id = uid();
  const doc = { id, ...make() };

  const created = await call('POST', path, doc);
  check(`${label}: create`, created.status === 200 && created.body?.id === id,
    `status=${created.status} body=${JSON.stringify(created.body)?.slice(0, 90)}`);

  const list = await call('GET', path);
  const rows = Array.isArray(list.body) ? list.body : list.body?.items || [];
  check(`${label}: read back`, rows.some((r) => r.id === id), `${rows.length} rows, id not among them`);

  const patched = { ...doc, ...mutate() };
  const updated = await call('POST', path, patched);
  const [k, v] = Object.entries(mutate())[0];
  check(`${label}: update`, updated.status === 200 && updated.body?.[k] === v,
    `${k}=${JSON.stringify(updated.body?.[k])}`);

  const del = await call('DELETE', `${path}/${id}`);
  const after = await call('GET', path);
  const rows2 = Array.isArray(after.body) ? after.body : after.body?.items || [];
  check(`${label}: delete`, del.status === 200 && !rows2.some((r) => r.id === id));
}

async function main() {
  console.log(`Target: ${BASE}\n`);

  const me = await call('GET', '/api/auth/me');
  check('auth/me resolves the user', me.status === 200 && me.body?.user?.id === SUB,
    `status=${me.status}`);

  await crud('designs', '/api/designs',
    () => ({ designNumber: 'SMOKE-1', notes: 'a' }), () => ({ notes: 'b' }));
  await crud('machines', '/api/machines',
    () => ({ name: 'Smoke machine', model: 'X' }), () => ({ model: 'Y' }));
  await crud('customers', '/api/customers',
    () => ({ name: 'Smoke customer', phone: '1' }), () => ({ phone: '2' }));
  await crud('programs', '/api/programs',
    () => ({ name: 'Smoke program', lines: [{ designNumber: 'A', qty: 1 }] }),
    () => ({ status: 'Done' }));
  await crud('trash', '/api/trash',
    () => ({ type: 'rec_input', recordId: 'x', item: { a: 1 }, deletedAt: '2026-01-01' }),
    () => ({ deletedBy: 'smoke' }));
  await crud('store/sales', '/api/store/sales',
    () => ({ date: '2026-01-01', customerId: 'c1', qty: 10, rollLines: [{ length: 30, qty: 1 }] }),
    () => ({ qty: 20 }));
  await crud('store/stockin', '/api/store/stockin',
    () => ({ date: '2026-01-01', qty: 5, costPerMeter: 1.5 }), () => ({ qty: 7 }));
  await crud('store/payments', '/api/store/payments',
    () => ({ date: '2026-01-01', customerId: 'c1', amount: 100 }), () => ({ amount: 250 }));
  await crud('cash/tx', '/api/cash/tx',
    () => ({ date: '2026-01-01', direction: 'in', sum: 1000, createdAt: Date.now() }),
    () => ({ sum: 2000 }));
  await crud('qc/deflog', '/api/qc/deflog',
    () => ({ date: '2026-01-01', defect: 'stain', qty: 3 }), () => ({ qty: 9 }));

  // ---- records: upsert echoes the payload, and free-form fields survive ----
  const rid = uid();
  const rec = { id: rid, date: '2026-01-02', batchNo: 'SMOKE-B', meters: '4024', weird: { nested: true } };
  const saved = await call('POST', '/api/records/input', rec);
  check('records: create echoes the payload',
    saved.status === 200 && saved.body?.batchNo === 'SMOKE-B' && saved.body?.weird?.nested === true,
    JSON.stringify(saved.body)?.slice(0, 100));

  const found = await call('GET', '/api/records/input?search=SMOKE-B');
  check('records: search finds it',
    Array.isArray(found.body) && found.body.some((r) => r.id === rid),
    `${found.body?.length} rows`);

  const proj = await call('GET', '/api/records/input?fields=batchNo&limit=1000');
  const projRow = (proj.body?.items || []).find((r) => r.id === rid);
  check('records: projection returns only asked-for keys',
    projRow && Object.keys(projRow).sort().join(',') === 'batchNo,id',
    projRow ? Object.keys(projRow).join(',') : 'row not found');

  const arch = await call('POST', '/api/records/input/archive-batch', { ids: [rid] });
  check('records: archive-batch reports one modified',
    arch.status === 200 && arch.body?.modified === 1 && arch.body?.matched === 1,
    JSON.stringify(arch.body));

  const again = await call('POST', '/api/records/input/archive-batch', { ids: [rid] });
  check('records: re-archiving modifies nothing',
    again.body?.modified === 0 && again.body?.matched === 1, JSON.stringify(again.body));

  const unarch = await call('POST', '/api/records/input/archive-batch', { ids: [rid], archived: false });
  check('records: unarchive works', unarch.body?.modified === 1, JSON.stringify(unarch.body));

  const badStation = await call('POST', '/api/records/not_a_station', { id: 'x' });
  check('records: unknown station rejected', badStation.status === 400);

  await call('DELETE', `/api/records/input/${rid}`);
  const gone = await call('GET', '/api/records/input?search=SMOKE-B');
  check('records: delete', !(gone.body || []).some((r) => r.id === rid));

  // ---- singletons ----------------------------------------------------------
  const cfgKey = `smoke_${Date.now()}`;
  const cfgPut = await call('POST', `/api/config/${cfgKey}`, { a: 1 });
  const cfgGet = await call('GET', `/api/config/${cfgKey}`);
  check('config: round-trip', cfgPut.status === 200 && cfgGet.body?.a === 1, JSON.stringify(cfgGet.body));
  const cfgMissing = await call('GET', '/api/config/definitely_absent');
  check('config: unknown key answers null (not 404)',
    cfgMissing.status === 200 && cfgMissing.body === null, `status=${cfgMissing.status}`);

  const listsBefore = await call('GET', '/api/lists');
  const listsPut = await call('POST', '/api/lists', { ...listsBefore.body, smokeList: ['x'] });
  check('lists: round-trip',
    listsPut.status === 200 && Array.isArray(listsPut.body?.smokeList), JSON.stringify(listsPut.body)?.slice(0, 80));
  await call('POST', '/api/lists', listsBefore.body); // restore

  // ---- users: admin-only writes, passcode hashed, never echoed -------------
  const uidUser = uid();
  const created = await call('POST', '/api/users',
    { id: uidUser, name: 'Smoke', login: uidUser, role: 'operator', passcode: 'abcd' });
  check('users: create', created.status === 200 && created.body?.id === uidUser,
    JSON.stringify(created.body)?.slice(0, 100));
  check('users: passcode never returned', created.body && !('passcode' in created.body));

  const noPass = await call('POST', '/api/users',
    { id: uidUser, name: 'Smoke renamed', login: uidUser, role: 'operator' });
  check('users: update without a passcode keeps the account',
    noPass.status === 200 && noPass.body?.name === 'Smoke renamed', JSON.stringify(noPass.body)?.slice(0, 80));
  await call('DELETE', `/api/users/${uidUser}`);

  console.log(`\n${failures.length ? '✗' : '✓'} ${pass} check(s) passed` +
    `${failures.length ? `, ${failures.length} FAILED` : ''}`);
  if (failures.length) for (const f of failures) console.log(`   - ${f}`);
  process.exit(failures.length ? 1 : 0);
}

main().catch((e) => { console.error(e); process.exit(1); });
