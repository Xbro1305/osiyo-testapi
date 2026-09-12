// Load environment variables BEFORE any other import. The `./load-env.js`
// module calls dotenv.config() during its evaluation, and Node guarantees
// that an imported module is fully evaluated before the next import in the
// importing file is resolved. So by the time we import express/cors/routes
// below, process.env is fully populated and modules that read process.env
// at the top level (like middleware/auth.js) will see the correct values.
//
// DO NOT MOVE THIS IMPORT. Keep it on line 1, before everything else.
import './load-env.js';

import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import mongoose from 'mongoose';
import fs from 'node:fs';
import path from 'node:path';

import { sanitizeRequest } from './middleware/sanitize.js';
import { authLimiter, apiLimiter } from './middleware/rateLimit.js';

import authRoutes from './routes/auth.js';
import usersRoutes from './routes/users.js';
import listsRoutes from './routes/lists.js';
import designsRoutes from './routes/designs.js';
import machinesRoutes from './routes/machines.js';
import recordsRoutes from './routes/records.js';
import programsRoutes from './routes/programs.js';
import customersRoutes from './routes/customers.js';
import storeRoutes from './routes/store.js';
import cashRoutes from './routes/cash.js';
import qcRoutes from './routes/qc.js';
import configRoutes from './routes/config.js';
import trashRoutes from './routes/trash.js';
import statsRoutes from './routes/stats.js';

// QR roll-labelling + loading control. PostgreSQL-backed, independent of the
// Mongo collections above — this is the first piece of the SQL migration and
// the two datastores run side by side until the rest follows.
import qrOrdersRoutes from './routes/qrOrders.js';
import loadingRoutes from './routes/loading.js';

// PostgreSQL implementations of the same API. Which set is mounted is decided
// by DATA_BACKEND below.
import sqlAuthRoutes from './routes/sql/auth.js';
import sqlRecordsRoutes from './routes/sql/records.js';
import sqlStatsRoutes from './routes/sql/stats.js';
import {
  usersRouter as sqlUsersRoutes,
  machinesRouter as sqlMachinesRoutes,
  programsRouter as sqlProgramsRoutes,
  customersRouter as sqlCustomersRoutes,
  trashRouter as sqlTrashRoutes,
  cashRouter as sqlCashRoutes,
  storeRouter as sqlStoreRoutes,
  designsRouter as sqlDesignsRouter,
  listsRouter as sqlListsRoutes,
  configRouter as sqlConfigRoutes,
  qcRouter as sqlQcRoutes,
} from './routes/sql/index.js';
import { uploadDesignHandler } from './services/designUpload.js';
import { isConfigured as pgConfigured } from './db/pool.js';

const app = express();
const PORT = process.env.PORT || 5000;

// ============================================================================
//  Proxy trust — REQUIRED for correct rate limiting in production.
//
//  In production this API sits behind a reverse proxy (nginx serving
//  testapi.osiyohometex.uz). Every request then arrives from the proxy's own
//  IP, so the rate limiters would bucket the ENTIRE factory into one counter
//  and the 10th bad passcode anywhere would lock out everybody.
//
//  Set TRUST_PROXY to the number of proxies in front of this server (usually
//  1 for a single nginx; 2 if nginx sits behind Cloudflare). The value must
//  match reality: trusting more hops than exist lets a client forge
//  X-Forwarded-For and sidestep the limiter entirely.
//
//  Default is OFF (Express's own default) — the safe choice for a direct
//  local run. We warn loudly at boot so it isn't forgotten on deploy.
// ============================================================================
const TRUST_PROXY = process.env.TRUST_PROXY;
if (TRUST_PROXY) {
  const hops = Number(TRUST_PROXY);
  app.set('trust proxy', Number.isFinite(hops) ? hops : TRUST_PROXY);
  console.log(`✓ trust proxy = ${TRUST_PROXY}`);
} else {
  console.warn(
    '⚠ TRUST_PROXY is not set. If this server runs behind nginx/Cloudflare,\n' +
    '  rate limiting will see the proxy IP for every request and throttle all\n' +
    '  users as one. Set TRUST_PROXY=1 (or the real number of proxy hops).',
  );
}

// ============================================================================
//  Security headers.
//
//  crossOriginResourcePolicy is relaxed to 'cross-origin' ON PURPOSE: the
//  frontend is served from a DIFFERENT origin (osiyohometex.uz) than this API
//  (testapi.osiyohometex.uz), and it loads design images straight from
//  /uploads/designs/*. Helmet's default of 'same-origin' would make the
//  browser refuse to render every one of them.
//
//  contentSecurityPolicy is left at Helmet's default. This process serves an
//  API plus static images — no HTML — so the default policy costs nothing.
// ============================================================================
app.use(helmet({
  crossOriginResourcePolicy: { policy: 'cross-origin' },
}));

// CORS — if CORS_ORIGINS env is set, allowlist those; otherwise allow all (dev).
const corsOriginsEnv = process.env.CORS_ORIGINS;
const corsOptions = corsOriginsEnv
  ? { origin: corsOriginsEnv.split(',').map(s => s.trim()), credentials: true }
  : { origin: true, credentials: true };
if (!corsOriginsEnv) {
  console.warn(
    '⚠ CORS_ORIGINS is not set — CORS is wide open. Set it to your frontend\n' +
    '  origin(s) in production, e.g. CORS_ORIGINS=https://osiyohometex.uz',
  );
}
app.use(cors(corsOptions));

// Body limit at 10mb to allow base64 design images on legacy POSTs.
// (New uploads use multipart via /api/designs/upload and don't hit this limit.)
app.use(express.json({ limit: '10mb' }));

// Strip Mongo query operators ($gt, $ne, dotted paths) from every request
// before any route turns request data into a database filter. See
// middleware/sanitize.js for why this is not optional.
app.use(sanitizeRequest);

// ============================================================================
//  Static file serving for uploaded images.
//
//  Designs uploaded via POST /api/designs/upload land under ./uploads/designs/
//  and are referenced from the DB as URL paths like "/uploads/designs/xyz.png".
//  Mounting express.static here makes those URLs directly fetchable.
//
//  We mkdir the directory at boot so a clean install doesn't fail on the
//  first upload, and so listing the directory in a file browser shows it
//  even before anything has been uploaded.
// ============================================================================
const UPLOAD_ROOT = path.join(process.cwd(), 'uploads');
fs.mkdirSync(path.join(UPLOAD_ROOT, 'designs'), { recursive: true });
app.use('/uploads', express.static(UPLOAD_ROOT, {
  // Long cache life for uploaded files — they're effectively immutable since
  // we use UUID filenames; if you re-upload, you get a new filename.
  maxAge: '7d',
  fallthrough: true,
}));

// Health check — useful for uptime monitors and Render/Railway probes.
// Mounted BEFORE the rate limiter so an uptime monitor polling every few
// seconds can never exhaust the budget for real users on the same IP.
app.get('/api/health', (req, res) => {
  res.json({ ok: true, time: new Date().toISOString() });
});

// Wide backstop limiter on the whole API surface.
app.use('/api', apiLimiter);

// Strict limiter on the two endpoints that check a credential. Mounted on the
// exact paths rather than on /api/auth as a whole so that GET /api/auth/me —
// which the app calls on every page load to re-hydrate the session — is not
// counted against the brute-force budget.
app.use('/api/auth/login', authLimiter);
app.use('/api/auth/change-passcode', authLimiter);

// ============================================================================
//  Datastore selection.
//
//  DATA_BACKEND=mongo (default) — the original Mongoose routes.
//  DATA_BACKEND=sql              — the PostgreSQL routes in routes/sql/.
//
//  Both sets answer on the same paths and return the same response shapes, so
//  this is the cutover switch AND the rollback: change it back and restart.
//  They are mounted exclusively — nothing ever runs against both at once.
// ============================================================================
const DATA_BACKEND = (process.env.DATA_BACKEND || 'mongo').toLowerCase();
if (!['mongo', 'sql'].includes(DATA_BACKEND)) {
  console.error(`✗ DATA_BACKEND must be 'mongo' or 'sql', got '${DATA_BACKEND}'.`);
  process.exit(1);
}
const USE_SQL = DATA_BACKEND === 'sql';

if (USE_SQL && !pgConfigured) {
  console.error('✗ DATA_BACKEND=sql but DATABASE_URL is not set.');
  console.error('  Set it and run `npm run db:migrate`, or switch back to DATA_BACKEND=mongo.');
  process.exit(1);
}
console.log(`✓ Data backend: ${USE_SQL ? 'PostgreSQL' : 'MongoDB'}`);

// Auth routes (login, /me) — must be mounted BEFORE the authenticate middleware
// gates the rest, since /login is the way to get a token in the first place.
app.use('/api/auth', USE_SQL ? sqlAuthRoutes : authRoutes);

// All other routes are protected — they apply the `authenticate` middleware
// internally. We mount them under /api so the frontend's API_BASE_URL can be
// just "/api" or the full backend URL.
app.use('/api/users', USE_SQL ? sqlUsersRoutes : usersRoutes);
app.use('/api/lists', USE_SQL ? sqlListsRoutes : listsRoutes);
app.use('/api/designs', USE_SQL ? sqlDesignsRouter(uploadDesignHandler) : designsRoutes);
app.use('/api/machines', USE_SQL ? sqlMachinesRoutes : machinesRoutes);
app.use('/api/records', USE_SQL ? sqlRecordsRoutes : recordsRoutes);
app.use('/api/programs', USE_SQL ? sqlProgramsRoutes : programsRoutes);
app.use('/api/customers', USE_SQL ? sqlCustomersRoutes : customersRoutes);
app.use('/api/store', USE_SQL ? sqlStoreRoutes : storeRoutes);
app.use('/api/qc', USE_SQL ? sqlQcRoutes : qcRoutes);
app.use('/api/cash', USE_SQL ? sqlCashRoutes : cashRoutes);
app.use('/api/config', USE_SQL ? sqlConfigRoutes : configRoutes);
app.use('/api/trash', USE_SQL ? sqlTrashRoutes : trashRoutes);
app.use('/api/stats', USE_SQL ? sqlStatsRoutes : statsRoutes);

// QR module. `/api/qr/loading` is mounted FIRST so a loading request is not
// walked through the orders router's middleware stack before falling through.
app.use('/api/qr/loading', loadingRoutes);
app.use('/api/qr', qrOrdersRoutes);

// ============================================================================
//  Tail handlers. Both must stay AFTER every route mount above.
// ============================================================================

// Unknown /api path → JSON 404 rather than Express's default HTML page. The
// frontend's apiFetch parses every response as JSON, so an HTML body turns a
// simple typo'd URL into an opaque parse error.
app.use('/api', (req, res) => {
  res.status(404).json({ error: `No such endpoint: ${req.method} ${req.originalUrl}` });
});

// Central error handler. Catches what routes' own try/catch blocks miss:
// malformed JSON bodies from express.json(), multer upload errors, and any
// synchronous throw in middleware.
//
// The 4-argument signature is what marks this as an error handler to Express —
// `next` must stay in the parameter list even though it is unused.
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, next) => {
  // Body parser rejects malformed JSON with a SyntaxError carrying .body.
  if (err instanceof SyntaxError && 'body' in err) {
    return res.status(400).json({ error: 'Malformed JSON body' });
  }
  // express.json()'s size guard and multer's file-size guard.
  if (err.type === 'entity.too.large' || err.code === 'LIMIT_FILE_SIZE') {
    return res.status(413).json({ error: 'Payload too large' });
  }

  console.error('Unhandled error:', err);
  // Never leak a stack trace or internal message to the client.
  res.status(err.status || 500).json({ error: 'Server error' });
});

// ============================================================================
//  Boot.
//
//  On SQL the process must NOT require MongoDB — that is the whole point of
//  the cutover. The QR module has always used PostgreSQL, so its pool is
//  already up either way.
// ============================================================================
if (USE_SQL) {
  app.listen(PORT, () => console.log(`✓ Server running on port ${PORT} (PostgreSQL)`));
} else {
  const MONGODB_URI = process.env.MONGODB_URI;
  if (!MONGODB_URI) {
    console.error('✗ MONGODB_URI is not set. Set it in .env before starting.');
    process.exit(1);
  }

  mongoose
    .connect(MONGODB_URI)
    .then(() => {
      console.log('✓ MongoDB connected');
      app.listen(PORT, () => console.log(`✓ Server running on port ${PORT}`));
    })
    .catch(err => {
      console.error('✗ MongoDB connection failed:', err.message);
      process.exit(1);
    });
}
