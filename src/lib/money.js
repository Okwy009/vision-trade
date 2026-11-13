'use strict';
const { HttpError } = require('./errors');

const QTY_SCALE = 1e8; // quantities stored as integer units of 1e-8

function toCents(dollars) {
  const n = Number(dollars);
  if (!Number.isFinite(n)) throw new HttpError(400, 'Amount must be a number');
  return Math.round(n * 100);
}

function toUnits(qty) {
  const n = Number(qty);
  if (!Number.isFinite(n)) throw new HttpError(400, 'Quantity must be a number');
  return Math.round(n * QTY_SCALE);
}

const fromUnits = (units) => units / QTY_SCALE;

// Value in cents of `units` at `price` USD per unit.
const notionalCents = (units, price) => Math.round((units / QTY_SCALE) * price * 100);

// Round units down to an instrument's quantity step (10^-decimals).
function roundUnitsDown(units, decimals) {
  const step = QTY_SCALE / 10 ** decimals;
  return Math.floor(units / step) * step;
}

const feeCents = (notional, bps) => Math.ceil((notional * bps) / 10_000);

function assertCents(c, label = 'amount') {
  if (!Number.isSafeInteger(c) || c <= 0) throw new HttpError(400, `${label} must be a positive amount`);
}

module.exports = { QTY_SCALE, toCents, toUnits, fromUnits, notionalCents, roundUnitsDown, feeCents, assertCents };
