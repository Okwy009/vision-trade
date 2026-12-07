'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { AsyncLocalStorage } = require('node:async_hooks');

/*
 * Database layer. One async API over two engines:
 *   - SQLite (built into Node): local development and tests. File set by DB_PATH.
 *   - PostgreSQL: production, e.g. a Supabase database. Used when DATABASE_URL is set.
 *
 * Services write SQL with "?" placeholders and call db.get / db.all / db.run / db.insert.
 * db.tx(fn) runs fn atomically; nested calls become savepoints. Inside a transaction,
 * db.lockUser(id) serialises money movements for one user (Postgres advisory lock).
 */

const PG_SCHEMA_NAME = 'vision_trade'; // kept out of Supabase's public API schema

function schemaSql(dialect) {
  const NOW = dialect === 'pg' ? `to_char(now() AT TIME ZONE 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')` : `strftime('%Y-%m-%dT%H:%M:%fZ','now')`;
  const ID = dialect === 'pg' ? 'BIGSERIAL PRIMARY KEY' : 'INTEGER PRIMARY KEY';
  const INT = dialect === 'pg' ? 'BIGINT' : 'INTEGER';
  const REAL = dialect === 'pg' ? 'DOUBLE PRECISION' : 'REAL';
  const NOCASE = dialect === 'pg' ? '' : 'COLLATE NOCASE';
  return `
CREATE TABLE IF NOT EXISTS users (
  id            ${ID},
  email         TEXT NOT NULL UNIQUE ${NOCASE},
  name          TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user','admin')),
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended')),
  supabase_id   TEXT UNIQUE,
  manual_pnl_cents ${INT} NOT NULL DEFAULT 0,
  pnl_review_needed ${INT} NOT NULL DEFAULT 0,
  pnl_review_note TEXT,
  created_at    TEXT NOT NULL DEFAULT (${NOW})
);

-- Append-only cash ledger. Balance = SUM(amount_cents) per account.
CREATE TABLE IF NOT EXISTS ledger_entries (
  id           ${ID},
  user_id      ${INT} NOT NULL REFERENCES users(id),
  account      TEXT NOT NULL CHECK (account IN ('cash','held')),
  amount_cents ${INT} NOT NULL,
  kind         TEXT NOT NULL,
  ref_type     TEXT,
  ref_id       ${INT},
  memo         TEXT,
  created_at   TEXT NOT NULL DEFAULT (${NOW})
);
CREATE INDEX IF NOT EXISTS ix_ledger_user ON ledger_entries(user_id, account);

CREATE TABLE IF NOT EXISTS positions (
  user_id            ${INT} NOT NULL REFERENCES users(id),
  symbol             TEXT NOT NULL,
  qty_units          ${INT} NOT NULL DEFAULT 0,
  held_units         ${INT} NOT NULL DEFAULT 0,
  cost_cents         ${INT} NOT NULL DEFAULT 0,
  realized_pnl_cents ${INT} NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, symbol),
  CHECK (qty_units >= 0 AND held_units >= 0 AND held_units <= qty_units)
);

CREATE TABLE IF NOT EXISTS orders (
  id                  ${ID},
  user_id             ${INT} NOT NULL REFERENCES users(id),
  symbol              TEXT NOT NULL,
  side                TEXT NOT NULL CHECK (side IN ('buy','sell')),
  type                TEXT NOT NULL CHECK (type IN ('market','limit')),
  qty_units           ${INT} NOT NULL,
  limit_price         ${REAL},
  status              TEXT NOT NULL CHECK (status IN ('open','filled','cancelled','rejected')),
  hold_cents          ${INT} NOT NULL DEFAULT 0,
  fill_price          ${REAL},
  fill_notional_cents ${INT},
  fee_cents           ${INT},
  realized_pnl_cents  ${INT},
  broker_ref          TEXT,
  source              TEXT NOT NULL DEFAULT 'manual',
  client_order_id     TEXT,
  created_at          TEXT NOT NULL DEFAULT (${NOW}),
  closed_at           TEXT,
  UNIQUE (user_id, client_order_id)
);
CREATE INDEX IF NOT EXISTS ix_orders_open ON orders(status, symbol);
CREATE INDEX IF NOT EXISTS ix_orders_user ON orders(user_id, id);

CREATE TABLE IF NOT EXISTS deposits (
  id           ${ID},
  user_id      ${INT} NOT NULL REFERENCES users(id),
  amount_cents ${INT} NOT NULL CHECK (amount_cents > 0),
  status       TEXT NOT NULL CHECK (status IN ('pending','succeeded','failed')),
  provider_status TEXT NOT NULL DEFAULT 'pending',
  provider     TEXT NOT NULL,
  provider_ref TEXT NOT NULL UNIQUE,
  created_at   TEXT NOT NULL DEFAULT (${NOW}),
  completed_at TEXT
);

CREATE TABLE IF NOT EXISTS withdrawals (
  id              ${ID},
  user_id         ${INT} NOT NULL REFERENCES users(id),
  amount_cents    ${INT} NOT NULL CHECK (amount_cents > 0),
  destination     TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('pending','completed','rejected','cancelled')),
  provider        TEXT,
  provider_ref    TEXT,
  reviewed_by     ${INT} REFERENCES users(id),
  review_note     TEXT,
  idempotency_key TEXT,
  created_at      TEXT NOT NULL DEFAULT (${NOW}),
  reviewed_at     TEXT,
  UNIQUE (user_id, idempotency_key)
);

-- Saved accounts that withdrawals are paid to. Soft-deleted so old withdrawals keep their record.
CREATE TABLE IF NOT EXISTS payout_methods (
  id         ${ID},
  user_id    ${INT} NOT NULL REFERENCES users(id),
  type       TEXT NOT NULL,
  label      TEXT NOT NULL,
  details    TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (${NOW}),
  deleted_at TEXT
);
CREATE INDEX IF NOT EXISTS ix_payout_methods_user ON payout_methods(user_id);

-- Crypto wallets a user has proved they own (signed message). One wallet can belong to only one account.
CREATE TABLE IF NOT EXISTS crypto_wallets (
  id          ${ID},
  user_id     ${INT} NOT NULL REFERENCES users(id),
  address     TEXT NOT NULL,
  chain_id    ${INT} NOT NULL,
  created_at  TEXT NOT NULL DEFAULT (${NOW}),
  unlinked_at TEXT
);
CREATE INDEX IF NOT EXISTS ix_crypto_wallets_user ON crypto_wallets(user_id);
CREATE UNIQUE INDEX IF NOT EXISTS ux_crypto_wallets_active ON crypto_wallets(address) WHERE unlinked_at IS NULL;

-- Every token transfer into the company deposit address we have seen on-chain.
CREATE TABLE IF NOT EXISTS onchain_transfers (
  id           ${ID},
  chain_id     ${INT} NOT NULL,
  tx_hash      TEXT NOT NULL,
  log_index    ${INT} NOT NULL,
  token        TEXT NOT NULL,
  from_address TEXT NOT NULL,
  to_address   TEXT NOT NULL,
  amount_units TEXT NOT NULL,
  block_number ${INT} NOT NULL,
  user_id      ${INT} REFERENCES users(id),
  deposit_id   ${INT},
  status       TEXT NOT NULL CHECK (status IN ('pending','credited','unmatched','ignored')),
  note         TEXT,
  created_at   TEXT NOT NULL DEFAULT (${NOW}),
  credited_at  TEXT,
  UNIQUE (chain_id, tx_hash, log_index)
);
CREATE INDEX IF NOT EXISTS ix_onchain_transfers_status ON onchain_transfers(status);

CREATE TABLE IF NOT EXISTS app_state (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS invest_plans (
  id            ${ID},
  user_id       ${INT} NOT NULL REFERENCES users(id),
  symbol        TEXT NOT NULL,
  amount_cents  ${INT} NOT NULL CHECK (amount_cents > 0),
  interval      TEXT NOT NULL CHECK (interval IN ('hourly','daily','weekly','monthly')),
  active        ${INT} NOT NULL DEFAULT 1,
  next_run_at   TEXT NOT NULL,
  last_run_at   TEXT,
  last_order_id ${INT},
  last_error    TEXT,
  created_at    TEXT NOT NULL DEFAULT (${NOW})
);

CREATE TABLE IF NOT EXISTS investments (
  id                 ${ID},
  user_id            ${INT} NOT NULL REFERENCES users(id),
  portfolio          TEXT NOT NULL,
  status             TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','closed')),
  principal_cents    ${INT} NOT NULL DEFAULT 0,
  realized_pnl_cents ${INT} NOT NULL DEFAULT 0,
  created_at         TEXT NOT NULL DEFAULT (${NOW}),
  closed_at          TEXT
);
CREATE INDEX IF NOT EXISTS ix_investments_user ON investments(user_id, status);

CREATE TABLE IF NOT EXISTS investment_holdings (
  investment_id ${INT} NOT NULL REFERENCES investments(id),
  symbol        TEXT NOT NULL,
  qty_units     ${INT} NOT NULL DEFAULT 0 CHECK (qty_units >= 0),
  cost_cents    ${INT} NOT NULL DEFAULT 0,
  PRIMARY KEY (investment_id, symbol)
);

-- Support requests from the contact form.
CREATE TABLE IF NOT EXISTS support_tickets (
  id         ${ID},
  user_id    ${INT} REFERENCES users(id),
  name       TEXT NOT NULL,
  email      TEXT NOT NULL,
  topic      TEXT NOT NULL,
  message    TEXT NOT NULL,
  status     TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open','closed')),
  created_at TEXT NOT NULL DEFAULT (${NOW}),
  closed_at  TEXT
);

-- Privacy-friendly analytics: daily counts per page, no cookies, no IPs, no personal data.
CREATE TABLE IF NOT EXISTS page_views (
  day   TEXT NOT NULL,
  path  TEXT NOT NULL,
  views ${INT} NOT NULL DEFAULT 0,
  PRIMARY KEY (day, path)
);

CREATE TABLE IF NOT EXISTS audit_log (
  id          ${ID},
  actor_id    ${INT},
  action      TEXT NOT NULL,
  target_type TEXT,
  target_id   ${INT},
  detail      TEXT,
  created_at  TEXT NOT NULL DEFAULT (${NOW})
);
`;
}


// Columns added after the first release. Applied to existing databases on start-up (idempotent).
function addedColumns(dialect) {
  const INT = dialect === 'pg' ? 'BIGINT' : 'INTEGER';
  return [
    ['users', 'manual_pnl_cents', `${INT} NOT NULL DEFAULT 0`],
    ['users', 'pnl_review_needed', `${INT} NOT NULL DEFAULT 0`],
    ['users', 'pnl_review_note', 'TEXT'],
    ['deposits', 'provider_status', "TEXT NOT NULL DEFAULT 'pending'"],
    ['deposits', 'method', 'TEXT'],
    ['deposits', 'fee_cents', `${INT} NOT NULL DEFAULT 0`],
    ['deposits', 'reference', 'TEXT'],
    ['deposits', 'details', 'TEXT'],
    ['deposits', 'sent_at', 'TEXT'],
    ['deposits', 'reviewed_by', INT],
    ['deposits', 'review_note', 'TEXT'],
    ['withdrawals', 'method', 'TEXT'],
    ['withdrawals', 'payout_method_id', INT],
    ['withdrawals', 'fee_cents', `${INT} NOT NULL DEFAULT 0`],
    ['withdrawals', 'reference', 'TEXT'],
  ];
}
const POST_MIGRATION_SQL = `
CREATE UNIQUE INDEX IF NOT EXISTS ix_deposits_reference ON deposits(reference);
CREATE UNIQUE INDEX IF NOT EXISTS ix_withdrawals_reference ON withdrawals(reference);
CREATE INDEX IF NOT EXISTS ix_deposits_status ON deposits(status);
UPDATE deposits SET provider_status = status WHERE status != 'pending' AND provider_status = 'pending';
`;

const TABLES = ['users', 'ledger_entries', 'positions', 'orders', 'deposits', 'withdrawals', 'payout_methods', 'crypto_wallets', 'onchain_transfers', 'app_state', 'invest_plans', 'investments', 'investment_holdings', 'support_tickets', 'page_views', 'audit_log'];

const nowIso = (offsetMs = 0) => new Date(Date.now() + offsetMs).toISOString();

// Convert "?" placeholders to Postgres "$1, $2…" (our SQL never uses "?" inside string literals).
function toPg(sql) {
  let i = 0;
  return sql.replace(/\?/g, () => `$${++i}`);
}

class Db {
  constructor(dialect) {
    this.dialect = dialect;
    this.als = new AsyncLocalStorage();
  }

  get inTx() {
    return Boolean(this.als.getStore());
  }

  async get(sql, params = []) {
    return (await this.all(sql, params))[0];
  }

  // Insert a row and return its id.
  async insert(sql, params = []) {
    const row = await this.get(`${sql} RETURNING id`, params);
    return Number(row.id);
  }

  async lockUser(userId) {
    if (this.dialect === 'pg') await this.run('SELECT pg_advisory_xact_lock(?)', [Number(userId)]);
    // SQLite: transactions are already fully serialised by the mutex below.
  }

  async audit({ actorId = null, action, targetType = null, targetId = null, detail = null }) {
    await this.run('INSERT INTO audit_log (actor_id, action, target_type, target_id, detail) VALUES (?,?,?,?,?)', [
      actorId, action, targetType, targetId, detail ? JSON.stringify(detail) : null,
    ]);
  }
}

class SqliteDb extends Db {
  constructor(file) {
    super('sqlite');
    const { DatabaseSync } = require('node:sqlite');
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    this.conn = new DatabaseSync(file);
    this.conn.exec('PRAGMA foreign_keys = ON;');
    if (file !== ':memory:') this.conn.exec('PRAGMA journal_mode = WAL;');
    this.queue = Promise.resolve(); // one transaction at a time
  }

  async init() {
    // Older databases: add columns introduced later before the schema (with its indexes) runs.
    const hasUsers = this.conn.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='users'").get();
    if (hasUsers) {
      const cols = this.conn.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
      if (!cols.includes('supabase_id')) {
        this.conn.exec('ALTER TABLE users ADD COLUMN supabase_id TEXT');
        this.conn.exec('CREATE UNIQUE INDEX IF NOT EXISTS ix_users_supabase ON users(supabase_id)');
      }
    }
    this.conn.exec(schemaSql('sqlite'));
    for (const [table, col, type] of addedColumns('sqlite')) {
      const cols = this.conn.prepare(`PRAGMA table_info(${table})`).all().map((c) => c.name);
      if (!cols.includes(col)) this.conn.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${type}`);
    }
    this.conn.exec(POST_MIGRATION_SQL);
    return this;
  }

  _exec(sql, params) {
    const stmt = this.conn.prepare(sql);
    return /^\s*(SELECT|WITH|PRAGMA)|\bRETURNING\b/i.test(sql) ? stmt.all(...params) : (stmt.run(...params), []);
  }

  // Outside a transaction, wait for any running transaction so we never read or write inside it.
  async _run(fn) {
    if (this.inTx) return fn();
    const prev = this.queue;
    let release;
    this.queue = new Promise((r) => (release = r));
    await prev;
    try {
      return fn();
    } finally {
      release();
    }
  }

  async all(sql, params = []) {
    return this._run(() => this._exec(sql, params));
  }

  async run(sql, params = []) {
    return this._run(() => {
      const r = this.conn.prepare(sql).run(...params);
      return { changes: Number(r.changes) };
    });
  }

  async tx(fn) {
    const store = this.als.getStore();
    if (store) {
      const sp = `sp_${++store.depth}`;
      this.conn.exec(`SAVEPOINT ${sp}`);
      try {
        const r = await fn();
        this.conn.exec(`RELEASE ${sp}`);
        return r;
      } catch (e) {
        this.conn.exec(`ROLLBACK TO ${sp}; RELEASE ${sp}`);
        throw e;
      }
    }
    const prev = this.queue;
    let release;
    this.queue = new Promise((r) => (release = r));
    await prev;
    try {
      return await this.als.run({ depth: 0 }, async () => {
        this.conn.exec('BEGIN IMMEDIATE');
        try {
          const r = await fn();
          this.conn.exec('COMMIT');
          return r;
        } catch (e) {
          this.conn.exec('ROLLBACK');
          throw e;
        }
      });
    } finally {
      release();
    }
  }

  async close() {
    await this.queue;
    this.conn.close();
  }
}

class PgDb extends Db {
  constructor(url, { ssl } = {}) {
    super('pg');
    const pg = require('pg');
    pg.types.setTypeParser(20, (v) => Number(v)); // BIGINT -> number (all our values are < 2^53)
    pg.types.setTypeParser(1700, (v) => Number(v)); // NUMERIC (SUM results) -> number
    this.pool = new pg.Pool({ connectionString: url, ssl, max: 5, idleTimeoutMillis: 30_000 });
    this.pool.on('connect', (client) => client.query(`SET search_path TO ${PG_SCHEMA_NAME}`));
    this.pool.on('error', (err) => console.error('[db] idle client error', err.message));
  }

  async init() {
    const c = await this.pool.connect();
    try {
      await c.query(`CREATE SCHEMA IF NOT EXISTS ${PG_SCHEMA_NAME}`);
      await c.query(`SET search_path TO ${PG_SCHEMA_NAME}`);
      await c.query(schemaSql('pg'));
      for (const [table, col, type] of addedColumns('pg')) await c.query(`ALTER TABLE ${table} ADD COLUMN IF NOT EXISTS ${col} ${type}`);
      await c.query(POST_MIGRATION_SQL);
      // Belt and braces for Supabase: even if this schema were ever exposed through its public API,
      // row level security with no policies means the anon/authenticated roles can read nothing.
      for (const t of TABLES) await c.query(`ALTER TABLE ${t} ENABLE ROW LEVEL SECURITY`);
    } finally {
      c.release();
    }
    return this;
  }

  _client() {
    return this.als.getStore()?.client || this.pool;
  }

  async all(sql, params = []) {
    return (await this._client().query(toPg(sql), params)).rows;
  }

  async run(sql, params = []) {
    const r = await this._client().query(toPg(sql), params);
    return { changes: r.rowCount ?? 0 };
  }

  async tx(fn) {
    const store = this.als.getStore();
    if (store) {
      const sp = `sp_${++store.depth}`;
      await store.client.query(`SAVEPOINT ${sp}`);
      try {
        const r = await fn();
        await store.client.query(`RELEASE SAVEPOINT ${sp}`);
        return r;
      } catch (e) {
        await store.client.query(`ROLLBACK TO SAVEPOINT ${sp}`);
        throw e;
      }
    }
    const client = await this.pool.connect();
    try {
      return await this.als.run({ client, depth: 0 }, async () => {
        await client.query('BEGIN');
        try {
          const r = await fn();
          await client.query('COMMIT');
          return r;
        } catch (e) {
          await client.query('ROLLBACK');
          throw e;
        }
      });
    } finally {
      client.release();
    }
  }

  async close() {
    await this.pool.end();
  }
}

async function openDb(config) {
  if (config.databaseUrl) {
    const ssl = config.databaseSsl === false ? false : { rejectUnauthorized: false };
    return new PgDb(config.databaseUrl, { ssl }).init();
  }
  return new SqliteDb(config.dbPath).init();
}

const isUniqueViolation = (err) => err?.code === '23505' || /UNIQUE constraint failed/i.test(err?.message || '');

module.exports = { openDb, nowIso, isUniqueViolation };
