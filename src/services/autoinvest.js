'use strict';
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
  id: Number(p.id),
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

  async create(userId, { symbol, amount, interval, runNow }) {
    if (!getInstrument(symbol)) throw new HttpError(400, 'Unknown symbol');
    v.oneOf(interval, 'interval', INTERVALS);
    const amountCents = toCents(v.positiveNumber(amount, 'amount'));
    if (amountCents < this.config.limits.minOrderNotionalCents) throw new HttpError(400, 'Amount is too small');
    const now = new Date().toISOString();
    const id = await this.db.insert(
      'INSERT INTO invest_plans (user_id, symbol, amount_cents, interval, next_run_at, created_at) VALUES (?,?,?,?,?,?)',
      [userId, symbol, amountCents, interval, runNow ? now : nextRun(now, interval), now]
    );
    await this.db.audit({ actorId: userId, action: 'plan.create', targetType: 'plan', targetId: id, detail: { symbol, amountCents, interval } });
    if (runNow) await this.runPlan(await this.db.get('SELECT * FROM invest_plans WHERE id = ?', [id]));
    return serialize(await this.db.get('SELECT * FROM invest_plans WHERE id = ?', [id]));
  }

  async list(userId) {
    return (await this.db.all('SELECT * FROM invest_plans WHERE user_id = ? ORDER BY id DESC', [userId])).map(serialize);
  }

  async _own(userId, id) {
    const p = await this.db.get('SELECT * FROM invest_plans WHERE id = ?', [id]);
    if (!p || Number(p.user_id) !== userId) throw new HttpError(404, 'Plan not found');
    return p;
  }

  async update(userId, id, { active }) {
    await this._own(userId, id);
    await this.db.run('UPDATE invest_plans SET active = ? WHERE id = ?', [active ? 1 : 0, id]);
    return serialize(await this.db.get('SELECT * FROM invest_plans WHERE id = ?', [id]));
  }

  async remove(userId, id) {
    await this._own(userId, id);
    await this.db.run('DELETE FROM invest_plans WHERE id = ?', [id]);
  }

  async runPlan(plan) {
    const now = new Date().toISOString();
    let orderId = null;
    let error = null;
    try {
      const { order } = await this.trading.placeOrder(Number(plan.user_id), {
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
    await this.db.run('UPDATE invest_plans SET last_run_at = ?, last_order_id = COALESCE(?, last_order_id), last_error = ?, next_run_at = ? WHERE id = ?', [
      now, orderId, error, nextRun(plan.next_run_at < now ? now : plan.next_run_at, plan.interval), plan.id,
    ]);
    return { orderId, error };
  }

  async runDue() {
    if (this.running) return 0;
    this.running = true;
    try {
      const due = await this.db.all('SELECT * FROM invest_plans WHERE active = 1 AND next_run_at <= ?', [new Date().toISOString()]);
      for (const plan of due) await this.runPlan(plan);
      return due.length;
    } finally {
      this.running = false;
    }
  }

  start() {
    this.timer = setInterval(() => this.runDue().catch((e) => console.error('[auto-invest]', e.message)), this.config.autoInvestIntervalMs);
    this.timer.unref?.();
  }

  stop() {
    clearInterval(this.timer);
  }
}

module.exports = { AutoInvestService, nextRun };
