'use strict';
const ledger = require('../lib/ledger');
const { HttpError } = require('../lib/errors');
const { getInstrument, INSTRUMENTS } = require('../lib/instruments');
const { QTY_SCALE, toCents, toUnits, fromUnits, notionalCents, roundUnitsDown, feeCents } = require('../lib/money');
const { v } = require('../lib/http');
const { tierForUser, publicTier } = require('../lib/tiers');
const { nowIso, isUniqueViolation } = require('../db');

function serializeOrder(o) {
  if (!o) return null;
  return {
    id: Number(o.id),
    symbol: o.symbol,
    side: o.side,
    type: o.type,
    quantity: fromUnits(o.qty_units),
    limitPrice: o.limit_price,
    status: o.status,
    fillPrice: o.fill_price,
    notionalCents: o.fill_notional_cents,
    feeCents: o.fee_cents,
    realizedPnlCents: o.realized_pnl_cents,
    source: o.source,
    clientOrderId: o.client_order_id,
    createdAt: o.created_at,
    closedAt: o.closed_at,
  };
}

class TradingService {
  constructor({ db, market, broker, config }) {
    this.db = db;
    this.market = market;
    this.broker = broker;
    this.config = config;
    this.matching = false;
    market.on('ticks', (quotes) => {
      this.onTicks(quotes).catch((err) => console.error('[trading] tick error', err.message));
    });
  }

  _order(id) {
    return this.db.get('SELECT * FROM orders WHERE id = ?', [id]);
  }

  _position(userId, symbol) {
    return this.db.get('SELECT * FROM positions WHERE user_id = ? AND symbol = ?', [userId, symbol]);
  }

  async placeOrder(userId, input = {}) {
    const inst = getInstrument(input.symbol);
    if (!inst) throw new HttpError(400, 'Unknown symbol');
    const side = v.oneOf(input.side, 'side', ['buy', 'sell']);
    const type = v.oneOf(input.type || 'market', 'type', ['market', 'limit']);
    const clientOrderId = v.optionalKey(input.clientOrderId, 'clientOrderId');
    const source = input.source === 'auto-invest' ? 'auto-invest' : 'manual';

    const existingFor = async () => {
      const existing = clientOrderId && (await this.db.get('SELECT * FROM orders WHERE user_id = ? AND client_order_id = ?', [userId, clientOrderId]));
      return existing ? { order: serializeOrder(existing), duplicate: true } : null;
    };
    const dup = await existingFor();
    if (dup) return dup;

    const quote = this.market.getQuote(inst.symbol);
    if (!quote) throw new HttpError(503, 'No price available for this instrument');

    const limitPrice = type === 'limit' ? v.positiveNumber(input.limitPrice, 'limitPrice') : null;
    const refPrice = type === 'limit' ? limitPrice : side === 'buy' ? quote.ask : quote.bid;

    let qtyUnits;
    const hasAmount = input.amount !== undefined && input.amount !== null && input.amount !== '';
    if (hasAmount) {
      if (type !== 'market') throw new HttpError(400, 'Dollar amounts are only supported for market orders');
      const amountCents = toCents(v.positiveNumber(input.amount, 'amount'));
      // For buys, leave room for the commission so the total stays within the amount.
      const effPrice = side === 'buy' ? refPrice * (1 + inst.feeBps / 10_000) : refPrice;
      qtyUnits = Math.floor((amountCents / 100 / effPrice) * QTY_SCALE);
    } else {
      qtyUnits = toUnits(v.positiveNumber(input.quantity, 'quantity'));
    }
    qtyUnits = roundUnitsDown(qtyUnits, inst.qtyDecimals);
    if (qtyUnits <= 0) throw new HttpError(400, `Quantity too small (minimum step ${10 ** -inst.qtyDecimals})`);

    const notional = notionalCents(qtyUnits, refPrice);
    const { minOrderNotionalCents, maxOrderNotionalCents } = this.config.limits;
    if (notional < minOrderNotionalCents) throw new HttpError(400, `Order value must be at least $${minOrderNotionalCents / 100}`);
    if (notional > maxOrderNotionalCents) throw new HttpError(400, `Order value exceeds the $${maxOrderNotionalCents / 100} limit`);

    try {
      return await this.db.tx(async () => {
        await this.db.lockUser(userId);
        const orderId = await this.db.insert(
          `INSERT INTO orders (user_id, symbol, side, type, qty_units, limit_price, status, source, client_order_id, created_at)
           VALUES (?,?,?,?,?,?, 'open', ?, ?, ?)`,
          [userId, inst.symbol, side, type, qtyUnits, limitPrice, source, clientOrderId, nowIso()]
        );
        const ref = { refType: 'order', refId: orderId };

        if (type === 'market') {
          await this._fill(await this._order(orderId), quote);
        } else if (side === 'buy') {
          const tier = await tierForUser(this.db, userId);
          const hold = notional + feeCents(notional, inst.feeBps * tier.feeMultiplier);
          await ledger.hold(this.db, userId, hold, 'order_hold', { ...ref, memo: `Limit buy ${inst.symbol} @ ${limitPrice}` });
          await this.db.run('UPDATE orders SET hold_cents = ? WHERE id = ?', [hold, orderId]);
        } else {
          const pos = await this._position(userId, inst.symbol);
          if (!pos || pos.qty_units - pos.held_units < qtyUnits) throw new HttpError(400, 'Insufficient holdings', 'INSUFFICIENT_HOLDINGS');
          await this.db.run('UPDATE positions SET held_units = held_units + ? WHERE user_id = ? AND symbol = ?', [qtyUnits, userId, inst.symbol]);
        }

        // A limit order that is already marketable fills straight away.
        const order = await this._order(orderId);
        if (order.status === 'open' && this._isMarketable(order, quote)) await this._fill(order, quote);

        await this.db.audit({ actorId: userId, action: 'order.place', targetType: 'order', targetId: orderId, detail: { symbol: inst.symbol, side, type } });
        return { order: serializeOrder(await this._order(orderId)), duplicate: false };
      });
    } catch (err) {
      // Two identical requests raced: the second hits the unique key, so return the first.
      if (isUniqueViolation(err)) {
        const again = await existingFor();
        if (again) return again;
      }
      throw err;
    }
  }

  _isMarketable(order, quote) {
    if (order.type !== 'limit') return true;
    return order.side === 'buy' ? quote.ask <= order.limit_price : quote.bid >= order.limit_price;
  }

  // Must run inside a transaction that holds the order owner's lock.
  async _fill(order, quote) {
    const inst = getInstrument(order.symbol);
    const { fillPrice, brokerRef } = this.broker.executeMarket({ symbol: order.symbol, side: order.side, qtyUnits: order.qty_units }, quote);
    const notional = notionalCents(order.qty_units, fillPrice);
    const tier = await tierForUser(this.db, order.user_id);
    const fee = feeCents(notional, inst.feeBps * tier.feeMultiplier);
    const ref = { refType: 'order', refId: Number(order.id) };
    const memo = `${order.side.toUpperCase()} ${fromUnits(order.qty_units)} ${order.symbol} @ ${Number(fillPrice.toPrecision(8))}`;
    let realized = null;

    if (order.side === 'buy') {
      if (order.hold_cents > 0) await ledger.release(this.db, order.user_id, order.hold_cents, 'order_release', { ...ref, memo: 'Limit order filled' });
      await ledger.debit(this.db, order.user_id, notional, 'trade_buy', { ...ref, memo });
      if (fee > 0) await ledger.debit(this.db, order.user_id, fee, 'fee', { ...ref, memo: 'Commission' });
      await this.db.run('INSERT INTO positions (user_id, symbol) VALUES (?, ?) ON CONFLICT (user_id, symbol) DO NOTHING', [order.user_id, order.symbol]);
      await this.db.run('UPDATE positions SET qty_units = qty_units + ?, cost_cents = cost_cents + ? WHERE user_id = ? AND symbol = ?', [
        order.qty_units, notional + fee, order.user_id, order.symbol,
      ]);
    } else {
      const pos = await this._position(order.user_id, order.symbol);
      const free = pos ? pos.qty_units - pos.held_units : 0;
      const reserved = order.type === 'limit';
      if (!pos || (reserved ? pos.held_units < order.qty_units : free < order.qty_units))
        throw new HttpError(400, 'Insufficient holdings', 'INSUFFICIENT_HOLDINGS');
      const costPortion = Math.round((pos.cost_cents * order.qty_units) / pos.qty_units);
      realized = notional - fee - costPortion;
      await ledger.credit(this.db, order.user_id, notional, 'trade_sell', { ...ref, memo });
      if (fee > 0) await ledger.debit(this.db, order.user_id, fee, 'fee', { ...ref, memo: 'Commission' });
      await this.db.run(
        `UPDATE positions SET qty_units = qty_units - ?, held_units = held_units - ?, cost_cents = cost_cents - ?,
           realized_pnl_cents = realized_pnl_cents + ? WHERE user_id = ? AND symbol = ?`,
        [order.qty_units, reserved ? order.qty_units : 0, costPortion, realized, order.user_id, order.symbol]
      );
    }

    await this.db.run(
      `UPDATE orders SET status = 'filled', fill_price = ?, fill_notional_cents = ?, fee_cents = ?, realized_pnl_cents = ?,
         broker_ref = ?, closed_at = ? WHERE id = ?`,
      [fillPrice, notional, fee, realized, brokerRef, nowIso(), order.id]
    );
  }

  async _releaseReservation(order) {
    const ref = { refType: 'order', refId: Number(order.id) };
    if (order.side === 'buy' && order.hold_cents > 0) await ledger.release(this.db, order.user_id, order.hold_cents, 'order_release', { ...ref, memo: 'Order closed' });
    if (order.side === 'sell' && order.type === 'limit')
      await this.db.run('UPDATE positions SET held_units = held_units - ? WHERE user_id = ? AND symbol = ?', [order.qty_units, order.user_id, order.symbol]);
  }

  cancelOrder(userId, orderId) {
    return this.db.tx(async () => {
      await this.db.lockUser(userId);
      const order = await this._order(orderId);
      if (!order || Number(order.user_id) !== userId) throw new HttpError(404, 'Order not found');
      if (order.status !== 'open') throw new HttpError(400, `Order is already ${order.status}`);
      await this._releaseReservation(order);
      await this.db.run("UPDATE orders SET status = 'cancelled', closed_at = ? WHERE id = ?", [nowIso(), orderId]);
      await this.db.audit({ actorId: userId, action: 'order.cancel', targetType: 'order', targetId: orderId });
      return serializeOrder(await this._order(orderId));
    });
  }

  // Match open limit orders against new prices. One query per tick; skip a tick if the last is still running.
  async onTicks(quotes) {
    if (this.matching) return;
    this.matching = true;
    try {
      const bySymbol = new Map(quotes.map((q) => [q.symbol, q]));
      const open = await this.db.all("SELECT * FROM orders WHERE status = 'open' ORDER BY id");
      for (const order of open) {
        const quote = bySymbol.get(order.symbol);
        if (!quote || !this._isMarketable(order, quote)) continue;
        try {
          await this.db.tx(async () => {
            await this.db.lockUser(order.user_id);
            const fresh = await this._order(order.id);
            if (fresh.status === 'open') await this._fill(fresh, quote);
          });
        } catch (err) {
          // Can't fill (e.g. holdings changed): reject and free the reservation.
          await this.db.tx(async () => {
            await this.db.lockUser(order.user_id);
            const fresh = await this._order(order.id);
            if (fresh.status !== 'open') return;
            await this._releaseReservation(fresh);
            await this.db.run("UPDATE orders SET status = 'rejected', closed_at = ? WHERE id = ?", [nowIso(), order.id]);
          });
          console.warn(`[trading] order ${order.id} rejected: ${err.message}`);
        }
      }
    } finally {
      this.matching = false;
    }
  }

  async listOrders(userId, { status, limit = 100 } = {}) {
    const lim = Math.min(Math.max(Number(limit) || 100, 1), 500);
    const rows = status
      ? await this.db.all('SELECT * FROM orders WHERE user_id = ? AND status = ? ORDER BY id DESC LIMIT ?', [userId, status, lim])
      : await this.db.all('SELECT * FROM orders WHERE user_id = ? ORDER BY id DESC LIMIT ?', [userId, lim]);
    return rows.map(serializeOrder);
  }

  async portfolio(userId) {
    const { cashCents, heldCents } = await ledger.balances(this.db, userId);
    const user = await this.db.get('SELECT manual_pnl_cents, pnl_review_needed, pnl_review_note FROM users WHERE id = ?', [userId]);
    const positions = (await this.db.all('SELECT * FROM positions WHERE user_id = ? AND (qty_units > 0 OR realized_pnl_cents != 0) ORDER BY symbol', [userId])).map((p) => {
      const inst = getInstrument(p.symbol);
      const quote = this.market.getQuote(p.symbol);
      const marketValueCents = quote ? notionalCents(p.qty_units, quote.mid) : 0;
      return {
        symbol: p.symbol,
        name: inst?.name,
        assetClass: inst?.assetClass,
        quantity: fromUnits(p.qty_units),
        heldQuantity: fromUnits(p.held_units),
        avgPrice: p.qty_units > 0 ? p.cost_cents / 100 / fromUnits(p.qty_units) : null,
        price: quote?.mid ?? null,
        costCents: p.cost_cents,
        marketValueCents,
        unrealizedPnlCents: p.qty_units > 0 ? marketValueCents - p.cost_cents : 0,
        realizedPnlCents: p.realized_pnl_cents,
      };
    });

    const invested = positions.reduce((s, p) => s + p.marketValueCents, 0);
    const plansCents = (
      await this.db.all("SELECT h.symbol, h.qty_units FROM investment_holdings h JOIN investments i ON i.id = h.investment_id WHERE i.user_id = ? AND i.status = 'active'", [userId])
    ).reduce((s, h) => {
      const q = this.market.getQuote(h.symbol);
      return s + (q ? notionalCents(h.qty_units, q.mid) : 0);
    }, 0);
    const equityCents = cashCents + heldCents + invested + plansCents;
    const flows = await this.db.get(
      `SELECT
         (SELECT COALESCE(SUM(amount_cents),0) FROM deposits WHERE user_id = ? AND status = 'succeeded') AS dep,
         (SELECT COALESCE(SUM(amount_cents),0) FROM withdrawals WHERE user_id = ? AND status = 'completed') AS wd`,
      [userId, userId]
    );
    const netDepositsCents = Number(flows.dep) - Number(flows.wd);

    return {
      cashCents,
      heldCents,
      investedCents: invested,
      plansCents,
      tier: publicTier(await tierForUser(this.db, userId)),
      equityCents,
      netDepositsCents,
      totalPnlCents: Number(user.manual_pnl_cents),
      pnlReviewNeeded: Boolean(user.pnl_review_needed),
      pnlReviewNote: user.pnl_review_note,
      positions,
    };
  }

  instruments() {
    return INSTRUMENTS.map(({ symbol, name, assetClass, feeBps, spreadBps, qtyDecimals }) => {
      const q = this.market.getQuote(symbol);
      const hist = this.market.getHistory(symbol);
      const open = hist[0]?.p ?? q?.mid;
      return { symbol, name, assetClass, feeBps, spreadBps, qtyDecimals, bid: q?.bid, ask: q?.ask, mid: q?.mid, changePct: open ? ((q.mid - open) / open) * 100 : 0 };
    });
  }
}

module.exports = { TradingService, serializeOrder };
