'use strict';
const { HttpError } = require('./errors');

const enabled = (config) => Boolean(config.supabase.url && config.supabase.anonKey);

/**
 * Validate a Supabase access token by asking Supabase who it belongs to.
 * This works for both legacy (HS256) and new asymmetric JWT signing keys, and it
 * respects sign-outs and bans that a local signature check alone would miss.
 * It runs once per sign-in; afterwards the trading app uses its own session cookie.
 */
async function getSupabaseUser(config, accessToken) {
  if (!enabled(config)) throw new HttpError(404, 'Shared login is not configured');
  if (typeof accessToken !== 'string' || accessToken.length < 20 || accessToken.length > 8192)
    throw new HttpError(400, 'Missing access token');

  let res;
  try {
    res = await fetch(`${config.supabase.url}/auth/v1/user`, {
      headers: { apikey: config.supabase.anonKey, Authorization: `Bearer ${accessToken}` },
      signal: AbortSignal.timeout(8000),
    });
  } catch {
    throw new HttpError(502, 'Could not reach the login service. Try again.');
  }
  if (res.status === 401 || res.status === 403) throw new HttpError(401, 'Your login has expired. Please sign in again.');
  if (!res.ok) throw new HttpError(502, 'Login service error. Try again.');

  const u = await res.json();
  if (!u?.id || !u?.email) throw new HttpError(401, 'Invalid login');
  const meta = u.user_metadata || {};
  return {
    id: u.id,
    email: String(u.email).toLowerCase(),
    emailConfirmed: Boolean(u.email_confirmed_at || u.confirmed_at),
    name: String(meta.full_name || meta.name || u.email.split('@')[0]).slice(0, 80),
  };
}

/** Find or create the local trading account for a Supabase user. */
function upsertLocalUser(db, su) {
  let user = db.prepare('SELECT * FROM users WHERE supabase_id = ?').get(su.id);
  if (user) return { user, created: false };

  const byEmail = db.prepare('SELECT * FROM users WHERE email = ?').get(su.email);
  if (byEmail) {
    // Only link to an existing account when Supabase has verified the email,
    // otherwise anyone could claim an account by signing up with its address.
    if (!su.emailConfirmed || byEmail.supabase_id)
      throw new HttpError(409, 'An account with this email already exists here. Verify your email, or contact support.');
    db.prepare('UPDATE users SET supabase_id = ? WHERE id = ?').run(su.id, byEmail.id);
    return { user: db.prepare('SELECT * FROM users WHERE id = ?').get(byEmail.id), created: false };
  }

  const { lastInsertRowid } = db
    .prepare("INSERT INTO users (email, name, password_hash, supabase_id) VALUES (?, ?, 'external$supabase', ?)")
    .run(su.email, su.name, su.id);
  return { user: db.prepare('SELECT * FROM users WHERE id = ?').get(lastInsertRowid), created: true };
}

module.exports = { enabled, getSupabaseUser, upsertLocalUser };
