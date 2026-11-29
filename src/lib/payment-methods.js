'use strict';
const crypto = require('node:crypto');
const { HttpError } = require('./errors');

/*
 * Deposit and withdrawal methods. Balances are in USD; every amount here is USD cents.
 *
 *   instant  - the payment provider confirms straight away (card).
 *   manual   - the user sends money using our instructions and a unique reference;
 *              an admin (later: a provider webhook / blockchain watcher) marks it received.
 *
 * Fees: deposit fees are charged on top (the user is credited exactly what they asked for);
 * withdrawal fees are taken out of the amount (the user receives amount - fee).
 */
const METHODS = {
  bank_ng: {
    id: 'bank_ng',
    name: 'Bank transfer (Nigeria)',
    short: 'Bank transfer',
    blurb: 'Transfer from a Nigerian bank (USD domiciliary account).',
    deposit: { enabled: true, mode: 'manual', minCents: 1_000, maxCents: 10_000_000, feeBps: 0, feeFixedCents: 0, eta: 'Within 1 business day of receipt' },
    withdraw: { enabled: true, minCents: 2_000, feeBps: 0, feeFixedCents: 0, eta: '1 business day after approval' },
  },
  card: {
    id: 'card',
    name: 'Debit card',
    short: 'Card',
    blurb: 'Visa, Mastercard or Verve. Credited instantly.',
    deposit: { enabled: true, mode: 'instant', minCents: 1_000, maxCents: 10_000_000, feeBps: 150, feeFixedCents: 0, eta: 'Instant' },
    withdraw: { enabled: false, note: 'Cards are deposit-only. Withdraw to a bank account, USDT wallet or by wire.' },
  },
  crypto_wallet: {
    id: 'crypto_wallet',
    name: 'Crypto wallet',
    short: 'Wallet',
    blurb: 'Connect MetaMask or Trust Wallet and send USDC straight from it. 1 USDC = $1.',
    deposit: { enabled: true, mode: 'onchain', minCents: 100, maxCents: 10_000_000, feeBps: 0, feeFixedCents: 0, eta: 'About a minute, once the network confirms' },
    withdraw: { enabled: true, minCents: 1_000, feeBps: 0, feeFixedCents: 100, eta: 'Within a few hours of approval' },
  },
  crypto_usdt: {
    id: 'crypto_usdt',
    name: 'USDT (crypto)',
    short: 'USDT',
    blurb: 'Tether on TRON (TRC20) or Ethereum (ERC20). 1 USDT = $1.',
    networks: ['TRC20', 'ERC20'],
    deposit: { enabled: true, mode: 'manual', minCents: 1_000, maxCents: 10_000_000, feeBps: 0, feeFixedCents: 0, eta: 'After network confirmations (about 10-30 minutes)' },
    withdraw: { enabled: true, minCents: 2_000, feeBps: 0, feeFixedCents: 100, networkFeeCents: { TRC20: 100, ERC20: 500 }, eta: 'Within a few hours of approval' },
  },
  wire_usd: {
    id: 'wire_usd',
    name: 'International wire (USD)',
    short: 'Wire',
    blurb: 'SWIFT transfer from a bank anywhere in the world.',
    deposit: { enabled: true, mode: 'manual', minCents: 50_000, maxCents: 10_000_000, feeBps: 0, feeFixedCents: 0, eta: '1-3 business days', note: 'Your bank and intermediary banks may charge their own fees.' },
    withdraw: { enabled: true, minCents: 10_000, feeBps: 0, feeFixedCents: 2_500, eta: '1-3 business days after approval' },
  },
};

const METHOD_IDS = Object.keys(METHODS);

const NG_BANKS = [
  'Access Bank', 'Citibank Nigeria', 'Ecobank Nigeria', 'Fidelity Bank', 'First Bank of Nigeria', 'First City Monument Bank (FCMB)',
  'Globus Bank', 'Guaranty Trust Bank (GTBank)', 'Keystone Bank', 'Kuda Microfinance Bank', 'Moniepoint Microfinance Bank', 'OPay',
  'Optimus Bank', 'PalmPay', 'Parallex Bank', 'Polaris Bank', 'Premium Trust Bank', 'Providus Bank', 'Stanbic IBTC Bank',
  'Standard Chartered Bank Nigeria', 'Sterling Bank', 'SunTrust Bank', 'Titan Trust Bank', 'Union Bank of Nigeria', 'United Bank for Africa (UBA)',
  'Unity Bank', 'Wema Bank', 'Zenith Bank',
];

function getMethod(id) {
  const m = METHODS[id];
  if (!m) throw new HttpError(400, `Method must be one of: ${METHOD_IDS.join(', ')}`);
  return m;
}

const pct = (cents, bps) => Math.ceil((cents * bps) / 10_000);

function depositFeeCents(method, amountCents) {
  const d = method.deposit;
  return pct(amountCents, d.feeBps) + d.feeFixedCents;
}

function withdrawalFeeCents(method, amountCents, details = {}) {
  const w = method.withdraw;
  const network = w.networkFeeCents && w.networkFeeCents[details.network];
  return pct(amountCents, w.feeBps) + (network !== undefined ? network : w.feeFixedCents);
}

// Short, readable, unambiguous reference (no 0/O/1/I) the user puts on their transfer.
function newReference(prefix) {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.randomBytes(8);
  let s = '';
  for (const b of bytes) s += alphabet[b % alphabet.length];
  return `${prefix}-${s}`;
}

// ---- Payout accounts (where withdrawals go) ----

const clean = (val, name, { min = 1, max = 80 } = {}) => {
  if (typeof val !== 'string') throw new HttpError(400, `${name} is required`);
  const s = val.trim().replace(/\s+/g, ' ');
  if (s.length < min || s.length > max) throw new HttpError(400, `${name} must be ${min}-${max} characters`);
  return s;
};

function validatePayoutDetails(type, input = {}) {
  if (type === 'bank_ng') {
    const bankName = clean(input.bankName, 'Bank');
    if (!NG_BANKS.includes(bankName)) throw new HttpError(400, 'Choose your bank from the list');
    const accountNumber = String(input.accountNumber || '').replace(/\s/g, '');
    if (!/^\d{10}$/.test(accountNumber)) throw new HttpError(400, 'Account number must be 10 digits (NUBAN)');
    const accountName = clean(input.accountName, 'Account name', { min: 3 });
    return { bankName, accountNumber, accountName };
  }
  if (type === 'crypto_usdt') {
    const network = input.network;
    if (!['TRC20', 'ERC20'].includes(network)) throw new HttpError(400, 'Network must be TRC20 or ERC20');
    const address = String(input.address || '').trim();
    const ok = network === 'TRC20' ? /^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(address) : /^0x[0-9a-fA-F]{40}$/.test(address);
    if (!ok) throw new HttpError(400, network === 'TRC20' ? 'Enter a valid TRC20 address (starts with T, 34 characters)' : 'Enter a valid ERC20 address (starts with 0x, 42 characters)');
    return { network, address };
  }
  if (type === 'wire_usd') {
    const beneficiaryName = clean(input.beneficiaryName, 'Beneficiary name', { min: 3 });
    const bankName = clean(input.bankName, 'Bank name', { min: 2 });
    const swift = String(input.swift || '').replace(/\s/g, '').toUpperCase();
    if (!/^[A-Z]{6}[A-Z0-9]{2}([A-Z0-9]{3})?$/.test(swift)) throw new HttpError(400, 'SWIFT/BIC must be 8 or 11 characters');
    const accountNumber = String(input.accountNumber || '').replace(/[\s-]/g, '').toUpperCase();
    if (!/^[A-Z0-9]{6,34}$/.test(accountNumber)) throw new HttpError(400, 'Account number or IBAN must be 6-34 letters/digits');
    const country = clean(input.country, 'Bank country', { min: 2, max: 56 });
    return { beneficiaryName, bankName, swift, accountNumber, country };
  }
  if (type === 'card') throw new HttpError(400, METHODS.card.withdraw.note);
  if (type === 'crypto_wallet') throw new HttpError(400, 'Connect your wallet on the Deposit tab; linked wallets are added here automatically');
  throw new HttpError(400, 'Unknown payout type');
}

const tail = (s, n = 4) => s.slice(-n);

function payoutLabel(type, d) {
  if (type === 'bank_ng') return `${d.bankName} •••• ${tail(d.accountNumber)}`;
  if (type === 'crypto_usdt') return `USDT ${d.network} ${d.address.slice(0, 6)}…${tail(d.address)}`;
  if (type === 'wire_usd') return `${d.bankName} (${d.swift}) •••• ${tail(d.accountNumber)}`;
  if (type === 'crypto_wallet') return `Wallet ${d.address.slice(0, 6)}…${tail(d.address)}`;
  return type;
}

// ---- Deposit instructions (simulated: clearly marked demo details, never real accounts) ----

function depositInstructions(method, { reference, network, userId, config }) {
  const pay = (config && config.payIn) || {};
  if (method.id === 'bank_ng') {
    return [
      ['Bank', pay.bankName || 'Demo Bank (simulation)'],
      ['Account name', pay.accountName || 'Vision Trade Client Funds (demo)'],
      ['Account number', pay.accountNumber || '0000000000'],
      ['Currency', 'USD (domiciliary)'],
      ['Narration / reference', reference],
    ];
  }
  if (method.id === 'wire_usd') {
    return [
      ['Beneficiary', pay.wireBeneficiary || 'Vision Trade Client Funds (demo)'],
      ['Bank', pay.wireBank || 'Demo International Bank (simulation)'],
      ['SWIFT/BIC', pay.wireSwift || 'DEMOXXXX'],
      ['Account / IBAN', pay.wireAccount || 'DEMO000000000000'],
      ['Payment reference', reference],
    ];
  }
  if (method.id === 'crypto_usdt') {
    // Deliberately NOT a valid address format, so nobody can send real coins to it by mistake.
    const tag = crypto.createHash('sha256').update(`${userId}:${network}`).digest('hex').slice(0, 24);
    return [
      ['Network', network === 'ERC20' ? 'Ethereum (ERC20)' : 'TRON (TRC20)'],
      ['Deposit address', `DEMO-${network}-${tag}`],
      ['Reference', reference],
      ['Important', `Send only USDT on ${network}. Other coins or networks are lost.`],
    ];
  }
  return [];
}

function publicCatalog({ cryptoWallet = false } = {}) {
  return METHOD_IDS.filter((id) => id !== 'crypto_wallet' || cryptoWallet).map((id) => {
    const m = METHODS[id];
    return {
      id, name: m.name, short: m.short, blurb: m.blurb, networks: m.networks || null,
      deposit: { ...m.deposit },
      withdraw: { ...m.withdraw },
    };
  });
}

module.exports = {
  METHODS, METHOD_IDS, NG_BANKS, getMethod, depositFeeCents, withdrawalFeeCents, newReference,
  validatePayoutDetails, payoutLabel, depositInstructions, publicCatalog,
};
