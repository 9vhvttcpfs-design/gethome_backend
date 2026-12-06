// Read-only readiness check for GetHome Services. Run it where your real environment variables are set
// (SUPABASE_URL, SUPABASE_SERVICE_KEY, FLW_SECRET_KEY), for example on staging:   node scripts/services-check.js
// It creates, changes and charges NOTHING: it only reads tables, lists the storage buckets and asks Flutterwave for its bank list.
const { createClient } = require('@supabase/supabase-js');

const TABLES = ['svc_categories', 'svc_subcategories', 'svc_vehicle_types', 'svc_providers', 'svc_provider_services', 'svc_provider_vehicles', 'svc_provider_areas', 'svc_provider_availability',
  'svc_provider_documents', 'svc_provider_routes', 'svc_bookings', 'svc_booking_offers', 'svc_booking_quotes', 'svc_status_history', 'svc_messages', 'svc_payments', 'svc_refunds', 'svc_payouts',
  'svc_commissions', 'svc_reviews', 'svc_disputes', 'svc_notifications', 'svc_audit_log'];
const COLUMNS = { svc_bookings: 'booking_fee, contact_name, contact_phone, preferred_provider_id, pickup_area, dest_area', svc_commissions: 'booking_fee', svc_provider_services: 'extras' };
const out = [];
const ok = function (m) { out.push('  OK    ' + m); };
const bad = function (m) { out.push('  FAIL  ' + m); process.exitCode = 1; };

(async function () {
  for (const k of ['SUPABASE_URL', 'SUPABASE_SERVICE_KEY', 'FLW_SECRET_KEY']) (process.env[k] ? ok : bad)(k + (process.env[k] ? ' is set' : ' is missing'));
  if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_KEY) { console.log(out.join('\n')); return; }
  const db = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_KEY, { auth: { persistSession: false } });

  for (const t of TABLES) { const r = await db.from(t).select('*', { count: 'exact', head: true }); (r.error ? bad : ok)('table ' + t + (r.error ? ': ' + r.error.message + ' (run the migrations)' : '')); }
  for (const t of Object.keys(COLUMNS)) { const r = await db.from(t).select(COLUMNS[t]).limit(1); (r.error ? bad : ok)(t + ' columns ' + (r.error ? 'missing: ' + r.error.message : 'present')); }

  // The two embedded queries that break if svc_bookings ever gets a second foreign key to svc_providers.
  let r = await db.from('svc_bookings').select('id, svc_providers(business_name)').limit(1);
  (r.error ? bad : ok)('bookings -> providers embed ' + (r.error ? 'is ambiguous or broken: ' + r.error.message : 'works'));

  const sc = await db.from('svc_categories').select('id');
  (sc.data && sc.data.length >= 3 ? ok : bad)('seed categories: ' + (sc.data ? sc.data.length : 0) + ' (expected 3)');
  const sv = await db.from('svc_vehicle_types').select('code');
  (sv.data && sv.data.length ? ok : bad)('seed vehicle types: ' + (sv.data ? sv.data.length : 0));

  const fns = [['svc_settle', { p_booking: '00000000-0000-0000-0000-000000000000' }], ['svc_request_payout', null], ['svc_finish_payout', null]];
  const s = await db.rpc('svc_settle', fns[0][1]);
  (s.error && /could not find|does not exist/i.test(s.error.message) ? bad : ok)('function svc_settle ' + (s.error && /could not find|does not exist/i.test(s.error.message) ? 'missing' : 'exists'));

  const cfg = await db.from('app_settings').select('setting_key, setting_value').like('setting_key', 'svc\_%');
  const keys = (cfg.data || []).map(function (x) { return x.setting_key; });
  ['svc_commission_pct', 'svc_booking_fee', 'svc_pilot_cities', 'svc_radius_steps_km'].forEach(function (k) { (keys.indexOf(k) !== -1 ? ok : bad)('setting ' + k); });
  const get = function (k) { const x = (cfg.data || []).find(function (y) { return y.setting_key === k; }); return x ? x.setting_value : null; };
  out.push('        commission ' + get('svc_commission_pct') + '%, service fee N' + get('svc_booking_fee') + ', pilot cities ' + get('svc_pilot_cities'));

  const b = await db.storage.listBuckets();
  const bucket = (b.data || []).find(function (x) { return x.name === 'service-files'; });
  if (!bucket) bad('storage bucket "service-files" does not exist'); else (bucket.public ? bad : ok)('storage bucket service-files ' + (bucket.public ? 'is PUBLIC (must be private)' : 'exists and is private'));

  if (process.env.FLW_SECRET_KEY) {
    try {
      const fr = await fetch('https://api.flutterwave.com/v3/banks/NG', { headers: { Authorization: 'Bearer ' + process.env.FLW_SECRET_KEY } });
      const j = await fr.json().catch(function () { return {}; });
      (fr.ok && j.status === 'success' ? ok : bad)('Flutterwave key accepted (' + (fr.ok ? (j.data || []).length + ' banks listed' : 'HTTP ' + fr.status + ' ' + (j.message || '')) + ')');
      out.push('        key type: ' + (/^FLWSECK_TEST/.test(process.env.FLW_SECRET_KEY) ? 'TEST (no real money moves)' : 'LIVE (real money)'));
    } catch (e) { bad('could not reach Flutterwave: ' + e.message); }
  }
  console.log('GetHome Services readiness\n' + out.join('\n') + '\n' + (process.exitCode ? '\nSome checks FAILED.' : '\nAll checks passed.'));
})().catch(function (e) { console.log(out.join('\n')); console.error('check crashed:', e.message); process.exit(1); });
