'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE COLLATE NOCASE,
  name          TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user','admin')),
  status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended')),
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

-- Append-only cash ledger. Balance = SUM(amount_cents) per account.
-- 'cash' = available, 'held' = reserved for open buy orders / pending withdrawals.
CREATE TABLE IF NOT EXISTS ledger_entries (
  id           INTEGER PRIMARY KEY,
  user_id      INTEGER NOT NULL REFERENCES users(id),
  account      TEXT NOT NULL CHECK (account IN ('cash','held')),
  amount_cents INTEGER NOT NULL,
  kind         TEXT NOT NULL,
  ref_type     TEXT,
  ref_id       INTEGER,
  memo         TEXT,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
CREATE INDEX IF NOT EXISTS ix_ledger_user ON ledger_entries(user_id, account);

-- Quantities are integers scaled by 1e8 (qty_units) to avoid float drift.
CREATE TABLE IF NOT EXISTS positions (
  user_id            INTEGER NOT NULL REFERENCES users(id),
  symbol             TEXT NOT NULL,
  qty_units          INTEGER NOT NULL DEFAULT 0,
  held_units         INTEGER NOT NULL DEFAULT 0,
  cost_cents         INTEGER NOT NULL DEFAULT 0,
  realized_pnl_cents INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, symbol),
  CHECK (qty_units >= 0 AND held_units >= 0 AND held_units <= qty_units)
);

CREATE TABLE IF NOT EXISTS orders (
  id                  INTEGER PRIMARY KEY,
  user_id             INTEGER NOT NULL REFERENCES users(id),
  symbol              TEXT NOT NULL,
  side                TEXT NOT NULL CHECK (side IN ('buy','sell')),
  type                TEXT NOT NULL CHECK (type IN ('market','limit')),
  qty_units           INTEGER NOT NULL,
  limit_price         REAL,
  status              TEXT NOT NULL CHECK (status IN ('open','filled','cancelled','rejected')),
  hold_cents          INTEGER NOT NULL DEFAULT 0,
  fill_price          REAL,
  fill_notional_cents INTEGER,
  fee_cents           INTEGER,
  realized_pnl_cents  INTEGER,
  broker_ref          TEXT,
  source              TEXT NOT NULL DEFAULT 'manual',
  client_order_id     TEXT,
  created_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  closed_at           TEXT,
  UNIQUE (user_id, client_order_id)
);
CREATE INDEX IF NOT EXISTS ix_orders_open ON orders(status, symbol);
CREATE INDEX IF NOT EXISTS ix_orders_user ON orders(user_id, id);

CREATE TABLE IF NOT EXISTS deposits (
  id           INTEGER PRIMARY KEY,
  user_id      INTEGER NOT NULL REFERENCES users(id),
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  status       TEXT NOT NULL CHECK (status IN ('pending','succeeded','failed')),
  provider     TEXT NOT NULL,
  provider_ref TEXT NOT NULL UNIQUE,
  created_at   TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  completed_at TEXT
);

CREATE TABLE IF NOT EXISTS withdrawals (
  id              INTEGER PRIMARY KEY,
  user_id         INTEGER NOT NULL REFERENCES users(id),
  amount_cents    INTEGER NOT NULL CHECK (amount_cents > 0),
  destination     TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('pending','completed','rejected','cancelled')),
  provider        TEXT,
  provider_ref    TEXT,
  reviewed_by     INTEGER REFERENCES users(id),
  review_note     TEXT,
  idempotency_key TEXT,
  created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  reviewed_at     TEXT,
  UNIQUE (user_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS invest_plans (
  id            INTEGER PRIMARY KEY,
  user_id       INTEGER NOT NULL REFERENCES users(id),
  symbol        TEXT NOT NULL,
  amount_cents  INTEGER NOT NULL CHECK (amount_cents > 0),
  interval      TEXT NOT NULL CHECK (interval IN ('hourly','daily','weekly','monthly')),
  active        INTEGER NOT NULL DEFAULT 1,
  next_run_at   TEXT NOT NULL,
  last_run_at   TEXT,
  last_order_id INTEGER,
  last_error    TEXT,
  created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);

CREATE TABLE IF NOT EXISTS audit_log (
  id          INTEGER PRIMARY KEY,
  actor_id    INTEGER,
  action      TEXT NOT NULL,
  target_type TEXT,
  target_id   INTEGER,
  detail      TEXT,
  created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
);
`;

// Additive migrations for databases created by earlier versions.
function migrate(db) {
  const userCols = db.prepare('PRAGMA table_info(users)').all().map((c) => c.name);
  if (!userCols.includes('supabase_id')) db.exec('ALTER TABLE users ADD COLUMN supabase_id TEXT');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS ix_users_supabase ON users(supabase_id)');
}

function openDb(file) {
  if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA foreign_keys = ON;');
  if (file !== ':memory:') db.exec('PRAGMA journal_mode = WAL;');
  db.exec(SCHEMA);
  migrate(db);
  db._txDepth = 0;
  return db;
}

// Run fn atomically. Nested calls use savepoints so services can compose.
function tx(db, fn) {
  const depth = db._txDepth;
  const sp = `sp_${depth}`;
  db.exec(depth === 0 ? 'BEGIN IMMEDIATE' : `SAVEPOINT ${sp}`);
  db._txDepth++;
  try {
    const result = fn();
    db._txDepth--;
    db.exec(depth === 0 ? 'COMMIT' : `RELEASE ${sp}`);
    return result;
  } catch (err) {
    db._txDepth--;
    db.exec(depth === 0 ? 'ROLLBACK' : `ROLLBACK TO ${sp}; RELEASE ${sp}`);
    throw err;
  }
}

function audit(db, { actorId = null, action, targetType = null, targetId = null, detail = null }) {
  db.prepare('INSERT INTO audit_log (actor_id, action, target_type, target_id, detail) VALUES (?,?,?,?,?)')
    .run(actorId, action, targetType, targetId, detail ? JSON.stringify(detail) : null);
}

module.exports = { openDb, tx, audit };
