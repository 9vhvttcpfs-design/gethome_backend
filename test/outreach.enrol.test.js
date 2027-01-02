'use strict';
const test = require('node:test');
const assert = require('node:assert');
const mount = require('../growth/messaging');

// Just enough of the Supabase query builder for enrolment.
function fakeDb(tables) {
  return { from: (name) => {
    const rows = (tables[name] = tables[name] || []);
    const filters = []; let upd = null, single = false;
    const api = {
      select: () => api, order: () => api, limit: () => api,
      eq: (k, v) => { filters.push((r) => r[k] === v); return api; },
      in: (k, v) => { filters.push((r) => v.includes(r[k])); return api; },
      is: (k, v) => { filters.push((r) => (r[k] == null ? null : r[k]) === v); return api; },
      or: (s) => { const m = s.match(/^category\.is\.null,category\.in\.\((.*)\)$/); if (m) filters.push((r) => !r.category || m[1].split(',').includes(r.category)); return api; },
      update: (u) => { upd = u; return api; },
      insert: (r) => { r.forEach((x) => rows.push(Object.assign({ id: name + rows.length }, x))); return api; },
      maybeSingle: () => { single = true; return api; },
      then: (res, rej) => { const hit = rows.filter((r) => filters.every((f) => f(r))); if (upd) hit.forEach((r) => Object.assign(r, upd)); return Promise.resolve({ data: single ? hit[0] || null : hit, error: null }).then(res, rej); },
    };
    return api;
  } };
}

test('autopilot enrolment invites only agents who were never emailed and are not further along', async () => {
  const p = (id, extra) => Object.assign({ id, do_not_contact: false, stage: 'new', category: 'established_agency' }, extra);
  const prospects = [
    p('fresh'), p('untyped', { category: null }), p('called_only', { stage: 'contacted' }),
    p('emailed', { last_contacted_at: '2026-12-01' }), p('counted', { email_attempts: 1 }), p('joined', { stage: 'approved' }),
    p('mover', { category: 'moving_company' }), p('elsewhere'),
  ];
  const tables = {
    gx_prospects: prospects,
    gx_prospect_contacts: prospects.map((x) => ({ id: 'c_' + x.id, prospect_id: x.id, channel: 'email', value: x.id + '@example.com' })),
    gx_sequences: [{ id: 's', steps: [{ step: 1, channel: 'email' }] }],
    gx_sequence_enrollments: [{ id: 'e0', prospect_id: 'elsewhere', campaign_id: 'other', status: 'active' }],
  };
  const m = mount({ use() {}, post() {} }, fakeDb(tables), {});
  await m.enrollCore({ id: 'camp', sequence_id: 's' }, { fresh_only: true, categories: ['established_agency'] }, 'autopilot');
  const got = tables.gx_sequence_enrollments.filter((e) => e.campaign_id === 'camp').map((e) => e.prospect_id).sort();
  assert.deepStrictEqual(got, ['called_only', 'fresh', 'untyped']);
});
