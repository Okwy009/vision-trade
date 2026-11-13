'use strict';
const { audit } = require('../db');
const { HttpError } = require('../lib/errors');
const { getInstrument } = require('../lib/instruments');
const { toCents } = require('../lib/money');
const { v } = require('../lib/http');

const INTERVALS = ['hourly', 'daily', 'weekly', 'monthly'];

function nextRun(from, interval) {
  const d = new Date(from);
  if (interval === 'hourly') d.setUTCHours(d.getUTCHours() + 1);
  if (interval === 'daily') d.setUTCDate(d.getUTCDate() + 1);
  if (interval === 'weekly') d.setUTCDate(d.getUTCDate() + 7);
  if (interval === 'monthly') d.setUTCMonth(d.getUTCMonth() + 1);
  return d.toISOString();
}

const serialize = (p) => ({
  id: p.id,
  symbol: p.symbol,
  amountCents: p.amount_cents,
  interval: p.interval,
  active: !!p.active,
  nextRunAt: p.next_run_at,
  lastRunAt: p.last_run_at,
  lastOrderId: p.last_order_id,
  lastError: p.last_error,
  createdAt: p.created_at,
});

/** Recurring buys ("auto-invest"): buy a fixed dollar amount of an instrument on a schedule. */
class AutoInvestService {
  constructor({ db, trading, config }) {
    this.db = db;
    this.trading = trading;
    this.config = config;
    this.timer = null;
  }

  create(userId, { symbol, amount, interval, runNow }) {
    if (!getInstrument(symbol)) throw new HttpError(400, 'Unknown symbol');
    v.oneOf(interval, 'interval', INTERVALS);
    const amountCents = toCents(v.positiveNumber(amount, 'amount'));
    if (amountCents < this.config.limits.minOrderNotionalCents) throw new HttpError(400, 'Amount is too small');
    const now = new Date().toISOString();
    const { lastInsertRowid } = this.db
      .prepare('INSERT INTO invest_plans (user_id, symbol, amount_cents, interval, next_run_at) VALUES (?,?,?,?,?)')
      .run(userId, symbol, amountCents, interval, runNow ? now : nextRun(now, interval));
    const id = Number(lastInsertRowid);
    audit(this.db, { actorId: userId, action: 'plan.create', targetType: 'plan', targetId: id, detail: { symbol, amountCents, interval } });
    if (runNow) this.runPlan(this.db.prepare('SELECT * FROM invest_plans WHERE id = ?').get(id));
    return serialize(this.db.prepare('SELECT * FROM invest_plans WHERE id = ?').get(id));
  }

  list(userId) {
    return this.db.prepare('SELECT * FROM invest_plans WHERE user_id = ? ORDER BY id DESC').all(userId).map(serialize);
  }

  update(userId, id, { active }) {
    const p = this.db.prepare('SELECT * FROM invest_plans WHERE id = ?').get(id);
    if (!p || p.user_id !== userId) throw new HttpError(404, 'Plan not found');
    this.db.prepare('UPDATE invest_plans SET active = ? WHERE id = ?').run(active ? 1 : 0, id);
    return serialize(this.db.prepare('SELECT * FROM invest_plans WHERE id = ?').get(id));
  }

  remove(userId, id) {
    const p = this.db.prepare('SELECT * FROM invest_plans WHERE id = ?').get(id);
    if (!p || p.user_id !== userId) throw new HttpError(404, 'Plan not found');
    this.db.prepare('DELETE FROM invest_plans WHERE id = ?').run(id);
  }

  runPlan(plan) {
    const now = new Date().toISOString();
    let orderId = null;
    let error = null;
    try {
      const { order } = this.trading.placeOrder(plan.user_id, {
        symbol: plan.symbol,
        side: 'buy',
        type: 'market',
        amount: plan.amount_cents / 100,
        source: 'auto-invest',
        clientOrderId: `plan${plan.id}-${plan.next_run_at.replace(/[^0-9]/g, '')}`, // one order per scheduled slot
      });
      orderId = order.id;
    } catch (err) {
      error = err.message;
    }
    this.db
      .prepare('UPDATE invest_plans SET last_run_at = ?, last_order_id = COALESCE(?, last_order_id), last_error = ?, next_run_at = ? WHERE id = ?')
      .run(now, orderId, error, nextRun(plan.next_run_at < now ? now : plan.next_run_at, plan.interval), plan.id);
    return { orderId, error };
  }

  runDue() {
    const due = this.db.prepare('SELECT * FROM invest_plans WHERE active = 1 AND next_run_at <= ?').all(new Date().toISOString());
    for (const plan of due) this.runPlan(plan);
    return due.length;
  }

  start() {
    this.timer = setInterval(() => this.runDue(), this.config.autoInvestIntervalMs);
    this.timer.unref?.();
  }

  stop() {
    clearInterval(this.timer);
  }
}

module.exports = { AutoInvestService, nextRun };
