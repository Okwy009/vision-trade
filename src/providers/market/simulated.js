'use strict';
const { EventEmitter } = require('node:events');

const YEAR_MS = 365 * 24 * 3600 * 1000;
const HISTORY_LEN = 600;

// Deterministic PRNG so tests can pin prices.
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Simulated market data feed: geometric Brownian motion per instrument.
 *
 * Market provider interface (any real provider must implement the same):
 *   start(), stop()
 *   getQuote(symbol) -> { symbol, bid, ask, mid, ts }
 *   getHistory(symbol) -> [{ t, p }]
 *   emits 'ticks' with an array of quotes
 */
class SimulatedMarket extends EventEmitter {
  constructor({ instruments, tickMs = 1000, volMultiplier = 1, seed } = {}) {
    super();
    this.instruments = instruments;
    this.tickMs = tickMs;
    this.volMultiplier = volMultiplier;
    this.rand = seed === undefined ? Math.random : mulberry32(seed);
    this.state = new Map();
    this.timer = null;

    const now = Date.now();
    for (const inst of instruments) {
      // Backfill some history so charts are not empty on first load.
      const history = [];
      let p = inst.price;
      for (let i = HISTORY_LEN; i > 0; i--) {
        history.push({ t: now - i * tickMs, p });
        p = this._step(p, inst.vol);
      }
      // Keep the latest price near the configured start price.
      const scale = inst.price / p;
      for (const h of history) h.p *= scale;
      this.state.set(inst.symbol, { inst, mid: inst.price, history, ts: now });
    }
  }

  _gauss() {
    let u = 0;
    let w = 0;
    while (u === 0) u = this.rand();
    while (w === 0) w = this.rand();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * w);
  }

  _step(price, vol) {
    const sigma = vol * this.volMultiplier;
    const dt = this.tickMs / YEAR_MS;
    return price * Math.exp(-0.5 * sigma * sigma * dt + sigma * Math.sqrt(dt) * this._gauss());
  }

  _quote(s) {
    const half = (s.inst.spreadBps / 10_000 / 2) * s.mid;
    return { symbol: s.inst.symbol, bid: s.mid - half, ask: s.mid + half, mid: s.mid, ts: s.ts };
  }

  tick() {
    const now = Date.now();
    const quotes = [];
    for (const s of this.state.values()) {
      s.mid = this._step(s.mid, s.inst.vol);
      s.ts = now;
      s.history.push({ t: now, p: s.mid });
      if (s.history.length > HISTORY_LEN) s.history.shift();
      quotes.push(this._quote(s));
    }
    this.emit('ticks', quotes);
    return quotes;
  }

  // Test helper: force a price.
  setPrice(symbol, mid) {
    const s = this.state.get(symbol);
    s.mid = mid;
    s.ts = Date.now();
    const q = this._quote(s);
    this.emit('ticks', [q]);
    return q;
  }

  start() {
    if (!this.timer) this.timer = setInterval(() => this.tick(), this.tickMs);
    this.timer.unref?.();
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
  }

  getQuote(symbol) {
    const s = this.state.get(symbol);
    return s ? this._quote(s) : null;
  }

  getAllQuotes() {
    return [...this.state.values()].map((s) => this._quote(s));
  }

  getHistory(symbol) {
    return this.state.get(symbol)?.history ?? [];
  }
}

module.exports = { SimulatedMarket };
