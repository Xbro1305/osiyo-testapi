// Standalone env loader. Imported FIRST by server.js so that dotenv.config()
// runs before any other module's top-level code reads process.env.
//
// Why this file exists:
//   ES module imports are hoisted and evaluated DEPTH-FIRST. If `server.js`
//   does `import dotenv from 'dotenv'; dotenv.config();` at the top, that's
//   STILL too late: by the time the `dotenv.config()` *statement* runs,
//   every other `import` in server.js has already been fully resolved —
//   including all routes and middleware, whose top-level constants like
//   `const JWT_SECRET = process.env.JWT_SECRET;` have already been evaluated
//   against an empty process.env.
//
//   The only reliable fix is to put the dotenv.config() call into a module
//   whose entire body finishes BEFORE the next import resolves. Node
//   guarantees that imported modules are fully evaluated top-to-bottom
//   before control returns to the importing file. So if server.js does:
//
//       import './load-env.js';   // <-- finishes synchronously, populates env
//       import authRoutes from './routes/auth.js';  // <-- now sees populated env
//
//   then by the time auth.js's top-level code runs, process.env.JWT_SECRET
//   is set correctly.

// ---------------------------------------------------------------------------
//  Precedence, highest wins:
//
//      1. the real shell environment   PORT=5001 npm run dev
//      2. .env.local                   your machine only, never committed
//      3. .env                         shared/deployed defaults
//
//  This is achieved by the ORDER of the two config() calls below, not by an
//  `override` flag. dotenv never replaces a key that is already present in
//  process.env, so loading the higher-precedence file FIRST makes it win:
//
//      .env.local runs first  → sets PORT=5001
//      .env runs second       → sees PORT already set, leaves it alone
//
//  Using `{ override: true }` on .env.local would look more explicit but is
//  wrong: it would also stomp on variables set in the actual shell, so
//  `PORT=5002 npm run dev` would silently be ignored. Do not "simplify" this.
//
//  .env.local is in .gitignore. Put machine-specific values there — a local
//  PORT, a local DATABASE_URL — and leave .env alone, since .env is committed
//  and deployed, so editing it changes the server too.
// ---------------------------------------------------------------------------

import dotenv from 'dotenv';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
import fs from 'fs';

const __dirname = dirname(fileURLToPath(import.meta.url));

// Ordered high precedence first — see the note above.
const ENV_FILES = ['.env.local', '.env'];

const loaded = [];
for (const name of ENV_FILES) {
  const path = join(__dirname, name);
  if (!fs.existsSync(path)) continue;

  const result = dotenv.config({ path });
  if (result.error) {
    console.error(`✗ Failed to parse ${path}:`, result.error.message);
    continue;
  }
  const keys = Object.keys(result.parsed || {});
  loaded.push({ name, path, count: keys.length });

  // Report what actually took effect. A key present in .env.local AND .env is
  // only applied once — from the first file — so echoing the raw file contents
  // would misrepresent which value the process is really running with.
  const applied = keys.filter((k) => process.env[k] === result.parsed[k]);
  const shadowed = keys.length - applied.length;
  console.log(
    `✓ Loaded ${name} (${applied.length} var${applied.length === 1 ? '' : 's'} applied` +
    `${shadowed ? `, ${shadowed} overridden by higher precedence` : ''})`,
  );
}

if (!loaded.length) {
  console.error(`✗ No .env or .env.local file found in ${__dirname}`);
  console.error('  Create one — see .env.example in the same folder for the template.');
  // Last-ditch fallback: try the default behaviour (CWD-based) just in case.
  dotenv.config();
}
