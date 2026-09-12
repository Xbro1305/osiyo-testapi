// ============================================================================
//  middleware/rateLimit.js — request throttling.
//
//  Two tiers:
//
//   authLimiter  — for credential-checking endpoints (login, change-passcode).
//                  Passcodes in this app are short (the UI allows 4 chars), so
//                  an unthrottled login endpoint is brute-forceable in minutes.
//                  Counts only FAILED attempts, so a station operator logging
//                  in repeatedly during a shift is never locked out.
//
//   apiLimiter   — a wide backstop on everything else. Set high enough that
//                  the dashboard's polling and bulk list loads never trip it;
//                  it exists to stop a runaway client or a scraper, not to
//                  police normal use.
//
//  PROXY NOTE — IMPORTANT
//  ──────────────────────
//  Both limiters key on client IP. Behind nginx/Cloudflare/Render every
//  request arrives from the proxy's IP, so without `trust proxy` the whole
//  factory shares one bucket and the 5th bad passcode locks out everyone.
//  Set it correctly in server.js via the TRUST_PROXY env var — see the
//  comment there. Getting it WRONG in the other direction (trusting a proxy
//  that isn't in front of you) lets a client spoof X-Forwarded-For and dodge
//  the limit entirely, so the value must match the real deployment.
// ============================================================================

import rateLimit from 'express-rate-limit';

// Shared JSON error shape — the frontend's apiFetch surfaces `error`.
function limitHandler(req, res) {
  res.status(429).json({
    error: 'Too many requests. Please wait a moment and try again.',
  });
}

export const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  limit: 10,                // 10 FAILED attempts per IP per window
  // Only failures count. A successful login resets nothing but also costs
  // nothing, so normal use is unaffected no matter how often people sign in.
  skipSuccessfulRequests: true,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  handler: limitHandler,
});

export const apiLimiter = rateLimit({
  windowMs: 60 * 1000, // 1 minute
  // Generous: the home dashboard fans out to several list endpoints on load
  // and station pages poll. 600/min is ~10 req/s sustained from one IP —
  // well above real use, well below what a scraper would want.
  limit: 600,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  handler: limitHandler,
});

export default { authLimiter, apiLimiter };
