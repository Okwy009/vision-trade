'use strict';
const path = require('node:path');
const express = require('express');
const { openDb } = require('./db');
const { createProviders } = require('./providers');
const { TradingService } = require('./services/trading');
const { WalletService } = require('./services/wallet');
const { AutoInvestService } = require('./services/autoinvest');
const { InvestService } = require('./services/invest');
const { CryptoService } = require('./services/crypto');
const { EvmChain } = require('./providers/chain/evm');
const { apiRouter } = require('./routes/api');
const { errorHandler } = require('./lib/errors');
const { securityHeaders, csrfGuard } = require('./lib/http');
const { hashPassword } = require('./lib/auth');

async function ensureAdmin(db, config) {
  const { email, password } = config.admin;
  if (!email || !password) return;
  if (await db.get('SELECT 1 AS x FROM users WHERE email = ?', [email.toLowerCase()])) return;
  await db.run("INSERT INTO users (email, name, password_hash, role) VALUES (?, 'Administrator', ?, 'admin')", [email.toLowerCase(), hashPassword(password)]);
  if (!config.quiet) console.log(`[setup] Created admin account ${email}`);
}

async function createApp(config) {
  const db = await openDb(config);
  await ensureAdmin(db, config);
  if (!config.quiet) console.log(`[db] Using ${db.dialect === 'pg' ? 'PostgreSQL (DATABASE_URL)' : `SQLite file ${config.dbPath}`}`);

  const { market, broker, payments } = createProviders(config);
  const trading = new TradingService({ db, market, broker, config });
  // Tests pass a fake chain as config.chainProvider; otherwise read the real chain over JSON-RPC.
  const chain = config.chainProvider || (config.crypto && config.crypto.depositAddress ? new EvmChain(config.crypto) : null);
  const crypto = new CryptoService({ db, chain, config });
  const wallet = new WalletService({ db, payments, config, crypto });
  const autoInvest = new AutoInvestService({ db, trading, config });
  const invest = new InvestService({ db, market, broker, config });

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', config.isProd ? 1 : 'loopback'); // behind Render's proxy in production
  app.use(securityHeaders);
  app.get('/healthz', (_req, res, next) => db.get('SELECT 1 AS ok').then(() => res.json({ ok: true })).catch(next));
  app.use('/api', (req, res, next) => (req.path.startsWith('/webhooks/') ? next() : express.json({ limit: '20kb' })(req, res, next)));
  app.use('/api', csrfGuard);
  app.use('/api', apiRouter({ db, config, market, trading, wallet, autoInvest, invest, payments, crypto }));
  // Page code and styles are checked for updates on every visit (cheap: unchanged files return 304),
  // so after a deploy browsers never run old page code against the new server.
  app.use(express.static(path.join(__dirname, '..', 'public'), {
    index: 'index.html',
    maxAge: config.isProd ? '1h' : 0,
    setHeaders: (res, file) => { if (/\.(html|js|css)$/.test(file)) res.setHeader('Cache-Control', 'no-cache'); },
  }));
  app.use(errorHandler);

  const start = () => {
    market.start();
    autoInvest.start();
    crypto.start();
  };
  const stop = async () => {
    market.stop();
    autoInvest.stop();
    crypto.stop();
    await db.close();
  };

  return { app, db, market, trading, wallet, autoInvest, invest, crypto, start, stop };
}

module.exports = { createApp };
