'use strict';
const ledger = require('../lib/ledger');
const { HttpError } = require('../lib/errors');
const { toCents } = require('../lib/money');
const { v } = require('../lib/http');
const { nowIso } = require('../db');
const pm = require('../lib/payment-methods');

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_PAYOUT_METHODS = 10;
const MAX_PENDING_WITHDRAWALS = 5;
const MAX_OPEN_MANUAL_DEPOSITS = 5;

function optionalPnlCents(value) {
  if (value === undefined) return null;
  if (!Number.isSafeInteger(value)) throw new HttpError(400, 'pnlCents must be an integer number of cents');
  return value;
}

function optionalTargetCashCents(value) {
  if (value === undefined) return null;
  if (!Number.isSafeInteger(value) || value < 0) throw new HttpError(400, 'targetCashCents must be a non-negative integer number of cents');
  return value;
}

const parseJson = (s, fallback) => {
  try { return s ? JSON.parse(s) : fallback; } catch { return fallback; }
};

// Older deposits stored just the instruction rows; newer ones also record which bank the money comes from.
const depositDetails = (raw) => {
  const det = parseJson(raw, []);
  if (Array.isArray(det)) return { instructions: det, fromBank: null, fromCountry: null };
  return { instructions: det.instructions || [], fromBank: det.fromBank || null, fromCountry: det.fromCountry || null };
};

const serializeDeposit = (d) =>
  d && {
    id: Number(d.id),
    userId: Number(d.user_id),
    email: d.email,
    method: d.method || 'card',
    amountCents: d.amount_cents,
    feeCents: Number(d.fee_cents || 0),
    status: d.status,
    providerStatus: d.provider_status || d.status,
    reference: d.reference || d.provider_ref,
    ...depositDetails(d.details),
    sentAt: d.sent_at,
    reviewNote: d.review_note,
    createdAt: d.created_at,
    completedAt: d.completed_at,
  };

const serializeWithdrawal = (w, { full = false } = {}) =>
  w && {
    id: Number(w.id),
    userId: Number(w.user_id),
    email: w.email,
    method: w.method || 'bank_transfer',
    amountCents: w.amount_cents,
    feeCents: Number(w.fee_cents || 0),
    receiveCents: w.amount_cents - Number(w.fee_cents || 0),
    destination: w.destination,
    reference: w.reference || `VT-W-${w.id}`,
    status: w.status,
    reviewNote: w.review_note,
    providerRef: w.provider_ref,
    createdAt: w.created_at,
    reviewedAt: w.reviewed_at,
    ...(full ? { payoutDetails: parseJson(w.pm_details, null), payoutMethodCreatedAt: w.pm_created_at } : {}),
  };

const serializePayoutMethod = (p) =>
  p && { id: Number(p.id), type: p.type, label: p.label, createdAt: p.created_at };

class WalletService {
  constructor({ db, payments, config, crypto = null }) {
    this.db = db;
    this.payments = payments;
    this.config = config;
    this.crypto = crypto;
  }

  catalog() {
    const cryptoWallet = !!(this.crypto && this.crypto.enabled);
    return {
      methods: pm.publicCatalog({ cryptoWallet }), banks: pm.BANKS, countries: pm.COUNTRIES, dailyWithdrawalCents: this.config.limits.dailyWithdrawalCents,
      crypto: cryptoWallet ? this.crypto.publicConfig() : null,
    };
  }

  async _flagPnlReview(userId, note) {
    await this.db.run('UPDATE users SET pnl_review_needed = 1, pnl_review_note = ? WHERE id = ?', [note, userId]);
  }

  async _applyPnlReview(userId, pnlCents) {
    if (pnlCents === null) return;
    const result = await this.db.run(
      'UPDATE users SET manual_pnl_cents = ?, pnl_review_needed = 0, pnl_review_note = NULL WHERE id = ?',
      [pnlCents, userId]
    );
    if (!result.changes) throw new HttpError(404, 'User not found');
  }

  async setManualPnl(admin, userId, pnlCents) {
    pnlCents = optionalPnlCents(pnlCents);
    if (pnlCents === null) throw new HttpError(400, 'pnlCents is required');
    return this.db.tx(async () => {
      await this.db.lockUser(userId);
      if (!await this.db.get('SELECT id FROM users WHERE id = ?', [userId])) throw new HttpError(404, 'User not found');
      await this._applyPnlReview(userId, pnlCents);
      const user = await this.db.get('SELECT pnl_review_needed FROM users WHERE id = ?', [userId]);
      await this.db.audit({
        actorId: admin.id, action: 'user.pnl.update', targetType: 'user', targetId: userId,
        detail: { pnlCents, reviewStillNeeded: Boolean(user.pnl_review_needed) },
      });
      return { userId, manualPnlCents: pnlCents, pnlReviewNeeded: Boolean(user.pnl_review_needed) };
    });
  }

  async _adjustAvailableCash(userId, targetCashCents, { note, refType = 'admin_cash_adjustment', refId = userId } = {}) {
    if (targetCashCents === null) return null;
    const { cashCents: beforeCashCents } = await ledger.balances(this.db, userId);
    const deltaCents = targetCashCents - beforeCashCents;
    if (!Number.isSafeInteger(deltaCents)) throw new HttpError(400, 'Available cash adjustment is out of range');
    const ref = {
      refType,
      refId,
      memo: note ? `Admin available cash adjustment: ${note}` : 'Admin available cash adjustment',
    };
    if (deltaCents > 0) await ledger.credit(this.db, userId, deltaCents, 'admin_cash_adjustment', ref);
    if (deltaCents < 0) await ledger.debit(this.db, userId, Math.abs(deltaCents), 'admin_cash_adjustment', ref);
    return { beforeCashCents, afterCashCents: targetCashCents, deltaCents };
  }

  async setUserAvailableCash({ actorId, userId, targetCashCents: rawTargetCashCents, pnlCents: rawPnlCents, note }) {
    const targetCashCents = optionalTargetCashCents(rawTargetCashCents);
    if (targetCashCents === null) throw new HttpError(400, 'cashCents is required');
    const pnlCents = optionalPnlCents(rawPnlCents);
    const cleanNote = note === undefined || note === null || note === '' ? null : v.string(note, 'note', { max: 300 });
    return this.db.tx(async () => {
      await this.db.lockUser(userId);
      const before = await this.db.get('SELECT manual_pnl_cents FROM users WHERE id = ?', [userId]);
      if (!before) throw new HttpError(404, 'User not found');
      const adjustment = await this._adjustAvailableCash(userId, targetCashCents, { note: cleanNote });
      await this._applyPnlReview(userId, pnlCents);
      const [after, balances] = await Promise.all([
        this.db.get('SELECT manual_pnl_cents, pnl_review_needed FROM users WHERE id = ?', [userId]),
        ledger.balances(this.db, userId),
      ]);
      await this.db.audit({
        actorId, action: 'user.cash.adjust', targetType: 'user', targetId: userId,
        detail: {
          note: cleanNote,
          deltaCents: adjustment.deltaCents,
          cashBeforeCents: adjustment.beforeCashCents,
          cashAfterCents: balances.cashCents,
          pnlBeforeCents: Number(before.manual_pnl_cents),
          pnlAfterCents: Number(after.manual_pnl_cents),
        },
      });
      return {
        userId, cashCents: balances.cashCents, manualPnlCents: Number(after.manual_pnl_cents),
        pnlReviewNeeded: Boolean(after.pnl_review_needed), deltaCents: adjustment.deltaCents,
      };
    });
  }

  // ---------- Deposits ----------

  async deposit(user, { amount, method = 'card', network, country, fromBank }) {
    const m = pm.getMethod(method);
    if (!m.deposit.enabled) throw new HttpError(400, `${m.name} deposits are not available`);
    if (m.deposit.mode === 'onchain') throw new HttpError(400, 'Send crypto from your connected wallet instead');
    const amountCents = toCents(v.positiveNumber(amount, 'Amount'));
    const min = Math.max(m.deposit.minCents, this.config.limits.minDepositCents);
    const max = Math.min(m.deposit.maxCents, this.config.limits.maxDepositCents);
    if (amountCents < min) throw new HttpError(400, `Minimum ${m.short.toLowerCase()} deposit is $${min / 100}`);
    if (amountCents > max) throw new HttpError(400, `Maximum ${m.short.toLowerCase()} deposit is $${(max / 100).toLocaleString('en-US')}`);
    const net = m.networks ? v.oneOf(network || m.networks[0], 'Network', m.networks) : null;
    const ctry = m.countries ? v.oneOf(country || m.countries[0], 'Country', m.countries) : null;
    const sender = ctry ? pm.cleanSenderBank(fromBank) : null;
    const feeCents = pm.depositFeeCents(m, amountCents);

    if (m.deposit.mode === 'instant') {
      // The provider charges amount + fee; the account is credited exactly `amount`.
      const result = await this.payments.createDeposit({ userId: user.id, email: user.email, amountCents: amountCents + feeCents, method });
      const id = await this.db.tx(async () => {
        await this.db.lockUser(user.id);
        const depositId = await this.db.insert(
          "INSERT INTO deposits (user_id, amount_cents, status, provider_status, provider, provider_ref, method, fee_cents, reference, created_at) VALUES (?,?, 'pending', ?, ?, ?, ?, ?, ?, ?)",
          [user.id, amountCents, result.status || 'pending', this.payments.name, result.reference, method, feeCents, pm.newReference('VT-D'), nowIso()]
        );
        await this._flagPnlReview(user.id, `Deposit #${depositId} is awaiting admin processing`);
        await this.db.audit({ actorId: user.id, action: 'deposit.create', targetType: 'deposit', targetId: depositId, detail: { amountCents, method } });
        return depositId;
      });
      return { deposit: serializeDeposit(await this.db.get('SELECT * FROM deposits WHERE id = ?', [id])), checkoutUrl: result.checkoutUrl || null };
    }

    // Manual methods: issue instructions with a unique reference and wait for the money to arrive.
    return this.db.tx(async () => {
      await this.db.lockUser(user.id);
      const { n } = await this.db.get("SELECT COUNT(*) AS n FROM deposits WHERE user_id = ? AND status = 'pending'", [user.id]);
      if (Number(n) >= MAX_OPEN_MANUAL_DEPOSITS) throw new HttpError(400, 'You have too many open deposits. Complete or cancel one first.');
      const reference = pm.newReference('VT-D');
      const instructions = pm.depositInstructions(m, { reference, network: net, country: ctry, userId: user.id, config: this.config });
      const id = await this.db.insert(
        "INSERT INTO deposits (user_id, amount_cents, status, provider, provider_ref, method, fee_cents, reference, details, created_at) VALUES (?,?, 'pending', 'manual', ?, ?, ?, ?, ?, ?)",
        [user.id, amountCents, reference, method, feeCents, reference, JSON.stringify(sender ? { instructions, fromBank: sender, fromCountry: ctry } : instructions), nowIso()]
      );
      await this._flagPnlReview(user.id, `Deposit #${id} is awaiting admin processing`);
      await this.db.audit({ actorId: user.id, action: 'deposit.create', targetType: 'deposit', targetId: id, detail: { amountCents, method, network: net, country: ctry, fromBank: sender } });
      return { deposit: serializeDeposit(await this.db.get('SELECT * FROM deposits WHERE id = ?', [id])), checkoutUrl: null };
    });
  }

  // Provider results are recorded for admin review; they never credit cash directly.
  async confirmDeposit(reference, status) {
    const found = await this.db.get('SELECT user_id FROM deposits WHERE provider_ref = ?', [reference]);
    if (!found) throw new HttpError(404, 'Deposit not found');
    return this.db.tx(async () => {
      await this.db.lockUser(found.user_id);
      const d = await this.db.get('SELECT * FROM deposits WHERE provider_ref = ?', [reference]);
      if (d.status !== 'pending') return serializeDeposit(d);
      const providerStatus = status === 'succeeded' ? 'succeeded' : 'failed';
      await this.db.run('UPDATE deposits SET provider_status = ? WHERE id = ?', [providerStatus, d.id]);
      await this.db.audit({
        action: 'deposit.provider_result', targetType: 'deposit', targetId: Number(d.id),
        detail: { provider: d.provider, status: providerStatus },
      });
      return serializeDeposit(await this.db.get('SELECT * FROM deposits WHERE id = ?', [d.id]));
    });
  }

  _creditDeposit(d) {
    const m = pm.METHODS[d.method] || pm.METHODS.card;
    return ledger.credit(this.db, d.user_id, d.amount_cents, 'deposit', { refType: 'deposit', refId: Number(d.id), memo: `Deposit · ${m.short}` });
  }

  async _ownPendingDeposit(user, id) {
    const d = await this.db.get('SELECT * FROM deposits WHERE id = ?', [id]);
    if (!d || Number(d.user_id) !== user.id) throw new HttpError(404, 'Deposit not found');
    if (d.status !== 'pending') throw new HttpError(400, `Deposit is already ${d.status}`);
    return d;
  }

  // User says "I've sent it": flags the deposit for the payments team.
  markDepositSent(user, id) {
    return this.db.tx(async () => {
      await this.db.lockUser(user.id);
      const d = await this._ownPendingDeposit(user, id);
      if (!d.sent_at) await this.db.run('UPDATE deposits SET sent_at = ? WHERE id = ?', [nowIso(), id]);
      await this.db.audit({ actorId: user.id, action: 'deposit.sent', targetType: 'deposit', targetId: id });
      return serializeDeposit(await this.db.get('SELECT * FROM deposits WHERE id = ?', [id]));
    });
  }

  cancelDeposit(user, id) {
    return this.db.tx(async () => {
      await this.db.lockUser(user.id);
      await this._ownPendingDeposit(user, id);
      await this.db.run("UPDATE deposits SET status = 'failed', review_note = 'Cancelled by you', completed_at = ? WHERE id = ?", [nowIso(), id]);
      await this.db.audit({ actorId: user.id, action: 'deposit.cancel', targetType: 'deposit', targetId: id });
      return serializeDeposit(await this.db.get('SELECT * FROM deposits WHERE id = ?', [id]));
    });
  }

  // Payments team confirms money arrived (or rejects, e.g. wrong amount or no payment found).
  async reviewDeposit(admin, id, { decision, note, receivedAmount, pnlCents: rawPnlCents, targetCashCents: rawTargetCashCents }) {
    v.oneOf(decision, 'decision', ['confirm', 'reject']);
    const reviewNote = note ? v.string(note, 'note', { max: 300 }) : null;
    const pnlCents = optionalPnlCents(rawPnlCents);
    const targetCashCents = optionalTargetCashCents(rawTargetCashCents);
    const found = await this.db.get('SELECT user_id FROM deposits WHERE id = ?', [id]);
    if (!found) throw new HttpError(404, 'Deposit not found');
    return this.db.tx(async () => {
      await this.db.lockUser(found.user_id);
      const d = await this.db.get('SELECT * FROM deposits WHERE id = ?', [id]);
      if (d.status !== 'pending') throw new HttpError(400, `Deposit is already ${d.status}`);
      const userBefore = await this.db.get('SELECT manual_pnl_cents FROM users WHERE id = ?', [d.user_id]);
      const cashBeforeCents = (await ledger.balances(this.db, d.user_id)).cashCents;
      if (decision === 'reject') {
        await this.db.run("UPDATE deposits SET status = 'failed', reviewed_by = ?, review_note = ?, completed_at = ? WHERE id = ?", [admin.id, reviewNote || 'Payment not received', nowIso(), id]);
        await this.db.run("UPDATE onchain_transfers SET status = 'ignored', note = ? WHERE deposit_id = ? AND status = 'pending'", [reviewNote || 'Deposit rejected by admin', id]);
      } else {
        // Credit what actually arrived if it differs from what the user said they would send.
        if (receivedAmount !== undefined && receivedAmount !== null && receivedAmount !== '') {
          const got = toCents(v.positiveNumber(receivedAmount, 'Received amount'));
          if (got !== d.amount_cents) {
            await this.db.run('UPDATE deposits SET amount_cents = ? WHERE id = ?', [got, id]);
            d.amount_cents = got;
          }
        }
        await this.db.run("UPDATE deposits SET status = 'succeeded', provider_status = 'succeeded', reviewed_by = ?, review_note = ?, completed_at = ? WHERE id = ?", [admin.id, reviewNote, nowIso(), id]);
        await this._creditDeposit(d);
        await this.db.run("UPDATE onchain_transfers SET status = 'credited', credited_at = ? WHERE deposit_id = ? AND status = 'pending'", [nowIso(), id]);
      }
      await this._adjustAvailableCash(d.user_id, targetCashCents, { note: reviewNote, refType: 'deposit', refId: id });
      await this._applyPnlReview(d.user_id, pnlCents);
      const [userAfter, balancesAfter] = await Promise.all([
        this.db.get('SELECT manual_pnl_cents FROM users WHERE id = ?', [d.user_id]),
        ledger.balances(this.db, d.user_id),
      ]);
      await this.db.audit({
        actorId: admin.id, action: `deposit.${decision}`, targetType: 'deposit', targetId: id,
        detail: {
          note: reviewNote, amountCents: d.amount_cents, pnlCents, targetCashCents,
          cashBeforeCents, cashAfterCents: balancesAfter.cashCents,
          pnlBeforeCents: Number(userBefore.manual_pnl_cents), pnlAfterCents: Number(userAfter.manual_pnl_cents),
        },
      });
      return serializeDeposit(await this.db.get('SELECT * FROM deposits WHERE id = ?', [id]));
    });
  }

  // ---------- Payout accounts ----------

  async listPayoutMethods(userId) {
    return (await this.db.all('SELECT * FROM payout_methods WHERE user_id = ? AND deleted_at IS NULL ORDER BY id DESC', [userId])).map(serializePayoutMethod);
  }

  addPayoutMethod(user, { type, details }) {
    const m = pm.getMethod(type);
    if (!m.withdraw.enabled) throw new HttpError(400, m.withdraw.note || `${m.name} withdrawals are not available`);
    const clean = pm.validatePayoutDetails(type, details || {});
    const label = pm.payoutLabel(type, clean);
    return this.db.tx(async () => {
      await this.db.lockUser(user.id);
      const existing = await this.db.all('SELECT * FROM payout_methods WHERE user_id = ? AND deleted_at IS NULL', [user.id]);
      if (existing.length >= MAX_PAYOUT_METHODS) throw new HttpError(400, `You can save up to ${MAX_PAYOUT_METHODS} payout accounts`);
      const dup = existing.find((p) => p.type === type && p.details === JSON.stringify(clean));
      if (dup) return serializePayoutMethod(dup);
      const id = await this.db.insert('INSERT INTO payout_methods (user_id, type, label, details, created_at) VALUES (?,?,?,?,?)', [
        user.id, type, label, JSON.stringify(clean), nowIso(),
      ]);
      await this.db.audit({ actorId: user.id, action: 'payout_method.add', targetType: 'payout_method', targetId: id, detail: { type, label } });
      return serializePayoutMethod(await this.db.get('SELECT * FROM payout_methods WHERE id = ?', [id]));
    });
  }

  removePayoutMethod(user, id) {
    return this.db.tx(async () => {
      await this.db.lockUser(user.id);
      const p = await this.db.get('SELECT * FROM payout_methods WHERE id = ? AND deleted_at IS NULL', [id]);
      if (!p || Number(p.user_id) !== user.id) throw new HttpError(404, 'Payout account not found');
      if (p.type === 'crypto_wallet') throw new HttpError(400, 'Unlink the wallet on the Deposit tab to remove it');
      await this.db.run('UPDATE payout_methods SET deleted_at = ? WHERE id = ?', [nowIso(), id]);
      await this.db.audit({ actorId: user.id, action: 'payout_method.remove', targetType: 'payout_method', targetId: id });
      return { ok: true };
    });
  }

  // ---------- Withdrawals ----------

  async requestWithdrawal(user, { amount, payoutMethodId, idempotencyKey }) {
    const amountCents = toCents(v.positiveNumber(amount, 'Amount'));
    const pmId = v.id(payoutMethodId, 'Payout account');
    const key = v.optionalKey(idempotencyKey, 'idempotencyKey');
    const { minWithdrawalCents, dailyWithdrawalCents } = this.config.limits;

    return this.db.tx(async () => {
      await this.db.lockUser(user.id);
      if (key) {
        const existing = await this.db.get('SELECT * FROM withdrawals WHERE user_id = ? AND idempotency_key = ?', [user.id, key]);
        if (existing) return serializeWithdrawal(existing);
      }
      const p = await this.db.get('SELECT * FROM payout_methods WHERE id = ? AND deleted_at IS NULL', [pmId]);
      if (!p || Number(p.user_id) !== user.id) throw new HttpError(400, 'Choose one of your saved payout accounts');
      const m = pm.getMethod(p.type);
      if (!m.withdraw.enabled) throw new HttpError(400, `${m.name} withdrawals are not available`);
      const details = parseJson(p.details, {});
      const min = Math.max(m.withdraw.minCents, minWithdrawalCents);
      if (amountCents < min) throw new HttpError(400, `Minimum ${m.short.toLowerCase()} withdrawal is $${min / 100}`);
      const feeCents = pm.withdrawalFeeCents(m, amountCents, details);
      if (amountCents <= feeCents) throw new HttpError(400, 'Amount must be more than the fee');

      const { n } = await this.db.get("SELECT COUNT(*) AS n FROM withdrawals WHERE user_id = ? AND status = 'pending'", [user.id]);
      if (Number(n) >= MAX_PENDING_WITHDRAWALS) throw new HttpError(400, 'You have too many withdrawals waiting for review');
      const { total } = await this.db.get(
        `SELECT COALESCE(SUM(amount_cents),0) AS total FROM withdrawals
         WHERE user_id = ? AND status IN ('pending','completed') AND created_at >= ?`,
        [user.id, nowIso(-DAY_MS)]
      );
      if (Number(total) + amountCents > dailyWithdrawalCents)
        throw new HttpError(400, `Daily withdrawal limit is $${(dailyWithdrawalCents / 100).toLocaleString('en-US')}`, 'LIMIT_EXCEEDED');

      const reference = pm.newReference('VT-W');
      const id = await this.db.insert(
        "INSERT INTO withdrawals (user_id, amount_cents, destination, status, idempotency_key, method, payout_method_id, fee_cents, reference, created_at) VALUES (?,?,?, 'pending', ?, ?, ?, ?, ?, ?)",
        [user.id, amountCents, p.label, key, p.type, pmId, feeCents, reference, nowIso()]
      );
      await ledger.hold(this.db, user.id, amountCents, 'withdrawal_hold', { refType: 'withdrawal', refId: id, memo: `Withdrawal requested · ${m.short}` });
      await this._flagPnlReview(user.id, `Withdrawal #${id} is awaiting admin processing`);
      await this.db.audit({ actorId: user.id, action: 'withdrawal.request', targetType: 'withdrawal', targetId: id, detail: { amountCents, feeCents, method: p.type } });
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

  async reviewWithdrawal(admin, id, { decision, note, txHash, pnlCents: rawPnlCents, targetCashCents: rawTargetCashCents }) {
    v.oneOf(decision, 'decision', ['approve', 'reject']);
    const reviewNote = note ? v.string(note, 'note', { max: 300 }) : null;
    const pnlCents = optionalPnlCents(rawPnlCents);
    const targetCashCents = optionalTargetCashCents(rawTargetCashCents);
    const found = await this.db.get('SELECT * FROM withdrawals WHERE id = ?', [id]);
    if (!found) throw new HttpError(404, 'Withdrawal not found');
    // Crypto payouts: check the chain first (outside the database transaction, it is a network call).
    let chainRef = null;
    if (decision === 'approve' && found.method === 'crypto_wallet' && found.status === 'pending') {
      if (!this.crypto) throw new HttpError(400, 'Crypto payouts are not switched on');
      const p = await this.db.get('SELECT * FROM payout_methods WHERE id = ?', [found.payout_method_id]);
      chainRef = await this.crypto.verifyPayout({ txHash, address: parseJson(p && p.details, {}).address, cents: found.amount_cents - Number(found.fee_cents || 0) });
    }
    return this.db.tx(async () => {
      await this.db.lockUser(found.user_id);
      const w = await this.db.get('SELECT * FROM withdrawals WHERE id = ?', [id]);
      if (w.status !== 'pending') throw new HttpError(400, `Withdrawal is already ${w.status}`);
      const userBefore = await this.db.get('SELECT manual_pnl_cents FROM users WHERE id = ?', [w.user_id]);
      const cashBeforeCents = (await ledger.balances(this.db, w.user_id)).cashCents;
      const ref = { refType: 'withdrawal', refId: id };

      if (decision === 'reject') {
        await ledger.release(this.db, w.user_id, w.amount_cents, 'withdrawal_release', { ...ref, memo: 'Withdrawal rejected' });
        await this.db.run("UPDATE withdrawals SET status = 'rejected', reviewed_by = ?, review_note = ?, reviewed_at = ? WHERE id = ?", [admin.id, reviewNote, nowIso(), id]);
      } else {
        const p = w.payout_method_id ? await this.db.get('SELECT * FROM payout_methods WHERE id = ?', [w.payout_method_id]) : null;
        const fee = Number(w.fee_cents || 0);
        let payout, provider = this.payments.name;
        if (w.method === 'crypto_wallet') {
          // Paid by the admin from the company wallet; we check the chain before marking it paid.
          const dup = await this.db.get("SELECT id FROM withdrawals WHERE provider = 'onchain' AND provider_ref = ?", [chainRef]);
          if (dup) throw new HttpError(400, `That transaction was already used for withdrawal #${dup.id}`);
          payout = { status: 'completed', reference: chainRef };
          provider = 'onchain';
        } else {
          payout = await this.payments.createPayout({
            withdrawalId: id, amountCents: w.amount_cents - fee, method: w.method, destination: w.destination, details: p ? parseJson(p.details, {}) : null,
          });
        }
        if (payout.status !== 'completed') throw new HttpError(502, 'Payout failed at the payment provider');
        const memo = fee ? `Withdrawal to ${w.destination} (incl. $${(fee / 100).toFixed(2)} fee)` : `Withdrawal to ${w.destination}`;
        await ledger.consumeHeld(this.db, w.user_id, w.amount_cents, 'withdrawal', { ...ref, memo });
        await this.db.run(
          "UPDATE withdrawals SET status = 'completed', provider = ?, provider_ref = ?, reviewed_by = ?, review_note = ?, reviewed_at = ? WHERE id = ?",
          [provider, payout.reference, admin.id, reviewNote, nowIso(), id]
        );
      }
      await this._adjustAvailableCash(w.user_id, targetCashCents, { note: reviewNote, refType: 'withdrawal', refId: id });
      await this._applyPnlReview(w.user_id, pnlCents);
      const [userAfter, balancesAfter] = await Promise.all([
        this.db.get('SELECT manual_pnl_cents FROM users WHERE id = ?', [w.user_id]),
        ledger.balances(this.db, w.user_id),
      ]);
      await this.db.audit({
        actorId: admin.id, action: `withdrawal.${decision}`, targetType: 'withdrawal', targetId: id,
        detail: {
          note: reviewNote, pnlCents, targetCashCents,
          cashBeforeCents, cashAfterCents: balancesAfter.cashCents,
          pnlBeforeCents: Number(userBefore.manual_pnl_cents), pnlAfterCents: Number(userAfter.manual_pnl_cents),
        },
      });
      return serializeWithdrawal(await this.db.get('SELECT * FROM withdrawals WHERE id = ?', [id]));
    });
  }

  // ---------- Lists ----------

  async listDeposits(userId) {
    return (await this.db.all('SELECT * FROM deposits WHERE user_id = ? ORDER BY id DESC LIMIT 100', [userId])).map(serializeDeposit);
  }

  async listWithdrawals(userId) {
    return (await this.db.all('SELECT * FROM withdrawals WHERE user_id = ? ORDER BY id DESC LIMIT 100', [userId])).map((w) => serializeWithdrawal(w));
  }

  async listAllDeposits(status) {
    const sql = `SELECT d.*, u.email FROM deposits d JOIN users u ON u.id = d.user_id ${status ? 'WHERE d.status = ?' : ''} ORDER BY d.id DESC LIMIT 200`;
    return (await this.db.all(sql, status ? [status] : [])).map(serializeDeposit);
  }

  async listAllWithdrawals(status) {
    const sql = `SELECT w.*, u.email, p.details AS pm_details, p.created_at AS pm_created_at
      FROM withdrawals w JOIN users u ON u.id = w.user_id LEFT JOIN payout_methods p ON p.id = w.payout_method_id
      ${status ? 'WHERE w.status = ?' : ''} ORDER BY w.id DESC LIMIT 200`;
    return (await this.db.all(sql, status ? [status] : [])).map((w) => serializeWithdrawal(w, { full: true }));
  }

  async transactions(userId) {
    return (
      await this.db.all("SELECT id, amount_cents, kind, ref_type, ref_id, memo, created_at FROM ledger_entries WHERE user_id = ? AND account = 'cash' ORDER BY id DESC LIMIT 200", [userId])
    ).map((e) => ({ id: Number(e.id), amountCents: e.amount_cents, kind: e.kind, refType: e.ref_type, refId: e.ref_id, memo: e.memo, createdAt: e.created_at }));
  }
}

module.exports = { WalletService };
