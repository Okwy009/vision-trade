'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { makeApp } = require('./helpers');

let ctx;
let server;
let base;

before(async () => {
  ctx = await makeApp({
    quiet: true,
    dbPath: ':memory:',
    jwtSecret: 'test-secret',
    sim: { seed: 42, volMultiplier: 1 },
    admin: { email: 'admin@test.local', password: 'adminpass1' },
  });
  await new Promise((resolve) => {
    server = ctx.app.listen(0, resolve);
  });
  base = `http://127.0.0.1:${server.address().port}/api`;
});

after(async () => {
  server.close();
  await ctx.stop();
});

function client() {
  let cookie = '';
  return async (method, path, body) => {
    const res = await fetch(base + path, {
      method,
      headers: { 'Content-Type': 'application/json', ...(cookie && { Cookie: cookie }) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    return { status: res.status, body: await res.json() };
  };
}

async function fundDemo(api, amount) {
  const created = await api('POST', '/wallet/deposits', { amount });
  assert.equal(created.status, 201);
  assert.equal(created.body.deposit.status, 'pending');
  const admin = client();
  await admin('POST', '/auth/login', { email: 'admin@test.local', password: 'adminpass1' });
  const reviewed = await admin('POST', `/admin/deposits/${created.body.deposit.id}/review`, { decision: 'confirm' });
  assert.equal(reviewed.body.deposit.status, 'succeeded');
  return reviewed.body.deposit;
}

test('register, deposit, trade, withdraw end to end', async () => {
  const api = client();
  let r = await api('POST', '/auth/register', { email: 'ada@example.com', name: 'Ada', password: 'password123' });
  assert.equal(r.status, 201);

  r = await api('POST', '/wallet/deposits', { amount: 10000 });
  assert.equal(r.status, 201);
  assert.equal(r.body.deposit.status, 'pending');
  const admin = client();
  await admin('POST', '/auth/login', { email: 'admin@test.local', password: 'adminpass1' });
  assert.equal((await admin('GET', '/admin/overview')).body.pendingDeposits, 1);
  assert.equal((await api('GET', '/admin/reviews')).status, 403);
  const reviews = (await admin('GET', '/admin/reviews')).body;
  assert.equal(reviews.counts.deposits, 1);
  assert.equal(reviews.deposits[0].email, 'ada@example.com');
  assert.ok(reviews.users.some((u) => u.email === 'ada@example.com'));
  assert.equal((await api('PATCH', '/admin/users/1/pnl', { pnlCents: 4_321 })).status, 403);
  r = await admin('POST', `/admin/deposits/${r.body.deposit.id}/review`, { decision: 'confirm' });
  assert.equal(r.body.deposit.status, 'succeeded');

  r = await api('GET', '/wallet');
  assert.equal(r.body.balances.cashCents, 1_000_000);
  const user = (await admin('GET', '/admin/users')).body.users.find((u) => u.email === 'ada@example.com');
  r = await admin('PATCH', `/admin/users/${user.id}/pnl`, { pnlCents: -4_321 });
  assert.equal(r.status, 200);
  assert.equal(r.body.pnlReviewNeeded, false);
  r = await api('GET', '/portfolio');
  assert.equal(r.body.totalPnlCents, -4_321);
  assert.equal(r.body.equityCents, 1_000_000);
  const pnlAudit = await ctx.db.get("SELECT actor_id, detail FROM audit_log WHERE action = 'user.pnl.update' AND target_id = ? ORDER BY id DESC LIMIT 1", [user.id]);
  assert.ok(pnlAudit.actor_id);
  assert.equal(JSON.parse(pnlAudit.detail).pnlCents, -4_321);

  // Market buy by dollar amount
  r = await api('POST', '/orders', { symbol: 'BTC-USD', side: 'buy', type: 'market', amount: 1000, clientOrderId: 'buy-1' });
  assert.equal(r.status, 201);
  assert.equal(r.body.order.status, 'filled');
  const spent = r.body.order.notionalCents + r.body.order.feeCents;
  assert.ok(spent <= 100_000, `spent ${spent}`);

  // Idempotent replay
  r = await api('POST', '/orders', { symbol: 'BTC-USD', side: 'buy', type: 'market', amount: 1000, clientOrderId: 'buy-1' });
  assert.equal(r.body.duplicate, true);

  r = await api('GET', '/portfolio');
  const btc = r.body.positions.find((p) => p.symbol === 'BTC-USD');
  assert.ok(btc.quantity > 0);
  assert.equal(r.body.cashCents, 1_000_000 - spent);

  // Sell half
  r = await api('POST', '/orders', { symbol: 'BTC-USD', side: 'sell', type: 'market', quantity: btc.quantity / 2 });
  assert.equal(r.body.order.status, 'filled');
  assert.equal(typeof r.body.order.realizedPnlCents, 'number');

  // Overselling fails
  r = await api('POST', '/orders', { symbol: 'BTC-USD', side: 'sell', type: 'market', quantity: 5 });
  assert.equal(r.status, 400);

  // Overspending fails and leaves balances untouched
  const before = (await api('GET', '/wallet')).body.balances;
  r = await api('POST', '/orders', { symbol: 'XAU/USD', side: 'buy', type: 'market', quantity: 100 });
  assert.equal(r.status, 400);
  assert.deepEqual((await api('GET', '/wallet')).body.balances, before);

  // Withdrawal holds funds
  r = await api('POST', '/wallet/payout-methods', { type: 'bank_transfer', details: { country: 'US', bankName: 'Chase (JPMorgan Chase Bank)', routingNumber: '021000021', accountNumber: '123456789', accountName: 'Test User' } });
  assert.equal(r.status, 201);
  const payoutMethodId = r.body.payoutMethod.id;
  r = await api('POST', '/wallet/withdrawals', { amount: 500, payoutMethodId, idempotencyKey: 'wd-1' });
  assert.equal(r.status, 201);
  const wid = r.body.withdrawal.id;
  r = await api('GET', '/wallet');
  assert.equal(r.body.balances.heldCents, 50_000);
  assert.equal((await admin('GET', '/admin/overview')).body.pendingWithdrawals, 1);

  // Too large withdrawal fails
  r = await api('POST', '/wallet/withdrawals', { amount: 999999, payoutMethodId });
  assert.equal(r.status, 400);

  // Non-admin cannot review
  r = await api('POST', `/admin/withdrawals/${wid}/review`, { decision: 'approve' });
  assert.equal(r.status, 403);

  // Admin approves
  r = await admin('POST', `/admin/withdrawals/${wid}/review`, { decision: 'approve' });
  assert.equal(r.body.withdrawal.status, 'completed');

  r = await api('GET', '/wallet');
  assert.equal(r.body.balances.heldCents, 0);
  r = await api('GET', '/portfolio');
  assert.equal(r.body.netDepositsCents, 1_000_000 - 50_000);
});

test('admin cash adjustments are append-only, audited, and can update P&L atomically', async () => {
  const api = client();
  const registered = await api('POST', '/auth/register', { email: 'cash-admin@example.com', name: 'Cash Admin Test', password: 'password123' });
  const userId = registered.body.user.id;
  assert.equal((await client()('PATCH', `/admin/users/${userId}/cash`, { cashCents: 5000 })).status, 401);
  assert.equal((await api('PATCH', `/admin/users/${userId}/cash`, { cashCents: 5000 })).status, 403);

  const admin = client();
  await admin('POST', '/auth/login', { email: 'admin@test.local', password: 'adminpass1' });
  let r = await admin('PATCH', `/admin/users/${userId}/cash`, { cashCents: 50_000, note: 'Opening balance adjustment' });
  assert.equal(r.status, 200);
  assert.equal(r.body.cashCents, 50_000);
  assert.equal(r.body.deltaCents, 50_000);

  r = await admin('PATCH', `/admin/users/${userId}/cash`, { cashCents: 32_000, pnlCents: -1_250, note: 'Cash and P&L correction' });
  assert.equal(r.status, 200);
  assert.equal(r.body.cashCents, 32_000);
  assert.equal(r.body.manualPnlCents, -1_250);
  const portfolio = (await api('GET', '/portfolio')).body;
  assert.equal(portfolio.cashCents, 32_000);
  assert.equal(portfolio.totalPnlCents, -1_250);

  const entries = await ctx.db.all("SELECT amount_cents, kind, ref_type, ref_id, memo FROM ledger_entries WHERE user_id = ? AND kind = 'admin_cash_adjustment' ORDER BY id", [userId]);
  assert.deepEqual(entries.map((entry) => Number(entry.amount_cents)), [50_000, -18_000]);
  assert.ok(entries.every((entry) => entry.ref_type === 'admin_cash_adjustment' && Number(entry.ref_id) === userId));
  assert.match(entries[1].memo, /Cash and P&L correction/);
  const audit = await ctx.db.get("SELECT detail FROM audit_log WHERE action = 'user.cash.adjust' AND target_id = ? ORDER BY id DESC LIMIT 1", [userId]);
  assert.deepEqual(JSON.parse(audit.detail), {
    note: 'Cash and P&L correction',
    deltaCents: -18_000,
    cashBeforeCents: 50_000,
    cashAfterCents: 32_000,
    pnlBeforeCents: 0,
    pnlAfterCents: -1_250,
  });

  assert.equal((await admin('PATCH', `/admin/users/${userId}/cash`, { cashCents: -1, pnlCents: 900 })).status, 400);
  assert.equal((await api('GET', '/portfolio')).body.totalPnlCents, -1_250);
  assert.equal((await ctx.db.all("SELECT id FROM ledger_entries WHERE user_id = ? AND kind = 'admin_cash_adjustment'", [userId])).length, 2);
});

test('admin can inspect a user dashboard with accurate portfolio and wallet activity', async () => {
  const userApi = client();
  const registered = await userApi('POST', '/auth/register', { email: 'preview-user@example.com', name: 'Preview User', password: 'password123' });
  const userId = registered.body.user.id;
  const admin = client();
  await admin('POST', '/auth/login', { email: 'admin@test.local', password: 'adminpass1' });

  assert.equal((await userApi('GET', `/admin/users/${userId}/dashboard`)).status, 403);
  assert.equal((await admin('GET', '/admin/users/999999/dashboard')).status, 404);

  await fundDemo(userApi, 1000);
  await admin('PATCH', `/admin/users/${userId}/pnl`, { pnlCents: -2_750 });
  const order = await userApi('POST', '/orders', { symbol: 'AAPL', side: 'buy', type: 'market', amount: 100 });
  assert.equal(order.status, 201);
  const payout = await userApi('POST', '/wallet/payout-methods', {
    type: 'bank_transfer',
    details: { country: 'US', bankName: 'Chase (JPMorgan Chase Bank)', routingNumber: '021000021', accountNumber: '123456789', accountName: 'Preview User' },
  });
  assert.equal(payout.status, 201);
  const withdrawal = await userApi('POST', '/wallet/withdrawals', { amount: 50, payoutMethodId: payout.body.payoutMethod.id });
  assert.equal(withdrawal.status, 201);

  const response = await admin('GET', `/admin/users/${userId}/dashboard`);
  assert.equal(response.status, 200);
  assert.equal(response.body.user.email, 'preview-user@example.com');
  assert.equal(response.body.portfolio.cashCents, response.body.wallet.balances.cashCents);
  assert.equal(response.body.portfolio.heldCents, response.body.wallet.balances.heldCents);
  assert.equal(response.body.portfolio.totalPnlCents, -2_750);
  assert.ok(response.body.portfolio.equityCents > 0);
  assert.ok(response.body.portfolio.positions.some((position) => position.symbol === 'AAPL'));
  assert.ok(response.body.orders.some((item) => item.id === order.body.order.id));
  assert.ok(response.body.wallet.deposits.some((item) => item.status === 'succeeded'));
  assert.ok(response.body.wallet.withdrawals.some((item) => item.id === withdrawal.body.withdrawal.id && item.status === 'pending'));
  assert.ok(response.body.wallet.transactions.length > 0);

  const audit = await ctx.db.get(
    "SELECT actor_id, action, target_id FROM audit_log WHERE action = 'admin.view_user_dashboard' AND target_id = ? ORDER BY id DESC LIMIT 1",
    [userId]
  );
  assert.equal(Number(audit.actor_id), (await ctx.db.get("SELECT id FROM users WHERE email = 'admin@test.local'")).id);
  assert.equal(Number(audit.target_id), userId);
});

test('limit orders hold funds, fill on price move, and cancel cleanly', async () => {
  const api = client();
  await api('POST', '/auth/register', { email: 'lim@example.com', name: 'Lim', password: 'password123' });
  await fundDemo(api, 5000);

  const q = ctx.market.getQuote('ETH-USD');
  // Limit buy below market: stays open, funds held
  let r = await api('POST', '/orders', { symbol: 'ETH-USD', side: 'buy', type: 'limit', quantity: 1, limitPrice: +(q.mid * 0.9).toFixed(2) });
  assert.equal(r.body.order.status, 'open');
  const orderId = r.body.order.id;
  let w = (await api('GET', '/wallet')).body.balances;
  assert.ok(w.heldCents > 0);

  // Price drops through the limit -> fills, hold released
  ctx.market.setPrice('ETH-USD', q.mid * 0.85);
  await new Promise((res) => setTimeout(res, 300)); // matching runs asynchronously on each tick
  r = await api('GET', '/orders?status=filled');
  assert.ok(r.body.orders.some((o) => o.id === orderId));
  w = (await api('GET', '/wallet')).body.balances;
  assert.equal(w.heldCents, 0);

  // Limit sell above market: reserves units; cancel releases them
  r = await api('POST', '/orders', { symbol: 'ETH-USD', side: 'sell', type: 'limit', quantity: 1, limitPrice: q.mid * 2 });
  assert.equal(r.body.order.status, 'open');
  let pos = (await api('GET', '/portfolio')).body.positions.find((p) => p.symbol === 'ETH-USD');
  assert.equal(pos.heldQuantity, 1);
  r = await api('DELETE', `/orders/${r.body.order.id}`);
  assert.equal(r.body.order.status, 'cancelled');
  pos = (await api('GET', '/portfolio')).body.positions.find((p) => p.symbol === 'ETH-USD');
  assert.equal(pos.heldQuantity, 0);
});

test('auto-invest plan runs and records order', async () => {
  const api = client();
  await api('POST', '/auth/register', { email: 'dca@example.com', name: 'Dca', password: 'password123' });
  await fundDemo(api, 1000);
  const r = await api('POST', '/plans', { symbol: 'AAPL', amount: 50, interval: 'weekly', runNow: true });
  assert.equal(r.status, 201);
  assert.ok(r.body.plan.lastOrderId);
  assert.equal(r.body.plan.lastError, null);
  assert.ok(new Date(r.body.plan.nextRunAt) > new Date());
});

test('rejects bad input, unauthenticated and cross-origin requests', async () => {
  const api = client();
  let r = await api('GET', '/portfolio');
  assert.equal(r.status, 401);
  r = await api('POST', '/auth/register', { email: 'bad', name: 'x', password: 'short' });
  assert.equal(r.status, 400);

  const res = await fetch(`${base}/auth/login`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: 'x' });
  assert.equal(res.status, 415);
  const res2 = await fetch(`${base}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
    body: '{}',
  });
  assert.equal(res2.status, 403);
});

test('ledger always reconciles with positions and orders', async () => {
  const rows = await ctx.db.all('SELECT user_id, account, SUM(amount_cents) AS s FROM ledger_entries GROUP BY user_id, account');
  for (const row of rows) assert.ok(Number(row.s) >= 0, `negative ${row.account} balance for user ${row.user_id}`);
  // Held cash equals open buy-order holds + pending withdrawals
  for (const { id } of await ctx.db.all('SELECT id FROM users')) {
    const held = Number((await ctx.db.get("SELECT COALESCE(SUM(amount_cents),0) AS s FROM ledger_entries WHERE user_id=? AND account='held'", [id])).s);
    const orderHolds = Number((await ctx.db.get("SELECT COALESCE(SUM(hold_cents),0) AS s FROM orders WHERE user_id=? AND status='open'", [id])).s);
    const wd = Number((await ctx.db.get("SELECT COALESCE(SUM(amount_cents),0) AS s FROM withdrawals WHERE user_id=? AND status='pending'", [id])).s);
    assert.equal(held, orderHolds + wd);
  }
});

test('concurrent orders cannot overspend the same balance', async () => {
  const api = client();
  await api('POST', '/auth/register', { email: 'race@example.com', name: 'Race', password: 'password123' });
  await fundDemo(api, 1000);
  // Ten simultaneous $300 buys against $1,000: at most three can succeed.
  const results = await Promise.all(Array.from({ length: 10 }, () => api('POST', '/orders', { symbol: 'AAPL', side: 'buy', type: 'market', amount: 300 })));
  const ok = results.filter((r) => r.status === 201).length;
  assert.equal(ok, 3);
  const w = (await api('GET', '/wallet')).body.balances;
  assert.ok(w.cashCents >= 0 && w.cashCents < 30_000, `cash ${w.cashCents}`);
});
