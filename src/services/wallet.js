'use strict';
const ledger = require('../lib/ledger');
const { HttpError } = require('../lib/errors');
const { toCents } = require('../lib/money');
const { v } = require('../lib/http');
const { nowIso } = require('../db');

const DAY_MS = 24 * 60 * 60 * 1000;

const serializeWithdrawal = (w) =>
  w && {
    id: Number(w.id),
    userId: Number(w.user_id),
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
  d && { id: Number(d.id), amountCents: d.amount_cents, status: d.status, provider: d.provider, reference: d.provider_ref, createdAt: d.created_at, completedAt: d.completed_at };

class WalletService {
  constructor({ db, payments, config }) {
    this.db = db;
    this.payments = payments;
    this.config = config;
  }

  async deposit(user, { amount }) {
    const amountCents = toCents(v.positiveNumber(amount, 'amount'));
    const { minDepositCents, maxDepositCents } = this.config.limits;
    if (amountCents < minDepositCents) throw new HttpError(400, `Minimum deposit is $${minDepositCents / 100}`);
    if (amountCents > maxDepositCents) throw new HttpError(400, `Maximum deposit is $${maxDepositCents / 100}`);

    const result = await this.payments.createDeposit({ userId: user.id, email: user.email, amountCents });
    const id = await this.db.tx(async () => {
      const depositId = await this.db.insert(
        "INSERT INTO deposits (user_id, amount_cents, status, provider, provider_ref, created_at) VALUES (?,?, 'pending', ?, ?, ?)",
        [user.id, amountCents, this.payments.name, result.reference, nowIso()]
      );
      await this.db.audit({ actorId: user.id, action: 'deposit.create', targetType: 'deposit', targetId: depositId, detail: { amountCents } });
      return depositId;
    });
    if (result.status === 'succeeded') await this.confirmDeposit(result.reference, 'succeeded');
    const deposit = serializeDeposit(await this.db.get('SELECT * FROM deposits WHERE id = ?', [id]));
    return { deposit, checkoutUrl: result.checkoutUrl || null };
  }

  // Idempotent: safe to call repeatedly from provider webhooks.
  async confirmDeposit(reference, status) {
    const found = await this.db.get('SELECT user_id FROM deposits WHERE provider_ref = ?', [reference]);
    if (!found) throw new HttpError(404, 'Deposit not found');
    return this.db.tx(async () => {
      await this.db.lockUser(found.user_id);
      const d = await this.db.get('SELECT * FROM deposits WHERE provider_ref = ?', [reference]);
      if (d.status !== 'pending') return serializeDeposit(d);
      const next = status === 'succeeded' ? 'succeeded' : 'failed';
      await this.db.run('UPDATE deposits SET status = ?, completed_at = ? WHERE id = ?', [next, nowIso(), d.id]);
      if (next === 'succeeded') await ledger.credit(this.db, d.user_id, d.amount_cents, 'deposit', { refType: 'deposit', refId: Number(d.id), memo: 'Deposit' });
      return serializeDeposit(await this.db.get('SELECT * FROM deposits WHERE id = ?', [d.id]));
    });
  }

  async requestWithdrawal(user, { amount, destination, idempotencyKey }) {
    const amountCents = toCents(v.positiveNumber(amount, 'amount'));
    const dest = v.string(destination, 'Destination', { min: 3, max: 120 });
    const key = v.optionalKey(idempotencyKey, 'idempotencyKey');
    const { minWithdrawalCents, dailyWithdrawalCents } = this.config.limits;
    if (amountCents < minWithdrawalCents) throw new HttpError(400, `Minimum withdrawal is $${minWithdrawalCents / 100}`);

    return this.db.tx(async () => {
      await this.db.lockUser(user.id);
      if (key) {
        const existing = await this.db.get('SELECT * FROM withdrawals WHERE user_id = ? AND idempotency_key = ?', [user.id, key]);
        if (existing) return serializeWithdrawal(existing);
      }
      const { total } = await this.db.get(
        `SELECT COALESCE(SUM(amount_cents),0) AS total FROM withdrawals
         WHERE user_id = ? AND status IN ('pending','completed') AND created_at >= ?`,
        [user.id, nowIso(-DAY_MS)]
      );
      if (Number(total) + amountCents > dailyWithdrawalCents)
        throw new HttpError(400, `Daily withdrawal limit is $${dailyWithdrawalCents / 100}`, 'LIMIT_EXCEEDED');

      const id = await this.db.insert(
        "INSERT INTO withdrawals (user_id, amount_cents, destination, status, idempotency_key, created_at) VALUES (?,?,?, 'pending', ?, ?)",
        [user.id, amountCents, dest, key, nowIso()]
      );
      await ledger.hold(this.db, user.id, amountCents, 'withdrawal_hold', { refType: 'withdrawal', refId: id, memo: 'Withdrawal requested' });
      await this.db.audit({ actorId: user.id, action: 'withdrawal.request', targetType: 'withdrawal', targetId: id, detail: { amountCents } });
      return serializeWithdrawal(await this.db.get('SELECT * FROM withdrawals WHERE id = ?', [id]));
    });
  }

  cancelWithdrawal(user, id) {
    return this.db.tx(async () => {
      await this.db.lockUser(user.id);
      const w = await this.db.get('SELECT * FROM withdrawals WHERE id = ?', [id]);
      if (!w || Number(w.user_id) !== user.id) throw new HttpError(404, 'Withdrawal not found');
      if (w.status !== 'pending') throw new HttpError(400, `Withdrawal is already ${w.status}`);
      await ledger.release(this.db, w.user_id, w.amount_cents, 'withdrawal_release', { refType: 'withdrawal', refId: id, memo: 'Withdrawal cancelled' });
      await this.db.run("UPDATE withdrawals SET status = 'cancelled', reviewed_at = ? WHERE id = ?", [nowIso(), id]);
      await this.db.audit({ actorId: user.id, action: 'withdrawal.cancel', targetType: 'withdrawal', targetId: id });
      return serializeWithdrawal(await this.db.get('SELECT * FROM withdrawals WHERE id = ?', [id]));
    });
  }

  async reviewWithdrawal(admin, id, { decision, note }) {
    v.oneOf(decision, 'decision', ['approve', 'reject']);
    const reviewNote = note ? v.string(note, 'note', { max: 300 }) : null;
    const found = await this.db.get('SELECT user_id FROM withdrawals WHERE id = ?', [id]);
    if (!found) throw new HttpError(404, 'Withdrawal not found');
    return this.db.tx(async () => {
      await this.db.lockUser(found.user_id);
      const w = await this.db.get('SELECT * FROM withdrawals WHERE id = ?', [id]);
      if (w.status !== 'pending') throw new HttpError(400, `Withdrawal is already ${w.status}`);
      const ref = { refType: 'withdrawal', refId: id };

      if (decision === 'reject') {
        await ledger.release(this.db, w.user_id, w.amount_cents, 'withdrawal_release', { ...ref, memo: 'Withdrawal rejected' });
        await this.db.run("UPDATE withdrawals SET status = 'rejected', reviewed_by = ?, review_note = ?, reviewed_at = ? WHERE id = ?", [admin.id, reviewNote, nowIso(), id]);
      } else {
        const payout = await this.payments.createPayout({ withdrawalId: id, amountCents: w.amount_cents, destination: w.destination });
        if (payout.status !== 'completed') throw new HttpError(502, 'Payout failed at the payment provider');
        await ledger.consumeHeld(this.db, w.user_id, w.amount_cents, 'withdrawal', { ...ref, memo: `Withdrawal to ${w.destination}` });
        await this.db.run(
          "UPDATE withdrawals SET status = 'completed', provider = ?, provider_ref = ?, reviewed_by = ?, review_note = ?, reviewed_at = ? WHERE id = ?",
          [this.payments.name, payout.reference, admin.id, reviewNote, nowIso(), id]
        );
      }
      await this.db.audit({ actorId: admin.id, action: `withdrawal.${decision}`, targetType: 'withdrawal', targetId: id, detail: { note: reviewNote } });
      return serializeWithdrawal(await this.db.get('SELECT * FROM withdrawals WHERE id = ?', [id]));
    });
  }

  async listDeposits(userId) {
    return (await this.db.all('SELECT * FROM deposits WHERE user_id = ? ORDER BY id DESC LIMIT 100', [userId])).map(serializeDeposit);
  }

  async listWithdrawals(userId) {
    return (await this.db.all('SELECT * FROM withdrawals WHERE user_id = ? ORDER BY id DESC LIMIT 100', [userId])).map(serializeWithdrawal);
  }

  async listAllWithdrawals(status) {
    const sql = `SELECT w.*, u.email FROM withdrawals w JOIN users u ON u.id = w.user_id ${status ? 'WHERE w.status = ?' : ''} ORDER BY w.id DESC LIMIT 200`;
    return (await this.db.all(sql, status ? [status] : [])).map(serializeWithdrawal);
  }

  async transactions(userId) {
    return (
      await this.db.all("SELECT id, amount_cents, kind, ref_type, ref_id, memo, created_at FROM ledger_entries WHERE user_id = ? AND account = 'cash' ORDER BY id DESC LIMIT 200", [userId])
    ).map((e) => ({ id: Number(e.id), amountCents: e.amount_cents, kind: e.kind, refType: e.ref_type, refId: e.ref_id, memo: e.memo, createdAt: e.created_at }));
  }
}

module.exports = { WalletService };
