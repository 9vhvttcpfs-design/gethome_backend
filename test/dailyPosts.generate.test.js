'use strict';
const test = require('node:test');
const assert = require('node:assert');
const mount = require('../growth/dailyPosts');

function fakeDb() {
  const items = [];
  const q = (table) => {
    let contains = null;
    const api = {
      select: () => api, eq: () => api, contains: (k, v) => { contains = v; return api; }, gte: () => api, limit: () => api, order: () => api, neq: () => api,
      maybeSingle: async () => ({ data: null }),
      insert: async (rows) => { rows.forEach((r) => items.push(r)); return { error: null }; },
      then: (res) => res({ data: items.filter((r) => !contains || r.context.daily), error: null }),
    };
    return api;
  };
  return { items, from: (t) => q(t) };
}

test('one idea per category a day, and adding one more gives a different idea', async () => {
  delete process.env.ANTHROPIC_API_KEY;
  const db = fakeDb();
  const dp = mount({ use() {} }, db, {});
  const cfg = { categories: ['agents', 'movers', 'solar'], formats: ['video', 'image'], per_category: 1, agent_offer: '3 FREE Listings', agent_offer_small: 'on Approval!', whatsapp: '+234' };
  assert.strictEqual((await dp.generate(cfg)).created, 3);
  assert.strictEqual((await dp.generate(cfg)).created, 0);
  assert.strictEqual((await dp.generate(cfg, { category: 'agents' })).created, 1);
  const agents = db.items.filter((i) => i.context.category === 'agents');
  assert.strictEqual(new Set(agents.map((i) => i.context.idea.title)).size, 2);
  assert.ok(agents[0].body.includes('3 FREE Listings'));
  assert.ok(!db.items.find((i) => i.context.category === 'movers').body.includes('3 FREE'));
});
