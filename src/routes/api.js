'use strict';
const express = require('express');
const { route, HttpError } = require('../lib/errors');
const { v, rateLimit } = require('../lib/http');
const { hashPassword, verifyPassword, signToken, setSessionCookie, clearSessionCookie, authMiddleware } = require('../lib/auth');
const { getInstrument } = require('../lib/instruments');
const ledger = require('../lib/ledger');
const { audit } = require('../db');
const supabase = require('../lib/supabase');

function apiRouter({ db, config, market, trading, wallet, autoInvest, payments }) {
  const r = express.Router();
  const { requireAuth, requireAdmin } = authMiddleware({ db, config });
  const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 30 });
  const writeLimiter = rateLimit({ windowMs: 60 * 1000, max: 120, key: (req) => req.user?.id ?? req.ip });

  const publicUser = (u) => ({ id: u.id, email: u.email, name: u.name, role: u.role, createdAt: u.created_at });
  const startSession = (res, user) => setSessionCookie(res, signToken({ sub: user.id, role: user.role }, config.jwtSecret, config.sessionHours * 3600), config);

  // ---------- Auth ----------
  r.post('/auth/register', authLimiter, route((req, res) => {
    if (!config.localSignup) throw new HttpError(403, 'Create your account on the main website, then open Trade from there');
    const email = v.email(req.body.email);
    const name = v.string(req.body.name, 'Name', { max: 80 });
    const password = v.string(req.body.password, 'Password', { min: 8, max: 128 });
    if (db.prepare('SELECT 1 FROM users WHERE email = ?').get(email)) throw new HttpError(409, 'An account with this email already exists');
    const { lastInsertRowid } = db.prepare('INSERT INTO users (email, name, password_hash) VALUES (?,?,?)').run(email, name, hashPassword(password));
    const user = db.prepare('SELECT * FROM users WHERE id = ?').get(lastInsertRowid);
    audit(db, { actorId: user.id, action: 'user.register', targetType: 'user', targetId: user.id });
    startSession(res, user);
    res.status(201).json({ user: publicUser(user) });
  }));

  r.post('/auth/login', authLimiter, route((req, res) => {
    const email = v.email(req.body.email);
    const password = v.string(req.body.password, 'Password', { max: 128 });
    const user = db.prepare('SELECT * FROM users WHERE email = ?').get(email);
    if (!user || !verifyPassword(password, user.password_hash)) throw new HttpError(401, 'Incorrect email or password');
    if (user.status !== 'active') throw new HttpError(403, 'Account suspended');
    startSession(res, user);
    res.json({ user: publicUser(user) });
  }));

  // Public settings the frontend needs to draw the sign-in screen.
  r.get('/config', (_req, res) => {
    res.json({ sharedLogin: supabase.enabled(config), mainSiteUrl: config.mainSiteUrl || null, localSignup: config.localSignup });
  });

  // Shared login: exchange a Supabase access token (from the main website) for a trading session.
  r.post('/auth/supabase', authLimiter, route(async (req, res) => {
    const su = await supabase.getSupabaseUser(config, req.body.accessToken);
    const { user, created } = supabase.upsertLocalUser(db, su);
    if (user.status !== 'active') throw new HttpError(403, 'Account suspended');
    audit(db, { actorId: user.id, action: created ? 'user.register.supabase' : 'user.login.supabase', targetType: 'user', targetId: user.id });
    startSession(res, user);
    res.json({ user: publicUser(user), created });
  }));

  r.post('/auth/logout', (_req, res) => {
    clearSessionCookie(res);
    res.json({ ok: true });
  });

  r.get('/auth/me', requireAuth, (req, res) => res.json({ user: publicUser(req.user) }));

  // ---------- Market data (public) ----------
  r.get('/instruments', (_req, res) => res.json({ instruments: trading.instruments() }));

  r.get('/instruments/:symbol/history', route((req, res) => {
    const symbol = decodeURIComponent(req.params.symbol);
    if (!getInstrument(symbol)) throw new HttpError(404, 'Unknown symbol');
    res.json({ symbol, quote: market.getQuote(symbol), history: market.getHistory(symbol) });
  }));

  // Server-sent events: live quotes.
  r.get('/stream/prices', (req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write(`data: ${JSON.stringify(market.getAllQuotes())}\n\n`);
    const onTicks = (quotes) => res.write(`data: ${JSON.stringify(quotes)}\n\n`);
    market.on('ticks', onTicks);
    req.on('close', () => market.off('ticks', onTicks));
  });

  // ---------- Portfolio & trading ----------
  r.get('/portfolio', requireAuth, (req, res) => res.json(trading.portfolio(req.user.id)));

  r.get('/orders', requireAuth, (req, res) => {
    const status = ['open', 'filled', 'cancelled', 'rejected'].includes(req.query.status) ? req.query.status : undefined;
    res.json({ orders: trading.listOrders(req.user.id, { status, limit: req.query.limit }) });
  });

  r.post('/orders', requireAuth, writeLimiter, route((req, res) => {
    const { order, duplicate } = trading.placeOrder(req.user.id, { ...req.body, source: 'manual' });
    res.status(duplicate ? 200 : 201).json({ order, duplicate });
  }));

  r.delete('/orders/:id', requireAuth, writeLimiter, route((req, res) => {
    res.json({ order: trading.cancelOrder(req.user.id, v.id(req.params.id)) });
  }));

  // ---------- Wallet ----------
  r.get('/wallet', requireAuth, (req, res) => {
    res.json({
      balances: ledger.balances(db, req.user.id),
      deposits: wallet.listDeposits(req.user.id),
      withdrawals: wallet.listWithdrawals(req.user.id),
      transactions: wallet.transactions(req.user.id),
      limits: config.limits,
      paymentsProvider: payments.name,
    });
  });

  r.post('/wallet/deposits', requireAuth, writeLimiter, route((req, res) => {
    res.status(201).json(wallet.deposit(req.user, req.body));
  }));

  r.post('/wallet/withdrawals', requireAuth, writeLimiter, route((req, res) => {
    res.status(201).json({ withdrawal: wallet.requestWithdrawal(req.user, req.body) });
  }));

  r.delete('/wallet/withdrawals/:id', requireAuth, writeLimiter, route((req, res) => {
    res.json({ withdrawal: wallet.cancelWithdrawal(req.user, v.id(req.params.id)) });
  }));

  // Payment provider webhook (used by real providers whose deposits complete asynchronously).
  r.post('/webhooks/payments', express.raw({ type: '*/*' }), route((req, res) => {
    const event = payments.verifyWebhook(req);
    if (!event) throw new HttpError(400, 'Invalid webhook');
    wallet.confirmDeposit(event.reference, event.status);
    res.json({ ok: true });
  }));

  // ---------- Auto-invest ----------
  r.get('/plans', requireAuth, (req, res) => res.json({ plans: autoInvest.list(req.user.id) }));
  r.post('/plans', requireAuth, writeLimiter, route((req, res) => res.status(201).json({ plan: autoInvest.create(req.user.id, req.body) })));
  r.patch('/plans/:id', requireAuth, writeLimiter, route((req, res) => res.json({ plan: autoInvest.update(req.user.id, v.id(req.params.id), req.body) })));
  r.delete('/plans/:id', requireAuth, writeLimiter, route((req, res) => {
    autoInvest.remove(req.user.id, v.id(req.params.id));
    res.json({ ok: true });
  }));

  // ---------- Admin ----------
  r.get('/admin/overview', requireAdmin, (_req, res) => {
    const row = (sql) => db.prepare(sql).get();
    res.json({
      users: Number(row('SELECT COUNT(*) AS n FROM users').n),
      pendingWithdrawals: Number(row("SELECT COUNT(*) AS n FROM withdrawals WHERE status = 'pending'").n),
      pendingWithdrawalCents: Number(row("SELECT COALESCE(SUM(amount_cents),0) AS n FROM withdrawals WHERE status = 'pending'").n),
      totalDepositsCents: Number(row("SELECT COALESCE(SUM(amount_cents),0) AS n FROM deposits WHERE status = 'succeeded'").n),
      totalCashCents: Number(row('SELECT COALESCE(SUM(amount_cents),0) AS n FROM ledger_entries').n),
      ordersToday: Number(row("SELECT COUNT(*) AS n FROM orders WHERE created_at >= strftime('%Y-%m-%dT00:00:00Z','now')").n),
    });
  });

  r.get('/admin/users', requireAdmin, (_req, res) => {
    const users = db
      .prepare(
        `SELECT u.id, u.email, u.name, u.role, u.status, u.created_at,
           COALESCE((SELECT SUM(amount_cents) FROM ledger_entries l WHERE l.user_id = u.id),0) AS balance_cents
         FROM users u ORDER BY u.id DESC LIMIT 500`
      )
      .all()
      .map((u) => ({ id: u.id, email: u.email, name: u.name, role: u.role, status: u.status, createdAt: u.created_at, balanceCents: Number(u.balance_cents) }));
    res.json({ users });
  });

  r.patch('/admin/users/:id', requireAdmin, route((req, res) => {
    const id = v.id(req.params.id);
    const status = v.oneOf(req.body.status, 'status', ['active', 'suspended']);
    if (id === req.user.id) throw new HttpError(400, 'You cannot change your own status');
    const result = db.prepare('UPDATE users SET status = ? WHERE id = ?').run(status, id);
    if (!result.changes) throw new HttpError(404, 'User not found');
    audit(db, { actorId: req.user.id, action: `user.${status}`, targetType: 'user', targetId: id });
    res.json({ ok: true });
  }));

  r.get('/admin/withdrawals', requireAdmin, (req, res) => {
    const status = ['pending', 'completed', 'rejected', 'cancelled'].includes(req.query.status) ? req.query.status : undefined;
    res.json({ withdrawals: wallet.listAllWithdrawals(status) });
  });

  r.post('/admin/withdrawals/:id/review', requireAdmin, route((req, res) => {
    res.json({ withdrawal: wallet.reviewWithdrawal(req.user, v.id(req.params.id), req.body) });
  }));

  r.get('/admin/audit', requireAdmin, (_req, res) => {
    res.json({ entries: db.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT 200').all() });
  });

  r.use((_req, _res, next) => next(new HttpError(404, 'Not found')));
  return r;
}

module.exports = { apiRouter };
