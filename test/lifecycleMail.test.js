const test = require('node:test');
const assert = require('node:assert/strict');
const M = require('../growth/lifecycleMail');
const NOW = Date.parse('2026-12-08T10:00:00Z');
const stage = (a) => M.agentStage(a, NOW);

test('reminders before a paid plan ends: 7 days, then 1 day', () => {
  assert.equal(stage({ subscription_tier: 'premium', subscription_end: '2026-12-20T00:00:00Z' }), null);
  assert.equal(stage({ subscription_tier: 'premium', subscription_end: '2026-12-12T00:00:00Z' }).stage, 'ending_7');
  assert.equal(stage({ subscription_tier: 'agency', subscription_end: '2026-12-09T00:00:00Z' }).stage, 'ending_1');
});
test('renew reminders after a plan ends, monthly, stopping after six months', () => {
  assert.equal(stage({ subscription_tier: 'premium', subscription_end: '2026-12-06T00:00:00Z' }).key, 'ended_0:2026-12-06');
  assert.equal(stage({ subscription_tier: 'premium', subscription_end: '2026-11-20T00:00:00Z' }).key, 'ended_7:2026-11-20');
  assert.equal(stage({ subscription_tier: 'premium', subscription_end: '2026-09-01T00:00:00Z' }).key, 'ended_m3:2026-09-01');
  assert.equal(stage({ subscription_tier: 'premium', subscription_end: '2026-01-01T00:00:00Z' }), null);
});
test('free accounts get one subscribe nudge a month, not in their first days', () => {
  assert.equal(stage({ subscription_tier: 'free', created_at: '2026-10-01T00:00:00Z' }).key, 'free:2026-12');
  assert.equal(stage({ subscription_tier: null, created_at: '2026-12-07T00:00:00Z' }), null);
});
test('active unlimited plans are left alone', () => {
  assert.equal(stage({ is_unlimited: true, subscription_tier: 'unlimited', unlimited_expires_at: '2027-06-01T00:00:00Z' }), null);
});
test('every email has an unsubscribe link', () => {
  const r = M.render({ subject: 's', text: 'Hi <b>', button: ['Renew', 'https://trygethome.online/?tab=agent'] }, [], 'https://x/unsub/1', null);
  assert.ok(r.html.includes('https://x/unsub/1') && r.text.includes('Unsubscribe: https://x/unsub/1'));
  assert.ok(r.html.includes('Hi &lt;b&gt;'));
});
