'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { helpers } = require('../growth/discovery');

const net = (routes) => ({
  lookup: async () => [{ address: '8.8.8.8' }], sleepImpl: async () => {}, retries: 0,
  fetchImpl: async (url) => {
    const hit = Object.keys(routes).find((k) => url.startsWith(k));
    const body = hit ? routes[hit] : '';
    return { status: hit ? 200 : 404, ok: !!hit, headers: { get: (h) => (h.toLowerCase() === 'content-type' ? (typeof body === 'string' ? 'text/html' : 'application/json') : null) }, text: async () => (typeof body === 'string' ? body : JSON.stringify(body)), body: null, arrayBuffer: async () => Buffer.from(typeof body === 'string' ? body : JSON.stringify(body)) };
  },
});

test('google_places reports itself unconfigured without a key and refuses to run', async () => {
  delete process.env.GOOGLE_PLACES_API_KEY;
  const a = helpers.adapters.google_places;
  assert.ok(a && a.configured() === false);
  await assert.rejects(() => a.run({ state: 'Lagos', params: {} }), /GOOGLE_PLACES_API_KEY/);
});

test('serper_maps turns listings into candidates with the phone number', async () => {
  process.env.SERPER_API_KEY = 'k';
  const a = helpers.adapters.serper_maps;
  assert.ok(a.configured());
  const r = await a.run({ state: 'Lagos', city: 'Ikeja', target: 'agency', params: { service: 'moving' }, net: net({ 'https://google.serper.dev/maps': { places: [{ title: 'Swift Movers', address: 'Ikeja', phoneNumber: '+234 803 111 2222', cid: '123' }] } }) });
  delete process.env.SERPER_API_KEY;
  assert.strictEqual(r.items.length, 1);
  assert.strictEqual(r.items[0].name, 'Swift Movers');
  assert.strictEqual(r.items[0].category, 'moving_company');
  assert.ok(r.items[0].contacts.some((c) => c.channel === 'phone'));
  assert.strictEqual(r.done, false);
});

test('serper_web skips social and directory results', async () => {
  process.env.SERPER_API_KEY = 'k';
  const r = await helpers.adapters.serper_web.run({ state: 'Lagos', target: 'agency', params: {}, net: net({ 'https://google.serper.dev/search': { organic: [{ title: 'Acme - Facebook', link: 'https://www.facebook.com/acme' }, { title: 'Nigeria Property Centre', link: 'https://nigeriapropertycentre.com/x' }] } }) });
  delete process.env.SERPER_API_KEY;
  assert.strictEqual(r.items.length, 0);
});
