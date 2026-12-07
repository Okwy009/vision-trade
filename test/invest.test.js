'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { makeApp } = require('./helpers');

let ctx, server, base;

before(async () => {
  ctx = await makeApp({
    quiet: true, dbPath: ':memory:', jwtSecret: 'inv', localSignup: true,
    sim: { seed: 7, volMultiplier: 1 }, admin: { email: 'admin@test.local', password: 'adminpass1' },
    limits: { maxDepositCents: 50_000_000 },
  });
  await new Promise((r) => (server = ctx.app.listen(0, r)));
  base = `http://127.0.0.1:${server.address().port}/api`;
});
after(async () => { server.close(); await ctx.stop(); });

function client() {
  let cookie = '';
  return async (method, path, body) => {
    const res = await fetch(base + path, { method, headers: { 'Content-Type': 'application/json', ...(cookie && { Cookie: cookie }) }, body: body ? JSON.stringify(body) : undefined });
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    return { status: res.status, body: await res.json() };
  };
}
async function newUser(email, deposit) {
  const api = client();
  await api('POST', '/auth/register', { email, name: 'Test', password: 'password123' });
  const admin = client();
  await admin('POST', '/auth/login', { email: 'admin@test.local', password: 'adminpass1' });
  for (let left = deposit; left > 0; left -= 100_000) {
    const amount = Math.min(left, 100_000);
    const created = await api('POST', '/wallet/deposits', { amount });
    assert.equal(created.body.deposit.status, 'pending');
    const reviewed = await admin('POST', `/admin/deposits/${created.body.deposit.id}/review`, { decision: 'confirm' });
    assert.equal(reviewed.body.deposit.status, 'succeeded');
  }
  return api;
}

test('catalog lists four tiers and four portfolios', async () => {
  const r = await client()('GET', '/invest/catalog');
  assert.deepEqual(r.body.tiers.map((t) => t.name), ['Startup', 'Silver', 'Gold', 'Platinum']);
  assert.deepEqual(r.body.portfolios.map((p) => p.id), ['conservative', 'balanced', 'growth', 'aggressive']);
  for (const p of r.body.portfolios) assert.equal(p.holdings.reduce((s, h) => s + h.weight, 0), 100);
});

test('startup investor: minimum, cash moves into the portfolio, locked portfolios refused', async () => {
  const api = await newUser('startup@example.com', 5_000);
  assert.equal((await api('POST', '/invest', { portfolio: 'balanced', amount: 50 })).status, 400); // below $100
  assert.equal((await api('POST', '/invest', { portfolio: 'aggressive', amount: 1_000 })).status, 403); // Gold+
  assert.equal((await api('POST', '/invest', { portfolio: 'growth', amount: 1_000 })).status, 403); // Silver+
  assert.equal((await api('POST', '/invest', { portfolio: 'balanced', amount: 99_999 })).status, 400); // not enough cash

  const r = await api('POST', '/invest', { portfolio: 'balanced', amount: 1_000 });
  assert.equal(r.status, 201);
  assert.ok(r.body.spentCents <= 100_000 && r.body.spentCents > 99_000, `spent ${r.body.spentCents}`);

  const o = (await api('GET', '/invest')).body;
  assert.equal(o.tier.name, 'Startup');
  assert.equal(o.nextTier.name, 'Silver');
  assert.equal(o.investments.length, 1);
  assert.equal(o.investments[0].holdings.length, 8);
  assert.equal(o.cashCents, 500_000 - r.body.spentCents);

  const pf = (await api('GET', '/portfolio')).body;
  assert.ok(pf.plansCents > 0);
  assert.equal(pf.equityCents, pf.cashCents + pf.heldCents + pf.investedCents + pf.plansCents);
});

test('tiers rise with amount invested and unlock portfolios and fee discounts', async () => {
  const api = await newUser('whale@example.com', 250_000);
  let r = await api('POST', '/invest', { portfolio: 'growth', amount: 20_000 }); // reaches Silver with this investment
  assert.equal(r.status, 201);
  assert.equal(r.body.tier.name, 'Silver');
  r = await api('POST', '/invest', { portfolio: 'aggressive', amount: 40_000 }); // total 60k -> Gold
  assert.equal(r.status, 201);
  assert.equal(r.body.tier.name, 'Gold');
  r = await api('POST', '/invest', { portfolio: 'aggressive', amount: 60_000 }); // total 120k -> Platinum
  assert.equal(r.body.tier.name, 'Platinum');

  // Platinum: no commission on trades
  const t = await api('POST', '/orders', { symbol: 'BTC-USD', side: 'buy', type: 'market', amount: 1_000 });
  assert.equal(t.body.order.feeCents, 0);
  const overview = (await api('GET', '/invest')).body;
  assert.equal(overview.tier.name, 'Platinum');
  assert.equal(overview.nextTier, null);
});

test('withdraw part, top up, then close returns everything to cash', async () => {
  const api = await newUser('mover@example.com', 3_000);
  const { investmentId } = (await api('POST', '/invest', { portfolio: 'conservative', amount: 2_000 })).body;
  const before = (await api('GET', '/invest')).body.investments[0];

  let r = await api('POST', `/invest/${investmentId}/withdraw`, { percent: 50 });
  assert.equal(r.status, 200);
  assert.equal(r.body.closed, false);
  const half = (await api('GET', '/invest')).body.investments[0];
  assert.ok(Math.abs(half.investedCents - before.investedCents / 2) <= 1);

  r = await api('POST', `/invest/${investmentId}/topup`, { amount: 500 });
  assert.equal(r.status, 200);

  r = await api('POST', `/invest/${investmentId}/withdraw`, { percent: 100 });
  assert.equal(r.body.closed, true);
  const after = (await api('GET', '/invest')).body;
  assert.equal(after.investments.length, 0);
  assert.equal(after.investedCents, 0);
  // Only spread and commission were lost (prices are pinned by the seeded simulator between calls)
  assert.ok(after.cashCents > 290_000, `cash ${after.cashCents}`);
  assert.equal((await api('POST', `/invest/${investmentId}/withdraw`, { percent: 100 })).status, 400);

  // other users can't touch it
  const stranger = await newUser('stranger@example.com', 200);
  assert.equal((await stranger('POST', `/invest/${investmentId}/topup`, { amount: 100 })).status, 404);
});

test('admin sees pending withdrawals ordered by tier', async () => {
  const small = await newUser('small@example.com', 500);
  const smallPm = (await small('POST', '/wallet/payout-methods', { type: 'bank_transfer', details: { country: 'GB', bankName: 'Barclays', sortCode: '20-00-00', accountNumber: '10001111', accountName: 'Test User' } })).body.payoutMethod.id;
  await small('POST', '/wallet/withdrawals', { amount: 50, payoutMethodId: smallPm });
  const big = await newUser('big@example.com', 120_000);
  await big('POST', '/invest', { portfolio: 'balanced', amount: 110_000 });
  const bigPm = (await big('POST', '/wallet/payout-methods', { type: 'bank_transfer', details: { country: 'GB', bankName: 'Barclays', sortCode: '20-00-00', accountNumber: '10002222', accountName: 'Test User' } })).body.payoutMethod.id;
  await big('POST', '/wallet/withdrawals', { amount: 50, payoutMethodId: bigPm });

  const admin = client();
  await admin('POST', '/auth/login', { email: 'admin@test.local', password: 'adminpass1' });
  const list = (await admin('GET', '/admin/withdrawals?status=pending')).body.withdrawals;
  assert.equal(list[0].tier, 'Platinum');
  assert.equal(list[list.length - 1].tier, 'Startup');
});
