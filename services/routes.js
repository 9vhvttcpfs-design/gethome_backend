// GetHome Services - customer + provider API (mounted at /api/services). Admin routes live in admin.js.
const multer = require('multer');
const { limiter } = require('../middleware/security');

const isUuid = function (s) { return typeof s === 'string' && /^[0-9a-f-]{36}$/i.test(s); };
const str = function (v, n) { if (v === undefined || v === null) return null; const s = String(v).trim(); return s ? s.slice(0, n || 500) : null; };
const num = function (v, lo, hi) { const n = parseFloat(v); return isFinite(n) ? Math.min(hi, Math.max(lo, n)) : null; };
const int = function (v, lo, hi) { const n = parseInt(v, 10); return isFinite(n) ? Math.min(hi, Math.max(lo, n)) : null; };
const bool = function (v) { return v === true || v === 'true' || v === 1 || v === '1'; };
const pickEnum = function (v, list) { return list.indexOf(v) !== -1 ? v : null; };

// "08012345678" / "+234 801 234 5678" -> "2348012345678". Returns null when it cannot be a phone number.
function cleanPhone(v) {
  const d = String(v || '').replace(/\D/g, '');
  if (!d) return null;
  if (d.indexOf('234') === 0 && d.length >= 12 && d.length <= 13) return d;
  if (d.charAt(0) === '0' && d.length === 11) return '234' + d.slice(1);
  if (d.length === 10) return '234' + d;
  return d.length >= 8 && d.length <= 15 ? d : null;
}
// The pilot list is city names; Abuja also matches FCT / Federal Capital Territory, and suburbs found in the address.
function inPilot(pilots, text) {
  const t = String(text || '').toLowerCase();
  return pilots.some(function (c) { return t.indexOf(c) !== -1 || (c === 'abuja' && /(^|[^a-z])(fct|federal capital)/.test(t)); });
}

class HttpError extends Error { constructor(status, msg) { super(msg); this.status = status; } }
const fail = function (status, msg) { throw new HttpError(status, msg); };

// Interior decor, security systems and solar are quotation-only: the customer describes the job, providers send a price.
const QUOTE_CATS = ['interior_decor', 'security_systems', 'solar'];
const CATS = ['moving', 'cleaning', 'fumigation'].concat(QUOTE_CATS);
const REQUIRED_DOCS = { moving: ['id', 'drivers_licence', 'vehicle_papers'], cleaning: ['id'], fumigation: ['id', 'permit'], interior_decor: ['id'], security_systems: ['id'], solar: ['id'] };
const DECOR_SCOPE = ['living_room', 'bedroom', 'kitchen', 'bathroom', 'office', 'whole_home', 'outdoor'];
const SECURITY_FEATURES = ['cctv', 'night_vision', 'remote_view', 'alarm', 'electric_fence', 'access_control', 'intercom', 'gate_automation'];
const SOLAR_NEEDS = ['lights_fans', 'tv_fridge', 'freezer', 'ac', 'pumping_machine', 'office_equipment', 'workshop'];
const DOC_TYPES = ['id', 'drivers_licence', 'vehicle_papers', 'insurance', 'permit', 'business_reg', 'certificate', 'reference', 'other'];
const safety = require('./safety');
const AFTER_PAY = ['PAYMENT_CONFIRMED', 'PROVIDER_EN_ROUTE', 'IN_PROGRESS', 'COMPLETED', 'SETTLEMENT_PENDING', 'SETTLED', 'DISPUTED', 'REFUNDED'];

// Things the customer can tick so the provider sees them before accepting. Anything not in these lists is dropped.
const HEAVY_ITEMS = ['generator', 'safe', 'piano', 'deep_freezer', 'washing_machine', 'ac_unit', 'gym_equipment', 'large_wardrobe'];
const CLEAN_OPTIONS = ['deep_clean', 'inside_fridge', 'inside_oven', 'windows', 'laundry_ironing', 'carpet_upholstery', 'balcony_outdoor', 'post_construction', 'move_in_out', 'bring_supplies'];
const FUM_OPTIONS = ['outdoor_garden', 'roof_ceiling', 'kitchen_deep', 'follow_up_visit', 'rodent_proofing', 'termite_treatment'];
const MOVE_EXTRAS = ['electronics', 'stairs', 'heavy', 'loading_help', 'packing_help'];
function pickMany(list, allowed) { return (Array.isArray(list) ? list : []).filter(function (x, i, a) { return allowed.indexOf(x) !== -1 && a.indexOf(x) === i; }); }

// Only these form fields are kept, with limits. Anything else the client sends is dropped.
function cleanDetails(category, d) {
  d = d || {};
  const out = { property_type: str(d.property_type, 60), bedrooms: int(d.bedrooms, 0, 30), notes: str(d.notes, 1500) };
  if (category === 'moving') {
    Object.assign(out, {
      items: str(d.items, 2000), furniture: str(d.furniture, 2000), luggage: str(d.luggage, 300),
      volume: pickEnum(d.volume, ['few', 'some', 'many', 'full']), heavy_items: bool(d.heavy_items), heavy_list: bool(d.heavy_items) ? pickMany(d.heavy_list, HEAVY_ITEMS) : [],
      estimated_volume_m3: num(d.estimated_volume_m3, 0, 200), packing_help: bool(d.packing_help), loading_help: bool(d.loading_help),
      workers_needed: int(d.workers_needed, 0, 12), electronics: bool(d.electronics), stairs: bool(d.stairs), floor_pickup: str(d.floor_pickup, 40), floor_dest: str(d.floor_dest, 40), size_sqm: num(d.size_sqm, 0, 5000),
      move_kind: pickEnum(d.move_kind, ['household', 'office', 'goods']) || 'household',
      goods_type: str(d.goods_type, 80), goods_weight: pickEnum(d.goods_weight, ['under_500kg', '500kg_1t', '1t_3t', '3t_10t', 'over_10t']),
    });
  } else {
    Object.assign(out, { bathrooms: int(d.bathrooms, 0, 30), size_sqm: num(d.size_sqm, 0, 100000), rooms: int(d.rooms, 0, 100) });
    if (category === 'interior_decor') { out.decor_scope = pickMany(d.decor_scope, DECOR_SCOPE); out.decor_style = str(d.decor_style, 80); out.budget_range = str(d.budget_range, 60); out.supply_items = bool(d.supply_items); }
    if (category === 'security_systems') { out.install_kind = pickEnum(d.install_kind, ['new', 'upgrade', 'repair']) || 'new'; out.cameras_needed = int(d.cameras_needed, 0, 200); out.security_features = pickMany(d.security_features, SECURITY_FEATURES); }
    if (category === 'solar') { out.solar_goal = pickEnum(d.solar_goal, ['backup', 'cut_bills', 'off_grid']); out.monthly_bill = num(d.monthly_bill, 0, 100000000); out.solar_needs = pickMany(d.solar_needs, SOLAR_NEEDS); out.battery_backup = bool(d.battery_backup); out.existing_inverter = bool(d.existing_inverter); out.roof_type = str(d.roof_type, 40); }
    if (category === 'cleaning') { out.frequency = pickEnum(d.frequency, ['once', 'weekly', 'biweekly', 'monthly']) || 'once'; out.cleaning_options = pickMany(d.cleaning_options, CLEAN_OPTIONS); }
    if (category === 'fumigation') { out.fumigation_options = pickMany(d.fumigation_options, FUM_OPTIONS); out.pest_type = str(d.pest_type, 80); out.severity = pickEnum(d.severity, ['low', 'medium', 'high']) || 'medium'; out.pets_children = bool(d.pets_children); }
  }
  Object.keys(out).forEach(function (k) { if (out[k] === null) delete out[k]; });
  return out;
}

module.exports = function mountRoutes(app, db, core, extra) {
  const L = core.L;
  const base = '/api/services';
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 8 * 1024 * 1024, files: 1 } });
  const bookLimit = limiter(60 * 1000, 10, 'Too many booking attempts. Please wait a minute.');
  const writeLimit = limiter(60 * 1000, 60, 'Too many requests. Please slow down.');
  const codeLimit = limiter(5 * 60 * 1000, 12, 'Too many code attempts. Please wait a few minutes.');

  const wrap = function (fn) {
    return function (req, res) {
      Promise.resolve(fn(req, res)).catch(function (e) {
        if (e instanceof HttpError) return res.status(e.status).json({ error: e.message });
        console.error('services route error:', req.method, req.path, e && e.message);
        res.status(500).json({ error: 'Something went wrong. Please try again.' });
      });
    };
  };
  async function userFrom(req) {
    const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
    if (!token) fail(401, 'Please log in to continue');
    const { data, error } = await db.auth.getUser(token);
    if (error || !data || !data.user) fail(401, 'Your session has expired. Please log in again.');
    return { id: data.user.id, email: data.user.email };
  }
  async function ownProvider(user, pid, full) {
    if (!isUuid(pid)) fail(400, 'Invalid provider');
    const sel = full ? '*, svc_provider_services(*), svc_provider_vehicles(*), svc_provider_areas(*), svc_provider_availability(*), svc_provider_documents(*)' : '*';
    const { data } = await db.from('svc_providers').select(sel).eq('id', pid).eq('user_id', user.id).maybeSingle();
    if (!data) fail(404, 'Provider account not found');
    return data;
  }
  async function loadBooking(id) {
    if (!isUuid(id)) fail(400, 'Invalid booking');
    const { data } = await db.from('svc_bookings').select('*').eq('id', id).maybeSingle();
    if (!data) fail(404, 'Booking not found');
    return data;
  }
  async function ownBooking(user, id) {
    const b = await loadBooking(id);
    if (b.customer_id !== user.id) fail(404, 'Booking not found');
    return b;
  }
  async function providerBooking(user, id, pid) {
    const prov = await ownProvider(user, pid);
    const b = await loadBooking(id);
    if (b.provider_id !== prov.id) fail(403, 'This job is not assigned to you');
    return { b: b, prov: prov };
  }
  // Has this side accepted the safety notice for this booking? If the table is missing (migration not run) the gate is off.
  async function hasSafetyAck(bookingId, role) {
    const { data, error } = await db.from('svc_safety_acks').select('version').eq('booking_id', bookingId).eq('role', role).maybeSingle();
    if (error) { if (!/svc_safety_acks/.test(error.message || '')) console.error('safety ack lookup:', error.message); return true; }
    return !!data;
  }
  async function recordSafetyAck(b, role, user, req) {
    if (req.body.accepted !== true) fail(400, 'Please tick the box to confirm you have read and accepted this.');
    if (AFTER_PAY.indexOf(b.status) === -1 || b.status === 'REFUNDED') fail(400, 'Contact details are only released after payment.');
    const up = await db.from('svc_safety_acks').upsert([{ booking_id: b.id, role: role, user_id: user.id, version: safety.VERSION, accepted_at: new Date().toISOString(), ip: String(req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim().slice(0, 64) || null }], { onConflict: 'booking_id,role' });
    if (up.error) { console.error('safety ack save:', up.error.message); fail(500, 'Could not save. Please try again.'); }
    await core.audit(user.id, role, 'safety_ack', 'booking', b.id, { version: safety.VERSION });
  }
  async function notifyCustomer(b, type, title, msg) { await core.notify(b.customer_id, 'customer', b.id, type, title, msg, { ref: b.ref }); }
  async function notifyAdmin(b, type, title, msg) { await core.notify(null, 'admin', b ? b.id : null, type, title, msg, { ref: b ? b.ref : '' }); }

  // ───────── views (what each party is allowed to see) ─────────
  async function customerView(b) {
    const out = Object.assign({}, b);
    delete out.complete_code; delete out.customer_id;
    if (AFTER_PAY.indexOf(b.status) === -1 || b.status === 'REFUNDED') delete out.start_code;
    const photos = await core.signPaths([].concat(b.photo_paths || [], b.completion_photo_paths || [], b.before_photo_paths || []));
    out.photo_urls = (b.photo_paths || []).map(function (p) { return photos[p]; }).filter(Boolean);
    out.before_photo_urls = (b.before_photo_paths || []).map(function (p) { return photos[p]; }).filter(Boolean);
    out.completion_photo_urls = (b.completion_photo_paths || []).map(function (p) { return photos[p]; }).filter(Boolean);
    if (b.provider_id) {
      const { data: p } = await db.from('svc_providers').select('business_name, full_name, phone, rating_avg, rating_count, jobs_completed, team_size').eq('id', b.provider_id).maybeSingle();
      if (p) {
        out.provider = { business_name: p.business_name, name: p.full_name, rating_avg: p.rating_avg, rating_count: p.rating_count, jobs_completed: p.jobs_completed, team_size: p.team_size,
          phone: AFTER_PAY.indexOf(b.status) !== -1 ? p.phone : null };
      }
      if (b.vehicle_id) {
        const { data: v } = await db.from('svc_provider_vehicles').select('vehicle_type, plate_number, capacity_kg').eq('id', b.vehicle_id).maybeSingle();
        out.vehicle = v ? { vehicle_type: v.vehicle_type, capacity_kg: v.capacity_kg, plate_number: AFTER_PAY.indexOf(b.status) !== -1 ? v.plate_number : null } : null;
      }
    }
    // An unpaid booking the customer cancelled can be reopened until its date.
    out.can_reopen = false;
    if (b.status === 'CANCELLED' && b.cancelled_by === 'customer' && String(b.scheduled_date).slice(0, 10) >= new Date().toISOString().slice(0, 10)) {
      const { count } = await db.from('svc_payments').select('id', { count: 'exact', head: true }).eq('booking_id', b.id).in('status', ['paid', 'partially_refunded', 'refunded']);
      out.can_reopen = !count;
    }
    if (b.pricing_mode === 'quote' && b.status === 'MATCHING') {
      const { data: qs } = await db.from('svc_booking_quotes').select('id, amount, message, eta, status, provider_id, created_at').eq('booking_id', b.id).eq('status', 'submitted');
      const ids = (qs || []).map(function (q) { return q.provider_id; });
      const provs = {};
      if (ids.length) {
        const { data: ps } = await db.from('svc_providers').select('id, business_name, full_name, rating_avg, rating_count, jobs_completed').in('id', ids);
        (ps || []).forEach(function (p) { provs[p.id] = p; });
      }
      out.quotes = (qs || []).map(function (q) { const p = provs[q.provider_id] || {}; return { id: q.id, amount: q.amount, message: q.message, eta: q.eta,
        provider: { id: q.provider_id, business_name: p.business_name, name: p.full_name, rating_avg: p.rating_avg, rating_count: p.rating_count, jobs_completed: p.jobs_completed } }; });
    }
    if (b.status === 'MATCHING') {
      const { count } = await db.from('svc_booking_offers').select('id', { count: 'exact', head: true }).eq('booking_id', b.id).eq('status', 'offered').gt('expires_at', new Date().toISOString());
      out.open_offers = count || 0;
    }
    const { data: pay } = await db.from('svc_payments').select('status, amount, paid_at, refunded_amount').eq('booking_id', b.id).order('created_at', { ascending: false }).limit(1).maybeSingle();
    out.payment = pay || null;
    const s0 = await core.settings();
    out.service_fee = pay && pay.status !== 'failed' && pay.status !== 'pending' ? Math.max(0, Number(pay.amount) - Number(b.agreed_amount || 0)) : core.feeFor(s0, core.curOf(b));
    out.total_due = b.agreed_amount ? Number(b.agreed_amount) + core.feeFor(s0, core.curOf(b)) : null;
    out.currency = core.curOf(b);
    const { data: hist } = await db.from('svc_status_history').select('to_status, note, actor_type, created_at').eq('booking_id', b.id).order('id');
    out.history = hist || [];
    out.safety_required = false;
    if (b.provider_id && AFTER_PAY.indexOf(b.status) !== -1 && b.status !== 'REFUNDED' && out.provider && !(await hasSafetyAck(b.id, 'customer'))) { out.safety_required = true; out.provider.phone = null; }
    const { data: rv } = await db.from('svc_reviews').select('rating, comment').eq('booking_id', b.id).maybeSingle();
    out.review = rv || null;
    const { data: dp } = await db.from('svc_disputes').select('id, status, reason, resolution_note').eq('booking_id', b.id).order('created_at', { ascending: false }).limit(1).maybeSingle();
    out.dispute = dp || null;
    return out;
  }
  // The provider sees the area only until the customer has paid; then the exact address and contact.
  async function providerView(b, prov, offer) {
    const s = await core.settings();
    const paid = AFTER_PAY.indexOf(b.status) !== -1 && b.provider_id === prov.id;
    const out = { id: b.id, ref: b.ref, category_id: b.category_id, subcategory_code: b.subcategory_code, status: b.status, pricing_mode: b.pricing_mode,
      city: b.city, state: b.state, scheduled_date: b.scheduled_date, scheduled_time: b.scheduled_time, details: b.details, distance_km: b.distance_km,
      agreed_amount: b.agreed_amount, created_at: b.created_at };
    if (offer) { out.offer = { id: offer.id, status: offer.status, distance_km: offer.distance_km, proposed_amount: offer.proposed_amount, expires_at: offer.expires_at,
      proposed_earnings: offer.proposed_amount ? Math.round(offer.proposed_amount * (1 - s.commission_pct / 100)) : null }; }
    if (b.provider_id === prov.id && b.agreed_amount) out.earnings = Math.round(Number(b.agreed_amount) * (1 - s.commission_pct / 100) * 100) / 100;
    out.safety_required = false;
    if (paid && b.status !== 'REFUNDED' && !(await hasSafetyAck(b.id, 'provider'))) out.safety_required = true;
    if (paid && !out.safety_required) {
      out.address = b.address; out.lat = b.lat; out.lng = b.lng; out.dest_address = b.dest_address; out.dest_lat = b.dest_lat; out.dest_lng = b.dest_lng;
      const { data: cp } = await db.from('profiles').select('full_name, phone').eq('id', b.customer_id).maybeSingle();
      out.customer = { name: b.contact_name || (cp && cp.full_name), phone: b.contact_phone || (cp && cp.phone) };   // contact given on the booking, revealed only now
    }
    // The customer's job photos describe the work, not who or where they are, so the provider sees them from the first offer.
    if ((b.photo_paths || []).length) {
      const urls = await core.signPaths(b.photo_paths);
      out.photo_urls = b.photo_paths.map(function (p) { return urls[p]; }).filter(Boolean);
    }
    return out;
  }

  // ───────── catalogue ─────────
  app.get(base + '/catalog', wrap(async function (req, res) {
    const s = await core.settings();
    const [c, sc, v] = await Promise.all([
      db.from('svc_categories').select('*').eq('active', true).order('sort'),
      db.from('svc_subcategories').select('*').eq('active', true).order('sort'),
      db.from('svc_vehicle_types').select('*').eq('active', true).order('rank'),
    ]);
    res.json({ enabled: s.enabled, booking_fee: s.booking_fee, booking_fee_gh: s.booking_fee_gh, min_payout: s.min_payout, min_payout_gh: s.min_payout_gh, pilot_cities: s.pilot_cities, accept_window_minutes: s.accept_window_minutes, cancel_policy: s.cancel_policy,
      categories: c.data || [], subcategories: sc.data || [], vehicle_types: v.data || [],
      price_bands: { moving: pick(s.price_rules.moving, ['min_per_km', 'max_per_km']), cleaning: pick(s.price_rules.cleaning, ['min_per_room', 'max_per_room']), fumigation: pick(s.price_rules.fumigation, ['min_per_room', 'max_per_room']) },
      price_bands_gh: (function () { const R = L.rules(Object.assign({ __currency: 'GHS' }, s.price_rules_gh)); return { moving: pick(R.moving, ['min_per_km', 'max_per_km']), cleaning: pick(R.cleaning, ['min_per_room', 'max_per_room']), fumigation: pick(R.fumigation, ['min_per_room', 'max_per_room']) }; })() });
  }));
  // Ghana payout choices: mobile money (codes Flutterwave uses for GHS transfers) plus the Ghana bank list, cached for a day.
  let ghBanks = null, ghBanksAt = 0;
  app.get(base + '/payout-options/gh', wrap(async function (req, res) {
    if (!ghBanks || Date.now() - ghBanksAt > 86400000) {
      let banks = [];
      try { const r = await core.flwCall('GET', '/banks/GH'); if (r.ok && Array.isArray(r.json.data)) banks = r.json.data.map(function (x) { return { code: String(x.code), name: x.name }; }); } catch (e) { /* mobile money still works */ }
      ghBanks = banks; ghBanksAt = banks.length ? Date.now() : 0;
    }
    res.json({ mobile_money: [{ code: 'MTN', name: 'MTN Mobile Money' }, { code: 'VDF', name: 'Vodafone Cash' }, { code: 'ATL', name: 'AirtelTigo Money' }], banks: ghBanks || [] });
  }));
  // Which states and cities have at least one verified provider, so the app can say "not yet available in your state".
  app.get(base + '/coverage', wrap(async function (req, res) {
    const { data } = await db.from('svc_providers').select('category_id, svc_provider_areas(state, city)').eq('status', 'verified');
    const out = [];
    (data || []).forEach(function (p) { (p.svc_provider_areas || []).forEach(function (a) { out.push({ category_id: p.category_id, state: a.state || '', city: a.city || '' }); }); });
    res.set('Cache-Control', 'public, max-age=60').json({ coverage: out });
  }));
  function pick(o, keys) { const r = {}; keys.forEach(function (k) { if (o && o[k] !== undefined) r[k] = o[k]; }); return r; }

  // ───────── files ─────────
  const MIME = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'application/pdf': 'pdf' };
  app.post(base + '/upload', writeLimit, upload.single('file'), wrap(async function (req, res) {
    const user = await userFrom(req);
    if (!req.file) fail(400, 'No file received');
    const ext = MIME[req.file.mimetype];
    if (!ext) fail(400, 'Only JPG, PNG, WEBP or PDF files are allowed');
    const purpose = pickEnum(req.body.purpose, ['doc', 'vehicle', 'booking', 'job', 'dispute', 'portfolio']) || 'doc';
    if (purpose === 'portfolio' && ext === 'pdf') fail(400, 'Work photos must be JPG, PNG or WEBP images');
    const path = user.id + '/' + purpose + '/' + Date.now() + '_' + Math.random().toString(36).slice(2, 8) + '.' + ext;
    const { error } = await db.storage.from(core.BUCKET).upload(path, req.file.buffer, { contentType: req.file.mimetype, upsert: false });
    if (error) { console.error('svc upload failed:', error.message); fail(500, 'Upload failed. Make sure the "' + core.BUCKET + '" storage bucket exists.'); }
    const signed = await core.signPaths([path], 3600);
    res.json({ path: path, url: signed[path] || null });
  }));
  const ownsPaths = function (user, paths) { return (paths || []).every(function (p) { return typeof p === 'string' && p.indexOf(user.id + '/') === 0 && p.indexOf('..') === -1; }); };

  // ───────── map search (OpenStreetMap Nominatim through the backend) + nearby radar ─────────
  // Public Nominatim allows ~1 request/second and asks apps to identify themselves. We queue requests, cache results and
  // send a generic app User-Agent. For heavy traffic point GEOCODER_URL at a paid/self-hosted Nominatim-compatible service.
  const geoCache = new Map();
  let geoQueue = Promise.resolve();
  function geoFetch(path) {
    const hit = geoCache.get(path);
    if (hit && Date.now() - hit.at < 24 * 3600 * 1000) return Promise.resolve(hit.data);
    const run = geoQueue.then(function () {
      return new Promise(function (r) { setTimeout(r, 1100); });
    }).then(function () {
      return fetch((process.env.GEOCODER_URL || 'https://nominatim.openstreetmap.org') + path, {
        headers: { 'User-Agent': process.env.GEOCODER_USER_AGENT || 'GetHome-Services/1.0 (+https://trygethome.online)', 'Accept-Language': 'en' },
      });
    }).then(function (r) {
      if (!r.ok) throw new HttpError(502, 'Map search is busy. Please try again in a moment.');
      return r.json();
    }).then(function (data) {
      if (geoCache.size > 500) geoCache.delete(geoCache.keys().next().value);
      geoCache.set(path, { at: Date.now(), data: data });
      return data;
    });
    geoQueue = run.catch(function () {});
    return run;
  }
  function place(x) {
    const a = x.address || {};
    const city = a.city || a.town || a.municipality || a.city_district || a.suburb || a.village || a.county || '';
    let state = a.state || '';
    if (/federal capital/i.test(state)) state = 'FCT';
    return { label: x.display_name, lat: Math.round(parseFloat(x.lat) * 1e6) / 1e6, lng: Math.round(parseFloat(x.lon) * 1e6) / 1e6, city: city, state: state, area: a.suburb || a.neighbourhood || a.city_district || '' };
  }
  const geoLimit = limiter(60 * 1000, 40, 'Too many map searches. Please wait a moment.');
  // A coverage area saved with only a state and city has no coordinates, so distance matching skips it. Find the centre of that city.
  async function cityCentre(city, state) {
    const ghana = L.currencyOfState(state) === 'GHS';
    const q = [city, state === 'FCT' ? 'Abuja' : state, ghana ? 'Ghana' : 'Nigeria'].filter(Boolean).join(', ');
    try {
      const data = await geoFetch('/search?format=jsonv2&limit=1&countrycodes=' + (ghana ? 'gh' : 'ng') + '&q=' + encodeURIComponent(q));
      const x = Array.isArray(data) ? data[0] : null;
      if (x && isFinite(parseFloat(x.lat))) return { lat: Math.round(parseFloat(x.lat) * 1e6) / 1e6, lng: Math.round(parseFloat(x.lon) * 1e6) / 1e6 };
    } catch (e) { /* leave it without coordinates; the city name still matches */ }
    return null;
  }
  async function fillAreaCoords(areas) {
    for (let i = 0; i < areas.length; i++) {
      const a = areas[i];
      if ((a.lat === null || a.lng === null) && a.city) { const c = await cityCentre(a.city, a.state); if (c) { a.lat = c.lat; a.lng = c.lng; } }
    }
    return areas;
  }
  app.get(base + '/geocode', geoLimit, wrap(async function (req, res) {
    await userFrom(req);
    const q = str(req.query.q, 150);
    if (!q || q.length < 3) fail(400, 'Type at least 3 characters');
    const want = String(req.query.country || '').toLowerCase();
    const cc = want === 'ng' || want === 'gh' ? want : 'ng,gh';      // Nigeria and Ghana, or just the one the customer chose
    const data = await geoFetch('/search?format=jsonv2&addressdetails=1&limit=6&countrycodes=' + cc + '&q=' + encodeURIComponent(q));
    res.json((Array.isArray(data) ? data : []).filter(function (x) { return isFinite(parseFloat(x.lat)); }).map(place));
  }));
  app.get(base + '/reverse', geoLimit, wrap(async function (req, res) {
    await userFrom(req);
    const lat = num(req.query.lat, -90, 90), lng = num(req.query.lng, -180, 180);
    if (lat === null || lng === null) fail(400, 'Invalid location');
    const data = await geoFetch('/reverse?format=jsonv2&addressdetails=1&zoom=18&lat=' + lat.toFixed(5) + '&lon=' + lng.toFixed(5));
    res.json(data && data.lat ? place(data) : { label: '', lat: lat, lng: lng, city: '', state: '', area: '' });
  }));

  // Real, currently-available providers around a point, for the radar. Only approximate distance and compass direction are sent
  // (never exact coordinates), and only verified providers that are online and whose own coverage reaches the point.
  app.get(base + '/nearby', limiter(60 * 1000, 30, 'Too many requests. Please slow down.'), wrap(async function (req, res) {
    await userFrom(req);
    const category = pickEnum(req.query.category, CATS);
    const lat = num(req.query.lat, -90, 90), lng = num(req.query.lng, -180, 180);
    if (!category || lat === null || lng === null) fail(400, 'Choose a service and a location');
    const s = await core.settings();
    const radius = Math.min(s.radius_steps[s.radius_steps.length - 1], num(req.query.radius, 1, 200) || s.radius_steps[s.radius_steps.length - 1]);
    const { data } = await db.from('svc_providers')
      .select('id, business_name, full_name, rating_avg, rating_count, jobs_completed, svc_provider_areas(id, lat, lng, radius_km, city, state)')
      .eq('category_id', category).eq('status', 'verified').eq('is_online', true).limit(500);
    // Repair areas that were saved without coordinates (a few per scan; results are cached and saved).
    let repairs = 0;
    for (const p of (data || [])) {
      for (const a of (p.svc_provider_areas || [])) {
        if ((a.lat === null || a.lng === null) && repairs < 3 && a.city) {
          repairs++;
          const c = await cityCentre(a.city, a.state);
          if (c) { a.lat = c.lat; a.lng = c.lng; await db.from('svc_provider_areas').update({ lat: c.lat, lng: c.lng }).eq('id', a.id); }
        }
      }
    }
    const found = [];
    const wantState = L.stateKey(req.query.state);
    (data || []).forEach(function (p) {
      let best = null, inState = null;
      (p.svc_provider_areas || []).forEach(function (a) {
        const d = L.haversineKm(lat, lng, a.lat, a.lng);
        if (d !== null && d <= Number(a.radius_km) && d <= radius && (!best || d < best.d)) best = { d: d, a: a };
        // Same state counts too (also states a provider travels to), even beyond the search radius or without coordinates.
        if (wantState && L.stateKey(a.state) === wantState && (!inState || (d !== null && (inState.d === null || d < inState.d)))) inState = { d: d, a: a };
      });
      const pick = best || inState;
      if (!pick) return;
      const brg = pick.a.lat !== null && pick.a.lat !== undefined ? L.bearingDeg(lat, lng, pick.a.lat, pick.a.lng) : null;
      const dist = pick.d === null ? radius * 0.85 : pick.d;
      found.push({ id: p.id, name: p.business_name || String(p.full_name || 'Provider').split(' ')[0], distance_km: Math.round(dist * 2) / 2, bearing: brg === null ? (parseInt(String(p.id).replace(/\W/g, '').slice(0, 4), 16) % 36) * 10 : Math.round(brg / 10) * 10,
        in_state_only: !best, rating_avg: p.rating_avg, rating_count: p.rating_count, jobs_completed: p.jobs_completed });
    });
    found.sort(function (a, b) { return a.distance_km - b.distance_km; });
    res.json({ radius_km: radius, steps: s.radius_steps, count: found.length, providers: found.slice(0, 30) });
  }));

  // ───────── estimate + booking creation ─────────
  async function resolveRoute(category, body) {
    const lat = num(body.lat, -90, 90), lng = num(body.lng, -180, 180), dLat = num(body.dest_lat, -90, 90), dLng = num(body.dest_lng, -180, 180);
    let km = null, source = null;
    if (category === 'moving') {
      if (lat !== null && lng !== null && dLat !== null && dLng !== null) { km = L.roadDistanceKm(lat, lng, dLat, dLng); source = 'coordinates'; }
      else { km = num(body.distance_km, 0, 3000); source = 'entered'; }
    }
    return { lat: lat, lng: lng, dest_lat: dLat, dest_lng: dLng, distance_km: km, distance_source: source };
  }
  app.post(base + '/estimate', writeLimit, wrap(async function (req, res) {
    await userFrom(req);
    const category = pickEnum(req.body.category, CATS);
    if (!category) fail(400, 'Choose a service');
    if (QUOTE_CATS.indexOf(category) !== -1) {
      const sq = await core.settings(), curq = core.curOf({ state: req.body.state });
      return res.json({ currency: curq, quote_only: true, low: null, high: null, service_fee: core.feeFor(sq, curq), is_estimate: false, note: 'Providers send you a quotation after they see your details and photos. You compare and choose.' });
    }
    const details = cleanDetails(category, req.body.details);
    const route = await resolveRoute(category, req.body);
    if (category === 'moving' && route.distance_km === null) fail(400, 'Add the pickup and destination location, or enter the distance in km');
    const s = await core.settings();
    const vts = await core.vehicleTypes();
    const rank = category === 'moving' ? L.minVehicleRank(details, vts) : null;
    const veh = rank ? (vts.find(function (v) { return v.rank === rank; }) || {}).code : null;
    const cur = core.curOf({ state: req.body.state });
    const est = L.estimateRange(category, details, route.distance_km || 0, veh, core.rulesFor(s, cur));
    res.json({ currency: cur, low: est.low, high: est.high, service_fee: core.feeFor(s, cur), is_estimate: true, distance_km: route.distance_km, distance_source: route.distance_source, recommended_vehicle: veh,
      note: 'This is an estimate. The confirmed price is shown once a provider accepts or quotes.' });
  }));

  // What the provider-matching and pricing need from the request, without creating a booking.
  async function draftBooking(body, s) {
    const category = pickEnum(body.category, CATS);
    if (!category) fail(400, 'Choose a service');
    if (QUOTE_CATS.indexOf(category) !== -1) fail(400, 'This service is priced by quotation. Request quotations instead.');
    const sub = str(body.subcategory_code, 60);
    if (!sub) fail(400, 'Choose the type of service');
    const details = cleanDetails(category, body.details);
    const route = await resolveRoute(category, body);
    if (category === 'moving' && route.distance_km === null) fail(400, 'Add the pickup and destination location, or enter the distance in km');
    if (route.lat === null && !str(body.city, 80)) fail(400, 'Add the service location');
    const date = /^\d{4}-\d{2}-\d{2}$/.test(body.scheduled_date || '') ? body.scheduled_date : new Date(Date.now() + 86400000).toISOString().slice(0, 10);
    return { id: null, category_id: category, subcategory_code: sub, city: str(body.city, 80), state: str(body.state, 80), address: str(body.address, 300), lat: route.lat, lng: route.lng,
      dest_address: category === 'moving' ? str(body.dest_address, 300) : null, dest_lat: route.dest_lat, dest_lng: route.dest_lng, distance_km: route.distance_km,
      pickup_area: str(body.pickup_area, 120), dest_area: category === 'moving' ? str(body.dest_area, 120) : null,
      scheduled_date: date, scheduled_time: /^\d{1,2}:\d{2}$/.test(body.scheduled_time || '') ? body.scheduled_time : null, details: details };
  }
  function publicOption(o, fee) {
    return { provider_id: o.provider_id, vehicle_id: o.vehicle_id, vehicle_type: o.vehicle_type, name: o.name, rating_avg: o.rating_avg, rating_count: o.rating_count, jobs_completed: o.jobs_completed,
      team_size: o.team_size, distance_km: o.distance_km, price: o.price, service_fee: fee, total: o.price + fee, breakdown: o.breakdown, route_price: o.route_price, best: !!o.best, unavailable: (o.unavailable || []).map(function (u) { return u.label; }) };
  }
  // Compare providers: each one's own price for this exact job. The cheapest is marked best; the customer chooses.
  app.post(base + '/options', writeLimit, wrap(async function (req, res) {
    await userFrom(req);
    const s = await core.settings();
    const draft = await draftBooking(req.body, s);
    const opts = await core.priceOptions(draft);
    const cur = core.curOf(draft), fee = core.feeFor(s, cur);
    res.json({ currency: cur, service_fee: fee, count: opts.length, options: opts.map(function (o) { return publicOption(o, fee); }) });
  }));
  // Same, for an existing booking whose chosen provider could not do it.
  app.get(base + '/bookings/:id/options', wrap(async function (req, res) {
    const user = await userFrom(req);
    const b = await ownBooking(user, req.params.id);
    if (b.status !== 'MATCHING' || b.pricing_mode !== 'instant') fail(400, 'This booking is not waiting for a provider choice');
    const s = await core.settings();
    const { data: prior } = await db.from('svc_booking_offers').select('provider_id').eq('booking_id', b.id);
    const opts = await core.priceOptions(b, new Set((prior || []).map(function (o) { return o.provider_id; })));
    const cur = core.curOf(b), fee = core.feeFor(s, cur);
    res.json({ currency: cur, service_fee: fee, count: opts.length, options: opts.map(function (o) { return publicOption(o, fee); }) });
  }));
  app.post(base + '/bookings/:id/choose', writeLimit, wrap(async function (req, res) {
    const user = await userFrom(req);
    const b = await ownBooking(user, req.params.id);
    if (b.status !== 'MATCHING' || b.pricing_mode !== 'instant') fail(400, 'This booking is not waiting for a provider choice');
    const { count } = await db.from('svc_booking_offers').select('id', { count: 'exact', head: true }).eq('booking_id', b.id).eq('status', 'offered').gt('expires_at', new Date().toISOString());
    if (count) fail(409, 'Your chosen provider is still deciding. Please wait for their reply.');
    const { data: prior } = await db.from('svc_booking_offers').select('provider_id').eq('booking_id', b.id);
    const opts = await core.priceOptions(b, new Set((prior || []).map(function (o) { return o.provider_id; })));
    const pick = opts.find(function (o) { return o.provider_id === req.body.provider_id && (o.vehicle_id || null) === (req.body.vehicle_id || null); });
    if (!pick) fail(409, 'That provider is no longer available. Please choose again.');
    await core.dispatchTo(b.id, pick);
    res.json({ success: true });
  }));

  async function newRef() {
    for (let i = 0; i < 6; i++) {
      const ref = 'GHS-' + Math.random().toString(36).slice(2, 8).toUpperCase();
      const { data } = await db.from('svc_bookings').select('id').eq('ref', ref).maybeSingle();
      if (!data) return ref;
    }
    return 'GHS-' + Date.now().toString(36).toUpperCase();
  }
  app.post(base + '/bookings', bookLimit, wrap(async function (req, res) {
    const user = await userFrom(req);
    const s = await core.settings();
    if (!s.enabled) fail(503, 'GetHome Services is not taking bookings right now.');
    const category = pickEnum(req.body.category, CATS);
    if (!category) fail(400, 'Choose a service');
    const sub = str(req.body.subcategory_code, 60);
    const { data: subRow } = await db.from('svc_subcategories').select('code').eq('code', sub).eq('category_id', category).eq('active', true).maybeSingle();
    if (!subRow) fail(400, 'Choose the type of ' + category + ' service you need');
    const city = str(req.body.city, 80), address = str(req.body.address, 300);
    if (!city || !address) fail(400, 'Enter the service location (city and address)');
    if (s.pilot_cities.length && !inPilot(s.pilot_cities, [city, req.body.state, address].join(' '))) {
      fail(400, 'GetHome Services is currently available in: ' + s.pilot_cities.map(function (c) { return c.charAt(0).toUpperCase() + c.slice(1); }).join(', ') + '. We are expanding soon.');
    }
    const contactName = str(req.body.contact_name, 100), contactPhone = cleanPhone(req.body.contact_phone);
    if (!contactName) fail(400, 'Enter the name the provider should ask for');
    if (!contactPhone) fail(400, 'Enter a phone number the provider can call (shared only after you pay)');
    const date = str(req.body.scheduled_date, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date || '')) fail(400, 'Choose a date');
    const today = new Date(Date.now() + 3600000).toISOString().slice(0, 10);            // Nigeria is UTC+1
    if (date < today) fail(400, 'The date cannot be in the past');
    if (date > new Date(Date.now() + 180 * 86400000).toISOString().slice(0, 10)) fail(400, 'Bookings can be made up to 6 months ahead');
    const time = /^\d{1,2}:\d{2}$/.test(req.body.scheduled_time || '') ? req.body.scheduled_time : null;
    if (category === 'moving' && !str(req.body.dest_address, 300)) fail(400, 'Enter the destination address');
    const photos = Array.isArray(req.body.photo_paths) ? req.body.photo_paths.slice(0, 8) : [];
    if (!ownsPaths(user, photos)) fail(400, 'Invalid photo');
    const details = cleanDetails(category, req.body.details);
    if (category === 'moving' && details.move_kind === 'goods' && !details.items) fail(400, 'Tell us what goods or materials you are moving');
    const route = await resolveRoute(category, req.body);
    if (category === 'moving' && route.distance_km === null) fail(400, 'Add the pickup and destination location, or enter the distance in km');
    const mode = (req.body.pricing_mode === 'quote' || QUOTE_CATS.indexOf(category) !== -1) ? 'quote' : 'instant';
    let chosen = null;
    if (mode === 'instant' && req.body.provider_id) {
      const draft = Object.assign(await draftBooking(Object.assign({}, req.body, { city: city, address: address, scheduled_date: date }), s), { scheduled_date: date });
      const opts = await core.priceOptions(draft);
      chosen = opts.find(function (o) { return o.provider_id === req.body.provider_id && (o.vehicle_id || null) === (req.body.vehicle_id || null); }) || null;
      if (!chosen) fail(409, 'That provider is no longer available. Please compare providers again and choose one.');
    }
    const vts = await core.vehicleTypes();
    const rank = category === 'moving' ? L.minVehicleRank(details, vts) : null;
    const est = QUOTE_CATS.indexOf(category) !== -1 ? { low: null, high: null } : L.estimateRange(category, details, route.distance_km || 0, rank ? (vts.find(function (v) { return v.rank === rank; }) || {}).code : null, core.rulesFor(s, core.curOf({ state: req.body.state })));
    const row = {
      ref: await newRef(), customer_id: user.id, category_id: category, subcategory_code: sub, status: 'REQUESTED', pricing_mode: mode,
      state: str(req.body.state, 80), city: city, address: address, lat: route.lat, lng: route.lng,
      dest_address: category === 'moving' ? str(req.body.dest_address, 300) : null, dest_lat: route.dest_lat, dest_lng: route.dest_lng, distance_km: route.distance_km,
      contact_name: contactName, contact_phone: contactPhone, pickup_area: str(req.body.pickup_area, 120), dest_area: category === 'moving' ? str(req.body.dest_area, 120) : null, scheduled_date: date, scheduled_time: time, details: details, photo_paths: photos, estimate_low: est.low, estimate_high: est.high,
    };
    const ins = await db.from('svc_bookings').insert([row]).select().single();
    if (ins.error) { console.error('svc booking insert failed:', ins.error.message); fail(500, 'Could not create the booking'); }
    await core.history(ins.data.id, null, 'REQUESTED', 'customer', user.id, 'Booking submitted');
    await notifyCustomer(ins.data, 'booking_submitted', 'Booking submitted: ' + ins.data.ref, 'We are finding available providers near you for booking ' + ins.data.ref + '.');
    let r = { matched: 0 };
    try { r = chosen ? await core.dispatchTo(ins.data.id, chosen) : await core.dispatch(ins.data.id); } catch (e) { console.error('svc dispatch failed:', e.message); }
    const { data: fresh } = await db.from('svc_bookings').select('*').eq('id', ins.data.id).single();
    res.status(201).json({ booking: await customerView(fresh), matched: r.matched });
  }));

  // ───────── customer: read / act ─────────
  app.get(base + '/bookings', wrap(async function (req, res) {
    const user = await userFrom(req);
    const { data } = await db.from('svc_bookings').select('id, ref, category_id, subcategory_code, status, pricing_mode, city, scheduled_date, scheduled_time, agreed_amount, estimate_low, estimate_high, created_at')
      .eq('customer_id', user.id).order('created_at', { ascending: false }).limit(100);
    res.json(data || []);
  }));
  app.get(base + '/bookings/:id', wrap(async function (req, res) {
    const user = await userFrom(req);
    res.json(await customerView(await ownBooking(user, req.params.id)));
  }));
  // Safety notice text (country-aware emergency numbers) and acceptance. Contact details stay hidden until the viewer accepts.
  app.get(base + '/safety-notice', wrap(async function (req, res) {
    const user = await userFrom(req);
    const role = req.query.role === 'provider' ? 'provider' : 'customer';
    const b = role === 'provider' ? (await providerBooking(user, req.query.booking_id, req.query.provider_id)).b : await ownBooking(user, req.query.booking_id);
    res.json(safety.notice(role, core.curOf(b) === 'GHS' ? 'GH' : 'NG'));
  }));
  app.post(base + '/bookings/:id/safety-ack', writeLimit, wrap(async function (req, res) {
    const user = await userFrom(req);
    const b = await ownBooking(user, req.params.id);
    await recordSafetyAck(b, 'customer', user, req);
    res.json(await customerView(b));
  }));
  app.post(base + '/jobs/:id/safety-ack', writeLimit, wrap(async function (req, res) {
    const user = await userFrom(req);
    const { b, prov } = await providerBooking(user, req.params.id, req.body.provider_id);
    await recordSafetyAck(b, 'provider', user, req);
    res.json(await providerView(b, prov));
  }));
  app.post(base + '/bookings/:id/cancel', writeLimit, wrap(async function (req, res) {
    const user = await userFrom(req);
    const b = await ownBooking(user, req.params.id);
    if (['CANCELLED', 'REFUNDED', 'REJECTED', 'SETTLED', 'SETTLEMENT_PENDING', 'COMPLETED', 'DISPUTED'].indexOf(b.status) !== -1) fail(400, 'This booking can no longer be cancelled');
    const r = await core.cancelBooking(b, 'customer', user.id, str(req.body.reason, 300), false);
    if (r.error) fail(400, r.error);
    await notifyAdmin(b, 'booking_cancelled', 'Booking cancelled: ' + b.ref, 'Customer cancelled ' + b.ref + '.');
    res.json(r);
  }));
  // Customer changed their mind after cancelling: reopen an unpaid booking and carry on to payment.
  // Allowed when the customer cancelled it themselves, nothing was paid or refunded, and the date has not passed.
  app.post(base + '/bookings/:id/reopen', writeLimit, wrap(async function (req, res) {
    const user = await userFrom(req);
    const b = await ownBooking(user, req.params.id);
    if (b.status !== 'CANCELLED' || b.cancelled_by !== 'customer') fail(400, 'This booking cannot be reopened');
    if (String(b.scheduled_date).slice(0, 10) < new Date().toISOString().slice(0, 10)) fail(400, 'The booking date has passed. Please make a new booking.');
    const { count: paidCount } = await db.from('svc_payments').select('id', { count: 'exact', head: true }).eq('booking_id', b.id).in('status', ['paid', 'partially_refunded', 'refunded']);
    if (paidCount) fail(400, 'This booking was paid and refunded. Please make a new booking.');
    const clear = { cancel_reason: null, cancelled_by: null, cancelled_at: null, offer_expires_at: null };
    // Same provider and price, if they are still verified and free that day.
    let keep = false;
    if (b.provider_id && Number(b.agreed_amount) > 0) {
      const { data: prov } = await db.from('svc_providers').select('id, user_id, status, max_jobs_per_day').eq('id', b.provider_id).maybeSingle();
      if (prov && prov.status === 'verified') {
        const { count: jobs } = await db.from('svc_bookings').select('id', { count: 'exact', head: true }).eq('provider_id', prov.id)
          .eq('scheduled_date', b.scheduled_date).in('status', core.ACTIVE_JOB).neq('id', b.id);
        keep = (jobs || 0) < (prov.max_jobs_per_day || 1);
      }
      if (keep) {
        const row = await core.transition(b.id, 'CANCELLED', 'PROVIDER_ACCEPTED', 'customer', user.id, clear, 'Customer reopened the booking');
        if (!row) fail(409, 'This booking just changed. Please refresh.');
        await core.notify(prov.user_id, 'provider', b.id, 'booking_reopened', 'Booking back on: ' + b.ref,
          'The customer reopened booking ' + b.ref + ' for ' + String(b.scheduled_date).slice(0, 10) + ' at the same price. You will be notified when they pay.', { ref: b.ref });
        await notifyAdmin(b, 'booking_reopened', 'Booking reopened: ' + b.ref, 'Customer reopened ' + b.ref + ' with the same provider.');
        return res.json({ success: true, status: 'PROVIDER_ACCEPTED' });
      }
    }
    // Provider no longer available (or none yet): search again.
    const row = await core.transition(b.id, 'CANCELLED', 'MATCHING', 'customer', user.id, Object.assign({ provider_id: null, vehicle_id: null, agreed_amount: null, search_round: 0 }, clear), 'Customer reopened the booking');
    if (!row) fail(409, 'This booking just changed. Please refresh.');
    await db.from('svc_booking_offers').delete().eq('booking_id', b.id).in('status', ['rejected', 'expired', 'withdrawn']);
    await notifyAdmin(b, 'booking_reopened', 'Booking reopened: ' + b.ref, 'Customer reopened ' + b.ref + '. Searching for a provider again.');
    if (b.preferred_provider_id) await core.chosenProviderFailed(row, 'Your booking is open again. The provider you chose before is not available that day.');
    else { try { await core.dispatch(b.id); } catch (e) { console.error('svc dispatch failed:', e.message); } }
    res.json({ success: true, status: 'MATCHING' });
  }));
  // Customer did not like the provider that accepted: go back to matching without them.
  app.post(base + '/bookings/:id/decline-provider', writeLimit, wrap(async function (req, res) {
    const user = await userFrom(req);
    const b = await ownBooking(user, req.params.id);
    if (['PROVIDER_ACCEPTED', 'PAYMENT_PENDING'].indexOf(b.status) === -1) fail(400, 'Nothing to decline');
    const prevProvider = b.provider_id;
    const row = await core.transition(b.id, b.status, b.status === 'PROVIDER_ACCEPTED' ? 'MATCHING' : 'PROVIDER_ACCEPTED', 'customer', user.id, {}, 'Customer declined provider');
    if (!row) fail(409, 'Please refresh');
    if (b.status === 'PAYMENT_PENDING') await core.transition(b.id, 'PROVIDER_ACCEPTED', 'MATCHING', 'customer', user.id, {}, 'Customer declined provider');
    await db.from('svc_bookings').update({ provider_id: null, vehicle_id: null, agreed_amount: null, offer_expires_at: null }).eq('id', b.id);
    if (prevProvider) await db.from('svc_booking_offers').update({ status: 'rejected' }).eq('booking_id', b.id).eq('provider_id', prevProvider);
    if (b.preferred_provider_id) await core.chosenProviderFailed(b, 'You chose to look at other providers.');   // the customer picks again, nothing is auto-assigned
    else await core.dispatch(b.id);
    res.json({ success: true });
  }));
  app.post(base + '/bookings/:id/retry', writeLimit, wrap(async function (req, res) {
    const user = await userFrom(req);
    const b = await ownBooking(user, req.params.id);
    if (b.status !== 'MATCHING') fail(400, 'This booking is not searching');
    const { count } = await db.from('svc_booking_offers').select('id', { count: 'exact', head: true }).eq('booking_id', b.id).in('status', ['offered', 'quoted']);
    if (count) fail(400, 'Providers are still being asked. Please wait for their reply.');
    const patch = {};
    if (req.body.pricing_mode === 'quote' || QUOTE_CATS.indexOf(b.category_id) !== -1) patch.pricing_mode = 'quote';
    if (/^\d{4}-\d{2}-\d{2}$/.test(req.body.scheduled_date || '') && req.body.scheduled_date >= new Date().toISOString().slice(0, 10)) patch.scheduled_date = req.body.scheduled_date;
    // a fresh search from the smallest radius: forget providers that already declined
    await db.from('svc_booking_offers').delete().eq('booking_id', b.id).in('status', ['rejected', 'expired', 'withdrawn']);
    await db.from('svc_bookings').update(Object.assign({ search_round: 0 }, patch)).eq('id', b.id);
    const r = await core.dispatch(b.id);
    res.json(r);
  }));
  app.post(base + '/bookings/:id/quotes/:qid/accept', writeLimit, wrap(async function (req, res) {
    const user = await userFrom(req);
    const b = await ownBooking(user, req.params.id);
    if (b.status !== 'MATCHING' || b.pricing_mode !== 'quote') fail(400, 'This booking is not waiting for a quotation choice');
    const { data: q } = await db.from('svc_booking_quotes').select('*').eq('id', req.params.qid).eq('booking_id', b.id).eq('status', 'submitted').maybeSingle();
    if (!q) fail(404, 'Quotation no longer available');
    const { data: won } = await db.from('svc_bookings').update({ provider_id: q.provider_id, vehicle_id: q.vehicle_id, agreed_amount: q.amount, status: 'PROVIDER_ACCEPTED', offer_expires_at: null, updated_at: new Date().toISOString() })
      .eq('id', b.id).eq('status', 'MATCHING').is('provider_id', null).select().maybeSingle();
    if (!won) fail(409, 'This booking was just updated. Please refresh.');
    await core.history(b.id, 'MATCHING', 'PROVIDER_ACCEPTED', 'customer', user.id, 'Quotation accepted');
    await db.from('svc_booking_quotes').update({ status: 'accepted' }).eq('id', q.id);
    await db.from('svc_booking_quotes').update({ status: 'declined' }).eq('booking_id', b.id).neq('id', q.id).eq('status', 'submitted');
    await db.from('svc_booking_offers').update({ status: 'accepted', responded_at: new Date().toISOString() }).eq('booking_id', b.id).eq('provider_id', q.provider_id);
    await db.from('svc_booking_offers').update({ status: 'withdrawn' }).eq('booking_id', b.id).neq('provider_id', q.provider_id).in('status', ['offered', 'quoted']);
    const { data: prov } = await db.from('svc_providers').select('user_id').eq('id', q.provider_id).maybeSingle();
    if (prov) await core.notify(prov.user_id, 'provider', b.id, 'booking_accepted', 'Your quotation was accepted: ' + b.ref, 'The customer accepted your quotation of ' + core.money(core.curOf(b), q.amount) + '. You will be notified when they pay.', { ref: b.ref });
    res.json({ success: true });
  }));
  app.post(base + '/bookings/:id/pay', writeLimit, wrap(async function (req, res) {
    const user = await userFrom(req);
    const b = await ownBooking(user, req.params.id);
    if (b.status === 'PROVIDER_ACCEPTED') {
      const row = await core.transition(b.id, 'PROVIDER_ACCEPTED', 'PAYMENT_PENDING', 'customer', user.id, {}, 'Customer confirmed price');
      if (!row) fail(409, 'This booking just changed. Please refresh.');
    } else if (b.status !== 'PAYMENT_PENDING') fail(400, 'This booking is not ready for payment');
    if (!(Number(b.agreed_amount) > 0)) fail(400, 'No confirmed price yet');
    const s = await core.settings();
    const cur = core.curOf(b), fee = core.feeFor(s, cur);
    const total = Math.round((Number(b.agreed_amount) + fee) * 100) / 100;      // price + GetHome service fee, shown to the customer first
    await db.from('svc_bookings').update({ booking_fee: fee }).eq('id', b.id);
    const link = await core.createPaymentLink(b, user, total);
    res.json(Object.assign({ job_price: Number(b.agreed_amount), service_fee: fee, total: total, currency: cur }, link));
  }));
  // Reconcile after returning from the payment page (covers a delayed webhook). Same idempotent handler.
  app.post(base + '/bookings/:id/verify-payment', writeLimit, wrap(async function (req, res) {
    const user = await userFrom(req);
    const b = await ownBooking(user, req.params.id);
    const { data: pays } = await db.from('svc_payments').select('reference').eq('booking_id', b.id).eq('status', 'pending').order('created_at', { ascending: false }).limit(3);
    const seen = { paid: false, failed: false, pending: false, mismatch: false };
    for (const p of pays || []) {
      const r = await core.flwCall('GET', '/transactions/verify_by_reference?tx_ref=' + encodeURIComponent(p.reference));
      const d = r.json && r.json.data;
      if (!r.ok || !d) { seen.pending = true; continue; }          // Flutterwave has no finished transaction for it yet
      const h = await core.handlePayment({ tx_ref: p.reference, status: d.status, amount: d.amount, currency: d.currency, id: d.id });
      if (h.mismatch) seen.mismatch = true;
      else if (h.paid || h.duplicate) seen.paid = true;
      else if (['failed', 'cancelled'].indexOf(String(d.status || '').toLowerCase()) !== -1) seen.failed = true;
      else seen.pending = true;
    }
    const fresh = await loadBooking(b.id);
    // One plain answer for the customer: paid / mismatch / pending / failed / none (no payment was started).
    const confirmed = ['PAYMENT_CONFIRMED', 'PROVIDER_EN_ROUTE', 'IN_PROGRESS', 'COMPLETED', 'SETTLEMENT_PENDING', 'SETTLED'].indexOf(fresh.status) !== -1;
    const outcome = confirmed || seen.paid ? 'paid' : seen.mismatch ? 'mismatch' : seen.pending ? 'pending' : seen.failed ? 'failed' : 'none';
    res.json({ status: fresh.status, outcome: outcome });
  }));
  app.post(base + '/bookings/:id/confirm', writeLimit, wrap(async function (req, res) {
    const user = await userFrom(req);
    const b = await ownBooking(user, req.params.id);
    if (b.status !== 'COMPLETED') fail(400, 'The provider has not marked this job complete yet');
    const ok = await core.settleBooking(b.id, 'customer');
    if (!ok) fail(409, 'This booking just changed. Please refresh.');
    res.json({ success: true });
  }));
  app.post(base + '/bookings/:id/review', writeLimit, wrap(async function (req, res) {
    const user = await userFrom(req);
    const b = await ownBooking(user, req.params.id);
    if (['SETTLEMENT_PENDING', 'SETTLED'].indexOf(b.status) === -1) fail(400, 'You can review a provider once the job is confirmed complete');
    const rating = int(req.body.rating, 1, 5);
    if (!rating) fail(400, 'Choose a rating from 1 to 5');
    const ins = await db.from('svc_reviews').insert([{ booking_id: b.id, provider_id: b.provider_id, customer_id: user.id, rating: rating, comment: str(req.body.comment, 1000) }]);
    if (ins.error) fail(409, 'You have already reviewed this job');
    const { data: all } = await db.from('svc_reviews').select('rating').eq('provider_id', b.provider_id);
    const n = (all || []).length, avg = n ? all.reduce(function (t, r) { return t + r.rating; }, 0) / n : 0;
    await db.from('svc_providers').update({ rating_avg: Math.round(avg * 100) / 100, rating_count: n }).eq('id', b.provider_id);
    const { data: prov } = await db.from('svc_providers').select('user_id').eq('id', b.provider_id).maybeSingle();
    if (prov) await core.notify(prov.user_id, 'provider', b.id, 'new_review', 'New review: ' + rating + ' stars', 'A customer rated booking ' + b.ref + ' ' + rating + '/5.', { ref: b.ref });
    res.json({ success: true });
  }));
  async function raiseDispute(user, b, role, body) {
    if (['PAYMENT_CONFIRMED', 'PROVIDER_EN_ROUTE', 'IN_PROGRESS', 'COMPLETED', 'SETTLEMENT_PENDING'].indexOf(b.status) === -1) fail(400, 'A problem can only be reported on a paid, active or just-finished job. Contact support for anything else.');
    const reason = str(body.reason, 200);
    if (!reason) fail(400, 'Tell us what went wrong');
    const photos = Array.isArray(body.photo_paths) ? body.photo_paths.slice(0, 8) : [];
    if (!ownsPaths(user, photos)) fail(400, 'Invalid photo');
    const row = await core.transition(b.id, b.status, 'DISPUTED', role, user.id, {}, reason);
    if (!row) fail(409, 'This booking just changed. Please refresh.');
    await db.from('svc_disputes').insert([{ booking_id: b.id, raised_by: user.id, raised_by_role: role, reason: reason, details: str(body.details, 3000), photo_paths: photos }]);
    await notifyAdmin(b, 'dispute_raised', 'Dispute raised: ' + b.ref, role + ' reported: ' + reason);
    return { success: true };
  }
  // Safety report: tell GetHome about the other party's conduct. Does NOT change the booking status or hold the payout.
  async function raiseSafetyReport(user, b, role, body) {
    if (AFTER_PAY.indexOf(b.status) === -1 || b.status === 'REFUNDED') fail(400, 'A safety concern can be reported once the booking is paid. For anything earlier, contact GetHome support.');
    const last = Math.max(new Date(String(b.scheduled_date).slice(0, 10) + 'T00:00:00Z').getTime() || 0, new Date(b.updated_at || 0).getTime() || 0);
    if (Date.now() - last > safety.REPORT_WINDOW_DAYS * 86400000) fail(400, 'Safety concerns can be reported up to ' + safety.REPORT_WINDOW_DAYS + ' days after the job. Please contact GetHome support.');
    const category = pickEnum(body.category, safety.REPORT_CATEGORIES.map(function (c) { return c.code; }));
    if (!category) fail(400, 'Choose what happened');
    const details = str(body.details, 3000);
    if (category === 'other' && !details) fail(400, 'Please describe what happened');
    const photos = Array.isArray(body.photo_paths) ? body.photo_paths.slice(0, 8) : [];
    if (!ownsPaths(user, photos)) fail(400, 'Invalid photo');
    const { count } = await db.from('svc_safety_reports').select('id', { count: 'exact', head: true }).eq('booking_id', b.id).eq('reporter_id', user.id);
    if ((count || 0) >= 5) fail(429, 'You have already sent several reports for this booking. The GetHome team will contact you.');
    let reportedUser = b.customer_id, reportedProvider = null;
    if (role === 'customer') { const { data: p } = await db.from('svc_providers').select('user_id').eq('id', b.provider_id).maybeSingle(); if (!p) fail(400, 'No provider is assigned to this booking'); reportedUser = p.user_id; reportedProvider = b.provider_id; }
    const ins = await db.from('svc_safety_reports').insert([{ booking_id: b.id, reporter_id: user.id, reporter_role: role, reported_user_id: reportedUser, reported_provider_id: reportedProvider, category: category, details: details, photo_paths: photos }]).select('id').single();
    if (ins.error) { console.error('safety report insert:', ins.error.message); fail(500, 'Could not send your report. Please try again or contact GetHome support.'); }
    await core.audit(user.id, role, 'safety_report', 'booking', b.id, { category: category, report_id: ins.data.id });
    await notifyAdmin(b, 'safety_report', 'SAFETY REPORT: ' + b.ref, 'A ' + role + ' reported a safety concern on booking ' + b.ref + ' (' + category.replace('_', ' ') + '). Review it in Safety reports now.');
    return { success: true, id: ins.data.id };
  }
  app.get(base + '/safety-report/categories', wrap(async function (req, res) { res.json({ window_days: safety.REPORT_WINDOW_DAYS, categories: safety.REPORT_CATEGORIES }); }));
  app.post(base + '/bookings/:id/safety-report', writeLimit, wrap(async function (req, res) {
    const user = await userFrom(req);
    res.status(201).json(await raiseSafetyReport(user, await ownBooking(user, req.params.id), 'customer', req.body));
  }));
  app.post(base + '/jobs/:id/safety-report', writeLimit, wrap(async function (req, res) {
    const user = await userFrom(req);
    const { b } = await providerBooking(user, req.params.id, req.body.provider_id);
    res.status(201).json(await raiseSafetyReport(user, b, 'provider', req.body));
  }));
  app.post(base + '/bookings/:id/dispute', writeLimit, wrap(async function (req, res) {
    const user = await userFrom(req);
    res.json(await raiseDispute(user, await ownBooking(user, req.params.id), 'customer', req.body));
  }));

  // messages (only between the customer and the accepted provider, plus admin)
  app.get(base + '/bookings/:id/messages', wrap(async function (req, res) {
    const user = await userFrom(req);
    const b = await loadBooking(req.params.id);
    let allowed = b.customer_id === user.id;
    if (!allowed && b.provider_id) { const { data: p } = await db.from('svc_providers').select('user_id').eq('id', b.provider_id).maybeSingle(); allowed = !!p && p.user_id === user.id; }
    if (!allowed) fail(404, 'Booking not found');
    const { data } = await db.from('svc_messages').select('id, sender_role, body, created_at').eq('booking_id', b.id).order('id');
    res.json(data || []);
  }));
  app.post(base + '/bookings/:id/messages', writeLimit, wrap(async function (req, res) {
    const user = await userFrom(req);
    const b = await loadBooking(req.params.id);
    let role = b.customer_id === user.id ? 'customer' : null, otherUser = null;
    if (b.provider_id) {
      const { data: p } = await db.from('svc_providers').select('user_id').eq('id', b.provider_id).maybeSingle();
      if (p && p.user_id === user.id) role = 'provider';
      if (role === 'customer' && p) otherUser = p.user_id;
    }
    if (role === 'provider') otherUser = b.customer_id;
    if (!role) fail(404, 'Booking not found');
    if (!b.provider_id || ['CANCELLED', 'REFUNDED', 'REJECTED'].indexOf(b.status) !== -1) fail(400, 'Messaging opens when a provider accepts and closes when the booking ends');
    const body = str(req.body.body, 1000);
    if (!body) fail(400, 'Write a message');
    await db.from('svc_messages').insert([{ booking_id: b.id, sender_id: user.id, sender_role: role, body: body }]);
    if (otherUser) await core.notify(otherUser, role === 'customer' ? 'provider' : 'customer', b.id, 'new_message', 'New message about ' + b.ref, body.slice(0, 140), { ref: b.ref });
    res.json({ success: true });
  }));
  app.get(base + '/bookings/:id/receipt', wrap(async function (req, res) {
    const user = await userFrom(req);
    const b = await ownBooking(user, req.params.id);
    const { data: pay } = await db.from('svc_payments').select('reference, amount, paid_at, refunded_amount').eq('booking_id', b.id).in('status', ['paid', 'partially_refunded', 'refunded']).limit(1).maybeSingle();
    if (!pay) fail(404, 'No payment found for this booking');
    const { data: p } = b.provider_id ? await db.from('svc_providers').select('business_name, full_name').eq('id', b.provider_id).maybeSingle() : { data: null };
    res.json({ company: 'GetHome Real Estate Ltd', product: 'GetHome Services', website: 'trygethome.online', phone: '+234 913 064 9368', booking_ref: b.ref, service: b.category_id + ' / ' + b.subcategory_code,
      date: b.scheduled_date, provider: p ? (p.business_name || p.full_name) : null, payment_reference: pay.reference, paid_at: pay.paid_at, amount_paid: pay.amount, refunded: pay.refunded_amount, status: b.status });
  }));

  // notifications (customer or provider; admins read theirs from the admin API)
  app.get(base + '/notifications', wrap(async function (req, res) {
    const user = await userFrom(req);
    const { data } = await db.from('svc_notifications').select('id, audience, booking_id, type, title, message, is_read, created_at').eq('user_id', user.id).order('created_at', { ascending: false }).limit(60);
    res.json(data || []);
  }));
  app.post(base + '/notifications/read', wrap(async function (req, res) {
    const user = await userFrom(req);
    await db.from('svc_notifications').update({ is_read: true }).eq('user_id', user.id).eq('is_read', false);
    res.json({ success: true });
  }));

  // ───────── rate advice for providers ─────────
  // What other verified providers charge, so a provider can price sensibly. Only shown when there are enough providers
  // that nobody can be identified, and only min / typical / max are returned.
  function stats(arr) {
    const v = arr.filter(function (x) { return x > 0; }).sort(function (a, b) { return a - b; });
    if (v.length < 3) return null;
    const mid = v.length % 2 ? v[(v.length - 1) / 2] : (v[v.length / 2 - 1] + v[v.length / 2]) / 2;
    return { min: v[0], typical: Math.round(mid), max: v[v.length - 1], count: v.length };
  }
  app.get(base + '/rate-advice', wrap(async function (req, res) {
    const user = await userFrom(req);
    const category = pickEnum(req.query.category, CATS);
    const sub = str(req.query.subcategory_code, 60);
    if (!category) fail(400, 'Choose a service');
    const city = String(req.query.city || '').trim().toLowerCase();
    const { data } = await db.from('svc_providers').select('id, user_id, base_city, svc_provider_services(subcategory_code, base_price, unit_price, quote_only, active), svc_provider_areas(city), svc_provider_routes(from_area, to_area, vehicle_type, price, active)')
      .eq('category_id', category).eq('status', 'verified').limit(1000);
    const list = (data || []).filter(function (p) {
      if (p.user_id === user.id) return false;
      if (!city) return true;
      return String(p.base_city || '').toLowerCase() === city || (p.svc_provider_areas || []).some(function (a) { return String(a.city || '').toLowerCase() === city; });
    });
    const rows = [];
    list.forEach(function (p) { (p.svc_provider_services || []).forEach(function (x) { if (x.subcategory_code === sub && x.active !== false && !x.quote_only) rows.push(x); }); });
    const out = { providers_compared: rows.length, base: stats(rows.map(function (x) { return Number(x.base_price); })), unit: stats(rows.map(function (x) { return Number(x.unit_price); })), route: null };
    const from = String(req.query.from || '').trim().toLowerCase(), to = String(req.query.to || '').trim().toLowerCase(), vt = str(req.query.vehicle_type, 40);
    if (category === 'moving' && from && to) {
      const prices = [];
      list.forEach(function (p) { (p.svc_provider_routes || []).forEach(function (r) {
        if (r.active === false) return;
        if (String(r.from_area || '').toLowerCase() === from && String(r.to_area || '').toLowerCase() === to && (!vt || !r.vehicle_type || r.vehicle_type === vt)) prices.push(Number(r.price));
      }); });
      out.route = stats(prices);
    }
    res.json(out);
  }));

  // ───────── providers ─────────
  function cleanChildren(category, body, s, cur) {
    const services = (Array.isArray(body.services) ? body.services : []).slice(0, 30).map(function (x) {
      const keys = category === 'cleaning' ? CLEAN_OPTIONS : category === 'fumigation' ? FUM_OPTIONS : category === 'moving' ? MOVE_EXTRAS : [];
      return { subcategory_code: str(x.subcategory_code, 60), base_price: num(x.base_price, 0, 50000000) || 0, unit_price: num(x.unit_price, 0, 50000000) || 0, quote_only: QUOTE_CATS.indexOf(category) !== -1 || bool(x.quote_only), active: x.active !== false,
        extras: keys.reduce(function (o, k) { const v = num(x.extras && x.extras[k], 0, 5000000) || 0; if (v > 0) o[k] = v; return o; }, {}) };      // only extras the provider priced are offered
    }).filter(function (x) { return x.subcategory_code; });
    const rules = (cur === 'GHS' ? s.price_rules_gh : s.price_rules)[category === 'moving' ? 'moving' : category] || (cur === 'GHS' ? L.DEFAULT_RULES_GHS : {})[category] || {};
    const lo = category === 'moving' ? rules.min_per_km : rules.min_per_room, hi = category === 'moving' ? rules.max_per_km : rules.max_per_room;
    services.forEach(function (x) {
      if (!x.quote_only && x.unit_price && lo !== undefined && (x.unit_price < lo || x.unit_price > hi)) {
        fail(400, 'Your ' + (category === 'moving' ? 'price per km' : 'price per room') + ' must be between ' + cur + ' ' + lo + ' and ' + cur + ' ' + hi + ' (GetHome approved range). Choose "quotation only" for custom pricing.');
      }
    });
    const vehicles = (Array.isArray(body.vehicles) ? body.vehicles : []).slice(0, 20).map(function (v) {
      return { vehicle_type: str(v.vehicle_type, 40), plate_number: str(v.plate_number, 20), capacity_kg: int(v.capacity_kg, 0, 100000), length_m: num(v.length_m, 0, 30), width_m: num(v.width_m, 0, 10),
        height_m: num(v.height_m, 0, 10), workers_available: int(v.workers_available, 0, 30) || 0, insurance_details: str(v.insurance_details, 300), photo_paths: Array.isArray(v.photo_paths) ? v.photo_paths.slice(0, 6) : [],
        doc_paths: Array.isArray(v.doc_paths) ? v.doc_paths.slice(0, 6) : [], load_unload_fee: num(v.load_unload_fee, 0, 5000000) || 0, extra_worker_fee: num(v.extra_worker_fee, 0, 5000000) || 0, packing_fee: num(v.packing_fee, 0, 5000000) || 0, active: v.active !== false };
    }).filter(function (v) { return v.vehicle_type; });
    const areas = (Array.isArray(body.areas) ? body.areas : []).slice(0, 20).map(function (a) {
      return { state: str(a.state, 80), city: str(a.city, 80), lat: num(a.lat, -90, 90), lng: num(a.lng, -180, 180), radius_km: num(a.radius_km, 1, 200) || 20 };
    }).filter(function (a) { return a.city || a.state || (a.lat !== null && a.lng !== null); });   // a state with no city = travels to that whole state
    const availability = (Array.isArray(body.availability) ? body.availability : []).slice(0, 14).map(function (w) {
      return { weekday: int(w.weekday, 0, 6), start_time: /^\d{2}:\d{2}$/.test(w.start_time || '') ? w.start_time : '08:00', end_time: /^\d{2}:\d{2}$/.test(w.end_time || '') ? w.end_time : '18:00' };
    }).filter(function (w) { return w.weekday !== null; });
    const routes = category !== 'moving' ? [] : (Array.isArray(body.routes) ? body.routes : []).slice(0, 60).map(function (r) {
      return { from_area: str(r.from_area, 80), to_area: str(r.to_area, 80), vehicle_type: str(r.vehicle_type, 40) || null, price: num(r.price, 1, 50000000), active: r.active !== false };
    }).filter(function (r) { return r.from_area && r.to_area && r.price; });
    return { services: services, vehicles: vehicles, areas: areas, availability: availability, routes: routes };
  }
  // Saves the provider's lists. For services, a service that was approved (or rejected) before keeps that decision;
  // a service added now starts "pending" until an admin approves it. Returns the newly added service codes.
  async function replaceChildren(pid, ch, which) {
    const tables = { services: 'svc_provider_services', vehicles: 'svc_provider_vehicles', areas: 'svc_provider_areas', availability: 'svc_provider_availability', routes: 'svc_provider_routes' };
    let added = [];
    for (const k of which) {
      if (!ch[k]) continue;
      let rows = ch[k];
      if (k === 'services') {
        const { data: old } = await db.from('svc_provider_services').select('subcategory_code, approval_status, review_note, reviewed_at').eq('provider_id', pid);
        const was = {}; (old || []).forEach(function (o) { was[o.subcategory_code] = o; });
        rows = rows.map(function (r) {
          const o = was[r.subcategory_code];
          return Object.assign({}, r, o ? { approval_status: o.approval_status || 'approved', review_note: o.review_note || null, reviewed_at: o.reviewed_at || null } : { approval_status: 'pending' });
        });
        added = rows.filter(function (r) { return r.approval_status === 'pending' && !was[r.subcategory_code]; }).map(function (r) { return r.subcategory_code; });
      }
      const d = await db.from(tables[k]).delete().eq('provider_id', pid);
      if (d.error) throw new Error(d.error.message);
      if (rows.length) { const i = await db.from(tables[k]).insert(rows.map(function (r) { return Object.assign({}, r, { provider_id: pid }); })); if (i.error) throw new Error(i.error.message); }
    }
    return added;
  }
  // Work photos shown to customers: signed links, only for verified providers, never exposing storage paths.
  async function portfolioFor(providerId, ttl) {
    const { data } = await db.from('svc_provider_portfolio').select('id, file_path, caption, sort').eq('provider_id', providerId).order('sort', { ascending: true }).limit(40);
    const rows = data || [];
    const urls = rows.length ? await core.signPaths(rows.map(function (r) { return r.file_path; }), ttl || 3600) : {};
    return rows.map(function (r) { return { id: r.id, caption: r.caption, url: urls[r.file_path] || null, file_path: r.file_path }; }).filter(function (r) { return r.url; });
  }
  const PROFILE_FIELDS = function (b) {
    return { business_name: str(b.business_name, 120), full_name: str(b.full_name, 120), phone: str(b.phone, 30), base_city: str(b.base_city, 80), base_state: str(b.base_state, 80),
      base_lat: num(b.base_lat, -90, 90), base_lng: num(b.base_lng, -180, 180), team_size: int(b.team_size, 1, 500) || 1, max_jobs_per_day: int(b.max_jobs_per_day, 1, 50) || 1,
      equipment: str(b.equipment, 1500), experience: str(b.experience, 1500), references_text: str(b.references_text, 1500), safety_procedures: str(b.safety_procedures, 3000),
      approved_products: str(b.approved_products, 1500), prep_instructions: str(b.prep_instructions, 3000), business_reg_no: str(b.business_reg_no, 60), id_type: str(b.id_type, 40), id_number: str(b.id_number, 40) };
  };

  app.post(base + '/providers/register', writeLimit, wrap(async function (req, res) {
    const user = await userFrom(req);          // existing GetHome login - no second account
    const s = await core.settings();
    const category = pickEnum(req.body.category, CATS);
    if (!category) fail(400, 'Choose what you provide');
    const f = PROFILE_FIELDS(req.body);
    if (!f.full_name || !f.phone) fail(400, 'Your name and phone number are required');
    if (!f.id_type || !f.id_number) fail(400, 'Identity type and number are required');
    // A Nigerian NIN must have passed Prembly. Agents already verified at signup are in nin_verifications, so they pass without re-checking.
    if (f.id_type === 'NIN') {
      const nin = String(f.id_number).replace(/\D/g, '');
      if (nin.length !== 11) fail(400, 'A NIN is exactly 11 digits');
      const chk = await db.from('nin_verifications').select('nin').eq('nin', nin).maybeSingle();
      const missing = chk.error && (chk.error.code === '42P01' || chk.error.code === 'PGRST205' || /nin_verifications/.test(chk.error.message || ''));
      if (!missing && !(chk.data && chk.data.nin)) fail(400, 'Your NIN has not been verified. Tap "Verify NIN" next to it first.');
      f.id_number = nin;
    }
    const ch = cleanChildren(category, req.body, s, core.curOf({ state: f.base_state || (req.body.areas && req.body.areas[0] && req.body.areas[0].state) }));
    if (!ch.services.length) fail(400, 'Select at least one service you offer');
    if (!ch.areas.length) fail(400, 'Add at least one area you cover');
    await fillAreaCoords(ch.areas);
    if (category === 'moving' && !ch.vehicles.length) fail(400, 'Add at least one vehicle');
    if (category === 'fumigation' && (!f.safety_procedures || !f.approved_products || !f.prep_instructions)) fail(400, 'Fumigation providers must give safety procedures, approved products and customer preparation instructions');
    const { count: valid } = await db.from('svc_subcategories').select('code', { count: 'exact', head: true }).eq('category_id', category).in('code', ch.services.map(function (x) { return x.subcategory_code; }));
    if (valid !== ch.services.length) fail(400, 'One of the selected services is not valid for this category');
    if (category === 'moving') {
      const vts = (await core.vehicleTypes()).map(function (v) { return v.code; });
      if (ch.vehicles.some(function (v) { return vts.indexOf(v.vehicle_type) === -1; })) fail(400, 'Invalid vehicle type');
    }
    const docs = (Array.isArray(req.body.documents) ? req.body.documents : []).slice(0, 20).filter(function (d) { return DOC_TYPES.indexOf(d.doc_type) !== -1 && typeof d.file_path === 'string'; });
    if (!ownsPaths(user, docs.map(function (d) { return d.file_path; }))) fail(400, 'Invalid document');
    const have = docs.map(function (d) { return d.doc_type; });
    const complete = REQUIRED_DOCS[category].every(function (t) { return have.indexOf(t) !== -1; });
    const ins = await db.from('svc_providers').insert([Object.assign(f, { user_id: user.id, category_id: category, email: user.email, status: complete ? 'under_review' : 'pending' })]).select().single();
    if (ins.error) { if (ins.error.code === '23505') fail(409, 'You are already registered as a ' + category + ' provider'); console.error('svc provider insert:', ins.error.message); fail(500, 'Could not register'); }
    const pid = ins.data.id;
    // Referred by a Service Agent's link? Remember who, and tell them. Never blocks registration.
    try {
      const refCode = String(req.body.referral_code || '').toUpperCase().trim();
      if (/^SA/.test(refCode)) {
        const { data: refSa } = await db.from('service_agents').select('id, status').eq('sa_code', refCode).maybeSingle();
        if (refSa && refSa.status !== 'inactive' && refSa.status !== 'closed') {
          await db.from('svc_providers').update({ referred_by_sa: refSa.id }).eq('id', pid);
          await db.from('notifications').insert([{ recipient_type: 'SA', recipient_id: refSa.id, type: 'provider_referred', title: 'Service provider joined from your link', message: (f.business_name || f.full_name) + ' registered as a ' + category + ' provider through your link.', is_read: false }]);
        }
      }
    } catch (e) { console.error('provider referral failed (non-blocking):', e.message); }
    try {
      await replaceChildren(pid, ch, ['services', 'vehicles', 'areas', 'availability', 'routes']);
      const shots = (Array.isArray(req.body.portfolio) ? req.body.portfolio : []).slice(0, 24).filter(function (x) { return x && typeof x.file_path === 'string'; });
      if (shots.length && ownsPaths(user, shots.map(function (x) { return x.file_path; }))) {
        await db.from('svc_provider_portfolio').insert(shots.map(function (x, i) { return { provider_id: pid, file_path: x.file_path, caption: str(x.caption, 140), sort: i }; }));
      }
      if (docs.length) await db.from('svc_provider_documents').insert(docs.map(function (d) { return { provider_id: pid, doc_type: d.doc_type, file_path: d.file_path }; }));
    } catch (e) { await db.from('svc_providers').delete().eq('id', pid); console.error('svc provider children:', e.message); fail(500, 'Could not save your details. Please try again.'); }
    await notifyAdmin(null, 'provider_registered', 'New ' + category + ' provider: ' + (f.business_name || f.full_name), (f.business_name || f.full_name) + ' registered as a ' + category + ' provider' + (complete ? ' and uploaded all required documents.' : ' (documents still missing).'));
    res.status(201).json({ id: pid, status: ins.data.status, required_documents: REQUIRED_DOCS[category] });
  }));
  app.get(base + '/providers/me', wrap(async function (req, res) {
    const user = await userFrom(req);
    const s = await core.settings();
    const { data } = await db.from('svc_providers').select('*, svc_provider_services(*), svc_provider_vehicles(*), svc_provider_areas(*), svc_provider_availability(*), svc_provider_routes(*), svc_provider_documents(id, doc_type, status, note, uploaded_at)').eq('user_id', user.id);
    // Agents and agencies already gave their ID when they registered, so we hand it back to pre-fill the form. Normal accounts get nothing and must enter it.
    let known = null;
    try {
      const { data: ag } = await db.from('agents').select('agent_type, nin_number, ghana_card_number, cac_number').eq('id', user.id).maybeSingle();
      if (ag) {
        const idNum = ag.nin_number || ag.ghana_card_number || '';
        known = { id_type: ag.nin_number ? 'NIN' : (ag.ghana_card_number ? 'Ghana Card' : ''), id_number: idNum, cac_number: ag.cac_number || '', agent_type: ag.agent_type || 'agent' };
      }
    } catch (e) { known = null; }
    const list = data || [];
    for (const p of list) { p.portfolio = (await portfolioFor(p.id, 3600)).map(function (x) { return { id: x.id, caption: x.caption, url: x.url, file_path: x.file_path }; }); }
    res.json({ commission_pct: s.commission_pct, required_documents: REQUIRED_DOCS, providers: list, known_identity: known });
  }));
  app.put(base + '/providers/:pid', writeLimit, wrap(async function (req, res) {
    const user = await userFrom(req);
    const prov = await ownProvider(user, req.params.pid);
    if (prov.status === 'suspended') fail(403, 'Your account is suspended. Contact GetHome support.');
    const s = await core.settings();
    const f = PROFILE_FIELDS(req.body);
    const patch = {};
    Object.keys(f).forEach(function (k) { if (req.body[k] !== undefined && f[k] !== null) patch[k] = f[k]; });
    ['bank_name', 'bank_code', 'account_number', 'account_name'].forEach(function (k) { if (req.body[k] !== undefined) patch[k] = str(req.body[k], 80); });
    if (patch.account_number && !(core.curOf({ state: patch.base_state || prov.base_state }) === 'GHS' ? /^\d{9,16}$/ : /^\d{10}$/).test(patch.account_number)) fail(400, core.curOf({ state: patch.base_state || prov.base_state }) === 'GHS' ? 'Enter a valid mobile money number or bank account number' : 'Account number must be 10 digits');
    // Changing the ID number or type must not bypass Prembly: a NIN has to be one that was already verified.
    if (patch.id_number !== undefined || patch.id_type !== undefined) {
      const t = patch.id_type || prov.id_type, num = patch.id_number || prov.id_number;
      if (t === 'NIN') {
        const nin = String(num || '').replace(/\D/g, '');
        if (nin.length !== 11) fail(400, 'A NIN is exactly 11 digits');
        const chk = await db.from('nin_verifications').select('nin').eq('nin', nin).maybeSingle();
        const missing = chk.error && (chk.error.code === '42P01' || chk.error.code === 'PGRST205' || /nin_verifications/.test(chk.error.message || ''));
        if (!missing && !(chk.data && chk.data.nin)) fail(400, 'Your NIN has not been verified. Tap "Verify NIN" next to it first.');
        patch.id_number = nin;
      }
    }
    patch.updated_at = new Date().toISOString();
    const ch = cleanChildren(prov.category_id, req.body, s, core.curOf({ state: patch.base_state || prov.base_state || (req.body.areas && req.body.areas[0] && req.body.areas[0].state) }));
    const which = ['services', 'vehicles', 'areas', 'availability', 'routes'].filter(function (k) { return req.body[k] !== undefined; });
    if (which.indexOf('services') !== -1 && !ch.services.length) fail(400, 'Keep at least one service');
    if (which.indexOf('areas') !== -1 && !ch.areas.length) fail(400, 'Keep at least one area');
    if (which.indexOf('areas') !== -1) await fillAreaCoords(ch.areas);
    if (which.indexOf('vehicles') !== -1 && prov.category_id === 'moving' && !ch.vehicles.length) fail(400, 'Keep at least one vehicle');
    if (Object.keys(patch).length > 1) { const u = await db.from('svc_providers').update(patch).eq('id', prov.id); if (u.error) fail(500, 'Could not save'); }
    const added = await replaceChildren(prov.id, ch, which);
    if (added.length && prov.status === 'verified') {
      await notifyAdmin(null, 'provider_service_added', 'New service to approve', (prov.business_name || prov.full_name) + ' added: ' + added.join(', ').replace(/_/g, ' ') + '. Approve it in Providers before they can be matched for it.');
    }
    res.json({ success: true, pending_approval: added });
  }));
  // Provider replaces their list of work photos (optional, up to 24).
  app.put(base + '/providers/:pid/portfolio', writeLimit, wrap(async function (req, res) {
    const user = await userFrom(req);
    const prov = await ownProvider(user, req.params.pid);
    const items = (Array.isArray(req.body.items) ? req.body.items : []).slice(0, 24).filter(function (x) { return x && typeof x.file_path === 'string'; });
    if (!ownsPaths(user, items.map(function (x) { return x.file_path; }))) fail(400, 'Invalid photo');
    const del = await db.from('svc_provider_portfolio').delete().eq('provider_id', prov.id);
    if (del.error) fail(500, 'Could not save your photos');
    if (items.length) {
      const ins = await db.from('svc_provider_portfolio').insert(items.map(function (x, i) { return { provider_id: prov.id, file_path: x.file_path, caption: str(x.caption, 140), sort: i }; }));
      if (ins.error) fail(500, 'Could not save your photos');
    }
    res.json({ success: true, count: items.length });
  }));
  // Customers: a verified provider's work photos.
  app.get(base + '/providers/:pid/portfolio', wrap(async function (req, res) {
    await userFrom(req);
    if (!/^[0-9a-f-]{36}$/i.test(req.params.pid)) fail(400, 'Invalid provider');
    const { data: p } = await db.from('svc_providers').select('id, status, business_name, full_name').eq('id', req.params.pid).maybeSingle();
    if (!p || p.status !== 'verified') return res.json({ items: [] });
    const items = await portfolioFor(p.id, 3600);
    res.json({ provider: p.business_name || String(p.full_name || '').split(' ')[0], items: items.map(function (x) { return { id: x.id, caption: x.caption, url: x.url }; }) });
  }));
  app.post(base + '/providers/:pid/documents', writeLimit, wrap(async function (req, res) {
    const user = await userFrom(req);
    const prov = await ownProvider(user, req.params.pid);
    if (DOC_TYPES.indexOf(req.body.doc_type) === -1) fail(400, 'Unknown document type');
    if (!ownsPaths(user, [req.body.file_path])) fail(400, 'Invalid document');
    await db.from('svc_provider_documents').insert([{ provider_id: prov.id, doc_type: req.body.doc_type, file_path: req.body.file_path }]);
    const { data: docs } = await db.from('svc_provider_documents').select('doc_type').eq('provider_id', prov.id);
    const have = (docs || []).map(function (d) { return d.doc_type; });
    if (prov.status === 'pending' && REQUIRED_DOCS[prov.category_id].every(function (t) { return have.indexOf(t) !== -1; })) {
      await db.from('svc_providers').update({ status: 'under_review' }).eq('id', prov.id).eq('status', 'pending');
      await notifyAdmin(null, 'verification_request', 'Provider ready for review', (prov.business_name || prov.full_name) + ' has uploaded all required documents.');
    }
    res.json({ success: true });
  }));
  app.post(base + '/providers/:pid/online', writeLimit, wrap(async function (req, res) {
    const user = await userFrom(req);
    const prov = await ownProvider(user, req.params.pid);
    const on = bool(req.body.online);
    if (on && prov.status !== 'verified') fail(403, 'You can go online once GetHome has verified your account.');
    await db.from('svc_providers').update({ is_online: on }).eq('id', prov.id);
    res.json({ online: on });
  }));
  app.get(base + '/providers/:pid/jobs', wrap(async function (req, res) {
    const user = await userFrom(req);
    const prov = await ownProvider(user, req.params.pid);
    const now = new Date().toISOString();
    const { data: offers } = await db.from('svc_booking_offers').select('*, svc_bookings(*)').eq('provider_id', prov.id).in('status', ['offered', 'quoted']).gt('expires_at', now).order('created_at', { ascending: false });
    const open = (offers || []).filter(function (o) { return o.svc_bookings && o.svc_bookings.status === 'MATCHING'; });
    const { data: act } = await db.from('svc_bookings').select('*').eq('provider_id', prov.id).in('status', core.ACTIVE_JOB).order('scheduled_date');
    const { data: done } = await db.from('svc_bookings').select('*').eq('provider_id', prov.id).in('status', ['COMPLETED', 'SETTLEMENT_PENDING', 'SETTLED', 'DISPUTED', 'CANCELLED', 'REFUNDED']).order('updated_at', { ascending: false }).limit(60);
    const myQuotes = {};
    const { data: qs } = await db.from('svc_booking_quotes').select('booking_id, amount, status').eq('provider_id', prov.id);
    (qs || []).forEach(function (q) { myQuotes[q.booking_id] = q; });
    const offerViews = [];
    for (const o of open) { const v = await providerView(o.svc_bookings, prov, o); v.my_quote = myQuotes[o.booking_id] || null; offerViews.push(v); }
    res.json({ offers: offerViews, active: await Promise.all((act || []).map(function (b) { return providerView(b, prov); })), history: await Promise.all((done || []).map(function (b) { return providerView(b, prov); })) });
  }));
  app.get(base + '/providers/:pid/earnings', wrap(async function (req, res) {
    const user = await userFrom(req);
    const prov = await ownProvider(user, req.params.pid);
    const { data: rows } = await db.from('svc_commissions').select('booking_id, gross_amount, commission_pct, commission_amount, provider_amount, status, earned_at, payout_id, created_at, svc_bookings(ref, category_id, status)').eq('provider_id', prov.id).order('created_at', { ascending: false }).limit(200);
    const { data: payouts } = await db.from('svc_payouts').select('id, amount, status, reference, requested_at, processed_at, note').eq('provider_id', prov.id).order('requested_at', { ascending: false }).limit(50);
    const sum = function (f) { return (rows || []).filter(f).reduce(function (t, r) { return t + Number(r.provider_amount); }, 0); };
    const disputed = function (r) { return r.svc_bookings && r.svc_bookings.status === 'DISPUTED'; };
    res.json({ available: sum(function (r) { return r.status === 'earned' && !r.payout_id && !disputed(r); }),
      pending_confirmation: sum(function (r) { return r.status === 'held'; }), in_payout: sum(function (r) { return r.status === 'earned' && !!r.payout_id; }),
      paid_out: sum(function (r) { return r.status === 'paid_out'; }), commissions: rows || [], payouts: payouts || [] });
  }));
  app.post(base + '/providers/:pid/payouts', writeLimit, wrap(async function (req, res) {
    const user = await userFrom(req);
    const prov = await ownProvider(user, req.params.pid);
    const s = await core.settings();
    const { data, error } = await db.rpc('svc_request_payout', { p_provider: prov.id, p_reference: 'GHSVP-' + prov.id.slice(0, 8).toUpperCase() + '-' + Date.now().toString(36).toUpperCase(), p_min: core.minPayoutFor(s, await core.providerCur(prov.id)) });
    if (error) {
      const m = error.message || '';
      if (m.indexOf('bank details') !== -1) fail(400, 'Add your bank details first');
      if (m.indexOf('minimum') !== -1) fail(400, 'You need at least ' + core.money(await core.providerCur(prov.id), core.minPayoutFor(s, await core.providerCur(prov.id))) + ' available to withdraw');
      if (m.indexOf('not verified') !== -1) fail(403, 'Your account must be verified');
      console.error('svc payout request:', m); fail(500, 'Could not request the withdrawal');
    }
    await notifyAdmin(null, 'payout_request', 'Payout requested', (prov.business_name || prov.full_name) + ' requested a withdrawal.');
    res.json({ success: true, payout_id: data });
  }));

  // ───────── provider job actions ─────────
  app.post(base + '/jobs/:id/accept', writeLimit, wrap(async function (req, res) {
    const user = await userFrom(req);
    const prov = await ownProvider(user, req.body.provider_id, true);
    if (prov.status !== 'verified') fail(403, 'Your account must be verified by GetHome before you can accept jobs');
    const b = await loadBooking(req.params.id);
    if (b.pricing_mode !== 'instant') fail(400, 'This request needs a quotation. Send your price instead.');
    const { data: offer } = await db.from('svc_booking_offers').select('*').eq('booking_id', b.id).eq('provider_id', prov.id).eq('status', 'offered').gt('expires_at', new Date().toISOString()).maybeSingle();
    if (!offer) fail(409, 'This request has expired or is no longer available');
    const s = await core.settings();
    const vehicle = offer.vehicle_id ? (prov.svc_provider_vehicles || []).find(function (v) { return v.id === offer.vehicle_id; }) : null;
    const price = core.providerPrice(b, { services: prov.svc_provider_services }, vehicle, core.rulesFor(s, core.curOf(b)));
    // The conditional update is the lock: only one provider can move MATCHING+unassigned to PROVIDER_ACCEPTED.
    const { data: won, error } = await db.from('svc_bookings').update({ provider_id: prov.id, vehicle_id: vehicle ? vehicle.id : null, agreed_amount: price.amount, status: 'PROVIDER_ACCEPTED', offer_expires_at: null, updated_at: new Date().toISOString() })
      .eq('id', b.id).eq('status', 'MATCHING').eq('pricing_mode', 'instant').is('provider_id', null).select().maybeSingle();
    if (error) { console.error('svc accept:', error.message); fail(500, 'Could not accept'); }
    if (!won) fail(409, 'Another provider accepted this job first');
    await core.history(b.id, 'MATCHING', 'PROVIDER_ACCEPTED', 'provider', user.id, 'Accepted by ' + (prov.business_name || prov.full_name));
    await db.from('svc_booking_offers').update({ status: 'accepted', responded_at: new Date().toISOString() }).eq('id', offer.id);
    await db.from('svc_booking_offers').update({ status: 'withdrawn' }).eq('booking_id', b.id).neq('id', offer.id).in('status', ['offered', 'quoted']);
    await notifyCustomer(b, 'provider_accepted', 'Provider found: ' + b.ref, (prov.business_name || prov.full_name) + ' accepted your booking. Price: ' + core.money(core.curOf(b), price.amount) + '. Open GetHome Services to confirm and pay.');
    res.json({ success: true, agreed_amount: price.amount, earnings: Math.round(price.amount * (1 - s.commission_pct / 100)) });
  }));
  app.post(base + '/jobs/:id/reject', writeLimit, wrap(async function (req, res) {
    const user = await userFrom(req);
    const prov = await ownProvider(user, req.body.provider_id);
    const b = await loadBooking(req.params.id);
    const u = await db.from('svc_booking_offers').update({ status: 'rejected', responded_at: new Date().toISOString() }).eq('booking_id', b.id).eq('provider_id', prov.id).in('status', ['offered', 'quoted']).select('id');
    if (!u.data || !u.data.length) fail(404, 'Request not found');
    const { count } = await db.from('svc_booking_offers').select('id', { count: 'exact', head: true }).eq('booking_id', b.id).eq('status', 'offered');
    if (!count && b.status === 'MATCHING' && !b.provider_id) { const { count: q } = await db.from('svc_booking_quotes').select('id', { count: 'exact', head: true }).eq('booking_id', b.id).eq('status', 'submitted'); if (!q) { if (b.preferred_provider_id) await core.chosenProviderFailed(b, 'The provider you chose is not available for this job.'); else await core.dispatch(b.id); } }
    res.json({ success: true });
  }));
  app.post(base + '/jobs/:id/quote', writeLimit, wrap(async function (req, res) {
    const user = await userFrom(req);
    const prov = await ownProvider(user, req.body.provider_id, true);
    if (prov.status !== 'verified') fail(403, 'Your account must be verified before you can send quotations');
    const b = await loadBooking(req.params.id);
    if (b.status !== 'MATCHING' || b.provider_id) fail(409, 'This request is no longer open');
    const { data: offer } = await db.from('svc_booking_offers').select('id, vehicle_id').eq('booking_id', b.id).eq('provider_id', prov.id).in('status', ['offered', 'quoted']).gt('expires_at', new Date().toISOString()).maybeSingle();
    if (!offer) fail(409, 'This request has expired or is no longer available');
    const amount = num(req.body.amount, 1, 100000000);
    if (!amount) fail(400, 'Enter your price');
    if (b.estimate_low && (amount < Number(b.estimate_low) * 0.4 || amount > Number(b.estimate_high) * 4)) fail(400, 'This price is far outside the usual range for this job. Check the amount.');
    const up = await db.from('svc_booking_quotes').upsert([{ booking_id: b.id, provider_id: prov.id, amount: amount, message: str(req.body.message, 800), eta: str(req.body.eta, 100), vehicle_id: offer.vehicle_id, status: 'submitted' }], { onConflict: 'booking_id,provider_id' });
    if (up.error) fail(500, 'Could not send the quotation');
    await db.from('svc_booking_offers').update({ status: 'quoted', responded_at: new Date().toISOString() }).eq('id', offer.id);
    await notifyCustomer(b, 'quote_received', 'New quotation: ' + b.ref, (prov.business_name || prov.full_name) + ' quoted ' + core.money(core.curOf(b), amount) + ' for your booking. Compare quotations in GetHome Services.');
    res.json({ success: true });
  }));
  app.post(base + '/jobs/:id/en-route', writeLimit, wrap(async function (req, res) {
    const user = await userFrom(req);
    const { b, prov } = await providerBooking(user, req.params.id, req.body.provider_id);
    const row = await core.transition(b.id, b.status, 'PROVIDER_EN_ROUTE', 'provider', user.id, {}, 'Provider on the way');
    if (!row) fail(409, 'This job cannot be marked en route in its current state');
    await notifyCustomer(b, 'provider_en_route', 'Provider on the way: ' + b.ref, (prov.business_name || prov.full_name) + ' is on the way.');
    res.json({ success: true });
  }));
  app.post(base + '/jobs/:id/start', codeLimit, wrap(async function (req, res) {
    const user = await userFrom(req);
    const { b } = await providerBooking(user, req.params.id, req.body.provider_id);
    if (['PAYMENT_CONFIRMED', 'PROVIDER_EN_ROUTE'].indexOf(b.status) === -1) fail(400, 'This job cannot be started yet');
    if (!b.start_code || String(req.body.code || '').trim() !== b.start_code) fail(400, 'Wrong confirmation code. Ask the customer for the code shown in their booking.');
    const before = Array.isArray(req.body.before_photo_paths) ? req.body.before_photo_paths.slice(0, 8) : [];
    if (!ownsPaths(user, before)) fail(400, 'Invalid photo');
    const row = await core.transition(b.id, b.status, 'IN_PROGRESS', 'provider', user.id, { before_photo_paths: before }, 'Job started (code verified)');
    if (!row) fail(409, 'This booking just changed. Please refresh.');
    await notifyCustomer(b, 'job_started', 'Job started: ' + b.ref, 'Your service has started.');
    res.json({ success: true });
  }));
  app.post(base + '/jobs/:id/location', writeLimit, wrap(async function (req, res) {
    const user = await userFrom(req);
    const { b } = await providerBooking(user, req.params.id, req.body.provider_id);
    if (['PROVIDER_EN_ROUTE', 'IN_PROGRESS'].indexOf(b.status) === -1) fail(400, 'Location is only shared while the job is active');
    const lat = num(req.body.lat, -90, 90), lng = num(req.body.lng, -180, 180);
    if (lat === null || lng === null) fail(400, 'Invalid location');
    await db.from('svc_bookings').update({ provider_lat: lat, provider_lng: lng, provider_loc_at: new Date().toISOString() }).eq('id', b.id);
    res.json({ success: true });
  }));
  app.post(base + '/jobs/:id/complete', writeLimit, wrap(async function (req, res) {
    const user = await userFrom(req);
    const { b } = await providerBooking(user, req.params.id, req.body.provider_id);
    if (b.status !== 'IN_PROGRESS') fail(400, 'Start the job before completing it');
    let safety = null;
    if (b.category_id === 'fumigation') {
      const sr = req.body.safety_record || {};
      const reEntry = int(sr.re_entry_hours, 0, 240);
      if (!str(sr.products_used, 500) || reEntry === null) fail(400, 'Record the products used and the safe re-entry time');
      safety = { products_used: str(sr.products_used, 500), re_entry_hours: reEntry, ventilation_hours: int(sr.ventilation_hours, 0, 240), notes: str(sr.notes, 800) };
    }
    if (b.category_id === 'moving' && !bool(req.body.delivered)) fail(400, 'Confirm that the items were delivered');
    const photos = Array.isArray(req.body.photo_paths) ? req.body.photo_paths.slice(0, 10) : [];
    if (!ownsPaths(user, photos)) fail(400, 'Invalid photo');
    const s = await core.settings();
    const row = await core.transition(b.id, 'IN_PROGRESS', 'COMPLETED', 'provider', user.id, { provider_completed_at: new Date().toISOString(),
      auto_confirm_at: new Date(Date.now() + s.auto_confirm_hours * 3600000).toISOString(), completion_notes: str(req.body.notes, 1500), completion_photo_paths: photos, safety_record: safety }, 'Provider marked complete');
    if (!row) fail(409, 'This booking just changed. Please refresh.');
    await notifyCustomer(b, 'job_completed', 'Job completed: ' + b.ref, 'The provider marked your job complete. Please confirm it in GetHome Services' + (b.category_id === 'fumigation' ? ' and read the re-entry instructions' : '') + '. It confirms automatically in ' + s.auto_confirm_hours + ' hours unless you report a problem.');
    res.json({ success: true });
  }));
  app.post(base + '/jobs/:id/dispute', writeLimit, wrap(async function (req, res) {
    const user = await userFrom(req);
    const { b } = await providerBooking(user, req.params.id, req.body.provider_id);
    res.json(await raiseDispute(user, b, 'provider', req.body));
  }));
  // Fumigation: customer-facing safety instructions, shown BEFORE the appointment (after the provider is chosen).
  app.get(base + '/bookings/:id/safety', wrap(async function (req, res) {
    const user = await userFrom(req);
    const b = await ownBooking(user, req.params.id);
    if (b.category_id !== 'fumigation' || !b.provider_id) return res.json({ instructions: null });
    const { data: p } = await db.from('svc_providers').select('prep_instructions, safety_procedures, approved_products').eq('id', b.provider_id).maybeSingle();
    res.json({ instructions: {
      general: ['Remove or cover food, utensils, and cooking items before treatment.', 'Take pets (including fish tanks and birds) and children out of the property during treatment.',
        'Do not return until the provider\'s re-entry time has passed, and ventilate the rooms well when you return.', 'Wipe surfaces where food is prepared and where children play before using them again.', 'Ask for a copy of the products used.'],
      provider: p ? { preparation: p.prep_instructions, safety: p.safety_procedures, products: p.approved_products } : null, record: b.safety_record || null } });
  }));
};

module.exports.cleanDetails = cleanDetails;
module.exports.HttpError = HttpError;
