'use strict';
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { makeApp } = require('./helpers');

let ctx, server, base;
before(async () => {
  ctx = await makeApp({ localSignup: true, supportEmail: 'help@vision.test' });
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
    return { status: res.status, body: res.status === 204 ? null : await res.json() };
  };
}

test('health check reports the database', async () => {
  const r = await client()('GET', '/health');
  assert.equal(r.status, 200);
  assert.equal(r.body.ok, true);
});

test('support form validates, stores, and reaches the admin inbox', async () => {
  const anon = client();
  assert.equal((await anon('POST', '/support', { name: 'A', email: 'bad', topic: 'Trading', message: 'hello there friend' })).status, 400);
  assert.equal((await anon('POST', '/support', { name: 'A', email: 'a@b.co', topic: 'Not a topic', message: 'hello there friend' })).status, 400);
  const r = await anon('POST', '/support', { name: 'Ada', email: 'ada@b.co', topic: 'Trading', message: 'My limit order has not filled yet.' });
  assert.equal(r.status, 201);
  assert.match(r.body.ticket.reference, /^VT-\d{5}$/);

  assert.equal((await anon('GET', '/admin/support')).status, 401);
  const admin = client();
  await admin('POST', '/auth/login', { email: 'admin@test.local', password: 'adminpass1' });
  let inbox = (await admin('GET', '/admin/support')).body.tickets;
  assert.equal(inbox.length, 1);
  assert.equal(inbox[0].email, 'ada@b.co');
  assert.equal((await admin('PATCH', `/admin/support/${inbox[0].id}`, { status: 'closed' })).status, 200);
  inbox = (await admin('GET', '/admin/support')).body.tickets;
  assert.equal(inbox.length, 0);
  assert.equal((await admin('GET', '/support/topics')).body.email, 'help@vision.test');
});

test('analytics counts known pages only and shows in admin', async () => {
  const anon = client();
  for (const page of ['home', 'home', 'learn', '/secret/123?email=x']) assert.equal((await anon('POST', '/analytics/view', { page })).status, 204);
  const admin = client();
  await admin('POST', '/auth/login', { email: 'admin@test.local', password: 'adminpass1' });
  const an = (await admin('GET', '/admin/analytics?days=7')).body;
  assert.equal(an.series.length, 7);
  assert.equal(an.series.at(-1).views, 4);
  const pages = Object.fromEntries(an.topPages.map((p) => [p.page, p.views]));
  assert.deepEqual(pages, { home: 2, learn: 1, other: 1 });
  assert.equal(an.series.at(-1).signups, 1); // the admin account created today
});
