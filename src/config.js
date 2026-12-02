'use strict';
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

// Minimal .env loader (no dependency). Existing environment variables win.
function loadDotEnv(file = path.join(__dirname, '..', '.env')) {
  if (!fs.existsSync(file)) return;
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/i);
    if (!m || line.trim().startsWith('#')) continue;
    const value = m[2].replace(/^['"]|['"]$/g, '');
    if (process.env[m[1]] === undefined) process.env[m[1]] = value;
  }
}

function buildConfig(overrides = {}) {
  loadDotEnv();
  const env = process.env;
  const isProd = env.NODE_ENV === 'production';

  let jwtSecret = env.JWT_SECRET;
  if (!jwtSecret) {
    if (isProd) throw new Error('JWT_SECRET must be set in production');
    jwtSecret = crypto.randomBytes(32).toString('hex');
    if (!overrides.quiet) console.warn('[config] JWT_SECRET not set; using a random secret (sessions reset on restart).');
  }

  const cfg = {
    isProd,
    port: Number(env.PORT || 3000),
    dbPath: env.DB_PATH || path.join(__dirname, '..', 'data', 'vision.db'),
    // Set DATABASE_URL to use PostgreSQL (e.g. Supabase) instead of the local SQLite file.
    databaseUrl: env.DATABASE_URL || '',
    databaseSsl: env.DATABASE_SSL === 'false' ? false : true,
    supportEmail: env.SUPPORT_EMAIL || '',
    jwtSecret,
    sessionHours: Number(env.SESSION_HOURS || 12),
    cookieSecure: isProd || env.COOKIE_SECURE === 'true',

    // Provider selection. "simulated" is the only fully implemented option;
    // see src/providers/*/README for how to add a real one.
    providers: {
      market: env.MARKET_PROVIDER || 'simulated',
      broker: env.BROKER_PROVIDER || 'simulated',
      payments: env.PAYMENTS_PROVIDER || 'simulated',
    },

    sim: {
      tickMs: Number(env.SIM_TICK_MS || 1000),
      volMultiplier: Number(env.SIM_VOL_MULTIPLIER || 25), // >1 makes demo prices move visibly
      seed: env.SIM_SEED ? Number(env.SIM_SEED) : undefined,
    },

    limits: {
      minDepositCents: 1_000,            // $10
      maxDepositCents: 10_000_000,       // $100,000 per deposit (demo)
      minWithdrawalCents: 1_000,         // $10
      dailyWithdrawalCents: 5_000_000,   // $50,000 rolling 24h
      minOrderNotionalCents: 100,        // $1
      maxOrderNotionalCents: 100_000_000 // $1,000,000
    },

    // Shared login with the main website (Neodrive) through Supabase Auth.
    supabase: {
      url: (env.SUPABASE_URL || '').replace(/\/+$/, ''),
      anonKey: env.SUPABASE_ANON_KEY || '',
    },
    // Public URL of the main website, used for "sign in" and "back to site" links.
    mainSiteUrl: (env.MAIN_SITE_URL || '').replace(/\/+$/, ''),
    // Allow email/password sign-up directly on the trading app. Defaults to off once Supabase is configured.
    localSignup: env.LOCAL_SIGNUP ? env.LOCAL_SIGNUP === 'true' : !env.SUPABASE_URL,

    // Crypto-wallet funding (USDC on an EVM chain). Off unless CRYPTO_DEPOSIT_ADDRESS is set.
    // Defaults are Base Sepolia, Base's free test network, with Circle's test USDC (no real value).
    crypto: {
      depositAddress: (env.CRYPTO_DEPOSIT_ADDRESS || '').trim(),
      chainId: Number(env.CRYPTO_CHAIN_ID || 84532),
      chainName: env.CRYPTO_CHAIN_NAME || 'Base Sepolia',
      testnet: (env.CRYPTO_TESTNET || 'true') !== 'false',
      rpcUrl: env.CRYPTO_RPC_URL || 'https://sepolia.base.org',
      explorerUrl: (env.CRYPTO_EXPLORER_URL || 'https://sepolia.basescan.org').replace(/\/$/, ''),
      tokenSymbol: env.CRYPTO_TOKEN_SYMBOL || 'USDC',
      tokenAddress: (env.CRYPTO_TOKEN_ADDRESS || '0x036CbD53842c5426634e7929541eC2318f3dCF7e').trim(),
      tokenDecimals: Number(env.CRYPTO_TOKEN_DECIMALS || 6),
      confirmations: Number(env.CRYPTO_CONFIRMATIONS || 3),
      pollMs: Number(env.CRYPTO_POLL_MS || 20000),
      scanStartBlock: env.CRYPTO_SCAN_START_BLOCK ? Number(env.CRYPTO_SCAN_START_BLOCK) : null,
    },

    // Where users send manual deposits. Leave unset while simulated: the app then shows clearly-marked demo details.
    payIn: {
      accountName: env.PAYIN_ACCOUNT_NAME || '',
      usBankName: env.PAYIN_US_BANK_NAME || '',
      usRoutingNumber: env.PAYIN_US_ROUTING_NUMBER || '',
      usAccountNumber: env.PAYIN_US_ACCOUNT_NUMBER || '',
      gbBankName: env.PAYIN_UK_BANK_NAME || '',
      gbSortCode: env.PAYIN_UK_SORT_CODE || '',
      gbAccountNumber: env.PAYIN_UK_ACCOUNT_NUMBER || '',
      auBankName: env.PAYIN_AU_BANK_NAME || '',
      auBsb: env.PAYIN_AU_BSB || '',
      auAccountNumber: env.PAYIN_AU_ACCOUNT_NUMBER || '',
      wireBeneficiary: env.PAYIN_WIRE_BENEFICIARY || '',
      wireBank: env.PAYIN_WIRE_BANK || '',
      wireSwift: env.PAYIN_WIRE_SWIFT || '',
      wireAccount: env.PAYIN_WIRE_ACCOUNT || '',
    },

    autoInvestIntervalMs: Number(env.AUTO_INVEST_CHECK_MS || 30_000),

    admin: {
      email: env.ADMIN_EMAIL || 'admin@vision.local',
      password: env.ADMIN_PASSWORD || (isProd ? undefined : 'admin12345'),
    },
  };

  return deepMerge(cfg, overrides);
}

function deepMerge(base, extra) {
  for (const [k, v] of Object.entries(extra)) {
    if (v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object') deepMerge(base[k], v);
    else base[k] = v;
  }
  return base;
}

module.exports = { buildConfig };
