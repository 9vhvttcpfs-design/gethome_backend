// API-level access-control tests for GetHome Services using a stub database (no Supabase needed).
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const http = require('node:http');

function makeDb(opts) {
  const tables = opts.tables || {};
  function chain(table) {
    const state = { table: table };
    const p = new Proxy(function () {}, {
      get(_, prop) {
        if (prop === 'then') { return function (res) { return Promise.resolve(result()).then(res); }; }
        if (prop === 'maybeSingle' || prop === 'single') return function () { return Promise.resolve(result(true)); };
        return function () { return p; };
      },
    });
    function result(single) {
      const t = tables[state.table];
      if (t === undefined) return { data: single ? null : [], error: null, count: 0 };
      return { data: t, error: null, count: Array.isArray(t) ? t.length : 0 };
    }
    return p;
  }
  return {
    from: chain,
    rpc: async function () { return { data: null, error: null }; },
    storage: { from: function () { return { createSignedUrls: async function () { return { data: [] }; } }; } },
    auth: { getUser: async function (token) {
      const u = (opts.users || {})[token];
      return u ? { data: { user: u }, error: null } : { data: { user: null }, error: { message: 'bad token' } };
    }, admin: { getUserById: async function () { return { data: { user: null } }; } } },
  };
}
async function boot(opts) {
  const app = express(); app.use(express.json());
  const hooks = { sendCustomerEmail: async function () {}, sendAdminEmail: async function () {} };
  const mod = require('../services')(app, makeDb(opts), hooks);
  const server = http.createServer(app);
  await new Promise(function (r) { server.listen(0, r); });
  return { mod: mod, base: 'http://127.0.0.1:' + server.address().port, close: function () { server.close(); } };
}
async function call(base, method, path, token, body) {
  const r = await fetch(base + path, { method: method, headers: Object.assign({ 'Content-Type': 'application/json' }, token ? { Authorization: 'Bearer ' + token } : {}), body: body && method !== 'GET' ? JSON.stringify(body) : undefined });
  return { status: r.status, body: await r.json().catch(function () { return {}; }) };
}

test('customer-only and provider-only endpoints reject anonymous callers', async () => {
  const s = await boot({ users: {} });
  try {
    for (const [m, p] of [['GET', '/api/services/bookings'], ['POST', '/api/services/bookings'], ['GET', '/api/services/providers/me'],
      ['POST', '/api/services/jobs/00000000-0000-0000-0000-000000000000/accept'], ['GET', '/api/services/notifications']]) {
      const r = await call(s.base, m, p, null, {});
      assert.equal(r.status, 401, m + ' ' + p);
    }
  } finally { s.close(); }
});

test('customers cannot reach any administrator endpoint', async () => {
  const s = await boot({ users: { custtoken: { id: 'u-cust', email: 'c@x.com' } }, tables: { profiles: { role: 'customer' } } });
  try {
    for (const [m, p] of [['GET', '/api/services/admin/overview'], ['GET', '/api/services/admin/providers'], ['POST', '/api/services/admin/config'],
      ['GET', '/api/services/admin/finance'], ['GET', '/api/services/admin/finance.csv'], ['POST', '/api/services/admin/payouts/x/pay'], ['POST', '/api/services/admin/refunds']]) {
      const r = await call(s.base, m, p, 'custtoken', { commission: 0 });
      assert.equal(r.status, 401, m + ' ' + p);
    }
  } finally { s.close(); }
});

test('an unverified provider cannot accept a job', async () => {
  const provider = { id: '11111111-1111-1111-1111-111111111111', user_id: 'u-prov', status: 'pending', category_id: 'cleaning', svc_provider_services: [], svc_provider_vehicles: [] };
  const s = await boot({ users: { ptoken: { id: 'u-prov', email: 'p@x.com' } }, tables: { svc_providers: provider } });
  try {
    const r = await call(s.base, 'POST', '/api/services/jobs/22222222-2222-2222-2222-222222222222/accept', 'ptoken', { provider_id: provider.id });
    assert.equal(r.status, 403);
    assert.match(r.body.error, /verified/i);
  } finally { s.close(); }
});

test('booking validation: needs a service, a location and a future date', async () => {
  const s = await boot({ users: { ctok: { id: 'u1', email: 'a@b.com' } }, tables: { app_settings: [] } });
  try {
    let r = await call(s.base, 'POST', '/api/services/bookings', 'ctok', {});
    assert.equal(r.status, 400);
    r = await call(s.base, 'POST', '/api/services/bookings', 'ctok', { category: 'cleaning', subcategory_code: 'clean_deep', city: 'Abuja', address: '1 Road', scheduled_date: '2020-01-01' });
    assert.equal(r.status === 400, true);
  } finally { s.close(); }
});

test('webhook handler ignores references it does not own', async () => {
  const s = await boot({ users: {}, tables: { svc_payments: null } });
  try {
    const out = await s.mod.handlePaymentWebhook({ tx_ref: 'GHSVC-UNKNOWN', status: 'successful', amount: 1000, currency: 'NGN', id: 1 });
    assert.equal(out.handled, false);
  } finally { s.close(); }
});

test('payment webhook is idempotent: an already-paid reference is not processed twice', async () => {
  const s = await boot({ users: {}, tables: { svc_payments: { id: 'p1', booking_id: 'b1', reference: 'GHSVC-X', amount: 100000, status: 'paid' } } });
  try {
    const out = await s.mod.handlePaymentWebhook({ tx_ref: 'GHSVC-X', status: 'successful', amount: 100000, currency: 'NGN', id: 9 });
    assert.deepEqual([out.handled, out.duplicate], [true, true]);
  } finally { s.close(); }
});

test('an underpaid or wrong-currency payment is never confirmed', async () => {
  const s = await boot({ users: {}, tables: { svc_payments: { id: 'p1', booking_id: 'b1', reference: 'GHSVC-Y', amount: 100000, status: 'pending' }, svc_bookings: { id: 'b1', ref: 'GHS-1', customer_id: 'c', status: 'PAYMENT_PENDING' } } });
  try {
    let out = await s.mod.handlePaymentWebhook({ tx_ref: 'GHSVC-Y', status: 'successful', amount: 50000, currency: 'NGN', id: 9 });
    assert.equal(out.mismatch, true);
    out = await s.mod.handlePaymentWebhook({ tx_ref: 'GHSVC-Y', status: 'successful', amount: 100000, currency: 'USD', id: 9 });
    assert.equal(out.mismatch, true);
  } finally { s.close(); }
});
