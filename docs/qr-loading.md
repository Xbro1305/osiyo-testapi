# Roll QR codes & loading control

## The problem

The factory deliberately prints more fabric than an order needs, because defects
only surface at the last station. The surplus rolls end up on the same pallets at
the loading bay. On one shipment **42 surplus rolls went onto the truck and the
overload cost $10,000** in penalties. Smaller overloads happen regularly.

## The idea

An order for N rolls gets **exactly N codes — never more, never fewer.**

The code pool *is* the shipping manifest. A surplus roll carries no label, so
there is nothing to scan it with, and the loader cannot reach N+1 by accident.
Every roll is scanned as it goes on the truck and the screen shows a live count
(`3 / 50`). Pallets are not labelled — only rolls.

## What is on a label

```
┌──────────────┬────────────────────┐
│              │   3 / 50           │   ← count, readable across the bay
│   ▓▓ QR ▓▓   │   K4M2P-8QTVX      │   ← the code, typeable if the QR is scuffed
│              │   No. 000 000 003  │   ← 9-digit serial, for audit
│              │   Order ORD-2026-1 │
└──────────────┴────────────────────┘
```

The **QR contains only the code** — no URL, no JSON. Scanning therefore only
means something inside the app: the in-page camera, or a hardware scanner typing
into the code field.

### Why the QR does not carry the serial

Serials are sequential by requirement (`000 000 001`, `000 000 002`, …). If the
QR carried the serial, a valid-looking label for a roll that was never ordered
could be produced by incrementing — and a surplus roll with a plausible label is
exactly the failure this system exists to prevent.

So the code is derived from the serial with a keyed hash:

```
code = base32_crockford( HMAC-SHA256(QR_CODE_SECRET, "roll:<serial>:0") )[0..10]
```

Without `QR_CODE_SECRET` you cannot produce a code that resolves. The derivation
is deterministic, so codes are reproducible from the serial if the table is ever
rebuilt.

The alphabet is Crockford base32 — no `I`, `L`, `O` or `U`. That kills the
`1`/`I`/`L` and `0`/`O` confusions when someone reads a smudged label aloud, and
the scan endpoint normalises those substitutions anyway.

## Where the guarantees live

Not in the JavaScript. Every invariant is enforced by PostgreSQL, so no
application bug or manual `INSERT` can break it:

| Guarantee | Mechanism |
|---|---|
| Never more codes than the order plans | `roll_codes_guard` trigger |
| The plan cannot change after codes are printed | `qr_orders_lock_plan` trigger |
| No duplicate roll index within an order | `UNIQUE (order_id, roll_index)` |
| One roll counted once per truck | `UNIQUE (session_id, roll_code_id)` |
| Two phones cannot both count the 50th roll | `SELECT … FOR UPDATE` on the session row |
| Two parallel counters for one order | partial `UNIQUE INDEX … WHERE status = 'open'` |

## Setup

```bash
# 1. Point at a Postgres database
echo 'DATABASE_URL=postgres://localhost/textile_qr' >> .env

# 2. Generate the label secret. CHANGING IT LATER INVALIDATES EVERY PRINTED LABEL.
node -e "console.log('QR_CODE_SECRET=' + require('crypto').randomBytes(32).toString('hex'))" >> .env

# 3. Create the schema
npm run db:migrate
```

If `DATABASE_URL` is absent the module is simply disabled: its routes answer
`503` with an explanation and every existing Mongo route keeps working. The
server still starts.

## API

All routes require `Authorization: Bearer <token>`, same as the rest of the API.

### Orders and labels

| Method | Path | Purpose |
|---|---|---|
| `GET` | `/api/qr/orders` | List orders with issued / loaded counts |
| `POST` | `/api/qr/orders` | Create. Body: `order_no`, `planned_rolls`, optional `customer_name`, `design_number`, `fabric_type`, `notes` |
| `GET` | `/api/qr/orders/:id` | Order plus its codes |
| `POST` | `/api/qr/orders/:id/codes` | Mint exactly `planned_rolls` codes. **Idempotent** — a second call returns the same set |
| `GET` | `/api/qr/orders/:id/labels.pdf` | A4 sheet, 10 labels per page, in roll order |
| `GET` | `/api/qr/codes/:code` | "What is this roll?", outside any session |

### Loading

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/api/qr/loading/sessions` | Open (or join) the session for an order. Body: `order_id`, optional `vehicle`, `driver` |
| `GET` | `/api/qr/loading/sessions/:id` | Live state: progress, scans, what is still missing, rejections |
| `POST` | `/api/qr/loading/sessions/:id/scan` | **The one that matters.** Body: `{ code }` |
| `DELETE` | `/api/qr/loading/sessions/:id/scans/:rollCodeId` | Un-count a roll taken back off the truck |
| `POST` | `/api/qr/loading/sessions/:id/close` | Close. Incomplete requires `{ force: true, reason }` |
| `POST` | `/api/qr/loading/sessions/:id/abort` | Discard the session; nothing is marked loaded |

### The scan response

`POST /scan` returns **200 for every scan it evaluated**, including rejections,
with the verdict in `result`. A rejected scan is a *business* outcome, not a
transport failure — the scanner screen has to render "wrong order, do not load"
as a normal screen. Non-2xx is reserved for a malformed request.

```jsonc
// accepted
{ "ok": true, "result": "accepted", "message": "Load it.",
  "roll": { "serial": 3, "code": "K4M2P8QTVX", "roll_index": 3 },
  "progress": { "scanned": 3, "total": 50, "remaining": 47 } }
```

| `result` | Meaning | Screen |
|---|---|---|
| `accepted` | On the manifest, first time | green, counter advances |
| `duplicate` | Already on this truck | amber — harmless, counter does **not** move |
| `wrong_order` | Belongs to another order (names it) | **red — do not load** |
| `unknown_code` | Not in the system | **red — do not load** |
| `already_shipped` | Went out on an earlier truck | **red — do not load** |
| `void` | Label was voided | **red — do not load** |
| `unreadable` | Not a roll-code format at all | grey — rescan |
| `session_closed` | Load is finished or aborted | grey |

Every rejection is written to `scan_rejections` with the raw code and the user.
"Someone tried to put a roll from order X on order Y's truck" is precisely the
signal that used to be invisible.

## Testing

```bash
createdb textile_qr_test
TEST_DATABASE_URL=postgres://localhost/textile_qr_test node test/qr.e2e.mjs
```

Runs against a real database through the real routers with a real JWT — nothing
mocked. It proves the count cannot overshoot, including a concurrency case where
two phones scan the same roll at the same instant.

## Not built yet

* **The scanner page.** The API is ready; the phone/tablet UI that drives it is
  the next piece.
* **Linking codes to production records.** Today a code is bound to an order, not
  to a specific physical roll from folding. Binding them at the folding station
  would let a scan also report meters and grade.
* **Offline scanning.** The current design assumes the loading bay has network.
