const test = require('node:test');
const assert = require('node:assert');
const nm = require('../services/nameMatch');

test('person names: order, case, middle names and one-letter typos are tolerated', function () {
  assert.strictEqual(nm.person('Adewale Okafor', 'OKAFOR ADEWALE JOHN'), 'match');
  assert.strictEqual(nm.person('Adewale Okafor', 'Adewale Okafo'), 'match');
  assert.strictEqual(nm.person('John Okafor', 'Mary Okafor'), 'partial');
  assert.strictEqual(nm.person('Ada Obi', 'Chika Eze'), 'mismatch');
  assert.strictEqual(nm.person('', 'Chika Eze'), 'unknown');
});
test('company names ignore Ltd / Limited / Nigeria style words', function () {
  assert.strictEqual(nm.company('Acme Homes', 'ACME HOMES LIMITED'), 'match');
  assert.strictEqual(nm.company('Sunrise Realty', 'Moonlight Ventures Ltd'), 'mismatch');
});
test('cacKey strips prefix and leading zeros', function () {
  assert.strictEqual(nm.cacKey('rc 000123456'), 'RC123456');
  assert.strictEqual(nm.cacKey('BN0012345'), 'BN12345');
});
test('an acceptance only applies while both names are unchanged', function () {
  const noop = function () {};
  const createIdentity = require('../services/identity');
  const app = { get: noop, post: noop };
  const id = createIdentity(app, {}, {}, {}, { requireAdmin: noop });
  const rev = { status: 'accepted', note: 'maiden name', snapshot: nm.snap('Ada Obi', 'Ada Eze') };
  assert.strictEqual(id.resolve('mismatch', rev, 'Ada Obi', 'Ada Eze').name_match, 'accepted');
  assert.strictEqual(id.resolve('mismatch', rev, 'Ada Obi', 'Ada Nwosu').name_match, 'mismatch');
  assert.strictEqual(id.resolve('match', { status: 'correction_requested', note: 'x' }, 'A B', 'A B').review_status, null);
  assert.strictEqual(id.resolve('mismatch', { status: 'correction_requested', note: 'fix' }, 'A B', 'C D').review_status, 'correction_requested');
});
