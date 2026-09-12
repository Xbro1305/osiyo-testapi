// ============================================================================
//  routes/sql/auth.js — login / session / self-service passcode, on SQL.
//
//  A straight port of routes/auth.js. Two things are carried over verbatim
//  because they are load-bearing, and the original file explains why:
//
//   * change-passcode answers 400, not 401, for a wrong current passcode. The
//     frontend treats any 401 as "your session died", clears the token and
//     bounces to the login screen — so a typo would sign the user out.
//
//   * the target of change-passcode is always req.user.sub from the JWT and
//     never a value from the body, so it cannot be pointed at someone else.
//
//  The Mongoose pre-save hook that hashed passcodes has no equivalent here, so
//  hashing is explicit at both write sites.
// ============================================================================

import express from 'express';
import bcrypt from 'bcryptjs';

import { authenticate, issueToken } from '../../middleware/auth.js';
import { query } from '../../db/pool.js';
import { rowToDoc } from '../../db/repo.js';
import { COLLECTIONS } from '../../db/schemaMap.js';

const router = express.Router();
const usersDef = COLLECTIONS.users;

// issueToken() reads camelCase properties off a user object, so hand it the
// mapped document rather than the raw row.
const toUser = (row) => rowToDoc(row, usersDef);

router.post('/login', async (req, res) => {
  try {
    const { login, passcode } = req.body || {};

    if (typeof login !== 'string' || typeof passcode !== 'string') {
      return res.status(400).json({ error: 'login and passcode must be strings' });
    }
    if (!login.trim() || !passcode) {
      return res.status(400).json({ error: 'login and passcode are required' });
    }
    if (login.length > 128 || passcode.length > 256) {
      return res.status(400).json({ error: 'login or passcode is too long' });
    }

    const { rows } = await query(
      'SELECT * FROM users WHERE login = $1 AND active = true', [login]);
    const row = rows[0];
    if (!row) return res.status(401).json({ error: 'Invalid credentials' });

    const ok = await bcrypt.compare(passcode, row.passcode);
    if (!ok) return res.status(401).json({ error: 'Invalid credentials' });

    const user = toUser(row);
    return res.json({ token: issueToken(user), user });
  } catch (err) {
    console.error('Login error:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

router.get('/me', authenticate, async (req, res) => {
  try {
    const { rows } = await query(
      'SELECT * FROM users WHERE id = $1 AND active = true', [req.user.sub]);
    if (!rows.length) return res.status(401).json({ error: 'User not found or inactive' });
    return res.json({ user: toUser(rows[0]) });
  } catch (err) {
    console.error('Me error:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

router.post('/change-passcode', authenticate, async (req, res) => {
  try {
    const { currentPasscode, newPasscode } = req.body || {};

    if (typeof currentPasscode !== 'string' || typeof newPasscode !== 'string') {
      return res.status(400).json({ error: 'currentPasscode and newPasscode must be strings' });
    }
    if (!currentPasscode || !newPasscode) {
      return res.status(400).json({ error: 'currentPasscode and newPasscode are required' });
    }
    if (newPasscode.length > 256) {
      return res.status(400).json({ error: 'New passcode is too long' });
    }
    if (newPasscode.length < 4) {
      return res.status(400).json({ error: 'New passcode must be at least 4 characters' });
    }
    if (currentPasscode === newPasscode) {
      return res.status(400).json({ error: 'New passcode must be different from the current one' });
    }

    const { rows } = await query(
      'SELECT * FROM users WHERE id = $1 AND active = true', [req.user.sub]);
    if (!rows.length) return res.status(401).json({ error: 'User not found or inactive' });

    const ok = await bcrypt.compare(currentPasscode, rows[0].passcode);
    // 400 on purpose — see the block comment at the top.
    if (!ok) return res.status(400).json({ error: 'Current passcode is incorrect' });

    await query('UPDATE users SET passcode = $2 WHERE id = $1',
      [req.user.sub, await bcrypt.hash(newPasscode, 10)]);

    return res.json({ ok: true });
  } catch (err) {
    console.error('Change passcode error:', err);
    return res.status(500).json({ error: 'Server error' });
  }
});

export default router;
