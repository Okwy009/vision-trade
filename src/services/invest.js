'use strict';
const crypto = require('node:crypto');
const { nowIso } = require('../db');
const ledger = require('../lib/ledger');
const { HttpError } = require('../lib/errors');
const { getInstrument } = require('../lib/instruments');
const { toCents, fromUnits, notionalCents, roundUnitsDown, feeCents, QTY_SCALE } = require('../lib/money');
const { v } = require('../lib/http');
const { TIERS, MIN_INVEST_CENTS, tierForAmount, investedPrincipal, publicTier } = require('../lib/tiers');

// Ready-made portfolios by risk level. Weights are percentages and must add up to 100.
// Their value moves with the market: nothing here promises a return.
const PORTFOLIOS = [
  {
    id: 'conservative', name: 'Conservative', risk: 1,
    summary: 'Mostly gold, major currencies and large, established companies. Smaller swings, lower expected growth.',
    allocation: { 'XAU/USD': 35, 'EUR/USD': 25, 'GBP/USD': 10, MSFT: 15, AAPL: 15 },
  },
  {
    id: 'balanced', name: 'Balanced', risk: 2,
    summary: 'A spread across stocks, gold, currencies and the two largest cryptocurrencies.',
    allocation: { 'XAU/USD': 20, 'EUR/USD': 10, AAPL: 15, MSFT: 15, AMZN: 10, NVDA: 10, 'BTC-USD': 15, 'ETH-USD': 5 },
  },
  {
    id: 'growth', name: 'Growth', risk: 3,
    summary: 'Leans on fast-growing tech companies and crypto. Bigger ups and downs.',
    allocation: { NVDA: 20, MSFT: 15, AMZN: 10, TSLA: 10, 'BTC-USD': 25, 'ETH-USD': 10, 'SOL-USD': 5, 'XAU/USD': 5 },
  },
  {
    id: 'aggressive', name: 'Aggressive', risk: 4,
    summary: 'Crypto-heavy with high-growth stocks. Can rise or fall sharply in a short time.',
    allocation: { 'BTC-USD': 35, 'ETH-USD': 25, 'SOL-USD': 15, 'XRP-USD': 5, NVDA: 10, TSLA: 10 },
  },
];
for (const p of PORTFOLIOS) {
  const total = Object.values(p.allocation).reduce((a, b) => a + b, 0);
  if (total !== 100) throw new Error(`Portfolio ${p.id} weights add up to ${total}, not 100`);
  for (const s of Object.keys(p.allocation)) if (!getInstrument(s)) throw new Error(`Portfolio ${p.id} uses unknown symbol ${s}`);
}
const getPortfolio = (id) => PORTFOLIOS.find((p) => p.id === id);

class InvestService {
  constructor({ db, market, broker, config }) {
    this.db = db;
    this.market = market;
    this.broker = broker;
    this.config = config;
  }

  catalog() {
    return {
      portfolios: PORTFOLIOS.map((p) => ({
        ...p,
        minTier: TIERS.find((t) => t.portfolios.includes(p.id)).id,
        holdings: Object.entries(p.allocation).map(([symbol, weight]) => ({ symbol, name: getInstrument(symbol).name, assetClass: getInstrument(symbol).assetClass, weight })),
      })),
      tiers: TIERS.map(publicTier),
      minInvestCents: MIN_INVEST_CENTS,
    };
  }

  async _investment(userId, id) {
    const inv = await this.db.get('SELECT * FROM investments WHERE id = ?', [id]);
    if (!inv || Number(inv.user_id) !== userId) throw new HttpError(404, 'Investment not found');
    if (inv.status !== 'active') throw new HttpError(400, 'This investment is closed');
    return inv;
  }

  async _value(investmentId) {
    const rows = await this.db.all('SELECT * FROM investment_holdings WHERE investment_id = ? AND qty_units > 0 ORDER BY symbol', [investmentId]);
    let value = 0;
    const holdings = rows.map((h) => {
      const q = this.market.getQuote(h.symbol);
      const mv = q ? notionalCents(h.qty_units, q.mid) : 0;
      value += mv;
      return { symbol: h.symbol, name: getInstrument(h.symbol)?.name, quantity: fromUnits(h.qty_units), price: q?.mid ?? null, valueCents: mv, costCents: h.cost_cents };
    });
    for (const h of holdings) h.weightPct = value ? (h.valueCents / value) * 100 : 0;
    return { valueCents: value, holdings };
  }

  async overview(userId) {
    const principal = await investedPrincipal(this.db, userId);
    const tier = tierForAmount(principal);
    const next = TIERS[TIERS.indexOf(tier) + 1] || null;
    const investments = [];
    for (const inv of await this.db.all("SELECT * FROM investments WHERE user_id = ? AND status = 'active' ORDER BY id DESC", [userId])) {
      const { valueCents, holdings } = await this._value(inv.id);
      const p = getPortfolio(inv.portfolio);
      investments.push({
        id: Number(inv.id), portfolio: inv.portfolio, name: p?.name, risk: p?.risk,
        investedCents: inv.principal_cents, valueCents, pnlCents: valueCents - inv.principal_cents,
        pnlPct: inv.principal_cents ? ((valueCents - inv.principal_cents) / inv.principal_cents) * 100 : 0,
        realizedPnlCents: inv.realized_pnl_cents, holdings, createdAt: inv.created_at,
      });
    }
    const totalValue = investments.reduce((s, i) => s + i.valueCents, 0);
    return {
      tier: publicTier(tier),
      nextTier: next ? { ...publicTier(next), remainingCents: next.minCents - principal } : null,
      investedCents: principal,
      valueCents: totalValue,
      pnlCents: totalValue - principal,
      cashCents: (await ledger.balances(this.db, userId)).cashCents,
      investments,
    };
  }

  // Buy each asset in the portfolio for its share of `amountCents`. Must run inside a locked transaction.
  async _buy(userId, inv, portfolio, amountCents, feeMultiplier) {
    const entries = Object.entries(portfolio.allocation);
    let allocated = 0;
    let spent = 0;
    for (const [i, [symbol, weight]] of entries.entries()) {
      const leg = i === entries.length - 1 ? amountCents - allocated : Math.floor((amountCents * weight) / 100);
      allocated += leg;
      const inst = getInstrument(symbol);
      const quote = this.market.getQuote(symbol);
      if (!quote || leg <= 0) continue;
      const effPrice = quote.ask * (1 + (inst.feeBps * feeMultiplier) / 10_000);
      const units = roundUnitsDown(Math.floor((leg / 100 / effPrice) * QTY_SCALE), inst.qtyDecimals);
      if (units <= 0) continue; // too small for this asset's quantity step; stays as cash
      const { fillPrice, brokerRef } = this.broker.executeMarket({ symbol, side: 'buy', qtyUnits: units }, quote);
      const notional = notionalCents(units, fillPrice);
      const fee = feeCents(notional, inst.feeBps * feeMultiplier);
      const orderId = await this._recordOrder(userId, inv.id, symbol, 'buy', units, fillPrice, notional, fee, null, brokerRef);
      const ref = { refType: 'investment', refId: Number(inv.id) };
      await ledger.debit(this.db, userId, notional, 'invest_buy', { ...ref, memo: `${portfolio.name} portfolio: buy ${fromUnits(units)} ${symbol} @ ${Number(fillPrice.toPrecision(8))} (order ${orderId})` });
      if (fee > 0) await ledger.debit(this.db, userId, fee, 'fee', { ...ref, memo: 'Commission (portfolio)' });
      await this.db.run(
        `INSERT INTO investment_holdings (investment_id, symbol, qty_units, cost_cents) VALUES (?,?,?,?)
         ON CONFLICT (investment_id, symbol) DO UPDATE SET qty_units = investment_holdings.qty_units + excluded.qty_units,
           cost_cents = investment_holdings.cost_cents + excluded.cost_cents`,
        [inv.id, symbol, units, notional + fee]
      );
      spent += notional + fee;
    }
    if (spent === 0) throw new HttpError(400, 'Amount is too small to buy any of these assets');
    await this.db.run('UPDATE investments SET principal_cents = principal_cents + ? WHERE id = ?', [spent, inv.id]);
    return spent;
  }

  _recordOrder(userId, investmentId, symbol, side, units, price, notional, fee, realized, brokerRef) {
    const now = nowIso();
    return this.db.insert(
      `INSERT INTO orders (user_id, symbol, side, type, qty_units, status, fill_price, fill_notional_cents, fee_cents, realized_pnl_cents,
         broker_ref, source, client_order_id, created_at, closed_at)
       VALUES (?,?,?, 'market', ?, 'filled', ?,?,?,?,?, 'portfolio', ?, ?, ?)`,
      [userId, symbol, side, units, price, notional, fee, realized, brokerRef, `inv${investmentId}-${crypto.randomUUID()}`, now, now]
    );
  }

  async _checkAmount(userId, amount) {
    const amountCents = toCents(v.positiveNumber(amount, 'amount'));
    if (amountCents < MIN_INVEST_CENTS) throw new HttpError(400, `The minimum investment is $${MIN_INVEST_CENTS / 100}`);
    if (amountCents > this.config.limits.maxOrderNotionalCents) throw new HttpError(400, `The maximum per investment is $${(this.config.limits.maxOrderNotionalCents / 100).toLocaleString('en-US')}`);
    if ((await ledger.balances(this.db, userId)).cashCents < amountCents) throw new HttpError(400, 'Insufficient available balance. Add funds in your Wallet first.', 'INSUFFICIENT_FUNDS');
    return amountCents;
  }

  async invest(userId, { portfolio: portfolioId, amount }) {
    const portfolio = getPortfolio(portfolioId);
    if (!portfolio) throw new HttpError(400, 'Unknown portfolio');
    return this.db.tx(async () => {
      await this.db.lockUser(userId);
      const amountCents = await this._checkAmount(userId, amount);
      // The tier you reach with this investment decides which portfolios you can open and your fee rate.
      const tier = tierForAmount((await investedPrincipal(this.db, userId)) + amountCents);
      if (!tier.portfolios.includes(portfolio.id)) {
        const needed = TIERS.find((t) => t.portfolios.includes(portfolio.id));
        throw new HttpError(403, `The ${portfolio.name} portfolio unlocks at ${needed.name} tier ($${(needed.minCents / 100).toLocaleString('en-US')}+ invested)`);
      }
      const id = await this.db.insert('INSERT INTO investments (user_id, portfolio, created_at) VALUES (?,?,?)', [userId, portfolio.id, nowIso()]);
      const inv = await this.db.get('SELECT * FROM investments WHERE id = ?', [id]);
      const spent = await this._buy(userId, inv, portfolio, amountCents, tier.feeMultiplier);
      await this.db.audit({ actorId: userId, action: 'investment.open', targetType: 'investment', targetId: id, detail: { portfolio: portfolio.id, amountCents, spent, tier: tier.id } });
      return { investmentId: id, spentCents: spent, tier: publicTier(tier) };
    });
  }

  async topUp(userId, investmentId, { amount }) {
    return this.db.tx(async () => {
      await this.db.lockUser(userId);
      const inv = await this._investment(userId, investmentId);
      const amountCents = await this._checkAmount(userId, amount);
      const tier = tierForAmount((await investedPrincipal(this.db, userId)) + amountCents);
      const spent = await this._buy(userId, inv, getPortfolio(inv.portfolio), amountCents, tier.feeMultiplier);
      await this.db.audit({ actorId: userId, action: 'investment.topup', targetType: 'investment', targetId: investmentId, detail: { amountCents, spent } });
      return { investmentId: Number(inv.id), spentCents: spent, tier: publicTier(tier) };
    });
  }

  // Sell a percentage (1–100) of every holding in the investment back to available cash.
  async withdraw(userId, investmentId, { percent }) {
    const pct = Number(percent);
    if (!Number.isFinite(pct) || pct <= 0 || pct > 100) throw new HttpError(400, 'Choose a percentage between 1 and 100');
    const all = pct === 100;
    return this.db.tx(async () => {
      await this.db.lockUser(userId);
      const inv = await this._investment(userId, investmentId);
      const feeMultiplier = tierForAmount(await investedPrincipal(this.db, userId)).feeMultiplier;
      let proceeds = 0;
      let realized = 0;
      for (const h of await this.db.all('SELECT * FROM investment_holdings WHERE investment_id = ? AND qty_units > 0 ORDER BY symbol', [inv.id])) {
        const inst = getInstrument(h.symbol);
        const units = all ? h.qty_units : roundUnitsDown(Math.floor((h.qty_units * pct) / 100), inst.qtyDecimals);
        if (units <= 0) continue;
        const quote = this.market.getQuote(h.symbol);
        const { fillPrice, brokerRef } = this.broker.executeMarket({ symbol: h.symbol, side: 'sell', qtyUnits: units }, quote);
        const notional = notionalCents(units, fillPrice);
        const fee = feeCents(notional, inst.feeBps * feeMultiplier);
        const costPortion = all ? h.cost_cents : Math.round((h.cost_cents * units) / h.qty_units);
        const legPnl = notional - fee - costPortion;
        const orderId = await this._recordOrder(userId, inv.id, h.symbol, 'sell', units, fillPrice, notional, fee, legPnl, brokerRef);
        const ref = { refType: 'investment', refId: Number(inv.id) };
        await ledger.credit(this.db, userId, notional, 'invest_sell', { ...ref, memo: `${getPortfolio(inv.portfolio).name} portfolio: sell ${fromUnits(units)} ${h.symbol} @ ${Number(fillPrice.toPrecision(8))} (order ${orderId})` });
        if (fee > 0) await ledger.debit(this.db, userId, fee, 'fee', { ...ref, memo: 'Commission (portfolio)' });
        await this.db.run('UPDATE investment_holdings SET qty_units = qty_units - ?, cost_cents = cost_cents - ? WHERE investment_id = ? AND symbol = ?', [units, costPortion, inv.id, h.symbol]);
        proceeds += notional - fee;
        realized += legPnl;
      }
      if (proceeds === 0 && !all) throw new HttpError(400, 'That percentage is too small to sell anything. Try a larger one.');
      const principalOut = all ? inv.principal_cents : Math.round((inv.principal_cents * pct) / 100);
      if (all) {
        await this.db.run("UPDATE investments SET principal_cents = 0, realized_pnl_cents = realized_pnl_cents + ?, status = 'closed', closed_at = ? WHERE id = ?", [realized, nowIso(), inv.id]);
      } else {
        await this.db.run('UPDATE investments SET principal_cents = principal_cents - ?, realized_pnl_cents = realized_pnl_cents + ? WHERE id = ?', [principalOut, realized, inv.id]);
      }
      await this.db.audit({ actorId: userId, action: all ? 'investment.close' : 'investment.withdraw', targetType: 'investment', targetId: Number(inv.id), detail: { pct, proceeds } });
      return { investmentId: Number(inv.id), proceedsCents: proceeds, realizedPnlCents: realized, closed: all };
    });
  }
}

module.exports = { InvestService, PORTFOLIOS };
