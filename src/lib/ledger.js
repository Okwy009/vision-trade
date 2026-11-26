'use strict';
const { HttpError } = require('./errors');

// All cash movement goes through here. Entries are append-only; never update or delete them.
// Call these inside db.tx() after db.lockUser(userId) so balance checks can't race.

async function post(db, { userId, account, amountCents, kind, refType = null, refId = null, memo = null }) {
  if (!Number.isSafeInteger(amountCents) || amountCents === 0) throw new Error(`Invalid ledger amount: ${amountCents}`);
  await db.run('INSERT INTO ledger_entries (user_id, account, amount_cents, kind, ref_type, ref_id, memo) VALUES (?,?,?,?,?,?,?)', [
    userId, account, amountCents, kind, refType, refId, memo,
  ]);
}

async function balances(db, userId) {
  const rows = await db.all('SELECT account, COALESCE(SUM(amount_cents),0) AS total FROM ledger_entries WHERE user_id = ? GROUP BY account', [userId]);
  const out = { cashCents: 0, heldCents: 0 };
  for (const r of rows) out[r.account === 'cash' ? 'cashCents' : 'heldCents'] = Number(r.total);
  return out;
}

async function requireAvailable(db, userId, cents) {
  const { cashCents } = await balances(db, userId);
  if (cashCents < cents) throw new HttpError(400, 'Insufficient available balance', 'INSUFFICIENT_FUNDS');
}

const credit = (db, userId, cents, kind, ref = {}) => post(db, { userId, account: 'cash', amountCents: cents, kind, ...ref });

async function debit(db, userId, cents, kind, ref = {}) {
  await requireAvailable(db, userId, cents);
  await post(db, { userId, account: 'cash', amountCents: -cents, kind, ...ref });
}

// Move available cash into the held bucket.
async function hold(db, userId, cents, kind, ref = {}) {
  await requireAvailable(db, userId, cents);
  await post(db, { userId, account: 'cash', amountCents: -cents, kind, ...ref });
  await post(db, { userId, account: 'held', amountCents: cents, kind, ...ref });
}

// Return held cash to available.
async function release(db, userId, cents, kind, ref = {}) {
  await post(db, { userId, account: 'held', amountCents: -cents, kind, ...ref });
  await post(db, { userId, account: 'cash', amountCents: cents, kind, ...ref });
}

// Held cash leaves the platform (e.g. a completed withdrawal).
const consumeHeld = (db, userId, cents, kind, ref = {}) => post(db, { userId, account: 'held', amountCents: -cents, kind, ...ref });

module.exports = { post, balances, credit, debit, hold, release, consumeHeld };
