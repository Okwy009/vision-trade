'use strict';
const { buildConfig } = require('../src/config');
const { createApp } = require('../src/app');

// Tests run on in-memory SQLite by default. Set TEST_DATABASE_URL to run the same tests on PostgreSQL
// (run with --test-concurrency=1 so test files don't share the database at the same time).
// Tests never use your .env settings for login, Supabase, admin or the database.
async function makeApp(overrides = {}) {
  const pgUrl = process.env.TEST_DATABASE_URL;
  if (pgUrl) {
    const { Client } = require('pg');
    const c = new Client({ connectionString: pgUrl });
    await c.connect();
    await c.query('DROP SCHEMA IF EXISTS vision_trade CASCADE');
    await c.end();
  }
  const config = buildConfig({
    quiet: true,
    dbPath: ':memory:',
    databaseUrl: pgUrl || '',
    databaseSsl: false,
    jwtSecret: 'test-secret',
    localSignup: true,
    mainSiteUrl: '',
    supportEmail: '',
    supabase: { url: '', anonKey: '' },
    admin: { email: 'admin@test.local', password: 'adminpass1' },
    ...overrides,
  });
  if (!overrides.crypto) config.crypto = { ...config.crypto, depositAddress: '' }; // ignore .env crypto settings
  return createApp(config);
}

module.exports = { makeApp };
