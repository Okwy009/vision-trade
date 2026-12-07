'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { Wallet, getAddress } = require('ethers');
const { buildConfig } = require('../src/config');
const { makeApp } = require('./helpers');

// A fake chain: we control blocks, receipts and logs. Signatures are real (ethers Wallets).
const TOKEN = getAddress('0x036cbd53842c5426634e7929541ec2318f3dcf7e');
const DEPOSIT = getAddress('0x' + 'd'.repeat(40));
const hash = (n) => '0x' + n.toString(16).padStart(64, '0');
const usdc = (dollars) => BigInt(Math.round(dollars * 100)) * 10n ** 4n;

class FakeChain {
  constructor() { this.head = 100; this.receipts = new Map(); this.logs = []; this.n = 1; }
  blockNumber() { return Promise.resolve(this.head); }
  receipt(tx) { return Promise.resolve(this.receipts.get(tx.toLowerCase()) || null); }
  transfersTo({ token, to, fromBlock, toBlock }) {
    return Promise.resolve(this.logs.filter((l) => l.token === token && l.to === to && l.blockNumber >= fromBlock && l.blockNumber <= toBlock));
  }
  // Mine a transfer; returns its tx hash.
  send({ from, to = DEPOSIT, value, token = TOKEN, status = 1, mined = true }) {
    const txHash = hash(this.n++);
    const t = { token, from: getAddress(from), to: getAddress(to), value, txHash, logIndex: 0, blockNumber: ++this.head };
    if (mined) { this.logs.push(t); this.receipts.set(txHash, { status, blockNumber: t.blockNumber, transfers: status ? [t] : [] }); }
    return txHash;
  }
  mine(n) { this.head += n; }
}

let ctx, server, base, chain;
before(async () => {
  chain = new FakeChain();
  const crypto = { ...buildConfig({ quiet: true, jwtSecret: 'x' }).crypto, depositAddress: DEPOSIT, tokenAddress: TOKEN, confirmations: 3, scanStartBlock: 1 };
  ctx = await makeApp({ crypto, chainProvider: chain });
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
  assert.equal((await api('POST', '/auth/register', { email, name: 'Crypto Tester', password: 'password123' })).status, 201);
  return api;
}
async function admin() {
  const a = client();
  await a('POST', '/auth/login', { email: 'admin@test.local', password: 'adminpass1' });
  return a;
}
async function link(api, w) {
  const m = await api('GET', `/wallet/crypto/link-message?address=${w.address}`);
  assert.equal(m.status, 200);
  assert.match(m.body.message, /Signing is free/);
  return api('POST', '/wallet/crypto/wallets', { token: m.body.token, signature: await w.signMessage(m.body.message) });
}
const cash = async (api) => (await api('GET', '/wallet')).body.balances.cashCents;

test('wallet page offers the crypto wallet method with chain details', async () => {
  const api = await newUser('c1@example.com');
  const w = (await api('GET', '/wallet')).body;
  assert.ok(w.methods.some((m) => m.id === 'crypto_wallet'));
  assert.equal(w.crypto.chainId, 84532);
  assert.equal(w.crypto.chainIdHex, '0x14a34');
  assert.equal(w.crypto.depositAddress, DEPOSIT);
  assert.equal(w.crypto.token.symbol, 'USDC');
});

test('linking needs a real signature from that wallet', async () => {
  const api = await newUser('c2@example.com');
  const mine = Wallet.createRandom(), other = Wallet.createRandom();
  // Signed by a different wallet: refused
  const m = (await api('GET', `/wallet/crypto/link-message?address=${mine.address}`)).body;
  assert.equal((await api('POST', '/wallet/crypto/wallets', { token: m.token, signature: await other.signMessage(m.message) })).status, 400);
  // Tampered token: refused
  assert.equal((await api('POST', '/wallet/crypto/wallets', { token: m.token.replace(/.$/, 'x'), signature: await mine.signMessage(m.message) })).status, 400);
  // Correct: linked, and it shows up as a payout account
  const r = await link(api, mine);
  assert.equal(r.status, 201);
  assert.equal(r.body.wallets[0].address, mine.address);
  const w = (await api('GET', '/wallet')).body;
  assert.equal(w.payoutMethods.length, 1);
  assert.equal(w.payoutMethods[0].type, 'crypto_wallet');
  // The same wallet cannot be linked by someone else
  const thief = await newUser('c3@example.com');
  const m2 = (await thief('GET', `/wallet/crypto/link-message?address=${mine.address}`)).body;
  assert.equal((await thief('POST', '/wallet/crypto/wallets', { token: m2.token, signature: await mine.signMessage(m2.message) })).status, 409);
  // A token made for one user cannot be used by another
  assert.equal((await thief('POST', '/wallet/crypto/wallets', { token: m.token, signature: await mine.signMessage(m.message) })).status, 400);
});

test('deposit reported by the app waits for admin approval after 3 confirmations', async () => {
  const api = await newUser('c4@example.com');
  const w = Wallet.createRandom();
  await link(api, w);
  const tx = chain.send({ from: w.address, value: usdc(25.5) });
  let r = await api('POST', '/wallet/crypto/deposits', { txHash: tx });
  assert.equal(r.status, 200);
  assert.equal(r.body.transfers[0].status, 'pending');
  assert.equal(await cash(api), 0);
  chain.mine(2);
  r = await api('POST', '/wallet/crypto/deposits', { txHash: tx }); // reporting again is harmless
  assert.equal(r.body.transfers[0].status, 'pending');
  assert.equal(await cash(api), 0);
  await ctx.crypto.scan(); await ctx.crypto.scan(); // the scanner sees it too, but queues nothing twice
  assert.equal(await cash(api), 0);
  const dep = (await api('GET', '/wallet')).body.deposits[0];
  assert.equal(dep.method, 'crypto_wallet');
  assert.equal(dep.status, 'pending');
  assert.equal(dep.providerStatus, 'succeeded');
  const a = await admin();
  const pendingForUser = (await a('GET', '/admin/deposits?status=pending')).body.deposits.filter((d) => d.email === 'c4@example.com');
  assert.equal(pendingForUser.length, 1);
  assert.equal(pendingForUser[0].providerStatus, 'succeeded');
  await a('POST', `/admin/deposits/${dep.id}/review`, { decision: 'confirm' });
  assert.equal(await cash(api), 2_550);
  assert.equal((await api('GET', '/wallet')).body.deposits[0].status, 'succeeded');
  assert.equal((await a('GET', '/admin/onchain?status=credited')).body.transfers[0].status, 'credited');
});

test('bad deposit reports are refused; not-yet-mined is "waiting"', async () => {
  const api = await newUser('c5@example.com');
  const w = Wallet.createRandom();
  await link(api, w);
  assert.equal((await api('POST', '/wallet/crypto/deposits', { txHash: '0x123' })).status, 400);
  const pendingTx = chain.send({ from: w.address, value: usdc(5), mined: false });
  assert.equal((await api('POST', '/wallet/crypto/deposits', { txHash: pendingTx })).body.status, 'waiting');
  const failed = chain.send({ from: w.address, value: usdc(5), status: 0 });
  assert.equal((await api('POST', '/wallet/crypto/deposits', { txHash: failed })).status, 400);
  const elsewhere = chain.send({ from: w.address, to: '0x' + 'e'.repeat(40), value: usdc(5) });
  assert.equal((await api('POST', '/wallet/crypto/deposits', { txHash: elsewhere })).status, 400);
  const wrongToken = chain.send({ from: w.address, value: usdc(5), token: getAddress('0x' + 'a'.repeat(40)) });
  assert.equal((await api('POST', '/wallet/crypto/deposits', { txHash: wrongToken })).status, 400);
  assert.equal(await cash(api), 0);
});

test('scanner queues known-wallet deposits; unmatched senders need assignment and approval', async () => {
  const api = await newUser('c6@example.com');
  const w = Wallet.createRandom(), stranger = Wallet.createRandom();
  await link(api, w);
  chain.send({ from: w.address, value: usdc(10) });
  const strangerTx = chain.send({ from: stranger.address, value: usdc(7) });
  chain.mine(3);
  await ctx.crypto.scan();
  assert.equal(await cash(api), 0);
  const knownDeposit = (await api('GET', '/wallet')).body.deposits[0];
  assert.equal(knownDeposit.status, 'pending');

  const a = await admin();
  const unmatched = (await a('GET', '/admin/onchain?status=unmatched')).body.transfers;
  const t = unmatched.find((x) => x.txHash === strangerTx);
  assert.ok(t);
  assert.equal((await api('POST', `/admin/onchain/${t.id}/resolve`, { email: 'c6@example.com' })).status, 403);
  const r = await a('POST', `/admin/onchain/${t.id}/resolve`, { email: 'c6@example.com' });
  assert.equal(r.body.transfer.status, 'pending');
  assert.equal(await cash(api), 0);
  const queue = (await a('GET', '/admin/deposits?status=pending')).body.deposits.filter((x) => x.email === 'c6@example.com');
  assert.equal(queue.length, 2);
  for (const deposit of queue) {
    await a('POST', `/admin/deposits/${deposit.id}/review`, { decision: 'confirm' });
  }
  assert.equal(await cash(api), 1_700);
  assert.equal((await a('GET', '/admin/onchain?status=credited')).body.transfers.filter((x) => x.email === 'c6@example.com').length, 2);
});

test('linking a wallet later picks up its earlier unmatched deposits', async () => {
  const api = await newUser('c7@example.com');
  const w = Wallet.createRandom();
  chain.send({ from: w.address, value: usdc(3) });
  chain.mine(3);
  await ctx.crypto.scan();
  assert.equal(await cash(api), 0);
  await link(api, w);
  await ctx.crypto.confirmPending();
  assert.equal(await cash(api), 0);
  const dep = (await api('GET', '/wallet')).body.deposits[0];
  assert.equal(dep.status, 'pending');
  await (await admin())('POST', `/admin/deposits/${dep.id}/review`, { decision: 'confirm' });
  assert.equal(await cash(api), 300);
});

test('crypto withdrawal: admin must prove the payment on-chain', async () => {
  const api = await newUser('c8@example.com');
  const w = Wallet.createRandom();
  await link(api, w);
  chain.send({ from: w.address, value: usdc(100) });
  chain.mine(3);
  await ctx.crypto.scan();
  const deposit = (await api('GET', '/wallet')).body.deposits[0];
  await (await admin())('POST', `/admin/deposits/${deposit.id}/review`, { decision: 'confirm' });
  const pmId = (await api('GET', '/wallet')).body.payoutMethods[0].id;
  let r = await api('POST', '/wallet/withdrawals', { amount: 40, payoutMethodId: pmId });
  assert.equal(r.status, 201);
  assert.equal(r.body.withdrawal.feeCents, 100);
  const wid = r.body.withdrawal.id;
  const a = await admin();
  // No hash, an underpayment, or a payment to someone else: all refused
  assert.equal((await a('POST', `/admin/withdrawals/${wid}/review`, { decision: 'approve' })).status, 400);
  const under = chain.send({ from: DEPOSIT, to: w.address, value: usdc(10) });
  assert.equal((await a('POST', `/admin/withdrawals/${wid}/review`, { decision: 'approve', txHash: under })).status, 400);
  const wrongTo = chain.send({ from: DEPOSIT, to: Wallet.createRandom().address, value: usdc(39) });
  assert.equal((await a('POST', `/admin/withdrawals/${wid}/review`, { decision: 'approve', txHash: wrongTo })).status, 400);
  // Correct payment of $39 (40 minus $1 fee)
  const good = chain.send({ from: DEPOSIT, to: w.address, value: usdc(39) });
  r = await a('POST', `/admin/withdrawals/${wid}/review`, { decision: 'approve', txHash: good });
  assert.equal(r.status, 200);
  assert.equal(r.body.withdrawal.status, 'completed');
  // The same transaction cannot pay a second withdrawal
  const wid2 = (await api('POST', '/wallet/withdrawals', { amount: 40, payoutMethodId: pmId })).body.withdrawal.id;
  assert.equal((await a('POST', `/admin/withdrawals/${wid2}/review`, { decision: 'approve', txHash: good })).status, 400);
  const bal = (await api('GET', '/wallet')).body.balances;
  assert.equal(bal.cashCents, 2_000);
  assert.equal(bal.heldCents, 4_000);
});

test('unlinking removes the payout account; card-style deposit route refuses crypto', async () => {
  const api = await newUser('c9@example.com');
  const w = Wallet.createRandom();
  const id = (await link(api, w)).body.wallets[0].id;
  assert.equal((await api('POST', '/wallet/deposits', { method: 'crypto_wallet', amount: 10 })).status, 400);
  const pm = (await api('GET', '/wallet')).body.payoutMethods[0];
  assert.equal((await api('DELETE', `/wallet/payout-methods/${pm.id}`)).status, 400);
  assert.equal((await api('DELETE', `/wallet/crypto/wallets/${id}`)).status, 200);
  const after = (await api('GET', '/wallet')).body;
  assert.equal(after.cryptoWallets.length, 0);
  assert.equal(after.payoutMethods.length, 0);
});
