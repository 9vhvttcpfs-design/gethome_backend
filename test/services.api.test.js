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

test('map search and nearby radar need a signed-in user', async () => {
  const s = await boot({ users: {} });
  try {
    for (const p of ['/api/services/geocode?q=wuse', '/api/services/reverse?lat=9&lng=7', '/api/services/nearby?category=cleaning&lat=9&lng=7']) {
      assert.equal((await call(s.base, 'GET', p, null)).status, 401, p);
    }
  } finally { s.close(); }
});

test('map search returns clean places and caches repeated searches (one upstream call)', async () => {
  const s = await boot({ users: { t: { id: 'u', email: 'a@b.c' } } });
  const real = global.fetch; let upstream = 0;
  global.fetch = async function (url, opts) {
    if (String(url).indexOf('nominatim') !== -1) {
      upstream++;
      assert.match(opts.headers['User-Agent'], /GetHome-Services/);
      return { ok: true, json: async () => [{ display_name: 'Wuse 2, Abuja, FCT, Nigeria', lat: '9.0765', lon: '7.4', address: { suburb: 'Wuse 2', city: 'Abuja', state: 'Federal Capital Territory' } }] };
    }
    return real(url, opts);
  };
  try {
    const a = await call(s.base, 'GET', '/api/services/geocode?q=wuse%20abuja', 't');
    assert.equal(a.status, 200);
    assert.deepEqual([a.body[0].city, a.body[0].state, a.body[0].lat], ['Abuja', 'FCT', 9.0765]);
    await call(s.base, 'GET', '/api/services/geocode?q=wuse%20abuja', 't');
    assert.equal(upstream, 1);
    assert.equal((await call(s.base, 'GET', '/api/services/geocode?q=ab', 't')).status, 400);
  } finally { global.fetch = real; s.close(); }
});

test('nearby radar lists only in-range providers and never exposes exact coordinates', async () => {
  const near = { id: 'p1', business_name: 'Sparkle Cleaners', full_name: 'Ada Obi', rating_avg: 4.5, rating_count: 8, jobs_completed: 20, svc_provider_areas: [{ lat: 9.0965, lng: 7.3986, radius_km: 30, city: 'Abuja' }] };
  const far = { id: 'p2', business_name: 'Far Away Ltd', full_name: 'Bayo', rating_avg: 0, rating_count: 0, jobs_completed: 0, svc_provider_areas: [{ lat: 9.8, lng: 7.3986, radius_km: 30, city: 'Abuja' }] };
  const s = await boot({ users: { t: { id: 'u', email: 'a@b.c' } }, tables: { svc_providers: [near, far], app_settings: [] } });
  try {
    const r = await call(s.base, 'GET', '/api/services/nearby?category=cleaning&lat=9.0765&lng=7.3986', 't');
    assert.equal(r.status, 200);
    assert.equal(r.body.count, 1);
    const p = r.body.providers[0];
    assert.equal(p.name, 'Sparkle Cleaners');
    assert.equal(p.bearing, 0);
    assert.ok(p.distance_km > 1 && p.distance_km < 3.5);
    assert.ok(!('lat' in p) && !('lng' in p));
    assert.equal(p.id, 'p1');            // the customer can tap a provider to see their price (same id the price list already uses)
    assert.equal((await call(s.base, 'GET', '/api/services/nearby?category=bogus&lat=9&lng=7', 't')).status, 400);
  } finally { s.close(); }
});

test('a booking needs a contact name and phone for the provider', async () => {
  const s = await boot({ users: { t: { id: 'u', email: 'a@b.c' } }, tables: { svc_subcategories: { code: 'clean_deep' }, app_settings: [] } });
  try {
    const base = { category: 'cleaning', subcategory_code: 'clean_deep', city: 'Abuja', address: '1 Road', scheduled_date: '2099-01-01' };
    let r = await call(s.base, 'POST', '/api/services/bookings', 't', base);
    assert.equal(r.status, 400); assert.match(r.body.error, /name/i);
    r = await call(s.base, 'POST', '/api/services/bookings', 't', Object.assign({ contact_name: 'Ada' }, base));
    assert.equal(r.status, 400); assert.match(r.body.error, /phone/i);
  } finally { s.close(); }
});

test('the pilot-city rule accepts Abuja suburbs and FCT but not other cities', async () => {
  const s = await boot({ users: { t: { id: 'u', email: 'a@b.c' } }, tables: { svc_subcategories: { code: 'clean_deep' }, app_settings: [{ setting_key: 'svc_pilot_cities', setting_value: 'Abuja' }] } });
  try {
    const mk = function (city, state, address) { return { category: 'cleaning', subcategory_code: 'clean_deep', city: city, state: state, address: address, scheduled_date: '2099-01-01', contact_name: 'Ada', contact_phone: '08012345678' }; };
    let r = await call(s.base, 'POST', '/api/services/bookings', 't', mk('Lagos', 'Lagos', '12 Admiralty Way'));
    assert.equal(r.status, 400); assert.match(r.body.error, /currently available in: Abuja/i);
    r = await call(s.base, 'POST', '/api/services/bookings', 't', mk('Gwarinpa', 'FCT', 'Plot 5 Gwarinpa'));
    assert.notEqual(r.body.error && /currently available/i.test(r.body.error), true);
  } finally { s.close(); }
});

test('options: each provider gets its own price, cheapest is marked best, and the customer is not auto-assigned', async () => {
  const mk = function (id, name, base, unit, rating) {
    return { id: id, user_id: 'u-' + id, category_id: 'cleaning', status: 'verified', is_online: true, business_name: name, rating_avg: rating, rating_count: 5, jobs_completed: 10, team_size: 2, max_jobs_per_day: 5,
      svc_provider_services: [{ subcategory_code: 'clean_deep', base_price: base, unit_price: unit, quote_only: false, active: true, extras: {} }],
      svc_provider_vehicles: [], svc_provider_areas: [{ city: 'Abuja', state: 'FCT', radius_km: 30, lat: 9.07, lng: 7.4 }], svc_provider_availability: [], svc_provider_documents: [], svc_provider_routes: [] };
  };
  const s = await boot({ users: { ctoken: { id: 'u-cust', email: 'c@x.com' } }, tables: { svc_providers: [mk('p1', 'Pricey Clean', 20000, 6000, 4.9), mk('p2', 'Budget Clean', 8000, 2500, 4.2)] } });
  try {
    const r = await call(s.base, 'POST', '/api/services/options', 'ctoken', { category: 'cleaning', subcategory_code: 'clean_deep', city: 'Abuja', lat: 9.08, lng: 7.41, scheduled_date: '2030-01-10', details: { bedrooms: 3, bathrooms: 2 } });
    assert.equal(r.status, 200);
    assert.equal(r.body.count, 2);
    assert.equal(r.body.options[0].name, 'Budget Clean');
    assert.equal(r.body.options[0].best, true);
    assert.equal(r.body.options[1].best, false);
    assert.ok(r.body.options[0].price < r.body.options[1].price);
    assert.equal(r.body.options[0].total, r.body.options[0].price + r.body.service_fee);
    assert.equal(JSON.stringify(r.body).includes('"lat"'), false);                        // no coordinates or user ids leak
    assert.equal(JSON.stringify(r.body).includes('u-p1'), false);
    const anon = await call(s.base, 'POST', '/api/services/options', null, {});
    assert.equal(anon.status, 401);
  } finally { s.close(); }
});

test('nearby radar also lists providers in the same state beyond the search radius', async () => {
  const lugbe = { id: 'p3', business_name: 'Lugbe Cleaners', full_name: 'Ngozi', rating_avg: 0, rating_count: 0, jobs_completed: 0, svc_provider_areas: [{ lat: 8.9, lng: 7.4, radius_km: 200, city: 'Lugbe', state: 'FCT' }] };
  const s = await boot({ users: { t: { id: 'u', email: 'a@b.c' } }, tables: { svc_providers: [lugbe], app_settings: [] } });
  try {
    const r = await call(s.base, 'GET', '/api/services/nearby?category=cleaning&lat=8.6&lng=7.0&state=Federal%20Capital%20Territory', 't');
    assert.equal(r.status, 200);
    assert.equal(r.body.count, 1);
    assert.equal(r.body.providers[0].in_state_only, true);
    const other = await call(s.base, 'GET', '/api/services/nearby?category=cleaning&lat=8.6&lng=7.0&state=Lagos', 't');
    assert.equal(other.body.count, 0);
  } finally { s.close(); }
});

test('the provider phone stays hidden until the customer accepts the safety notice; accepting needs the tick box', async () => {
  const bid = '11111111-1111-1111-1111-111111111111';
  const booking = { id: bid, customer_id: 'u-cust', provider_id: 'p1', status: 'PAYMENT_CONFIRMED', category_id: 'cleaning', state: 'Lagos', scheduled_date: '2099-01-01', agreed_amount: 10000 };
  const s = await boot({ users: { custtoken: { id: 'u-cust', email: 'c@x.com' } }, tables: { svc_bookings: booking, svc_providers: { business_name: 'CleanCo', full_name: 'Ada', phone: '2348012345678' } } });
  try {
    const v = await call(s.base, 'GET', '/api/services/bookings/' + bid, 'custtoken');
    assert.equal(v.status, 200);
    assert.equal(v.body.safety_required, true);
    assert.equal(v.body.provider.phone, null);
    const n = await call(s.base, 'GET', '/api/services/safety-notice?role=customer&booking_id=' + bid, 'custtoken');
    assert.equal(n.status, 200);
    assert.match(JSON.stringify(n.body), /not liable/);
    assert.match(JSON.stringify(n.body), /199/);
    const no = await call(s.base, 'POST', '/api/services/bookings/' + bid + '/safety-ack', 'custtoken', { accepted: false });
    assert.equal(no.status, 400);
  } finally { s.close(); }
});

test('safety reports: anonymous callers are rejected, admin list needs admin, categories are public', async () => {
  const s = await boot({ users: { custtoken: { id: 'u-cust', email: 'c@x.com' } }, tables: { profiles: { role: 'customer' } } });
  try {
    const id = '11111111-1111-1111-1111-111111111111';
    assert.equal((await call(s.base, 'POST', '/api/services/bookings/' + id + '/safety-report', null, {})).status, 401);
    assert.equal((await call(s.base, 'POST', '/api/services/jobs/' + id + '/safety-report', null, {})).status, 401);
    assert.equal((await call(s.base, 'GET', '/api/services/admin/safety-reports', 'custtoken')).status, 401);
    const c = await call(s.base, 'GET', '/api/services/safety-report/categories');
    assert.equal(c.status, 200);
    assert.ok(c.body.categories.some(function (x) { return x.code === 'threat'; }));
  } finally { s.close(); }
});

test('a safety report on an unpaid booking is refused and an unknown category is rejected', async () => {
  const bid = '11111111-1111-1111-1111-111111111111';
  const s = await boot({ users: { custtoken: { id: 'u-cust', email: 'c@x.com' } }, tables: { svc_bookings: { id: bid, customer_id: 'u-cust', provider_id: 'p1', status: 'PAYMENT_PENDING', scheduled_date: '2099-01-01' } } });
  try {
    const r = await call(s.base, 'POST', '/api/services/bookings/' + bid + '/safety-report', 'custtoken', { category: 'threat' });
    assert.equal(r.status, 400); assert.match(r.body.error, /paid/i);
  } finally { s.close(); }
  const paid = await boot({ users: { custtoken: { id: 'u-cust', email: 'c@x.com' } }, tables: { svc_bookings: { id: bid, customer_id: 'u-cust', provider_id: 'p1', status: 'IN_PROGRESS', scheduled_date: new Date().toISOString().slice(0, 10) } } });
  try {
    const r = await call(paid.base, 'POST', '/api/services/bookings/' + bid + '/safety-report', 'custtoken', { category: 'nonsense' });
    assert.equal(r.status, 400); assert.match(r.body.error, /what happened/i);
  } finally { paid.close(); }
});

test('interior decor, security and solar are quotation-only: no instant price, no provider comparison', async () => {
  const s = await boot({ users: { ctok: { id: 'u1', email: 'a@b.com' } }, tables: { app_settings: [] } });
  try {
    for (const category of ['interior_decor', 'security_systems', 'solar']) {
      let r = await call(s.base, 'POST', '/api/services/estimate', 'ctok', { category: category, state: 'FCT' });
      assert.equal(r.status, 200, category);
      assert.equal(r.body.quote_only, true);
      assert.equal(r.body.low, null);
      r = await call(s.base, 'POST', '/api/services/options', 'ctok', { category: category, subcategory_code: 'x', city: 'Abuja' });
      assert.equal(r.status, 400, category);
      assert.match(r.body.error, /quotation/i);
    }
    const bad = await call(s.base, 'POST', '/api/services/estimate', 'ctok', { category: 'not_a_service' });
    assert.equal(bad.status, 400);
  } finally { s.close(); }
});
