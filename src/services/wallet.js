'use strict';
const { tx, audit } = require('../db');
const ledger = require('../lib/ledger');
const { HttpError } = require('../lib/errors');
const { toCents } = require('../lib/money');
const { v } = require('../lib/http');

const serializeWithdrawal = (w) =>
  w && {
    id: w.id,
    userId: w.user_id,
    email: w.email,
    amountCents: w.amount_cents,
    destination: w.destination,
    status: w.status,
    reviewNote: w.review_note,
    providerRef: w.provider_ref,
    createdAt: w.created_at,
    reviewedAt: w.reviewed_at,
  };

const serializeDeposit = (d) =>
  d && { id: d.id, amountCents: d.amount_cents, status: d.status, provider: d.provider, reference: d.provider_ref, createdAt: d.created_at, completedAt: d.completed_at };

class WalletService {
  constructor({ db, payments, config }) {
    this.db = db;
    this.payments = payments;
    this.config = config;
  }

  deposit(user, { amount }) {
    const amountCents = toCents(v.positiveNumber(amount, 'amount'));
    const { minDepositCents, maxDepositCents } = this.config.limits;
    if (amountCents < minDepositCents) throw new HttpError(400, `Minimum deposit is $${minDepositCents / 100}`);
    if (amountCents > maxDepositCents) throw new HttpError(400, `Maximum deposit is $${maxDepositCents / 100}`);

    const result = this.payments.createDeposit({ userId: user.id, email: user.email, amountCents });
    const id = tx(this.db, () => {
      const { lastInsertRowid } = this.db
        .prepare("INSERT INTO deposits (user_id, amount_cents, status, provider, provider_ref) VALUES (?,?, 'pending', ?, ?)")
        .run(user.id, amountCents, this.payments.name, result.reference);
      audit(this.db, { actorId: user.id, action: 'deposit.create', targetType: 'deposit', targetId: Number(lastInsertRowid), detail: { amountCents } });
      return Number(lastInsertRowid);
    });
    if (result.status === 'succeeded') this.confirmDeposit(result.reference, 'succeeded');
    const deposit = serializeDeposit(this.db.prepare('SELECT * FROM deposits WHERE id = ?').get(id));
    return { deposit, checkoutUrl: result.checkoutUrl || null };
  }

  // Idempotent: safe to call repeatedly from provider webhooks.
  confirmDeposit(reference, status) {
    return tx(this.db, () => {
      const d = this.db.prepare('SELECT * FROM deposits WHERE provider_ref = ?').get(reference);
      if (!d) throw new HttpError(404, 'Deposit not found');
      if (d.status !== 'pending') return serializeDeposit(d);
      const next = status === 'succeeded' ? 'succeeded' : 'failed';
      this.db.prepare("UPDATE deposits SET status = ?, completed_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?").run(next, d.id);
      if (next === 'succeeded') ledger.credit(this.db, d.user_id, d.amount_cents, 'deposit', { refType: 'deposit', refId: d.id, memo: 'Deposit' });
      return serializeDeposit(this.db.prepare('SELECT * FROM deposits WHERE id = ?').get(d.id));
    });
  }

  requestWithdrawal(user, { amount, destination, idempotencyKey }) {
    const amountCents = toCents(v.positiveNumber(amount, 'amount'));
    const dest = v.string(destination, 'Destination', { min: 3, max: 120 });
    const key = v.optionalKey(idempotencyKey, 'idempotencyKey');
    const { minWithdrawalCents, dailyWithdrawalCents } = this.config.limits;
    if (amountCents < minWithdrawalCents) throw new HttpError(400, `Minimum withdrawal is $${minWithdrawalCents / 100}`);

    return tx(this.db, () => {
      if (key) {
        const existing = this.db.prepare('SELECT * FROM withdrawals WHERE user_id = ? AND idempotency_key = ?').get(user.id, key);
        if (existing) return serializeWithdrawal(existing);
      }
      const { total } = this.db
        .prepare(
          `SELECT COALESCE(SUM(amount_cents),0) AS total FROM withdrawals
           WHERE user_id = ? AND status IN ('pending','completed') AND created_at >= strftime('%Y-%m-%dT%H:%M:%fZ','now','-1 day')`
        )
        .get(user.id);
      if (Number(total) + amountCents > dailyWithdrawalCents)
        throw new HttpError(400, `Daily withdrawal limit is $${dailyWithdrawalCents / 100}`, 'LIMIT_EXCEEDED');

      const { lastInsertRowid } = this.db
        .prepare("INSERT INTO withdrawals (user_id, amount_cents, destination, status, idempotency_key) VALUES (?,?,?, 'pending', ?)")
        .run(user.id, amountCents, dest, key);
      const id = Number(lastInsertRowid);
      ledger.hold(this.db, user.id, amountCents, 'withdrawal_hold', { refType: 'withdrawal', refId: id, memo: 'Withdrawal requested' });
      audit(this.db, { actorId: user.id, action: 'withdrawal.request', targetType: 'withdrawal', targetId: id, detail: { amountCents } });
      return serializeWithdrawal(this.db.prepare('SELECT * FROM withdrawals WHERE id = ?').get(id));
    });
  }

  cancelWithdrawal(user, id) {
    return tx(this.db, () => {
      const w = this.db.prepare('SELECT * FROM withdrawals WHERE id = ?').get(id);
      if (!w || w.user_id !== user.id) throw new HttpError(404, 'Withdrawal not found');
      if (w.status !== 'pending') throw new HttpError(400, `Withdrawal is already ${w.status}`);
      ledger.release(this.db, w.user_id, w.amount_cents, 'withdrawal_release', { refType: 'withdrawal', refId: id, memo: 'Withdrawal cancelled' });
      this.db.prepare("UPDATE withdrawals SET status = 'cancelled', reviewed_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?").run(id);
      audit(this.db, { actorId: user.id, action: 'withdrawal.cancel', targetType: 'withdrawal', targetId: id });
      return serializeWithdrawal(this.db.prepare('SELECT * FROM withdrawals WHERE id = ?').get(id));
    });
  }

  reviewWithdrawal(admin, id, { decision, note }) {
    v.oneOf(decision, 'decision', ['approve', 'reject']);
    const reviewNote = note ? v.string(note, 'note', { max: 300 }) : null;
    return tx(this.db, () => {
      const w = this.db.prepare('SELECT * FROM withdrawals WHERE id = ?').get(id);
      if (!w) throw new HttpError(404, 'Withdrawal not found');
      if (w.status !== 'pending') throw new HttpError(400, `Withdrawal is already ${w.status}`);
      const ref = { refType: 'withdrawal', refId: id };

      if (decision === 'reject') {
        ledger.release(this.db, w.user_id, w.amount_cents, 'withdrawal_release', { ...ref, memo: 'Withdrawal rejected' });
        this.db
          .prepare("UPDATE withdrawals SET status = 'rejected', reviewed_by = ?, review_note = ?, reviewed_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?")
          .run(admin.id, reviewNote, id);
      } else {
        const payout = this.payments.createPayout({ withdrawalId: id, amountCents: w.amount_cents, destination: w.destination });
        if (payout.status !== 'completed') throw new HttpError(502, 'Payout failed at the payment provider');
        ledger.consumeHeld(this.db, w.user_id, w.amount_cents, 'withdrawal', { ...ref, memo: `Withdrawal to ${w.destination}` });
        this.db
          .prepare(
            "UPDATE withdrawals SET status = 'completed', provider = ?, provider_ref = ?, reviewed_by = ?, review_note = ?, reviewed_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?"
          )
          .run(this.payments.name, payout.reference, admin.id, reviewNote, id);
      }
      audit(this.db, { actorId: admin.id, action: `withdrawal.${decision}`, targetType: 'withdrawal', targetId: id, detail: { note: reviewNote } });
      return serializeWithdrawal(this.db.prepare('SELECT * FROM withdrawals WHERE id = ?').get(id));
    });
  }

  listDeposits(userId) {
    return this.db.prepare('SELECT * FROM deposits WHERE user_id = ? ORDER BY id DESC LIMIT 100').all(userId).map(serializeDeposit);
  }

  listWithdrawals(userId) {
    return this.db.prepare('SELECT * FROM withdrawals WHERE user_id = ? ORDER BY id DESC LIMIT 100').all(userId).map(serializeWithdrawal);
  }

  listAllWithdrawals(status) {
    const sql = `SELECT w.*, u.email FROM withdrawals w JOIN users u ON u.id = w.user_id ${status ? 'WHERE w.status = ?' : ''} ORDER BY w.id DESC LIMIT 200`;
    return (status ? this.db.prepare(sql).all(status) : this.db.prepare(sql).all()).map(serializeWithdrawal);
  }

  transactions(userId) {
    return this.db
      .prepare("SELECT id, amount_cents, kind, ref_type, ref_id, memo, created_at FROM ledger_entries WHERE user_id = ? AND account = 'cash' ORDER BY id DESC LIMIT 200")
      .all(userId)
      .map((e) => ({ id: e.id, amountCents: e.amount_cents, kind: e.kind, refType: e.ref_type, refId: e.ref_id, memo: e.memo, createdAt: e.created_at }));
  }
}

module.exports = { WalletService };
