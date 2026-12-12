// Compares the name a user typed with the name Prembly returned from NIMC / CAC, so admins don't have to eyeball it.
// Result: 'match' | 'partial' | 'mismatch' | 'unknown' (one side missing).
const COMPANY_NOISE = new Set(['limited', 'ltd', 'plc', 'llc', 'inc', 'nigeria', 'nig', 'enterprises', 'enterprise', 'ventures', 'venture', 'services', 'service', 'company', 'co', 'and', 'the', 'of', 'global', 'international', 'integrated', 'investments', 'investment', 'nigerian', 'gte', 'ltdgte', 'rc', 'bn']);
const TITLES = new Set(['mr', 'mrs', 'miss', 'ms', 'dr', 'chief', 'alhaji', 'alhaja', 'engr', 'prof', 'pastor', 'barr']);

function tokens(s, noise) {
  const t = String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/&/g, ' and ').replace(/[^a-z0-9\s]/g, ' ').split(/\s+/).filter(Boolean);
  const kept = t.filter(function (w) { return !noise.has(w); });
  return kept.length ? kept : t;
}
function lev1(a, b) {                                  // true when the words differ by at most one edit (typo tolerance)
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1 || Math.min(a.length, b.length) < 5) return false;
  let i = 0; while (i < a.length && i < b.length && a[i] === b[i]) i++;
  if (a.length === b.length) return a.slice(i + 1) === b.slice(i + 1);
  return a.length > b.length ? a.slice(i + 1) === b.slice(i) : b.slice(i + 1) === a.slice(i);
}
function compare(a, b, kind) {
  const noise = kind === 'company' ? COMPANY_NOISE : TITLES;
  const ta = tokens(a, noise), tb = tokens(b, noise);
  if (!ta.length || !tb.length) return 'unknown';
  const small = ta.length <= tb.length ? ta : tb, big = ta.length <= tb.length ? tb : ta;
  const pool = big.slice();
  let shared = 0;
  small.forEach(function (w) { const i = pool.findIndex(function (x) { return lev1(w, x); }); if (i !== -1) { shared++; pool.splice(i, 1); } });
  if (!shared) return 'mismatch';
  const covered = shared === small.length;
  const need = kind === 'company' ? 1 : 2;             // people: two names must agree (a single shared surname is not enough)
  if (covered && (shared >= need || small.length === 1 && big.length === 1)) return 'match';
  return 'partial';
}

// Same key format index.js uses for cac_verifications (type prefix + number without leading zeros).
function cacKey(raw) {
  let rc = String(raw || '').trim().replace(/\s/g, '').toUpperCase();
  let type = 'RC';
  const m = rc.match(/^(BN|RC|IT|LP)/);
  if (m) { type = m[1]; rc = rc.slice(2); }
  rc = rc.replace(/^0+/, '');
  return rc ? type + rc : '';
}

// Stable form of a name pair, used to tell whether an admin's acceptance still applies.
function snap(a, b) { return tokens(a, new Set()).join(' ') + '|' + tokens(b, new Set()).join(' '); }

module.exports = { snap: snap, compare: compare, cacKey: cacKey, person: function (a, b) { return compare(a, b, 'person'); }, company: function (a, b) { return compare(a, b, 'company'); } };
