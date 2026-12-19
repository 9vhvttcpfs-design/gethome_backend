'use strict';
const test = require('node:test');
const assert = require('node:assert');
const mount = require('../growth/dailyPosts');

function fakeDb() {
  const items = [];
  const q = (table) => {
    const st = { table, filters: [], contains: null };
    const api = {
      select: () => api, eq: (k, v) => { st.filters.push([k, v]); return api; }, contains: (k, v) => { st.contains = v; return api; }, limit: () => api, order: () => api, neq: () => api,
      maybeSingle: async () => ({ data: null }),
      insert: async (rows) => { rows.forEach((r) => items.push(r)); return { error: null }; },
      then: (res) => res({ data: items.filter((r) => st.filters.every(([k, v]) => r[k] === v) && (!st.contains || (r.context && r.context.day === st.contains.day))), error: null }),
    };
    return api;
  };
  return { items, from: (t) => q(t) };
}

test('options per platform gives different posters, and adding one more never repeats', async () => {
  delete process.env.ANTHROPIC_API_KEY;
  const db = fakeDb();
  const app = { use() {} };
  const dp = mount(app, db, {});
  const cfg = { platforms: ['instagram', 'whatsapp'], themes: ['customer_traction', 'agent_signups', 'provider_signups'], options: 3, agent_offer: '3 FREE Listings', agent_offer_small: 'on Approval!', whatsapp: '+234', website: 'x', tagline: 't', slogan: 's' };
  const r = await dp.generate(cfg, {});
  assert.strictEqual(r.created, 6);
  const ig = db.items.filter((i) => i.platform === 'instagram').map((i) => i.context.theme + '|' + i.context.base_headline);
  assert.strictEqual(new Set(ig).size, 3);
  const again = await dp.generate(cfg, {});
  assert.strictEqual(again.created, 0);
  const more = await dp.generate(cfg, { platform: 'instagram', add: true, shift: 2 });
  assert.strictEqual(more.created, 1);
  const all = db.items.filter((i) => i.platform === 'instagram').map((i) => i.context.theme + '|' + i.context.base_headline);
  assert.strictEqual(new Set(all).size, 4);
});
