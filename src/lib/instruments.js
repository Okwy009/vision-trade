'use strict';

// Tradable instruments. Every instrument is quoted in USD so the cash account stays single-currency.
// price: starting price for the simulator (approximate, not live).
// vol: annualised volatility. spreadBps: bid/ask spread. feeBps: commission. qtyDecimals: quantity step.
const INSTRUMENTS = [
  // Crypto
  { symbol: 'BTC-USD', name: 'Bitcoin', assetClass: 'crypto', price: 98000, vol: 0.6, spreadBps: 8, feeBps: 10, qtyDecimals: 6 },
  { symbol: 'ETH-USD', name: 'Ethereum', assetClass: 'crypto', price: 3400, vol: 0.7, spreadBps: 8, feeBps: 10, qtyDecimals: 5 },
  { symbol: 'SOL-USD', name: 'Solana', assetClass: 'crypto', price: 180, vol: 0.9, spreadBps: 12, feeBps: 10, qtyDecimals: 4 },
  { symbol: 'XRP-USD', name: 'XRP', assetClass: 'crypto', price: 2.3, vol: 0.9, spreadBps: 12, feeBps: 10, qtyDecimals: 2 },

  // Forex (base currency bought with USD)
  { symbol: 'EUR/USD', name: 'Euro / US Dollar', assetClass: 'forex', price: 1.12, vol: 0.07, spreadBps: 1, feeBps: 0, qtyDecimals: 0 },
  { symbol: 'GBP/USD', name: 'British Pound / US Dollar', assetClass: 'forex', price: 1.31, vol: 0.08, spreadBps: 1.5, feeBps: 0, qtyDecimals: 0 },
  { symbol: 'AUD/USD', name: 'Australian Dollar / US Dollar', assetClass: 'forex', price: 0.66, vol: 0.09, spreadBps: 2, feeBps: 0, qtyDecimals: 0 },

  // Stocks (fractional shares)
  { symbol: 'AAPL', name: 'Apple Inc.', assetClass: 'stocks', price: 230, vol: 0.25, spreadBps: 2, feeBps: 0, qtyDecimals: 4 },
  { symbol: 'MSFT', name: 'Microsoft Corp.', assetClass: 'stocks', price: 480, vol: 0.24, spreadBps: 2, feeBps: 0, qtyDecimals: 4 },
  { symbol: 'NVDA', name: 'NVIDIA Corp.', assetClass: 'stocks', price: 170, vol: 0.45, spreadBps: 3, feeBps: 0, qtyDecimals: 4 },
  { symbol: 'TSLA', name: 'Tesla Inc.', assetClass: 'stocks', price: 320, vol: 0.55, spreadBps: 3, feeBps: 0, qtyDecimals: 4 },
  { symbol: 'AMZN', name: 'Amazon.com Inc.', assetClass: 'stocks', price: 215, vol: 0.3, spreadBps: 2, feeBps: 0, qtyDecimals: 4 },

  // Commodities (per troy ounce / barrel)
  { symbol: 'XAU/USD', name: 'Gold (oz)', assetClass: 'commodities', price: 3300, vol: 0.15, spreadBps: 3, feeBps: 5, qtyDecimals: 3 },
  { symbol: 'XAG/USD', name: 'Silver (oz)', assetClass: 'commodities', price: 36, vol: 0.28, spreadBps: 5, feeBps: 5, qtyDecimals: 2 },
  { symbol: 'WTI', name: 'Crude Oil WTI (bbl)', assetClass: 'commodities', price: 68, vol: 0.35, spreadBps: 4, feeBps: 5, qtyDecimals: 2 },
];

const BY_SYMBOL = new Map(INSTRUMENTS.map((i) => [i.symbol, i]));
const getInstrument = (symbol) => BY_SYMBOL.get(symbol);

module.exports = { INSTRUMENTS, getInstrument };
