# Textile Backend (v2 — JWT + bcrypt)

Production backend for the OSIYO HOME textile production tracker.

## Stack

- Node 18+ / Express
- MongoDB (Atlas in production, local for dev)
- JWT for stateless auth
- bcryptjs for password hashing

## Setup

```bash
# 1. Install
npm install

# 2. Copy env template and fill in values
cp .env.example .env
#    - Set MONGODB_URI (Atlas or local)
#    - Set JWT_SECRET (long random string)
#    - Optional: CORS_ORIGINS (comma-separated frontend URLs)

# 3. Seed the database (creates default admin + lists)
npm run seed

# 4. If you have an existing DB with PLAINTEXT passcodes from the v1 backend,
#    hash them in place with:
npm run migrate-passwords

# 5. Start
npm start
# or in dev with auto-reload
npm run dev
```

## Routes

All routes (except `POST /api/auth/login` and `GET /api/health`) require:
```
Authorization: Bearer <token>
```

### Auth
- `POST /api/auth/login` — body `{ login, passcode }` → `{ token, user }`
- `GET  /api/auth/me` — returns current user from token (used to re-hydrate on page reload)

### CRUD endpoints
- `GET/POST/DELETE /api/users[/:id]` — write requires admin
- `GET/POST       /api/lists` — singleton dropdown lists
- `GET/POST/DELETE /api/designs[/:id]`
- `GET/POST/DELETE /api/machines[/:id]`
- `GET/POST/DELETE /api/programs[/:id]`
- `GET/POST/DELETE /api/customers[/:id]`
- `GET/POST/DELETE /api/store/sales[/:id]`
- `GET/POST/DELETE /api/store/payments[/:id]`
- `GET/POST/DELETE /api/store/stockin[/:id]`
- `GET/POST       /api/config/:key` — singleton config (e.g. 'numbering', 'prefs')
- `GET/POST/DELETE /api/trash[/:id]`
- `GET/POST/DELETE /api/records/:stationKey[/:id]` — generic per-station records

### Valid stationKeys
`gray_store`, `gray_out`, `input`, `bleach`, `dyeing`, `batching`, `printing`, `curing`, `finishing`, `calendering`, `folding`, `dispatch_in`, `dispatch_out`, `maintenance`, `breakdown`, `dailycheck`, `weave_wh_ops`, `weave_wh_goods`, `weave_wh_partners`, `weave_wh_stores`

## Environment files

Precedence, highest first: **shell env → `.env.local` → `.env`**.

`.env` is committed and deployed — editing it changes the server too. Machine-
specific values belong in `.env.local`, which is gitignored:

```bash
echo "PORT=5001" >> .env.local
```

A shell variable still wins over both, so `PORT=5001 npm run dev` works without
any file at all.

> **macOS:** port 5000 is held by AirPlay Receiver (`ControlCenter`) on
> Monterey and later, so the default `PORT=5000` fails with `EADDRINUSE`.
> Either switch AirPlay Receiver off in System Settings → General →
> AirDrop & Handoff, or set `PORT=5001` in `.env.local`.

## Security middleware

Applied globally in `server.js`, in this order:

| Middleware | What it does |
|---|---|
| `helmet` | Standard security headers. `Cross-Origin-Resource-Policy` is deliberately set to `cross-origin` so the frontend on another origin can load `/uploads/designs/*`. |
| `cors` | Allowlist from `CORS_ORIGINS`; warns at boot if unset. |
| `middleware/sanitize.js` | Deletes `$`-prefixed and dotted keys from body/query/params so request data can't inject Mongo query operators. |
| `middleware/rateLimit.js` | `authLimiter`: 10 **failed** attempts / 15 min on `/api/auth/login` and `/api/auth/change-passcode`. `apiLimiter`: 600 req / min across `/api`. `/api/health` is mounted before both. |
| tail handlers | JSON 404 for unknown `/api/*`, plus a central error handler that converts malformed JSON to a 400 and never leaks a stack trace. |

`TRUST_PROXY` **must** be set in production (see `.env.example`) — otherwise the
rate limiters see the reverse proxy's IP for every request and throttle the
whole factory as one client.

## Deploy notes

- **Rotate any password that has been shared in chat or commits.**
- Generate a strong `JWT_SECRET`:
  ```
  node -e "console.log(require('crypto').randomBytes(64).toString('hex'))"
  ```
- For a hosted deployment (Render, Railway, Fly, etc.) point `MONGODB_URI` at MongoDB Atlas.
- Set `CORS_ORIGINS=https://your-frontend.com` for production.
- Default admin login is `admin` / `admin`. CHANGE IT immediately after first login.
