'use strict';
const crypto = require('node:crypto');
const { verifyMessage, getAddress, isAddress } = require('ethers');
const { HttpError } = require('../lib/errors');
const { nowIso } = require('../db');

const LINK_TTL_MS = 10 * 60 * 1000;
const MAX_WALLETS = 3;
const SCAN_CHUNK = 1000; // blocks per eth_getLogs call (public RPCs cap the range)

const short = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;
const b64 = (s) => Buffer.from(s).toString('base64url');
const unb64 = (s) => Buffer.from(s, 'base64url').toString();

/*
 * Crypto-wallet funding.
 *  - Link: the user signs a one-time message with their wallet; we check the signature, so we
 *    know the wallet is theirs. Linked wallets become payout accounts automatically.
 *  - Deposit: the user sends the token (e.g. USDC) to the company deposit address. We see it either
 *    when the app reports the transaction hash, or when the background scanner reads the chain.
 *    Transfers from linked wallets enter admin review after N confirmations; unmatched senders
 *    must first be assigned by an admin.
 *  - Withdraw: the admin pays from the company wallet and pastes the transaction hash; we check on
 *    the chain that it really paid the user's linked wallet at least the right amount.
 * The server never holds a private key.
 */
class CryptoService {
  constructor({ db, chain, config }) {
    this.db = db;
    this.chain = chain;
    this.config = config;
    this.c = config.crypto;
    this.enabled = !!(this.c && this.c.depositAddress && isAddress(this.c.depositAddress) && chain);
    if (this.enabled) {
      this.depositAddress = getAddress(this.c.depositAddress);
      this.token = getAddress(this.c.tokenAddress);
    }
    this.timer = null;
    this.scanning = false;
  }

  publicConfig() {
    if (!this.enabled) return null;
    const c = this.c;
    return {
      chainId: c.chainId, chainIdHex: '0x' + c.chainId.toString(16), chainName: c.chainName, testnet: c.testnet,
      rpcUrl: c.rpcUrl, explorerUrl: c.explorerUrl, depositAddress: this.depositAddress,
      token: { symbol: c.tokenSymbol, address: this.token, decimals: c.tokenDecimals }, confirmations: c.confirmations,
    };
  }

  _need() {
    if (!this.enabled) throw new HttpError(400, 'Crypto wallet funding is not switched on');
  }

  centsFromUnits(units) {
    const d = this.c.tokenDecimals;
    const u = BigInt(units);
    return Number(d >= 2 ? u / 10n ** BigInt(d - 2) : u * 10n ** BigInt(2 - d));
  }

  unitsFromCents(cents) {
    const d = this.c.tokenDecimals;
    return d >= 2 ? BigInt(cents) * 10n ** BigInt(d - 2) : BigInt(cents) / 10n ** BigInt(2 - d);
  }

  // ---------- Linking ----------

  _sign(payload) {
    return crypto.createHmac('sha256', this.config.jwtSecret).update(payload).digest('base64url');
  }

  linkMessage(user, address) {
    this._need();
    if (!isAddress(address)) throw new HttpError(400, 'Not a valid wallet address');
    const addr = getAddress(address);
    const issued = nowIso();
    const nonce = crypto.randomBytes(8).toString('hex');
    const message =
      `Link this wallet to my Vision Trade account.\n\n` +
      `Account: ${user.email}\nWallet: ${addr}\nNetwork: ${this.c.chainName} (chain ${this.c.chainId})\n` +
      `Nonce: ${nonce}\nIssued: ${issued}\n\nSigning is free and does not move any funds.`;
    const payload = b64(JSON.stringify({ u: user.id, a: addr, m: message, t: Date.now() }));
    return { message, token: `${payload}.${this._sign(payload)}` };
  }

  async linkWallet(user, { token, signature }) {
    this._need();
    const [payload, mac] = String(token || '').split('.');
    if (!payload || !mac) throw new HttpError(400, 'Link request expired. Try again.');
    const expected = this._sign(payload);
    if (mac.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(expected))) throw new HttpError(400, 'Link request is invalid');
    const { u, a, m, t } = JSON.parse(unb64(payload));
    if (u !== user.id) throw new HttpError(400, 'Link request is for another account');
    if (Date.now() - t > LINK_TTL_MS) throw new HttpError(400, 'Link request expired. Try again.');
    let signer;
    try {
      signer = verifyMessage(m, String(signature || ''));
    } catch {
      throw new HttpError(400, 'Signature could not be read');
    }
    if (getAddress(signer) !== a) throw new HttpError(400, 'Signature does not match the wallet');
    const address = a.toLowerCase();

    return this.db.tx(async () => {
      await this.db.lockUser(user.id);
      const owner = await this.db.get('SELECT user_id FROM crypto_wallets WHERE address = ? AND unlinked_at IS NULL', [address]);
      if (owner && Number(owner.user_id) !== user.id) throw new HttpError(409, 'This wallet is already linked to another account');
      if (owner) return this.listWallets(user.id);
      const { n } = await this.db.get('SELECT COUNT(*) AS n FROM crypto_wallets WHERE user_id = ? AND unlinked_at IS NULL', [user.id]);
      if (Number(n) >= MAX_WALLETS) throw new HttpError(400, `You can link up to ${MAX_WALLETS} wallets`);
      const id = await this.db.insert('INSERT INTO crypto_wallets (user_id, address, chain_id, created_at) VALUES (?,?,?,?)', [user.id, address, this.c.chainId, nowIso()]);
      // The linked wallet is also where withdrawals can go.
      await this.db.insert('INSERT INTO payout_methods (user_id, type, label, details, created_at) VALUES (?,?,?,?,?)', [
        user.id, 'crypto_wallet', `${this.c.tokenSymbol} · ${this.c.chainName} · ${short(a)}`,
        JSON.stringify({ address: a, chainId: this.c.chainId, walletId: id }), nowIso(),
      ]);
      // Earlier transfers from this wallet that we could not match now belong to this user.
      await this.db.run("UPDATE onchain_transfers SET user_id = ?, status = 'pending' WHERE from_address = ? AND status = 'unmatched'", [user.id, address]);
      await this.db.audit({ actorId: user.id, action: 'crypto_wallet.link', targetType: 'crypto_wallet', targetId: id, detail: { address } });
      return this.listWallets(user.id);
    });
  }

  async unlinkWallet(user, id) {
    return this.db.tx(async () => {
      await this.db.lockUser(user.id);
      const w = await this.db.get('SELECT * FROM crypto_wallets WHERE id = ? AND unlinked_at IS NULL', [id]);
      if (!w || Number(w.user_id) !== user.id) throw new HttpError(404, 'Wallet not found');
      await this.db.run('UPDATE crypto_wallets SET unlinked_at = ? WHERE id = ?', [nowIso(), id]);
      const pms = await this.db.all("SELECT id, details FROM payout_methods WHERE user_id = ? AND type = 'crypto_wallet' AND deleted_at IS NULL", [user.id]);
      for (const p of pms) if (JSON.parse(p.details).walletId === Number(id)) await this.db.run('UPDATE payout_methods SET deleted_at = ? WHERE id = ?', [nowIso(), p.id]);
      await this.db.audit({ actorId: user.id, action: 'crypto_wallet.unlink', targetType: 'crypto_wallet', targetId: id });
      return this.listWallets(user.id);
    });
  }

  async listWallets(userId) {
    const rows = await this.db.all('SELECT id, address, chain_id, created_at FROM crypto_wallets WHERE user_id = ? AND unlinked_at IS NULL ORDER BY id', [userId]);
    return rows.map((r) => ({ id: Number(r.id), address: getAddress(r.address), chainId: Number(r.chain_id), createdAt: r.created_at }));
  }

  async listTransfers(userId) {
    const rows = await this.db.all('SELECT * FROM onchain_transfers WHERE user_id = ? ORDER BY id DESC LIMIT 50', [userId]);
    return rows.map((r) => this._serialize(r));
  }

  _serialize(r) {
    return {
      id: Number(r.id), txHash: r.tx_hash, from: getAddress(r.from_address), amountCents: this.centsFromUnits(r.amount_units),
      blockNumber: Number(r.block_number), status: r.status, depositId: r.deposit_id ? Number(r.deposit_id) : null,
      userId: r.user_id ? Number(r.user_id) : null, email: r.email, note: r.note, createdAt: r.created_at, creditedAt: r.credited_at,
      explorer: `${this.c.explorerUrl}/tx/${r.tx_hash}`,
    };
  }

  // ---------- Deposits ----------

  async _record(t) {
    if (t.token !== this.token || t.to !== this.depositAddress) return null;
    const from = t.from.toLowerCase();
    const owner = await this.db.get('SELECT user_id FROM crypto_wallets WHERE address = ? AND unlinked_at IS NULL', [from]);
    let inserted = true;
    try {
      await this.db.insert(
        'INSERT INTO onchain_transfers (chain_id, tx_hash, log_index, token, from_address, to_address, amount_units, block_number, user_id, status, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
        [this.c.chainId, t.txHash.toLowerCase(), t.logIndex, t.token.toLowerCase(), from, t.to.toLowerCase(), t.value.toString(), t.blockNumber, owner ? owner.user_id : null, owner ? 'pending' : 'unmatched', nowIso()]
      );
    } catch (err) {
      if (!require('../db').isUniqueViolation(err)) throw err;
      inserted = false;
    }
    const transfer = await this.db.get('SELECT * FROM onchain_transfers WHERE chain_id = ? AND tx_hash = ? AND log_index = ?', [this.c.chainId, t.txHash.toLowerCase(), t.logIndex]);
    if (owner && inserted) {
      await this.db.tx(async () => {
        await this.db.lockUser(owner.user_id);
        await this.db.run('UPDATE users SET pnl_review_needed = 1, pnl_review_note = ? WHERE id = ?', ['Crypto deposit is awaiting network confirmation and admin processing', owner.user_id]);
        await this.db.audit({
          actorId: owner.user_id, action: 'deposit.onchain.detected', targetType: 'onchain_transfer', targetId: Number(transfer.id),
          detail: { txHash: transfer.tx_hash, blockNumber: Number(transfer.block_number) },
        });
      });
    }
    return transfer;
  }

  // The app reports a transaction it just sent, so the user does not wait for the scanner.
  async reportDeposit(user, { txHash }) {
    this._need();
    if (!/^0x[0-9a-fA-F]{64}$/.test(String(txHash || ''))) throw new HttpError(400, 'Not a valid transaction hash');
    const r = await this.chain.receipt(txHash);
    if (!r) return { status: 'waiting', transfers: await this.listTransfers(user.id) };
    if (r.status !== 1) throw new HttpError(400, 'That transaction failed on the network, so nothing was sent');
    const ours = r.transfers.filter((t) => t.token === this.token && t.to === this.depositAddress);
    if (!ours.length) throw new HttpError(400, `That transaction did not send ${this.c.tokenSymbol} to the Vision Trade deposit address`);
    for (const t of ours) await this._record(t);
    await this.confirmPending();
    return { status: 'seen', transfers: await this.listTransfers(user.id) };
  }

  // Queue every pending transfer with enough confirmations for admin review.
  async confirmPending(head) {
    if (!this.enabled) return 0;
    const tip = head ?? (await this.chain.blockNumber());
    const ready = await this.db.all("SELECT * FROM onchain_transfers WHERE status = 'pending' AND block_number <= ?", [tip - this.c.confirmations + 1]);
    let n = 0;
    for (const t of ready) if (await this._queueDepositForReview(t.id)) n++;
    return n;
  }

  async _queueDepositForReview(transferId) {
    const t0 = await this.db.get('SELECT user_id FROM onchain_transfers WHERE id = ?', [transferId]);
    if (!t0 || !t0.user_id) return false;
    return this.db.tx(async () => {
      await this.db.lockUser(t0.user_id);
      const t = await this.db.get('SELECT * FROM onchain_transfers WHERE id = ?', [transferId]);
      if (t.status !== 'pending' || !t.user_id || t.deposit_id) return false;
      const cents = this.centsFromUnits(t.amount_units);
      if (cents <= 0) {
        await this.db.run("UPDATE onchain_transfers SET status = 'ignored', note = 'Below one cent' WHERE id = ?", [t.id]);
        return false;
      }
      const details = [['Network', this.c.chainName], ['From wallet', getAddress(t.from_address)], ['Transaction', t.tx_hash]];
      const depositId = await this.db.insert(
        "INSERT INTO deposits (user_id, amount_cents, status, provider_status, provider, provider_ref, method, fee_cents, reference, details, created_at) VALUES (?,?, 'pending', 'succeeded', 'onchain', ?, 'crypto_wallet', 0, ?, ?, ?)",
        [t.user_id, cents, `${t.tx_hash}:${t.log_index}`, `${t.tx_hash.slice(0, 10)}…${t.tx_hash.slice(-6)}`, JSON.stringify(details), t.created_at]
      );
      await this.db.run('UPDATE onchain_transfers SET deposit_id = ? WHERE id = ?', [depositId, t.id]);
      await this.db.run('UPDATE users SET pnl_review_needed = 1, pnl_review_note = ? WHERE id = ?', [`Crypto deposit #${depositId} is awaiting admin processing`, t.user_id]);
      await this.db.audit({ actorId: t.user_id, action: 'deposit.onchain.pending_review', targetType: 'deposit', targetId: depositId, detail: { txHash: t.tx_hash, cents } });
      return true;
    });
  }

  // Background scan of the chain, so deposits are found even if the app never reported them.
  async scan() {
    if (!this.enabled || this.scanning) return;
    this.scanning = true;
    try {
      const head = await this.chain.blockNumber();
      const key = `scan:${this.c.chainId}:${this.depositAddress.toLowerCase()}`;
      let row = await this.db.get('SELECT value FROM app_state WHERE key = ?', [key]);
      if (!row) {
        const start = (this.c.scanStartBlock ?? Math.max(0, head - 5000)) - 1;
        await this.db.run('INSERT INTO app_state (key, value) VALUES (?,?)', [key, String(start)]);
        row = { value: String(start) };
      }
      let from = Number(row.value) + 1;
      while (from <= head) {
        const to = Math.min(head, from + SCAN_CHUNK - 1);
        const found = await this.chain.transfersTo({ token: this.token, to: this.depositAddress, fromBlock: from, toBlock: to });
        for (const t of found) await this._record(t);
        await this.db.run('UPDATE app_state SET value = ? WHERE key = ?', [String(to), key]);
        from = to + 1;
      }
      await this.confirmPending(head);
    } catch (err) {
      if (!this.config.quiet) console.error('[crypto] scan failed:', err.message);
    } finally {
      this.scanning = false;
    }
  }

  start() {
    if (!this.enabled || this.timer) return;
    if (!this.config.quiet) console.log(`[crypto] Watching ${this.c.tokenSymbol} deposits to ${this.depositAddress} on ${this.c.chainName}`);
    this.scan();
    this.timer = setInterval(() => this.scan(), this.c.pollMs);
    this.timer.unref?.();
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
  }

  // ---------- Admin ----------

  async listForAdmin(status) {
    const ok = ['pending', 'credited', 'unmatched', 'ignored'];
    const sql = `SELECT t.*, u.email FROM onchain_transfers t LEFT JOIN users u ON u.id = t.user_id ${ok.includes(status) ? 'WHERE t.status = ?' : ''} ORDER BY t.id DESC LIMIT 200`;
    return (await this.db.all(sql, ok.includes(status) ? [status] : [])).map((r) => this._serialize(r));
  }

  // An unmatched transfer (sent from a wallet nobody linked) is given to a user, or ignored.
  async resolveUnmatched(admin, id, { email, ignore, note }) {
    const t = await this.db.get('SELECT * FROM onchain_transfers WHERE id = ?', [id]);
    if (!t) throw new HttpError(404, 'Transfer not found');
    if (t.status !== 'unmatched') throw new HttpError(400, `Transfer is already ${t.status}`);
    if (ignore) {
      await this.db.tx(async () => {
        await this.db.run("UPDATE onchain_transfers SET status = 'ignored', note = ? WHERE id = ?", [String(note || 'Ignored by admin').slice(0, 300), id]);
        await this.db.audit({ actorId: admin.id, action: 'onchain.ignore', targetType: 'onchain_transfer', targetId: id, detail: { email } });
      });
    } else {
      const u = await this.db.get('SELECT id FROM users WHERE email = ?', [String(email || '').trim().toLowerCase()]);
      if (!u) throw new HttpError(404, 'No user with that email');
      await this.db.tx(async () => {
        await this.db.lockUser(u.id);
        await this.db.run("UPDATE onchain_transfers SET user_id = ?, status = 'pending', note = ? WHERE id = ?", [u.id, String(note || 'Assigned by admin').slice(0, 300), id]);
        await this.db.run('UPDATE users SET pnl_review_needed = 1, pnl_review_note = ? WHERE id = ?', ['Assigned crypto deposit is awaiting network confirmation and admin processing', u.id]);
        await this.db.audit({ actorId: admin.id, action: 'onchain.assign', targetType: 'onchain_transfer', targetId: id, detail: { email } });
      });
      await this.confirmPending();
    }
    return this._serialize(await this.db.get('SELECT t.*, u.email FROM onchain_transfers t LEFT JOIN users u ON u.id = t.user_id WHERE t.id = ?', [id]));
  }

  // Check that `txHash` paid `address` at least `cents` worth of the token, and was not used before.
  async verifyPayout({ txHash, address, cents }) {
    this._need();
    if (!/^0x[0-9a-fA-F]{64}$/.test(String(txHash || ''))) throw new HttpError(400, 'Paste the transaction hash of the payment you sent (0x…)');
    const used = await this.db.get("SELECT id FROM withdrawals WHERE provider = 'onchain' AND provider_ref = ?", [txHash.toLowerCase()]);
    if (used) throw new HttpError(400, `That transaction was already used for withdrawal #${used.id}`);
    const r = await this.chain.receipt(txHash);
    if (!r) throw new HttpError(400, 'That transaction is not on the network yet. Wait a moment and try again.');
    if (r.status !== 1) throw new HttpError(400, 'That transaction failed on the network');
    const to = getAddress(address);
    const paid = r.transfers.filter((t) => t.token === this.token && t.to === to).reduce((s, t) => s + t.value, 0n);
    if (paid < this.unitsFromCents(cents))
      throw new HttpError(400, `That transaction paid ${this.centsFromUnits(paid) / 100} ${this.c.tokenSymbol} to ${short(to)}; it needs to be at least ${cents / 100}`);
    return txHash.toLowerCase();
  }
}

module.exports = { CryptoService };
