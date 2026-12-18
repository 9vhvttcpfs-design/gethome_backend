// GetHome Services - pure business rules (no database, no network). Tested in test/services.test.js.

const STATUSES = ['REQUESTED', 'MATCHING', 'PROVIDER_ACCEPTED', 'PAYMENT_PENDING', 'PAYMENT_CONFIRMED', 'PROVIDER_EN_ROUTE',
  'IN_PROGRESS', 'COMPLETED', 'SETTLEMENT_PENDING', 'SETTLED', 'CANCELLED', 'REJECTED', 'DISPUTED', 'REFUNDED'];

// from -> allowed next statuses. Anything not listed is refused.
const TRANSITIONS = {
  REQUESTED: ['MATCHING', 'CANCELLED', 'REJECTED'],
  MATCHING: ['PROVIDER_ACCEPTED', 'CANCELLED', 'REJECTED'],
  PROVIDER_ACCEPTED: ['PAYMENT_PENDING', 'MATCHING', 'CANCELLED'],
  PAYMENT_PENDING: ['PAYMENT_CONFIRMED', 'PROVIDER_ACCEPTED', 'CANCELLED'],
  PAYMENT_CONFIRMED: ['PROVIDER_EN_ROUTE', 'IN_PROGRESS', 'CANCELLED', 'DISPUTED'],
  PROVIDER_EN_ROUTE: ['IN_PROGRESS', 'CANCELLED', 'DISPUTED'],
  IN_PROGRESS: ['COMPLETED', 'DISPUTED'],
  COMPLETED: ['SETTLEMENT_PENDING', 'DISPUTED'],
  SETTLEMENT_PENDING: ['SETTLED', 'DISPUTED', 'REFUNDED'],
  SETTLED: ['DISPUTED'],
  DISPUTED: ['SETTLEMENT_PENDING', 'REFUNDED', 'COMPLETED', 'CANCELLED'],
  CANCELLED: ['REFUNDED', 'MATCHING', 'PROVIDER_ACCEPTED'],   // back from CANCELLED only via customer reopen (unpaid)
  REJECTED: [],
  REFUNDED: [],
};
function canTransition(from, to) { return !!TRANSITIONS[from] && TRANSITIONS[from].indexOf(to) !== -1; }

// ── money ──
// Works in kobo (integers) so 20% of any amount never leaves a stray fraction.
function toKobo(n) { return Math.round((Number(n) || 0) * 100); }
function fromKobo(k) { return k / 100; }
function calcCommission(gross, pct) {
  const g = Number(gross), p = Number(pct);
  if (!isFinite(g) || g <= 0) throw new Error('Amount must be greater than zero');
  if (!isFinite(p) || p < 0 || p > 100) throw new Error('Commission % must be between 0 and 100');
  const gk = toKobo(g);
  const ck = Math.round(gk * p / 100);
  return { gross: fromKobo(gk), commission_pct: p, commission: fromKobo(ck), provider: fromKobo(gk - ck) };
}

// ── cancellation ──
// Returns what the customer keeps (refund) and what is retained as a cancellation fee.
// policy: { free_before_hours, late_fee_pct, en_route_fee_pct }.
function cancellationOutcome(booking, paidAmount, policy, now) {
  const p = Object.assign({ free_before_hours: 24, late_fee_pct: 10, en_route_fee_pct: 50 }, policy || {});
  const paid = Number(paidAmount) || 0;
  if (booking.status === 'IN_PROGRESS' || booking.status === 'COMPLETED' || booking.status === 'SETTLEMENT_PENDING' || booking.status === 'SETTLED') {
    return { allowed: false, reason: 'A job that has started cannot be cancelled. Raise a problem instead.', fee: 0, refund: 0 };
  }
  if (paid <= 0) return { allowed: true, fee: 0, refund: 0 };
  let pct = 0;
  if (booking.status === 'PROVIDER_EN_ROUTE') pct = p.en_route_fee_pct;
  else {
    const start = scheduledStart(booking);
    const hoursLeft = start ? (start.getTime() - (now || new Date()).getTime()) / 3600000 : Infinity;
    pct = hoursLeft >= p.free_before_hours ? 0 : p.late_fee_pct;
  }
  const feeK = Math.round(toKobo(paid) * pct / 100);
  return { allowed: true, fee_pct: pct, fee: fromKobo(feeK), refund: fromKobo(toKobo(paid) - feeK) };
}
function scheduledStart(b) {
  if (!b.scheduled_date) return null;
  const t = /^\d{1,2}:\d{2}/.test(b.scheduled_time || '') ? b.scheduled_time.slice(0, 5).padStart(5, '0') : '09:00';
  const d = new Date(String(b.scheduled_date).slice(0, 10) + 'T' + t + ':00+01:00'); // Nigeria is UTC+1
  return isNaN(d.getTime()) ? null : d;
}

// Cancellation of a booking that carried a service fee. The cancellation fee applies to the JOB price only; the
// service fee is refunded on a free cancellation and kept by GetHome when a cancellation fee applies.
function cancellationSettlement(booking, paidTotal, bookingFee, policy, now) {
  const total = Number(paidTotal) || 0;
  const fee = Math.min(total, Math.max(0, Number(bookingFee) || 0));
  const base = total - fee;
  const out = cancellationOutcome(booking, base, policy, now);
  if (!out.allowed) return { allowed: false, reason: out.reason, cancel_fee: 0, booking_fee_kept: 0, refund: 0 };
  if (total <= 0) return { allowed: true, cancel_fee: 0, booking_fee_kept: 0, refund: 0 };
  const cancelFee = out.fee;
  const kept = cancelFee > 0 ? fee : 0;
  return { allowed: true, cancel_fee: cancelFee, booking_fee_kept: kept, refund: fromKobo(toKobo(total) - toKobo(cancelFee) - toKobo(kept)) };
}

// ── geography ──
function haversineKm(lat1, lng1, lat2, lng2) {
  const nums = [lat1, lng1, lat2, lng2].map(Number);
  if (nums.some(function (n) { return !isFinite(n); }) || [lat1, lng1, lat2, lng2].some(function (n) { return n === null || n === undefined || n === ''; })) return null;
  const R = 6371, rad = Math.PI / 180;
  const dLat = (nums[2] - nums[0]) * rad, dLng = (nums[3] - nums[1]) * rad;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(nums[0] * rad) * Math.cos(nums[2] * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}
// Straight-line distance x 1.3 is a road-distance ESTIMATE. A routing API (not configured) would replace it.
function roadDistanceKm(lat1, lng1, lat2, lng2) {
  const d = haversineKm(lat1, lng1, lat2, lng2);
  return d === null ? null : Math.round(d * 1.3 * 10) / 10;
}
// Compass bearing in degrees (0 = north, 90 = east) from point 1 to point 2. Used by the radar.
function bearingDeg(lat1, lng1, lat2, lng2) {
  if ([lat1, lng1, lat2, lng2].some(function (n) { return n === null || n === undefined || n === '' || !isFinite(Number(n)); })) return null;
  const rad = Math.PI / 180, p1 = Number(lat1) * rad, p2 = Number(lat2) * rad, dl = (Number(lng2) - Number(lng1)) * rad;
  const y = Math.sin(dl) * Math.cos(p2), x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
  return (Math.atan2(y, x) / rad + 360) % 360;
}
const norm = function (s) { return String(s || '').trim().toLowerCase(); };

// ── moving: which vehicles can do the job ──
// vehicleTypes: [{code, rank, max_bedrooms, capacity_m3}] ascending by rank.
function minVehicleRank(details, vehicleTypes) {
  const types = vehicleTypes.slice().sort(function (a, b) { return a.rank - b.rank; });
  const bedrooms = Math.max(0, parseInt(details.bedrooms, 10) || 0);
  let pick = types.find(function (t) { return t.max_bedrooms >= bedrooms; }) || types[types.length - 1];
  let rank = pick.rank;
  if (details.heavy_items) rank = Math.max(rank, 4);                         // generators, pianos, safes...
  if (details.volume === 'full') rank = Math.min(types[types.length - 1].rank, rank + 1);
  const m3 = parseFloat(details.estimated_volume_m3);
  if (isFinite(m3) && m3 > 0) {
    const bigEnough = types.find(function (t) { return (t.capacity_m3 || 0) >= m3; });
    rank = Math.max(rank, bigEnough ? bigEnough.rank : types[types.length - 1].rank);
  }
  // Goods and materials: the stated weight decides the smallest vehicle that can carry it.
  const KG = { under_500kg: 500, '500kg_1t': 1000, '1t_3t': 3000, '3t_10t': 10000, over_10t: 20000 };
  const kg = KG[details.goods_weight];
  if (kg) {
    const strong = types.find(function (t) { return (t.capacity_kg || 0) >= kg; });
    rank = Math.max(rank, strong ? strong.rank : types[types.length - 1].rank);
  }
  return rank;
}
// A bigger truck may serve a smaller job; a smaller one never serves a bigger job.
function vehicleFits(vehicle, vehicleTypes, minRank) {
  const t = vehicleTypes.find(function (x) { return x.code === vehicle.vehicle_type; });
  return !!t && t.rank >= minRank && vehicle.active !== false;
}

// ── matching ──
// booking: {category_id, subcategory_code, city, lat, lng, scheduled_date, scheduled_time, details}
// provider (pre-joined by the API): {id, category_id, status, is_online, rating_avg, rating_count, jobs_completed, max_jobs_per_day,
//   jobs_on_date, areas:[{city,lat,lng,radius_km}], services:[{subcategory_code, active}], vehicles:[...], availability:[{weekday,start_time,end_time}],
//   has_approved_permit}
function inWindow(provider, booking) {
  const win = provider.availability || [];
  if (!win.length || !booking.scheduled_date) return true;                  // no windows set = open every day
  const d = new Date(String(booking.scheduled_date).slice(0, 10) + 'T12:00:00+01:00');
  const wd = d.getUTCDay();
  const t = /^\d{1,2}:\d{2}/.test(booking.scheduled_time || '') ? booking.scheduled_time.slice(0, 5).padStart(5, '0') : null;
  return win.some(function (w) { return w.weekday === wd && (!t || (t >= w.start_time && t <= w.end_time)); });
}
// Distance to the provider's nearest coverage area, or null when location can't be compared by coordinates.
// Compares state names the way people write them ("Lagos State", "lagos", "FCT", "Abuja", "Greater Accra Region").
function stateKey(x) {
  const t = String(x || '').toLowerCase().split(/\s+/).filter(function (w) { return w && w !== 'state' && w !== 'region'; }).join(' ');
  return /^(fct|abuja|federal capital territory|federal capital)$/.test(t) ? 'fct' : t;
}
// Distance to the nearest coverage area that reaches the job location. A provider who works in the same state, or who has
// said they travel to that state (an area with only a state), is also a match even when the job is outside their radius.
function areaDistance(provider, booking) {
  let best = null, cityHit = false, stateHit = false;
  const bs = stateKey(booking.state);
  (provider.areas || []).forEach(function (a) {
    const d = haversineKm(booking.lat, booking.lng, a.lat, a.lng);
    if (d !== null && d <= (Number(a.radius_km) || 0) && (best === null || d < best)) best = d;
    if (booking.city && a.city && norm(a.city) === norm(booking.city)) cityHit = true;
    if (bs && stateKey(a.state) === bs) stateHit = true;
  });
  return { distance: best, cityOnly: best === null && (cityHit || stateHit) };
}
function eligibility(provider, booking, ctx) {
  if (provider.category_id !== booking.category_id) return { ok: false, why: 'category' };
  if (provider.status !== 'verified') return { ok: false, why: 'not verified' };
  if (!provider.is_online) return { ok: false, why: 'offline' };
  const hasService = (provider.services || []).some(function (s) { return s.subcategory_code === booking.subcategory_code && s.active !== false && (s.approval_status === undefined || s.approval_status === 'approved'); });
  if (!hasService) return { ok: false, why: 'service not offered' };
  if (!inWindow(provider, booking)) return { ok: false, why: 'outside availability' };
  if ((provider.jobs_on_date || 0) >= (provider.max_jobs_per_day || 1)) return { ok: false, why: 'fully booked' };
  if (booking.category_id === 'moving') {
    const minRank = minVehicleRank(booking.details || {}, ctx.vehicleTypes);
    const need = parseInt((booking.details || {}).workers_needed, 10) || 0;
    const v = (provider.vehicles || []).filter(function (x) { return vehicleFits(x, ctx.vehicleTypes, minRank) && (x.workers_available || 0) >= need; });
    if (!v.length) return { ok: false, why: 'no suitable vehicle' };
    return { ok: true, vehicle: v.sort(function (a, b) { return rankOf(a, ctx) - rankOf(b, ctx); })[0] }; // smallest vehicle that fits
  }
  if (booking.category_id === 'fumigation' && !provider.has_approved_permit) return { ok: false, why: 'no approved permit' };
  return { ok: true };
}
function rankOf(v, ctx) { const t = ctx.vehicleTypes.find(function (x) { return x.code === v.vehicle_type; }); return t ? t.rank : 99; }

// Expands through radiusSteps (e.g. [5,10,20]) until at least one provider qualifies.
// Returns { providers: ranked [{provider, vehicle, distance, score}], radius, tried:[...] }.
function matchProviders(booking, providers, radiusSteps, ctx) {
  const steps = (radiusSteps && radiusSteps.length ? radiusSteps : [5, 10, 20]).slice().sort(function (a, b) { return a - b; });
  const eligible = [];
  providers.forEach(function (p) {
    const e = eligibility(p, booking, ctx);
    if (!e.ok) return;
    const loc = areaDistance(p, booking);
    if (loc.distance === null && !loc.cityOnly) return;                      // does not cover this location at all
    eligible.push({ provider: p, vehicle: e.vehicle || null, distance: loc.distance, cityOnly: loc.cityOnly });
  });
  const tried = [];
  for (let i = 0; i < steps.length; i++) {
    const r = steps[i];
    tried.push(r);
    const within = eligible.filter(function (x) { return x.cityOnly || x.distance <= r; });
    if (within.length) {
      within.forEach(function (x) { x.score = score(x, r); });
      within.sort(function (a, b) { return b.score - a.score; });
      return { providers: within, radius: r, tried: tried };
    }
  }
  return { providers: [], radius: steps[steps.length - 1], tried: tried };
}
function score(x, radius) {
  const p = x.provider;
  const near = x.distance === null ? 0.3 : 1 - Math.min(1, x.distance / radius);          // coordinates beat city-only matches
  const rating = p.rating_count > 0 ? (p.rating_avg || 0) / 5 : 0.6;                      // unrated providers get a neutral score
  const exp = Math.min(1, (p.jobs_completed || 0) / 50);
  const free = 1 - Math.min(1, (p.jobs_on_date || 0) / Math.max(1, p.max_jobs_per_day || 1));
  return Math.round((near * 0.4 + rating * 0.3 + exp * 0.15 + free * 0.15) * 1000) / 1000;
}

// ── pricing ──
const DEFAULT_RULES = {
  moving: { base: 15000, per_km: 350, min_per_km: 150, max_per_km: 1200, load_unload: 8000, extra_worker: 4000, packing: 10000, estimate_spread_pct: 20,
    vehicle_multiplier: { small_van: 1, pickup: 1.2, small_truck: 1.8, medium_truck: 2.6, large_truck: 3.6, heavy_truck: 5 } },
  cleaning: { base: 12000, per_room: 4000, min_per_room: 1500, max_per_room: 15000, frequency_discount_pct: 10, estimate_spread_pct: 25 },
  fumigation: { base: 15000, per_room: 3500, min_per_room: 1500, max_per_room: 12000, estimate_spread_pct: 25, severity_multiplier: { low: 1, medium: 1.3, high: 1.7 } },
};
// Ghana (cedi) defaults. Admin overrides live in svc_price_rules_gh. Amounts are in GHS, not converted from naira.
const DEFAULT_RULES_GHS = {
  moving: { base: 200, per_km: 5, min_per_km: 2, max_per_km: 15, load_unload: 100, extra_worker: 50, packing: 120, estimate_spread_pct: 20,
    vehicle_multiplier: { small_van: 1, pickup: 1.2, small_truck: 1.8, medium_truck: 2.6, large_truck: 3.6, heavy_truck: 5 } },
  cleaning: { base: 150, per_room: 50, min_per_room: 20, max_per_room: 200, frequency_discount_pct: 10, estimate_spread_pct: 25 },
  fumigation: { base: 200, per_room: 45, min_per_room: 20, max_per_room: 160, estimate_spread_pct: 25, severity_multiplier: { low: 1, medium: 1.3, high: 1.7 } },
};
const GH_REGIONS = ['greater accra', 'ashanti', 'western', 'western north', 'central', 'eastern', 'volta', 'oti', 'northern', 'savannah', 'north east', 'upper east', 'upper west', 'bono', 'bono east', 'ahafo'];
// 'GHS' for a Ghana region, else 'NGN'. Accepts "Greater Accra Region", "Greater Accra", etc.
function currencyOfState(state) {
  const t = String(state || "").toLowerCase().replace(/\s*region\s*/g, ' ').replace(/\s+/g, ' ').trim();
  return t && GH_REGIONS.indexOf(t) !== -1 ? 'GHS' : 'NGN';
}
function rules(custom) {
  const ghs = !!(custom && custom.__currency === 'GHS');
  const out = JSON.parse(JSON.stringify(ghs ? DEFAULT_RULES_GHS : DEFAULT_RULES));
  Object.keys(custom || {}).forEach(function (k) { if (out[k]) Object.assign(out[k], custom[k]); });
  return out;
}
function roundUp(n, step) { return Math.ceil(n / (step || 100)) * (step || 100); }
function roomsOf(d) { return Math.max(1, (parseInt(d.bedrooms, 10) || parseInt(d.rooms, 10) || 1) + (parseInt(d.bathrooms, 10) || 0) * 0.5); }

// Price for ONE provider's own rates (used for instant bookings). Rates are clamped to the admin's approved band.
// rate: {base_price, unit_price}; vehicle (moving): {vehicle_type, load_unload_fee, extra_worker_fee, packing_fee}
// Optional extras. A provider offers an extra by setting its price (> 0). A requested extra the provider has not priced is
// reported as unavailable and is never added to the total.
const EXTRA_LABELS = {
  electronics: 'Fridge / electronics handling', stairs: 'Stairs / no lift', heavy: 'Heavy items', loading_help: 'Loading & unloading', packing_help: 'Packing assistance',
  deep_clean: 'Deep cleaning', inside_fridge: 'Inside the fridge', inside_oven: 'Inside the oven / cooker', windows: 'Windows and glass', laundry_ironing: 'Laundry and ironing',
  carpet_upholstery: 'Carpets and upholstery', balcony_outdoor: 'Balcony / outdoor area', post_construction: 'Post-construction clean', move_in_out: 'Move-in / move-out clean', bring_supplies: 'Provider brings supplies',
  outdoor_garden: 'Outdoor / garden area', roof_ceiling: 'Roof and ceiling', kitchen_deep: 'Kitchen deep treatment', follow_up_visit: 'Follow-up visit', rodent_proofing: 'Rodent proofing', termite_treatment: 'Termite treatment',
};
function priceFor(category, details, distanceKm, rate, vehicle, customRules) {
  const R = rules(customRules)[category];
  if (!R) throw new Error('Unknown category');
  const d = details || {};
  let amount, parts = [];
  const unavailable = [];
  const platform = !!rate.platform;                 // platform estimate: fall back to default fees when no provider prices exist
  const ex = rate.extras || {};
  const addExtra = function (key, wanted, fee, fallback) {
    if (!wanted) return;
    fee = Number(fee) || 0;
    if (!fee && platform) fee = fallback || 0;
    if (fee > 0) { amount += fee; parts.push([EXTRA_LABELS[key] || key, fee]); } else if (!platform) unavailable.push({ key: key, label: EXTRA_LABELS[key] || key });
  };
  if (category === 'moving') {
    const perKm = clamp(rate.unit_price || R.per_km, R.min_per_km, R.max_per_km);
    const mult = (R.vehicle_multiplier || {})[vehicle && vehicle.vehicle_type] || 1;
    const base = (rate.base_price || R.base);
    const km = distanceKm || 0;
    if (rate.route_price) {                                   // the provider's own price for this exact route
      amount = Number(rate.route_price);
      parts.push(['Route price', amount]);
    } else {
      amount = base * mult + perKm * km;
      parts.push(['Base (' + (vehicle ? vehicle.vehicle_type : 'vehicle') + ')', base * mult], ['Distance ' + km + ' km', perKm * km]);
    }
    addExtra('electronics', d.electronics, ex.electronics, 0);
    addExtra('stairs', d.stairs, ex.stairs, 0);
    addExtra('heavy', d.heavy_items, ex.heavy, 0);
    addExtra('loading_help', d.loading_help, (vehicle && vehicle.load_unload_fee) || ex.loading_help, R.load_unload);
    const extra = Math.max(0, (parseInt(d.workers_needed, 10) || 0) - 2);
    if (extra) { const f = ((vehicle && vehicle.extra_worker_fee) || R.extra_worker) * extra; amount += f; parts.push(['Extra workers x' + extra, f]); }
    addExtra('packing_help', d.packing_help, (vehicle && vehicle.packing_fee) || ex.packing_help, R.packing);
  } else {
    const perRoom = clamp(rate.unit_price || R.per_room, R.min_per_room, R.max_per_room);
    const rooms = roomsOf(d);
    amount = (rate.base_price || R.base) + perRoom * rooms;
    parts.push(['Base', rate.base_price || R.base], ['Rooms x' + rooms, perRoom * rooms]);
    if (category === 'fumigation') {
      const m = (R.severity_multiplier || {})[d.severity] || 1;
      if (m !== 1) { const add = amount * (m - 1); amount += add; parts.push(['Severity (' + d.severity + ')', add]); }
    }
    if (category === 'cleaning' && d.frequency && d.frequency !== 'once') {
      const off = amount * (R.frequency_discount_pct || 0) / 100; amount -= off; parts.push(['Recurring discount', -off]);
    }
    const wantedExtras = category === 'cleaning' ? d.cleaning_options : d.fumigation_options;
    (Array.isArray(wantedExtras) ? wantedExtras : []).forEach(function (k) { addExtra(k, true, ex[k], 0); });
  }
  amount = roundUp(amount, customRules && customRules.__currency === 'GHS' ? 1 : 100);
  return { amount: amount, breakdown: parts.map(function (p) { return { label: p[0], amount: Math.round(p[1]) }; }), is_estimate: false, unavailable: unavailable };
}
// Platform-level range shown BEFORE a provider is chosen. Always flagged as an estimate.
function estimateRange(category, details, distanceKm, minRankVehicle, customRules) {
  const R = rules(customRules)[category];
  const veh = category === 'moving' ? { vehicle_type: minRankVehicle || 'small_truck' } : null;
  const mid = priceFor(category, details, distanceKm, { platform: true }, veh, customRules).amount;
  const spread = (R.estimate_spread_pct || 20) / 100;
  const step = customRules && customRules.__currency === 'GHS' ? 5 : 500;
  return { low: roundUp(mid * (1 - spread), step), high: roundUp(mid * (1 + spread), step), is_estimate: true };
}
// Finds the provider's own price for a route. A route is { from_area, to_area, vehicle_type, price, active }.
// fromText / toText are the customer's pickup and destination text (area name + address). An area matches when its
// name appears in that text. Vehicle-specific routes beat any-vehicle routes; a route with both areas beats one with a blank side.
function routePriceFor(routes, vehicleType, fromText, toText) {
  const f = norm(fromText), t = norm(toText);
  let best = null, bestScore = -1;
  (routes || []).forEach(function (r) {
    if (r.active === false || !(Number(r.price) > 0)) return;
    if (r.vehicle_type && r.vehicle_type !== vehicleType) return;
    const fa = norm(r.from_area), ta = norm(r.to_area);
    if (fa && !f.includes(fa)) return;
    if (ta && !t.includes(ta)) return;
    const sc = (r.vehicle_type ? 4 : 0) + (fa ? 2 : 0) + (ta ? 2 : 0) + Math.min(1, (fa.length + ta.length) / 40);
    if (sc > bestScore) { bestScore = sc; best = Number(r.price); }
  });
  return best;
}
function clamp(n, lo, hi) { return Math.min(hi, Math.max(lo, Number(n))); }

function genCode(n) { let s = ''; for (let i = 0; i < (n || 4); i++) s += Math.floor(Math.random() * 10); return s; }

module.exports = { stateKey, EXTRA_LABELS, STATUSES, TRANSITIONS, canTransition, toKobo, calcCommission, cancellationOutcome, cancellationSettlement, bearingDeg, areaDistance, scheduledStart, haversineKm, roadDistanceKm,
  minVehicleRank, vehicleFits, routePriceFor, eligibility, matchProviders, inWindow, priceFor, estimateRange, rules, DEFAULT_RULES, DEFAULT_RULES_GHS, GH_REGIONS, currencyOfState, genCode, roundUp };
