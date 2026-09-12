# Deploying this change

The server pulls from git, so a push IS a deploy. Read this before pushing.

## The push is safe on its own

`DATA_BACKEND` defaults to `mongo`, and the QR module stays off while
`DATABASE_URL` is unset. Booted exactly as production will be — no
`DATABASE_URL`, no `DATA_BACKEND` — the new code reports:

```
⚠ DATABASE_URL is not set — the QR / loading module is disabled.
✓ Data backend: MongoDB
✓ MongoDB connected
✓ Server running on port 5001
```

`/api/records/*` answers as before; `/api/qr/*` answers 503, which is what it
already does today. So the code can go out first and the datastore switch can
happen later, separately.

## ⚠ One thing WILL break the deploy if missed

**Six new dependencies**: `helmet`, `express-rate-limit`, `pg`, `pdfkit`,
`qrcode` (and `multer`, already there). If the auto-deploy does not run
`npm install`, the server dies at startup with `MODULE_NOT_FOUND` and the whole
API goes down — not just the new parts.

Make sure the deploy hook runs `npm install` (or `npm ci`), or run it by hand
on the server immediately after the pull and before the restart.

## Server-side settings

Set these on the server. **Put them in `.env.local`, not `.env`.**

`.env` is committed to git — it is how the server receives it today — so
anything added there is published. `.env.local` is gitignored, is read with
higher precedence, and exists for exactly this.

```bash
# on the server, next to server.js
cat >> .env.local <<'EOF'
TRUST_PROXY=1
CORS_ORIGINS=https://osiyohometex.uz
EOF
```

`TRUST_PROXY=1` is not optional now that rate limiting is in: behind nginx
every request looks like it comes from one IP, and the tenth wrong passcode
would lock out the entire factory. `CORS_ORIGINS` closes the currently
wide-open CORS.

## Enabling the QR / labels feature

Needs PostgreSQL on the same host.

```bash
sudo apt install postgresql          # if not already there
sudo -u postgres createuser --pwprompt textile
sudo -u postgres createdb -O textile textile

cat >> .env.local <<'EOF'
DATABASE_URL=postgres://textile:PASSWORD@localhost/textile
QR_CODE_SECRET=<64 hex chars>
EOF

npm run db:migrate
```

Generate the secret with:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

**`QR_CODE_SECRET` must never change once labels are printed.** Roll codes are
derived from it; changing it invalidates every sticker already on a roll.

## Switching the whole app to PostgreSQL

Do this **after** the steps above have run for a while and the QR feature is
behaving. The order matters: `migrate:data` reads a BACKUP, so every write that
lands in Mongo between the backup and the switch is lost.

1. **Rotate the secrets first** — see below. Do not add the new Postgres
   password to a repo that already leaks the old ones.
2. **Freeze writes.** Out of hours, or a short maintenance window. The factory
   enters data continuously.
3. ```bash
   npm run backup:mongo
   npm run db:migrate
   npm run migrate:data
   ```
   `migrate:data` refuses while two accounts share `id = 'admin'`
   (see `sql-migration.md`). Resolve that in Mongo, or pass
   `--allow-duplicate-ids` to keep both with the later one suffixed.
4. Verify against the live pair before letting anyone in:
   ```bash
   PORT=5101 DATA_BACKEND=mongo node server.js &
   PORT=5102 DATA_BACKEND=sql node server.js &
   MONGO_URL=http://localhost:5101 SQL_URL=http://localhost:5102 \
     node scripts/diff-backends.js
   ```
5. Add `DATA_BACKEND=sql` to `.env.local` and restart.
6. **Rollback is the same switch back.** Leave MongoDB running and untouched
   for at least a week — nothing writes to it once the switch is made.

## ⚠ Secrets are still published

`textile-backend/.env` is committed to GitHub containing a working MongoDB
Atlas connection string and the real `JWT_SECRET`. Anyone who can read the
repository can read the production database and mint valid session tokens.

This is not fixed by any of the above, and it needs doing:

1. Rotate the Atlas password and generate a new `JWT_SECRET`
   (`node -e "console.log(require('crypto').randomBytes(64).toString('hex'))"`).
   Rotating the JWT secret signs everyone out once — that is the entire cost.
2. Put the new values in `.env.local` **on the server**, by hand.
3. Only once the server has its own copy, stop tracking the file:
   ```bash
   git rm --cached .env && git commit -m "stop tracking .env"
   ```
   In that order. Untracking first would delete `.env` from the server on the
   next pull and take the API down.
4. Purge it from history (`git filter-repo`, or accept that the old, now-dead
   credentials remain in old commits).
