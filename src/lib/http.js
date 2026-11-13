'use strict';
const { HttpError } = require('./errors');

// Security headers suitable for a same-origin SPA.
function securityHeaders(req, res, next) {
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'"
  );
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  next();
}

// CSRF defence: state-changing API calls must be JSON and, when the browser sends an Origin, same-origin.
// Combined with SameSite=Strict cookies this blocks cross-site form posts.
function csrfGuard(req, _res, next) {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  if (req.path.startsWith('/webhooks/')) return next(); // provider webhooks authenticate by signature
  const ct = req.headers['content-type'] || '';
  if (!ct.startsWith('application/json')) return next(new HttpError(415, 'Content-Type must be application/json'));
  const origin = req.headers.origin;
  if (origin) {
    const host = req.headers['x-forwarded-host'] || req.headers.host;
    if (new URL(origin).host !== host) return next(new HttpError(403, 'Cross-origin request blocked'));
  }
  next();
}

// Simple fixed-window in-memory rate limiter. Use a shared store (Redis) when running several instances.
function rateLimit({ windowMs, max, key = (req) => req.ip }) {
  const hits = new Map();
  setInterval(() => hits.clear(), windowMs).unref();
  return (req, _res, next) => {
    const k = key(req);
    const n = (hits.get(k) || 0) + 1;
    hits.set(k, n);
    if (n > max) return next(new HttpError(429, 'Too many requests, slow down'));
    next();
  };
}

// Tiny validators that throw 400s with readable messages.
const v = {
  string(val, name, { min = 1, max = 200 } = {}) {
    if (typeof val !== 'string') throw new HttpError(400, `${name} is required`);
    const s = val.trim();
    if (s.length < min || s.length > max) throw new HttpError(400, `${name} must be ${min}-${max} characters`);
    return s;
  },
  email(val) {
    const s = v.string(val, 'Email', { max: 254 }).toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s)) throw new HttpError(400, 'Email is invalid');
    return s;
  },
  positiveNumber(val, name) {
    const n = Number(val);
    if (val === undefined || val === null || val === '' || !Number.isFinite(n) || n <= 0)
      throw new HttpError(400, `${name} must be a positive number`);
    return n;
  },
  oneOf(val, name, options) {
    if (!options.includes(val)) throw new HttpError(400, `${name} must be one of: ${options.join(', ')}`);
    return val;
  },
  optionalKey(val, name) {
    if (val === undefined || val === null || val === '') return null;
    if (typeof val !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(val)) throw new HttpError(400, `${name} is invalid`);
    return val;
  },
  id(val, name = 'id') {
    const n = Number(val);
    if (!Number.isSafeInteger(n) || n <= 0) throw new HttpError(400, `${name} is invalid`);
    return n;
  },
};

module.exports = { securityHeaders, csrfGuard, rateLimit, v };
