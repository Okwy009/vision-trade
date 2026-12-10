'use strict';
const express = require('express');
const { route, HttpError } = require('../lib/errors');
const { v, rateLimit } = require('../lib/http');
const { hashPassword, verifyPassword, signToken, verifyToken, parseCookies, COOKIE, setSessionCookie, clearSessionCookie, authMiddleware } = require('../lib/auth');
const { getInstrument } = require('../lib/instruments');
const ledger = require('../lib/ledger');
const { nowIso } = require('../db');
const supabase = require('../lib/supabase');
const { tierForUser } = require('../lib/tiers');

// Pages that analytics may record. Anything else is counted as "other" so no IDs or personal data are stored.
const TRACKED_PAGES = new Set([
  'home', 'login', 'register', 'dashboard', 'markets', 'trade', 'portfolios', 'orders', 'wallet', 'invest', 'admin',
  'learn', 'support', 'legal/terms', 'legal/privacy', 'legal/risk', 'sso',
]);
const SUPPORT_TOPICS = ['Account and login', 'Deposits and withdrawals', 'Trading', 'Investment plans', 'Something else'];

function apiRouter({ db, config, market, trading, wallet, autoInvest, invest, payments, crypto }) {
  const r = express.Router();
  const { requireAuth, requireAdmin } = authMiddleware({ db, config });
  const authLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 30 });
  const writeLimiter = rateLimit({ windowMs: 60 * 1000, max: 120, key: (req) => req.user?.id ?? req.ip });
  const supportLimiter = rateLimit({ windowMs: 60 * 60 * 1000, max: 10 });
  const viewLimiter = rateLimit({ windowMs: 60 * 1000, max: 120 });

  const publicUser = (u) => ({ id: Number(u.id), email: u.email, name: u.name, role: u.role, createdAt: u.created_at });
  const startSession = (res, user) => setSessionCookie(res, signToken({ sub: Number(user.id), role: user.role }, config.jwtSecret, config.sessionHours * 3600), config);
  const optionalUserId = (req) => verifyToken(parseCookies(req.headers.cookie)[COOKIE], config.jwtSecret)?.sub ?? null;

  // ---------- Health (for uptime monitors) ----------
  r.get('/health', route(async (_req, res) => {
    const started = Date.now();
    await db.get('SELECT 1 AS ok');
    res.json({ ok: true, db: db.dialect, dbMs: Date.now() - started, uptimeSec: Math.round(process.uptime()) });
  }));

  // ---------- Auth ----------
  r.post('/auth/register', authLimiter, route(async (req, res) => {
    if (!config.localSignup) throw new HttpError(403, 'Create your account on the main website, then open Trade from there');
    const email = v.email(req.body.email);
    const name = v.string(req.body.name, 'Name', { max: 80 });
    const password = v.string(req.body.password, 'Password', { min: 8, max: 128 });
    if (await db.get('SELECT 1 AS x FROM users WHERE email = ?', [email])) throw new HttpError(409, 'An account with this email already exists');
    const id = await db.insert('INSERT INTO users (email, name, password_hash, created_at) VALUES (?,?,?,?)', [email, name, hashPassword(password), nowIso()]);
    const user = await db.get('SELECT * FROM users WHERE id = ?', [id]);
    await db.audit({ actorId: id, action: 'user.register', targetType: 'user', targetId: id });
    startSession(res, user);
    res.status(201).json({ user: publicUser(user) });
  }));

  r.post('/auth/login', authLimiter, route(async (req, res) => {
    const email = v.email(req.body.email);
    const password = v.string(req.body.password, 'Password', { max: 128 });
    const user = await db.get('SELECT * FROM users WHERE email = ?', [email]);
    if (!user || !verifyPassword(password, user.password_hash)) throw new HttpError(401, 'Incorrect email or password');
    if (user.status !== 'active') throw new HttpError(403, 'Account suspended');
    startSession(res, user);
    res.json({ user: publicUser(user) });
  }));

  // Public settings the frontend needs.
  r.get('/config', (_req, res) => {
    res.json({ sharedLogin: supabase.enabled(config), mainSiteUrl: config.mainSiteUrl || null, localSignup: config.localSignup, supportEmail: config.supportEmail || null });
  });

  // Shared login: exchange a Supabase access token (from the main website) for a trading session.
  r.post('/auth/supabase', authLimiter, route(async (req, res) => {
    const su = await supabase.getSupabaseUser(config, req.body.accessToken);
    const { user, created } = await supabase.upsertLocalUser(db, su);
    if (user.status !== 'active') throw new HttpError(403, 'Account suspended');
    await db.audit({ actorId: Number(user.id), action: created ? 'user.register.supabase' : 'user.login.supabase', targetType: 'user', targetId: Number(user.id) });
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
  r.get('/portfolio', requireAuth, route(async (req, res) => res.json(await trading.portfolio(req.user.id))));

  r.get('/orders', requireAuth, route(async (req, res) => {
    const status = ['open', 'filled', 'cancelled', 'rejected'].includes(req.query.status) ? req.query.status : undefined;
    res.json({ orders: await trading.listOrders(req.user.id, { status, limit: req.query.limit }) });
  }));

  r.post('/orders', requireAuth, writeLimiter, route(async (req, res) => {
    const { order, duplicate } = await trading.placeOrder(req.user.id, { ...req.body, source: 'manual' });
    res.status(duplicate ? 200 : 201).json({ order, duplicate });
  }));

  r.delete('/orders/:id', requireAuth, writeLimiter, route(async (req, res) => {
    res.json({ order: await trading.cancelOrder(req.user.id, v.id(req.params.id)) });
  }));

  // ---------- Wallet ----------
  r.get('/wallet', requireAuth, route(async (req, res) => {
    const [balances, deposits, withdrawals, transactions, payoutMethods, cryptoWallets, cryptoTransfers] = await Promise.all([
      ledger.balances(db, req.user.id), wallet.listDeposits(req.user.id), wallet.listWithdrawals(req.user.id), wallet.transactions(req.user.id),
      wallet.listPayoutMethods(req.user.id), crypto.enabled ? crypto.listWallets(req.user.id) : [], crypto.enabled ? crypto.listTransfers(req.user.id) : [],
    ]);
    res.json({ balances, deposits, withdrawals, transactions, payoutMethods, cryptoWallets, cryptoTransfers, limits: config.limits, paymentsProvider: payments.name, ...wallet.catalog() });
  }));

  r.post('/wallet/deposits', requireAuth, writeLimiter, route(async (req, res) => {
    res.status(201).json(await wallet.deposit(req.user, req.body));
  }));

  r.post('/wallet/deposits/:id/sent', requireAuth, writeLimiter, route(async (req, res) => {
    res.json({ deposit: await wallet.markDepositSent(req.user, v.id(req.params.id)) });
  }));

  r.delete('/wallet/deposits/:id', requireAuth, writeLimiter, route(async (req, res) => {
    res.json({ deposit: await wallet.cancelDeposit(req.user, v.id(req.params.id)) });
  }));

  // ---- Crypto wallet funding ----
  r.get('/wallet/crypto/link-message', requireAuth, route(async (req, res) => {
    res.json(crypto.linkMessage(req.user, String(req.query.address || '')));
  }));

  r.post('/wallet/crypto/wallets', requireAuth, writeLimiter, route(async (req, res) => {
    res.status(201).json({ wallets: await crypto.linkWallet(req.user, req.body) });
  }));

  r.delete('/wallet/crypto/wallets/:id', requireAuth, writeLimiter, route(async (req, res) => {
    res.json({ wallets: await crypto.unlinkWallet(req.user, v.id(req.params.id)) });
  }));

  r.post('/wallet/crypto/deposits', requireAuth, writeLimiter, route(async (req, res) => {
    res.json(await crypto.reportDeposit(req.user, req.body));
  }));

  r.post('/wallet/payout-methods', requireAuth, writeLimiter, route(async (req, res) => {
    res.status(201).json({ payoutMethod: await wallet.addPayoutMethod(req.user, req.body) });
  }));

  r.delete('/wallet/payout-methods/:id', requireAuth, writeLimiter, route(async (req, res) => {
    res.json(await wallet.removePayoutMethod(req.user, v.id(req.params.id)));
  }));

  r.post('/wallet/withdrawals', requireAuth, writeLimiter, route(async (req, res) => {
    res.status(201).json({ withdrawal: await wallet.requestWithdrawal(req.user, req.body) });
  }));

  r.delete('/wallet/withdrawals/:id', requireAuth, writeLimiter, route(async (req, res) => {
    res.json({ withdrawal: await wallet.cancelWithdrawal(req.user, v.id(req.params.id)) });
  }));

  // Payment provider webhook (used by real providers whose deposits complete asynchronously).
  r.post('/webhooks/payments', express.raw({ type: '*/*' }), route(async (req, res) => {
    const event = await payments.verifyWebhook(req);
    if (!event) throw new HttpError(400, 'Invalid webhook');
    await wallet.confirmDeposit(event.reference, event.status);
    res.json({ ok: true });
  }));

  // ---------- Auto-invest ----------
  r.get('/plans', requireAuth, route(async (req, res) => res.json({ plans: await autoInvest.list(req.user.id) })));
  r.post('/plans', requireAuth, writeLimiter, route(async (req, res) => res.status(201).json({ plan: await autoInvest.create(req.user.id, req.body) })));
  r.patch('/plans/:id', requireAuth, writeLimiter, route(async (req, res) => res.json({ plan: await autoInvest.update(req.user.id, v.id(req.params.id), req.body) })));
  r.delete('/plans/:id', requireAuth, writeLimiter, route(async (req, res) => {
    await autoInvest.remove(req.user.id, v.id(req.params.id));
    res.json({ ok: true });
  }));

  // ---------- Investment plans ----------
  r.get('/invest/catalog', (_req, res) => res.json(invest.catalog()));
  r.get('/invest', requireAuth, route(async (req, res) => res.json(await invest.overview(req.user.id))));
  r.post('/invest', requireAuth, writeLimiter, route(async (req, res) => res.status(201).json(await invest.invest(req.user.id, req.body))));
  r.post('/invest/:id/topup', requireAuth, writeLimiter, route(async (req, res) => res.json(await invest.topUp(req.user.id, v.id(req.params.id), req.body))));
  r.post('/invest/:id/withdraw', requireAuth, writeLimiter, route(async (req, res) => res.json(await invest.withdraw(req.user.id, v.id(req.params.id), req.body))));

  // ---------- Support ----------
  r.get('/support/topics', (_req, res) => res.json({ topics: SUPPORT_TOPICS, email: config.supportEmail || null }));

  r.post('/support', supportLimiter, route(async (req, res) => {
    const name = v.string(req.body.name, 'Name', { max: 80 });
    const email = v.email(req.body.email);
    const topic = v.oneOf(req.body.topic, 'topic', SUPPORT_TOPICS);
    const message = v.string(req.body.message, 'Message', { min: 10, max: 4000 });
    const userId = optionalUserId(req);
    const id = await db.insert('INSERT INTO support_tickets (user_id, name, email, topic, message, created_at) VALUES (?,?,?,?,?,?)', [userId, name, email, topic, message, nowIso()]);
    res.status(201).json({ ticket: { id, reference: `VT-${String(id).padStart(5, '0')}` } });
  }));

  // ---------- Analytics (privacy-friendly: daily page counts only) ----------
  r.post('/analytics/view', viewLimiter, route(async (req, res) => {
    const raw = String(req.body.page || '').toLowerCase();
    const page = TRACKED_PAGES.has(raw) ? raw : 'other';
    await db.run(
      'INSERT INTO page_views (day, path, views) VALUES (?, ?, 1) ON CONFLICT (day, path) DO UPDATE SET views = page_views.views + 1',
      [nowIso().slice(0, 10), page]
    );
    res.status(204).end();
  }));

  // ---------- Admin ----------
  const count = async (sql, params = []) => Number((await db.get(sql, params)).n);

  r.get('/admin/reviews', requireAdmin, route(async (_req, res) => {
    const [deposits, withdrawals, users] = await Promise.all([
      wallet.listAllDeposits('pending'),
      wallet.listAllWithdrawals('pending'),
      db.all(
        `SELECT id, email, name, manual_pnl_cents, pnl_review_note
         FROM users WHERE pnl_review_needed = 1 ORDER BY id DESC LIMIT 500`
      ),
    ]);
    res.json({
      counts: {
        deposits: await count("SELECT COUNT(*) AS n FROM deposits WHERE status = 'pending'"),
        withdrawals: await count("SELECT COUNT(*) AS n FROM withdrawals WHERE status = 'pending'"),
        pnlUsers: await count('SELECT COUNT(*) AS n FROM users WHERE pnl_review_needed = 1'),
      },
      deposits,
      withdrawals,
      users: users.map((u) => ({
        id: Number(u.id), email: u.email, name: u.name,
        manualPnlCents: Number(u.manual_pnl_cents), pnlReviewNote: u.pnl_review_note,
      })),
    });
  }));

  r.get('/admin/overview', requireAdmin, route(async (_req, res) => {
    const today = `${nowIso().slice(0, 10)}T00:00:00.000Z`;
    res.json({
      users: await count('SELECT COUNT(*) AS n FROM users'),
      pendingWithdrawals: await count("SELECT COUNT(*) AS n FROM withdrawals WHERE status = 'pending'"),
      pendingDeposits: await count("SELECT COUNT(*) AS n FROM deposits WHERE status = 'pending'"),
      pnlReviewUsers: await count('SELECT COUNT(*) AS n FROM users WHERE pnl_review_needed = 1'),
      pendingWithdrawalCents: await count("SELECT COALESCE(SUM(amount_cents),0) AS n FROM withdrawals WHERE status = 'pending'"),
      totalDepositsCents: await count("SELECT COALESCE(SUM(amount_cents),0) AS n FROM deposits WHERE status = 'succeeded'"),
      totalCashCents: await count('SELECT COALESCE(SUM(amount_cents),0) AS n FROM ledger_entries'),
      investedCents: await count("SELECT COALESCE(SUM(principal_cents),0) AS n FROM investments WHERE status = 'active'"),
      ordersToday: await count('SELECT COUNT(*) AS n FROM orders WHERE created_at >= ?', [today]),
      openTickets: await count("SELECT COUNT(*) AS n FROM support_tickets WHERE status = 'open'"),
    });
  }));

  r.get('/admin/analytics', requireAdmin, route(async (req, res) => {
    const days = Math.min(Math.max(Number(req.query.days) || 30, 1), 365);
    const since = nowIso(-days * 86_400_000).slice(0, 10);
    const sinceTs = `${since}T00:00:00.000Z`;
    const perDay = async (table, extra = '') =>
      Object.fromEntries((await db.all(`SELECT substr(created_at, 1, 10) AS day, COUNT(*) AS n FROM ${table} WHERE created_at >= ? ${extra} GROUP BY substr(created_at, 1, 10)`, [sinceTs])).map((r) => [r.day, Number(r.n)]));
    const viewsByDay = Object.fromEntries((await db.all('SELECT day, SUM(views) AS n FROM page_views WHERE day >= ? GROUP BY day', [since])).map((r) => [r.day, Number(r.n)]));
    const [signups, deposits, orders, investments] = await Promise.all([
      perDay('users'), perDay('deposits', "AND status = 'succeeded'"), perDay('orders'), perDay('investments'),
    ]);
    const series = [];
    for (let i = days - 1; i >= 0; i--) {
      const day = nowIso(-i * 86_400_000).slice(0, 10);
      series.push({ day, views: viewsByDay[day] || 0, signups: signups[day] || 0, deposits: deposits[day] || 0, orders: orders[day] || 0, investments: investments[day] || 0 });
    }
    const topPages = (await db.all('SELECT path, SUM(views) AS n FROM page_views WHERE day >= ? GROUP BY path ORDER BY n DESC LIMIT 12', [since])).map((r) => ({ page: r.path, views: Number(r.n) }));
    res.json({ days, series, topPages });
  }));

  r.get('/admin/users', requireAdmin, route(async (_req, res) => {
    const users = (
      await db.all(
        `SELECT u.id, u.email, u.name, u.role, u.status, u.created_at,
           u.manual_pnl_cents, u.pnl_review_needed, u.pnl_review_note,
           COALESCE((SELECT SUM(amount_cents) FROM ledger_entries l WHERE l.user_id = u.id),0) AS balance_cents,
           COALESCE((SELECT SUM(amount_cents) FROM ledger_entries l WHERE l.user_id = u.id AND l.account = 'cash'),0) AS cash_cents
         FROM users u ORDER BY u.id DESC LIMIT 500`
      )
    ).map((u) => ({
      id: Number(u.id), email: u.email, name: u.name, role: u.role, status: u.status, createdAt: u.created_at,
      balanceCents: Number(u.balance_cents), cashCents: Number(u.cash_cents), manualPnlCents: Number(u.manual_pnl_cents),
      pnlReviewNeeded: Boolean(u.pnl_review_needed), pnlReviewNote: u.pnl_review_note,
    }));
    res.json({ users });
  }));

  r.get('/admin/users/:id/dashboard', requireAuth, requireAdmin, route(async (req, res) => {
    const id = v.id(req.params.id);
    const user = await db.get('SELECT id, email, name FROM users WHERE id = ?', [id]);
    if (!user) throw new HttpError(404, 'User not found');
    const [portfolio, orders, balances, deposits, withdrawals, transactions, cryptoTransfers] = await Promise.all([
      trading.portfolio(id),
      trading.listOrders(id, { limit: 8 }),
      ledger.balances(db, id),
      wallet.listDeposits(id),
      wallet.listWithdrawals(id),
      wallet.transactions(id),
      crypto.enabled ? crypto.listTransfers(id) : [],
    ]);
    await db.audit({
      actorId: req.user.id,
      action: 'admin.view_user_dashboard',
      targetType: 'user',
      targetId: id,
    });
    res.json({
      user: { id: Number(user.id), email: user.email, name: user.name },
      portfolio,
      orders,
      wallet: { balances, deposits, withdrawals, transactions, cryptoTransfers },
    });
  }));

  r.patch('/admin/users/:id/pnl', requireAdmin, route(async (req, res) => {
    res.json(await wallet.setManualPnl(req.user, v.id(req.params.id), req.body.pnlCents));
  }));

  r.patch('/admin/users/:id/cash', requireAdmin, route(async (req, res) => {
    res.json(await wallet.setUserAvailableCash({
      actorId: req.user.id,
      userId: v.id(req.params.id),
      targetCashCents: req.body.cashCents,
      pnlCents: req.body.pnlCents,
      note: req.body.note,
    }));
  }));

  r.patch('/admin/users/:id', requireAdmin, route(async (req, res) => {
    const id = v.id(req.params.id);
    const status = v.oneOf(req.body.status, 'status', ['active', 'suspended']);
    if (id === req.user.id) throw new HttpError(400, 'You cannot change your own status');
    const result = await db.run('UPDATE users SET status = ? WHERE id = ?', [status, id]);
    if (!result.changes) throw new HttpError(404, 'User not found');
    await db.audit({ actorId: req.user.id, action: `user.${status}`, targetType: 'user', targetId: id });
    res.json({ ok: true });
  }));

  r.get('/admin/withdrawals', requireAdmin, route(async (req, res) => {
    const status = ['pending', 'completed', 'rejected', 'cancelled'].includes(req.query.status) ? req.query.status : undefined;
    const list = [];
    for (const w of await wallet.listAllWithdrawals(status)) {
      const t = await tierForUser(db, w.userId);
      // Fraud signal: payout account added less than 48 hours before the request.
      const newPayoutAccount = !!w.payoutMethodCreatedAt && Date.parse(w.createdAt) - Date.parse(w.payoutMethodCreatedAt) < 48 * 3600 * 1000;
      list.push({ ...w, tier: t.name, tierPriority: t.priority, newPayoutAccount });
    }
    // Pending requests come first, higher tiers before lower, oldest first within a tier; the rest newest first.
    list.sort((a, b) => {
      const ap = a.status === 'pending', bp = b.status === 'pending';
      if (ap !== bp) return ap ? -1 : 1;
      if (ap) return b.tierPriority - a.tierPriority || a.id - b.id;
      return b.id - a.id;
    });
    res.json({ withdrawals: list });
  }));

  r.post('/admin/withdrawals/:id/review', requireAdmin, route(async (req, res) => {
    res.json({ withdrawal: await wallet.reviewWithdrawal(req.user, v.id(req.params.id), req.body) });
  }));

  r.get('/admin/onchain', requireAdmin, route(async (req, res) => {
    res.json({ enabled: crypto.enabled, config: crypto.publicConfig(), transfers: crypto.enabled ? await crypto.listForAdmin(req.query.status) : [] });
  }));

  r.post('/admin/onchain/:id/resolve', requireAdmin, route(async (req, res) => {
    res.json({ transfer: await crypto.resolveUnmatched(req.user, v.id(req.params.id), req.body) });
  }));

  r.get('/admin/deposits', requireAdmin, route(async (req, res) => {
    const status = ['pending', 'succeeded', 'failed'].includes(req.query.status) ? req.query.status : undefined;
    const list = await wallet.listAllDeposits(status);
    res.json({ deposits: list });
  }));

  r.post('/admin/deposits/:id/review', requireAdmin, route(async (req, res) => {
    res.json({ deposit: await wallet.reviewDeposit(req.user, v.id(req.params.id), req.body) });
  }));

  r.get('/admin/support', requireAdmin, route(async (req, res) => {
    const status = req.query.status === 'closed' ? 'closed' : 'open';
    const tickets = (await db.all('SELECT * FROM support_tickets WHERE status = ? ORDER BY id DESC LIMIT 200', [status])).map((t) => ({
      id: Number(t.id), reference: `VT-${String(t.id).padStart(5, '0')}`, userId: t.user_id ? Number(t.user_id) : null,
      name: t.name, email: t.email, topic: t.topic, message: t.message, status: t.status, createdAt: t.created_at, closedAt: t.closed_at,
    }));
    res.json({ tickets });
  }));

  r.patch('/admin/support/:id', requireAdmin, route(async (req, res) => {
    const id = v.id(req.params.id);
    const status = v.oneOf(req.body.status, 'status', ['open', 'closed']);
    const result = await db.run('UPDATE support_tickets SET status = ?, closed_at = ? WHERE id = ?', [status, status === 'closed' ? nowIso() : null, id]);
    if (!result.changes) throw new HttpError(404, 'Ticket not found');
    await db.audit({ actorId: req.user.id, action: `support.${status}`, targetType: 'support_ticket', targetId: id });
    res.json({ ok: true });
  }));

  r.get('/admin/audit', requireAdmin, route(async (_req, res) => {
    res.json({ entries: await db.all('SELECT * FROM audit_log ORDER BY id DESC LIMIT 200') });
  }));

  r.use((_req, _res, next) => next(new HttpError(404, 'Not found')));
  return r;
}

module.exports = { apiRouter };
