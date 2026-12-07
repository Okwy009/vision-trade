'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { makeApp } = require('./helpers');
const ledger = require('../src/lib/ledger');

let ctx, server, base;
before(async () => {
  ctx = await makeApp({ localSignup: true });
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

async function newUser(email) {
  const api = client();
  const r = await api('POST', '/auth/register', { email, name: 'Wallet Tester', password: 'password123' });
  assert.equal(r.status, 201);
  return api;
}

async function adminClient() {
  const admin = client();
  await admin('POST', '/auth/login', { email: 'admin@test.local', password: 'adminpass1' });
  return admin;
}

const cash = async (api) => (await api('GET', '/wallet')).body.balances.cashCents;

test('wallet lists the four methods and US, UK and Australian banks', async () => {
  const api = await newUser('catalog@example.com');
  const w = (await api('GET', '/wallet')).body;
  assert.deepEqual(w.methods.map((m) => m.id), ['bank_transfer', 'card', 'crypto_usdt', 'wire_usd']);
  assert.deepEqual(w.methods[0].countries, ['US', 'GB', 'AU']);
  assert.equal(w.methods.find((m) => m.id === 'card').withdraw.enabled, false);
  assert.ok(w.banks.US.includes('Wells Fargo'));
  assert.ok(w.banks.GB.includes('Barclays'));
  assert.ok(w.banks.AU.includes('Westpac'));
  assert.ok(!JSON.stringify(w).includes('Zenith'));
  assert.deepEqual(w.payoutMethods, []);
});

test('card deposit stays pending until admin approval; fee charged on top', async () => {
  const api = await newUser('card@example.com');
  const r = await api('POST', '/wallet/deposits', { method: 'card', amount: 200 });
  assert.equal(r.status, 201);
  assert.equal(r.body.deposit.status, 'pending');
  assert.equal(r.body.deposit.providerStatus, 'pending');
  assert.equal(r.body.deposit.feeCents, 300); // 1.5% of $200
  assert.match(r.body.deposit.reference, /^VT-D-[A-Z2-9]{8}$/);
  assert.equal(await cash(api), 0);
  let portfolio = (await api('GET', '/portfolio')).body;
  assert.equal(portfolio.pnlReviewNeeded, true);

  const admin = await adminClient();
  assert.equal((await admin('GET', '/admin/deposits?status=pending')).body.deposits[0].id, r.body.deposit.id);
  const approved = await admin('POST', `/admin/deposits/${r.body.deposit.id}/review`, { decision: 'confirm', targetCashCents: 25_000, pnlCents: 2_500 });
  assert.equal(approved.body.deposit.status, 'succeeded');
  assert.equal(await cash(api), 25_000);
  portfolio = (await api('GET', '/portfolio')).body;
  assert.equal(portfolio.totalPnlCents, 2_500);
  assert.equal(portfolio.equityCents, 25_000);
  assert.equal(portfolio.pnlReviewNeeded, false);
  const approvalAudit = await ctx.db.get("SELECT detail FROM audit_log WHERE action = 'deposit.confirm' AND target_id = ?", [r.body.deposit.id]);
  assert.deepEqual(JSON.parse(approvalAudit.detail), {
    note: null,
    amountCents: 20_000,
    pnlCents: 2_500,
    targetCashCents: 25_000,
    cashBeforeCents: 0,
    cashAfterCents: 25_000,
    pnlBeforeCents: 0,
    pnlAfterCents: 2_500,
  });
});

test('admin cash adjustment only debits available cash and preserves held funds', async () => {
  const api = await newUser('cash-hold@example.com');
  const admin = await adminClient();
  const { id: userId } = await ctx.db.get('SELECT id FROM users WHERE email = ?', ['cash-hold@example.com']);
  let r = await admin('PATCH', `/admin/users/${userId}/cash`, { cashCents: 10_000 });
  assert.equal(r.status, 200);

  await ctx.db.tx(async () => {
    await ctx.db.lockUser(userId);
    await ledger.hold(ctx.db, userId, 7_000, 'test_hold');
  });
  r = await admin('PATCH', `/admin/users/${userId}/cash`, { cashCents: 2_000 });
  assert.equal(r.status, 200);
  assert.equal(r.body.cashCents, 2_000);
  const balances = await ledger.balances(ctx.db, userId);
  assert.deepEqual(balances, { cashCents: 2_000, heldCents: 7_000 });

  await assert.rejects(
    ctx.db.tx(async () => {
      await ctx.db.lockUser(userId);
      await ledger.debit(ctx.db, userId, 2_001, 'excessive_debit');
    }),
    (err) => err.status === 400 && err.code === 'INSUFFICIENT_FUNDS'
  );
  assert.deepEqual(await ledger.balances(ctx.db, userId), { cashCents: 2_000, heldCents: 7_000 });
});

test('bank transfer deposit waits for admin confirmation', async () => {
  const api = await newUser('bank@example.com');
  assert.equal((await api('POST', '/wallet/deposits', { method: 'bank_ng', amount: 1000 })).status, 400); // retired
  assert.equal((await api('POST', '/wallet/deposits', { method: 'bank_transfer', amount: 1000, country: 'NG' })).status, 400);
  const uk = (await api('POST', '/wallet/deposits', { method: 'bank_transfer', amount: 1000, country: 'GB', fromBank: 'Monzo' })).body.deposit;
  assert.ok(uk.instructions.some(([k]) => k === 'Sort code'));
  const au = (await api('POST', '/wallet/deposits', { method: 'bank_transfer', amount: 1000, country: 'AU', fromBank: 'Westpac' })).body.deposit;
  assert.ok(au.instructions.some(([k]) => k === 'BSB'));
  await api('DELETE', `/wallet/deposits/${uk.id}`); await api('DELETE', `/wallet/deposits/${au.id}`);
  assert.equal((await api('POST', '/wallet/deposits', { method: 'bank_transfer', amount: 1000, country: 'US' })).status, 400); // sender bank required
  let r = await api('POST', '/wallet/deposits', { method: 'bank_transfer', amount: 1000, country: 'US', fromBank: 'Chase (JPMorgan Chase Bank)' });
  assert.equal(r.status, 201);
  const d = r.body.deposit;
  assert.equal(d.fromBank, 'Chase (JPMorgan Chase Bank)');
  assert.equal(d.fromCountry, 'US');
  assert.equal(uk.fromBank, 'Monzo');
  assert.equal(d.status, 'pending');
  assert.ok(d.instructions.some(([k, val]) => k === 'Memo / reference' && val === d.reference));
  assert.ok(d.instructions.some(([k]) => k === 'Routing number (ACH)'));
  assert.equal(await cash(api), 0);

  r = await api('POST', `/wallet/deposits/${d.id}/sent`, {});
  assert.ok(r.body.deposit.sentAt);

  // Users cannot confirm their own deposit
  assert.equal((await api('POST', `/admin/deposits/${d.id}/review`, { decision: 'confirm' })).status, 403);

  const admin = await adminClient();
  const queue = (await admin('GET', '/admin/deposits?status=pending')).body.deposits;
  assert.ok(queue.some((x) => x.id === d.id && x.email === 'bank@example.com'));
  // Credit what actually arrived
  r = await admin('POST', `/admin/deposits/${d.id}/review`, { decision: 'confirm', receivedAmount: 990, pnlCents: 7_500 });
  assert.equal(r.body.deposit.status, 'succeeded');
  assert.equal(r.body.deposit.amountCents, 99_000);
  assert.equal(await cash(api), 99_000);
  assert.equal((await api('GET', '/portfolio')).body.totalPnlCents, 7_500);

  // Confirming twice is refused and credits nothing more
  assert.equal((await admin('POST', `/admin/deposits/${d.id}/review`, { decision: 'confirm' })).status, 400);
  assert.equal(await cash(api), 99_000);
});

test('manual deposits can be cancelled or rejected; limits per method apply', async () => {
  const api = await newUser('manual@example.com');
  assert.equal((await api('POST', '/wallet/deposits', { method: 'wire_usd', amount: 100 })).status, 400); // wire min $500
  assert.equal((await api('POST', '/wallet/deposits', { method: 'crypto_usdt', amount: 50, network: 'BEP20' })).status, 400);

  const usdt = (await api('POST', '/wallet/deposits', { method: 'crypto_usdt', amount: 50, network: 'TRC20' })).body.deposit;
  const addr = usdt.instructions.find(([k]) => k === 'Deposit address')[1];
  assert.match(addr, /^DEMO-TRC20-/); // never a real address while simulated
  const cancelled = (await api('DELETE', `/wallet/deposits/${usdt.id}`)).body.deposit;
  assert.equal(cancelled.status, 'failed');
  assert.equal(cancelled.reviewNote, 'Cancelled by you');

  const wire = (await api('POST', '/wallet/deposits', { method: 'wire_usd', amount: 600 })).body.deposit;
  const admin = await adminClient();
  const r = await admin('POST', `/admin/deposits/${wire.id}/review`, { decision: 'reject', note: 'No payment found' });
  assert.equal(r.body.deposit.status, 'failed');
  assert.equal(await cash(api), 0);
  assert.equal((await api('GET', '/portfolio')).body.pnlReviewNeeded, true);
});

test('payout accounts are validated; cards cannot receive withdrawals', async () => {
  const api = await newUser('payout@example.com');
  const add = (type, details) => api('POST', '/wallet/payout-methods', { type, details });
  // US: bad routing checksum, short account; UK: bad sort code; AU: bad BSB; Nigeria: no longer offered
  assert.equal((await add('bank_transfer', { country: 'US', bankName: 'Chase', accountName: 'Test User', routingNumber: '123456789', accountNumber: '12345678' })).status, 400);
  assert.equal((await add('bank_transfer', { country: 'US', bankName: 'Chase', accountName: 'Test User', routingNumber: '021000021', accountNumber: '12' })).status, 400);
  assert.equal((await add('bank_transfer', { country: 'GB', bankName: 'Barclays', accountName: 'Test User', sortCode: '2000', accountNumber: '12345678' })).status, 400);
  assert.equal((await add('bank_transfer', { country: 'AU', bankName: 'Westpac', accountName: 'Test User', bsb: '06', accountNumber: '12345678' })).status, 400);
  assert.equal((await add('bank_transfer', { country: 'NG', bankName: 'Zenith Bank', accountName: 'Test User', accountNumber: '0123456789' })).status, 400);
  assert.equal((await add('bank_ng', { bankName: 'Zenith Bank', accountNumber: '0123456789', accountName: 'Test User' })).status, 400);
  assert.equal((await add('crypto_usdt', { network: 'TRC20', address: '0x1234' })).status, 400);
  assert.equal((await add('wire_usd', { beneficiaryName: 'Test User', bankName: 'Chase', swift: 'BAD', accountNumber: '123456789', country: 'USA' })).status, 400);
  assert.equal((await add('card', {})).status, 400);

  let r = await add('bank_transfer', { country: 'GB', bankName: 'Monzo', accountName: 'Test User', sortCode: '04 00 04', accountNumber: '12345678' });
  assert.equal(r.status, 201);
  assert.equal(r.body.payoutMethod.label, 'Monzo (UK) •••• 5678');
  assert.equal((await add('bank_transfer', { country: 'AU', bankName: 'Commonwealth Bank (CommBank)', accountName: 'Test User', bsb: '062-000', accountNumber: '12345678' })).status, 201);
  assert.equal((await add('bank_transfer', { country: 'US', bankName: 'Wells Fargo', accountName: 'Test User', routingNumber: '121000248', accountNumber: '0001234567', accountType: 'savings' })).status, 201);
  assert.equal((await add('crypto_usdt', { network: 'TRC20', address: 'TXYZabcdefghijkmnopqrstuvwxyz12345' })).status, 201);
  assert.equal((await add('crypto_usdt', { network: 'ERC20', address: '0x' + 'a'.repeat(40) })).status, 201);
  r = await add('wire_usd', { beneficiaryName: 'Test User', bankName: 'Chase', swift: 'chasus33', accountNumber: 'GB29 NWBK 6016 1331 9268 19', country: 'United Kingdom' });
  assert.equal(r.status, 201);

  const list = (await api('GET', '/wallet')).body.payoutMethods;
  assert.equal(list.length, 6);
  assert.ok(list.every((p) => !('details' in p))); // full numbers are never sent back to the browser

  // Another user cannot use or delete them
  const other = await newUser('other@example.com');
  assert.equal((await other('DELETE', `/wallet/payout-methods/${list[0].id}`)).status, 404);
  assert.equal((await api('DELETE', `/wallet/payout-methods/${list[0].id}`)).status, 200);
  assert.equal((await api('GET', '/wallet')).body.payoutMethods.length, 5);
});

test('withdrawals: fee comes out of the amount, admin sees full payout details', async () => {
  const api = await newUser('withdraw@example.com');
  const admin = await adminClient();
  const deposit = await api('POST', '/wallet/deposits', { method: 'card', amount: 1000 });
  await admin('POST', `/admin/deposits/${deposit.body.deposit.id}/review`, { decision: 'confirm', pnlCents: -1_234 });
  assert.equal((await api('GET', '/portfolio')).body.totalPnlCents, -1_234);
  const wire = (await api('POST', '/wallet/payout-methods', { type: 'wire_usd', details: { beneficiaryName: 'Withdraw Tester', bankName: 'Barclays', swift: 'BARCGB22', accountNumber: 'GB29NWBK60161331926819', country: 'United Kingdom' } })).body.payoutMethod;
  const usdt = (await api('POST', '/wallet/payout-methods', { type: 'crypto_usdt', details: { network: 'ERC20', address: '0x' + 'b'.repeat(40) } })).body.payoutMethod;

  assert.equal((await api('POST', '/wallet/withdrawals', { amount: 50, payoutMethodId: wire.id })).status, 400); // wire min $100
  let r = await api('POST', '/wallet/withdrawals', { amount: 300, payoutMethodId: wire.id });
  assert.equal(r.status, 201);
  assert.equal(r.body.withdrawal.feeCents, 2_500);
  assert.equal(r.body.withdrawal.receiveCents, 27_500);
  assert.equal(r.body.withdrawal.status, 'pending');
  const wid = r.body.withdrawal.id;

  r = await api('POST', '/wallet/withdrawals', { amount: 100, payoutMethodId: usdt.id });
  assert.equal(r.body.withdrawal.feeCents, 500); // ERC20 network fee

  // Someone else's payout account is refused
  const other = await newUser('thief@example.com');
  const otherDeposit = await other('POST', '/wallet/deposits', { method: 'card', amount: 500 });
  await admin('POST', `/admin/deposits/${otherDeposit.body.deposit.id}/review`, { decision: 'confirm' });
  assert.equal((await other('POST', '/wallet/withdrawals', { amount: 100, payoutMethodId: wire.id })).status, 400);

  const w = (await api('GET', '/wallet')).body;
  assert.equal(w.balances.cashCents, 100_000 - 30_000 - 10_000);
  assert.equal(w.balances.heldCents, 40_000);

  const queue = (await admin('GET', '/admin/withdrawals?status=pending')).body.withdrawals;
  const item = queue.find((x) => x.id === wid);
  assert.equal(item.payoutDetails.swift, 'BARCGB22');
  assert.equal(item.payoutDetails.accountNumber, 'GB29NWBK60161331926819');
  assert.equal(item.newPayoutAccount, true);

  r = await admin('POST', `/admin/withdrawals/${wid}/review`, { decision: 'approve', targetCashCents: 55_000, pnlCents: 5_600 });
  assert.equal(r.body.withdrawal.status, 'completed');
  let portfolio = (await api('GET', '/portfolio')).body;
  assert.equal(portfolio.totalPnlCents, 5_600);
  assert.equal(portfolio.pnlReviewNeeded, false); // explicit P&L save clears the flag despite another pending withdrawal
  const approvalAudit = await ctx.db.get("SELECT detail FROM audit_log WHERE action = 'withdrawal.approve' AND target_id = ?", [wid]);
  const approvalDetail = JSON.parse(approvalAudit.detail);
  assert.equal(approvalDetail.cashBeforeCents, 60_000);
  assert.equal(approvalDetail.cashAfterCents, 55_000);
  assert.equal(approvalDetail.pnlBeforeCents, -1_234);
  assert.equal(approvalDetail.pnlAfterCents, 5_600);
  const after = (await api('GET', '/wallet')).body;
  assert.equal(after.balances.heldCents, 10_000);
  assert.equal(after.balances.cashCents, 55_000);
  const done = after.withdrawals.find((x) => x.id === wid);
  assert.equal(done.status, 'completed');
  assert.equal(done.receiveCents, 27_500);

  const secondId = (await api('GET', '/wallet')).body.withdrawals.find((x) => x.status === 'pending').id;
  r = await admin('POST', `/admin/withdrawals/${secondId}/review`, { decision: 'reject', note: 'Rejected during review' });
  assert.equal(r.body.withdrawal.status, 'rejected');
  const released = (await api('GET', '/wallet')).body.balances;
  assert.equal(released.heldCents, 0);
  assert.equal(released.cashCents, 65_000);
  const rejectionAudit = await ctx.db.get("SELECT id FROM audit_log WHERE action = 'withdrawal.reject' AND target_id = ?", [secondId]);
  assert.ok(rejectionAudit);
});
