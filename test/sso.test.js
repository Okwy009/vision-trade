'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { buildConfig } = require('../src/config');
const { createApp } = require('../src/app');

// Fake Supabase: GET /auth/v1/user answers for known tokens only.
const TOKENS = {
  'tok-ada-xxxxxxxxxxxxxxxxxxxx': { id: 'uuid-ada', email: 'Ada@Example.com', email_confirmed_at: '2026-01-01', user_metadata: { full_name: 'Ada Okafor' } },
  'tok-unconfirmed-xxxxxxxxxxx': { id: 'uuid-eve', email: 'local@example.com', email_confirmed_at: null, user_metadata: {} },
  'tok-confirmed-xxxxxxxxxxxxx': { id: 'uuid-loc', email: 'local@example.com', email_confirmed_at: '2026-01-01', user_metadata: {} },
};
let fake, ctx, server, base;

before(async () => {
  fake = http.createServer((req, res) => {
    const token = (req.headers.authorization || '').replace('Bearer ', '');
    if (req.url !== '/auth/v1/user' || req.headers.apikey !== 'anon-key' || !TOKENS[token]) {
      res.writeHead(401).end('{}');
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(TOKENS[token]));
  });
  await new Promise((r) => fake.listen(0, r));

  ctx = createApp(
    buildConfig({
      quiet: true,
      dbPath: ':memory:',
      jwtSecret: 'sso-secret',
      localSignup: false,
      mainSiteUrl: 'https://neodrive.example',
      supabase: { url: `http://127.0.0.1:${fake.address().port}`, anonKey: 'anon-key' },
      admin: { email: 'admin@test.local', password: 'adminpass1' },
    })
  );
  await new Promise((r) => (server = ctx.app.listen(0, r)));
  base = `http://127.0.0.1:${server.address().port}/api`;
});

after(() => {
  server.close();
  fake.close();
  ctx.stop();
});

async function call(method, path, body, cookie) {
  const res = await fetch(base + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...(cookie && { Cookie: cookie }) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json(), cookie: (res.headers.get('set-cookie') || '').split(';')[0] };
}

test('config exposes shared login', async () => {
  const r = await call('GET', '/config');
  assert.deepEqual(r.body, { sharedLogin: true, mainSiteUrl: 'https://neodrive.example', localSignup: false });
});

test('valid Supabase token creates and then reuses one trading account', async () => {
  let r = await call('POST', '/auth/supabase', { accessToken: 'tok-ada-xxxxxxxxxxxxxxxxxxxx' });
  assert.equal(r.status, 200);
  assert.equal(r.body.created, true);
  assert.equal(r.body.user.email, 'ada@example.com');
  assert.equal(r.body.user.name, 'Ada Okafor');

  const me = await call('GET', '/auth/me', null, r.cookie);
  assert.equal(me.body.user.email, 'ada@example.com');

  r = await call('POST', '/auth/supabase', { accessToken: 'tok-ada-xxxxxxxxxxxxxxxxxxxx' });
  assert.equal(r.body.created, false);
  assert.equal(r.body.user.id, me.body.user.id);
});

test('invalid or missing tokens are rejected', async () => {
  assert.equal((await call('POST', '/auth/supabase', { accessToken: 'bogus-token-xxxxxxxxxxxxxxx' })).status, 401);
  assert.equal((await call('POST', '/auth/supabase', {})).status, 400);
});

test('Supabase users cannot use password login, and local sign-up is off', async () => {
  assert.equal((await call('POST', '/auth/login', { email: 'ada@example.com', password: 'external$supabase' })).status, 401);
  assert.equal((await call('POST', '/auth/register', { email: 'x@example.com', name: 'X', password: 'password123' })).status, 403);
});

test('existing local account is linked only when Supabase has verified the email', async () => {
  ctx.db.prepare("INSERT INTO users (email, name, password_hash) VALUES ('local@example.com', 'Local', 'scrypt$x$y')").run();
  assert.equal((await call('POST', '/auth/supabase', { accessToken: 'tok-unconfirmed-xxxxxxxxxxx' })).status, 409);
  const r = await call('POST', '/auth/supabase', { accessToken: 'tok-confirmed-xxxxxxxxxxxxx' });
  assert.equal(r.status, 200);
  assert.equal(r.body.created, false);
  assert.equal(r.body.user.name, 'Local');
});

test('suspended users are blocked', async () => {
  ctx.db.prepare("UPDATE users SET status = 'suspended' WHERE supabase_id = 'uuid-ada'").run();
  assert.equal((await call('POST', '/auth/supabase', { accessToken: 'tok-ada-xxxxxxxxxxxxxxxxxxxx' })).status, 403);
});
