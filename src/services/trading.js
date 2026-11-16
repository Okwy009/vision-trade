'use strict';
const { tx, audit } = require('../db');
const ledger = require('../lib/ledger');
const { HttpError } = require('../lib/errors');
const { getInstrument, INSTRUMENTS } = require('../lib/instruments');
const { QTY_SCALE, toCents, toUnits, fromUnits, notionalCents, roundUnitsDown, feeCents } = require('../lib/money');
const { v } = require('../lib/http');

function serializeOrder(o) {
  if (!o) return null;
  return {
    id: o.id,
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
    this.q = {
      order: db.prepare('SELECT * FROM orders WHERE id = ?'),
      byClientId: db.prepare('SELECT * FROM orders WHERE user_id = ? AND client_order_id = ?'),
      openForSymbol: db.prepare("SELECT * FROM orders WHERE status = 'open' AND symbol = ? ORDER BY id"),
      position: db.prepare('SELECT * FROM positions WHERE user_id = ? AND symbol = ?'),
      ensurePosition: db.prepare('INSERT OR IGNORE INTO positions (user_id, symbol) VALUES (?, ?)'),
    };
    market.on('ticks', (quotes) => this.onTicks(quotes));
  }

  placeOrder(userId, input = {}) {
    const inst = getInstrument(input.symbol);
    if (!inst) throw new HttpError(400, 'Unknown symbol');
    const side = v.oneOf(input.side, 'side', ['buy', 'sell']);
    const type = v.oneOf(input.type || 'market', 'type', ['market', 'limit']);
    const clientOrderId = v.optionalKey(input.clientOrderId, 'clientOrderId');
    const source = input.source === 'auto-invest' ? 'auto-invest' : 'manual';

    if (clientOrderId) {
      const existing = this.q.byClientId.get(userId, clientOrderId);
      if (existing) return { order: serializeOrder(existing), duplicate: true };
    }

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

    return tx(this.db, () => {
      const { lastInsertRowid } = this.db
        .prepare(
          `INSERT INTO orders (user_id, symbol, side, type, qty_units, limit_price, status, source, client_order_id)
           VALUES (?,?,?,?,?,?, 'open', ?, ?)`
        )
        .run(userId, inst.symbol, side, type, qtyUnits, limitPrice, source, clientOrderId);
      const orderId = Number(lastInsertRowid);
      const ref = { refType: 'order', refId: orderId };

      if (type === 'market') {
        this._fill(this.q.order.get(orderId), quote);
      } else if (side === 'buy') {
        const hold = notional + feeCents(notional, inst.feeBps);
        ledger.hold(this.db, userId, hold, 'order_hold', { ...ref, memo: `Limit buy ${inst.symbol} @ ${limitPrice}` });
        this.db.prepare('UPDATE orders SET hold_cents = ? WHERE id = ?').run(hold, orderId);
      } else {
        const pos = this.q.position.get(userId, inst.symbol);
        if (!pos || pos.qty_units - pos.held_units < qtyUnits) throw new HttpError(400, 'Insufficient holdings', 'INSUFFICIENT_HOLDINGS');
        this.db.prepare('UPDATE positions SET held_units = held_units + ? WHERE user_id = ? AND symbol = ?').run(qtyUnits, userId, inst.symbol);
      }

      // A limit order that is already marketable fills straight away.
      const order = this.q.order.get(orderId);
      if (order.status === 'open' && this._isMarketable(order, quote)) this._fill(order, quote);

      audit(this.db, { actorId: userId, action: 'order.place', targetType: 'order', targetId: orderId, detail: { symbol: inst.symbol, side, type } });
      return { order: serializeOrder(this.q.order.get(orderId)), duplicate: false };
    });
  }

  _isMarketable(order, quote) {
    if (order.type !== 'limit') return true;
    return order.side === 'buy' ? quote.ask <= order.limit_price : quote.bid >= order.limit_price;
  }

  // Must run inside a transaction.
  _fill(order, quote) {
    const inst = getInstrument(order.symbol);
    const { fillPrice, brokerRef } = this.broker.executeMarket(
      { symbol: order.symbol, side: order.side, qtyUnits: order.qty_units },
      quote
    );
    const notional = notionalCents(order.qty_units, fillPrice);
    const fee = feeCents(notional, inst.feeBps);
    const ref = { refType: 'order', refId: order.id };
    const memo = `${order.side.toUpperCase()} ${fromUnits(order.qty_units)} ${order.symbol} @ ${Number(fillPrice.toPrecision(8))}`;
    let realized = null;

    if (order.side === 'buy') {
      if (order.hold_cents > 0) ledger.release(this.db, order.user_id, order.hold_cents, 'order_release', { ...ref, memo: 'Limit order filled' });
      ledger.debit(this.db, order.user_id, notional, 'trade_buy', { ...ref, memo });
      if (fee > 0) ledger.debit(this.db, order.user_id, fee, 'fee', { ...ref, memo: 'Commission' });
      this.q.ensurePosition.run(order.user_id, order.symbol);
      this.db
        .prepare('UPDATE positions SET qty_units = qty_units + ?, cost_cents = cost_cents + ? WHERE user_id = ? AND symbol = ?')
        .run(order.qty_units, notional + fee, order.user_id, order.symbol);
    } else {
      const pos = this.q.position.get(order.user_id, order.symbol);
      const free = pos ? pos.qty_units - pos.held_units : 0;
      const reserved = order.type === 'limit';
      if (!pos || (reserved ? pos.held_units < order.qty_units : free < order.qty_units))
        throw new HttpError(400, 'Insufficient holdings', 'INSUFFICIENT_HOLDINGS');
      const costPortion = Math.round((pos.cost_cents * order.qty_units) / pos.qty_units);
      realized = notional - fee - costPortion;
      ledger.credit(this.db, order.user_id, notional, 'trade_sell', { ...ref, memo });
      if (fee > 0) ledger.debit(this.db, order.user_id, fee, 'fee', { ...ref, memo: 'Commission' });
      this.db
        .prepare(
          `UPDATE positions SET qty_units = qty_units - ?, held_units = held_units - ?, cost_cents = cost_cents - ?,
             realized_pnl_cents = realized_pnl_cents + ? WHERE user_id = ? AND symbol = ?`
        )
        .run(order.qty_units, reserved ? order.qty_units : 0, costPortion, realized, order.user_id, order.symbol);
    }

    this.db
      .prepare(
        `UPDATE orders SET status = 'filled', fill_price = ?, fill_notional_cents = ?, fee_cents = ?, realized_pnl_cents = ?,
           broker_ref = ?, closed_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?`
      )
      .run(fillPrice, notional, fee, realized, brokerRef, order.id);
  }

  _releaseReservation(order) {
    const ref = { refType: 'order', refId: order.id };
    if (order.side === 'buy' && order.hold_cents > 0) ledger.release(this.db, order.user_id, order.hold_cents, 'order_release', { ...ref, memo: 'Order closed' });
    if (order.side === 'sell' && order.type === 'limit')
      this.db.prepare('UPDATE positions SET held_units = held_units - ? WHERE user_id = ? AND symbol = ?').run(order.qty_units, order.user_id, order.symbol);
  }

  cancelOrder(userId, orderId) {
    return tx(this.db, () => {
      const order = this.q.order.get(orderId);
      if (!order || order.user_id !== userId) throw new HttpError(404, 'Order not found');
      if (order.status !== 'open') throw new HttpError(400, `Order is already ${order.status}`);
      this._releaseReservation(order);
      this.db.prepare("UPDATE orders SET status = 'cancelled', closed_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?").run(orderId);
      audit(this.db, { actorId: userId, action: 'order.cancel', targetType: 'order', targetId: orderId });
      return serializeOrder(this.q.order.get(orderId));
    });
  }

  onTicks(quotes) {
    for (const quote of quotes) {
      for (const order of this.q.openForSymbol.all(quote.symbol)) {
        if (!this._isMarketable(order, quote)) continue;
        try {
          tx(this.db, () => this._fill(this.q.order.get(order.id), quote));
        } catch (err) {
          // Can't fill (e.g. holdings changed): reject and free the reservation.
          tx(this.db, () => {
            this._releaseReservation(order);
            this.db
              .prepare("UPDATE orders SET status = 'rejected', closed_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?")
              .run(order.id);
          });
          console.warn(`[trading] order ${order.id} rejected: ${err.message}`);
        }
      }
    }
  }

  listOrders(userId, { status, limit = 100 } = {}) {
    const lim = Math.min(Math.max(Number(limit) || 100, 1), 500);
    const rows = status
      ? this.db.prepare('SELECT * FROM orders WHERE user_id = ? AND status = ? ORDER BY id DESC LIMIT ?').all(userId, status, lim)
      : this.db.prepare('SELECT * FROM orders WHERE user_id = ? ORDER BY id DESC LIMIT ?').all(userId, lim);
    return rows.map(serializeOrder);
  }

  portfolio(userId) {
    const { cashCents, heldCents } = ledger.balances(this.db, userId);
    const positions = this.db
      .prepare('SELECT * FROM positions WHERE user_id = ? AND (qty_units > 0 OR realized_pnl_cents != 0) ORDER BY symbol')
      .all(userId)
      .map((p) => {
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
    const equityCents = cashCents + heldCents + invested;
    const flows = this.db
      .prepare(
        `SELECT
           (SELECT COALESCE(SUM(amount_cents),0) FROM deposits WHERE user_id = ? AND status = 'succeeded') AS dep,
           (SELECT COALESCE(SUM(amount_cents),0) FROM withdrawals WHERE user_id = ? AND status = 'completed') AS wd`
      )
      .get(userId, userId);
    const netDepositsCents = Number(flows.dep) - Number(flows.wd);

    return {
      cashCents,
      heldCents,
      investedCents: invested,
      equityCents,
      netDepositsCents,
      totalPnlCents: equityCents - netDepositsCents,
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
