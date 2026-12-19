'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { library } = require('../growth/dailyPosts');

const cfg = { agent_offer: '3 FREE Listings', agent_offer_small: 'on Approval!' };

test('every approved poster has four benefits, short copy, a call to action and no invented figures', () => {
  const lib = library(cfg);
  for (const theme of Object.keys(lib)) {
    for (const v of lib[theme]) {
      assert.strictEqual(v.benefits.length, 4, theme);
      assert.ok(v.headline.length <= 26 && v.highlight.length <= 24 && v.headline2.length <= 26, theme + ' headline too long');
      assert.ok(v.sub.length <= 110 && v.cta, theme);
      const digits = (v.headline + v.highlight + v.headline2 + v.sub + v.benefits.map((b) => b[1]).join(' ')).match(/\d/g);
      assert.ok(!digits, theme + ' poster text must not contain numbers');
    }
  }
});

test('the agent offer comes from settings and the provider link opens the provider sign-up', () => {
  const lib = library({ agent_offer: '5 FREE Listings', agent_offer_small: 'this month' });
  assert.strictEqual(lib.agent_signups[0].offer.big, '5 FREE Listings');
  assert.match(lib.agent_signups[0].caption, /5 FREE Listings this month/);
  assert.match(lib.provider_signups[0].link, /join=provider/);
});
