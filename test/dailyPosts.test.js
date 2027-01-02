'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { CATEGORIES, BANK } = require('../growth/dailyIdeas');
const { checkIdea } = require('../growth/dailyPosts');

test('every category has video and image ideas that pass the same checks as AI ideas', () => {
  for (const category of Object.keys(CATEGORIES)) {
    for (const format of ['video', 'image']) assert.ok(BANK[category].some((i) => i.format === format), category + ' ' + format);
    for (const idea of BANK[category]) assert.strictEqual(typeof checkIdea(idea, idea.format), 'object', category + ': ' + idea.title + ': ' + checkIdea(idea, idea.format));
  }
});

test('ideas with invented figures or links are refused', () => {
  const base = BANK.agents.find((i) => i.format === 'image');
  assert.strictEqual(typeof checkIdea(Object.assign({}, base, { caption: 'Join 5000 agents' }), 'image'), 'string');
  assert.strictEqual(typeof checkIdea(Object.assign({}, base, { image_text: 'see http://x.y' }), 'image'), 'string');
});
