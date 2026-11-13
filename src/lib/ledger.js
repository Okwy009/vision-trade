'use strict';
const { HttpError } = require('./errors');

// All cash movement goes through here. Entries are append-only; never update or delete them.

function post(db, { userId, account, amountCents, kind, refType = null, refId = null, memo = null }) {
  if (!Number.isSafeInteger(amountCents) || amountCents === 0) throw new Error(`Invalid ledger amount: ${amountCents}`);
  db.prepare(
    'INSERT INTO ledger_entries (user_id, account, amount_cents, kind, ref_type, ref_id, memo) VALUES (?,?,?,?,?,?,?)'
  ).run(userId, account, amountCents, kind, refType, refId, memo);
}

function balances(db, userId) {
  const rows = db
    .prepare('SELECT account, COALESCE(SUM(amount_cents),0) AS total FROM ledger_entries WHERE user_id = ? GROUP BY account')
    .all(userId);
  const out = { cashCents: 0, heldCents: 0 };
  for (const r of rows) out[r.account === 'cash' ? 'cashCents' : 'heldCents'] = Number(r.total);
  return out;
}

function requireAvailable(db, userId, cents) {
  const { cashCents } = balances(db, userId);
  if (cashCents < cents) throw new HttpError(400, 'Insufficient available balance', 'INSUFFICIENT_FUNDS');
}

const credit = (db, userId, cents, kind, ref = {}) => post(db, { userId, account: 'cash', amountCents: cents, kind, ...ref });

function debit(db, userId, cents, kind, ref = {}) {
  requireAvailable(db, userId, cents);
  post(db, { userId, account: 'cash', amountCents: -cents, kind, ...ref });
}

// Move available cash into the held bucket.
function hold(db, userId, cents, kind, ref = {}) {
  requireAvailable(db, userId, cents);
  post(db, { userId, account: 'cash', amountCents: -cents, kind, ...ref });
  post(db, { userId, account: 'held', amountCents: cents, kind, ...ref });
}

// Return held cash to available.
function release(db, userId, cents, kind, ref = {}) {
  post(db, { userId, account: 'held', amountCents: -cents, kind, ...ref });
  post(db, { userId, account: 'cash', amountCents: cents, kind, ...ref });
}

// Held cash leaves the platform (e.g. a completed withdrawal).
function consumeHeld(db, userId, cents, kind, ref = {}) {
  post(db, { userId, account: 'held', amountCents: -cents, kind, ...ref });
}

module.exports = { post, balances, credit, debit, hold, release, consumeHeld };
