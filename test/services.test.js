const test = require('node:test');
const assert = require('node:assert/strict');
const L = require('../services/logic');

const VT = [
  { code: 'small_van', rank: 1, max_bedrooms: 1, capacity_m3: 3 }, { code: 'pickup', rank: 2, max_bedrooms: 1, capacity_m3: 4 },
  { code: 'small_truck', rank: 3, max_bedrooms: 2, capacity_m3: 12 }, { code: 'medium_truck', rank: 4, max_bedrooms: 3, capacity_m3: 25 },
  { code: 'large_truck', rank: 5, max_bedrooms: 5, capacity_m3: 40 }, { code: 'heavy_truck', rank: 6, max_bedrooms: 99, capacity_m3: 60 },
];
const ctx = { vehicleTypes: VT };
function provider(over) {
  return Object.assign({ id: 'p1', category_id: 'cleaning', status: 'verified', is_online: true, rating_avg: 4.5, rating_count: 10, jobs_completed: 20,
    max_jobs_per_day: 2, jobs_on_date: 0, areas: [{ city: 'Abuja', lat: 9.0765, lng: 7.3986, radius_km: 30 }],
    services: [{ subcategory_code: 'clean_deep', active: true }], vehicles: [], availability: [], has_approved_permit: true }, over || {});
}
const booking = function (over) { return Object.assign({ category_id: 'cleaning', subcategory_code: 'clean_deep', city: 'Abuja', lat: 9.0765, lng: 7.3986,
  scheduled_date: '2026-12-20', scheduled_time: '10:00', details: {} }, over || {}); };

// ── commission ──
test('20% of N100,000 is N20,000 and the provider gets N80,000', () => {
  const c = L.calcCommission(100000, 20);
  assert.equal(c.commission, 20000); assert.equal(c.provider, 80000); assert.equal(c.gross, 100000);
});
test('commission never leaves a stray kobo: parts always add up to the total', () => {
  [1, 99.99, 12345.67, 33333.33, 100000.01].forEach(function (g) {
    const c = L.calcCommission(g, 20);
    assert.equal(Math.round((c.commission + c.provider) * 100), Math.round(g * 100));
  });
});
test('commission rate is configurable and validated', () => {
  assert.equal(L.calcCommission(50000, 15).commission, 7500);
  assert.throws(() => L.calcCommission(50000, 101));
  assert.throws(() => L.calcCommission(50000, -1));
  assert.throws(() => L.calcCommission(0, 20));
});

// ── status transitions ──
test('a booking follows the happy path in order', () => {
  const path = ['REQUESTED', 'MATCHING', 'PROVIDER_ACCEPTED', 'PAYMENT_PENDING', 'PAYMENT_CONFIRMED', 'PROVIDER_EN_ROUTE', 'IN_PROGRESS', 'COMPLETED', 'SETTLEMENT_PENDING', 'SETTLED'];
  for (let i = 0; i < path.length - 1; i++) assert.ok(L.canTransition(path[i], path[i + 1]), path[i] + ' -> ' + path[i + 1]);
});
test('illegal jumps are refused (cannot skip payment, cannot reopen a finished job)', () => {
  assert.ok(!L.canTransition('MATCHING', 'IN_PROGRESS'));
  assert.ok(!L.canTransition('PROVIDER_ACCEPTED', 'PAYMENT_CONFIRMED'));
  assert.ok(!L.canTransition('COMPLETED', 'IN_PROGRESS'));
  assert.ok(!L.canTransition('SETTLED', 'MATCHING'));
  assert.ok(L.canTransition('CANCELLED', 'PROVIDER_ACCEPTED') && L.canTransition('CANCELLED', 'MATCHING'), 'unpaid cancelled bookings can be reopened');
  assert.ok(!L.canTransition('CANCELLED', 'PAYMENT_CONFIRMED') && !L.canTransition('REFUNDED', 'MATCHING'));
  assert.ok(!L.canTransition('REJECTED', 'MATCHING'));
  assert.ok(!L.canTransition('IN_PROGRESS', 'CANCELLED'));
});

// ── cancellation / refunds ──
test('unpaid cancellation costs nothing', () => {
  const o = L.cancellationOutcome({ status: 'PAYMENT_PENDING', scheduled_date: '2026-12-20' }, 0, null, new Date('2026-12-19T00:00:00Z'));
  assert.deepEqual([o.allowed, o.fee, o.refund], [true, 0, 0]);
});
test('paid cancellation more than 24h ahead is a full refund', () => {
  const o = L.cancellationOutcome({ status: 'PAYMENT_CONFIRMED', scheduled_date: '2026-12-20', scheduled_time: '10:00' }, 100000, null, new Date('2026-12-18T10:00:00Z'));
  assert.equal(o.fee, 0); assert.equal(o.refund, 100000);
});
test('paid cancellation inside 24h keeps the late fee', () => {
  const o = L.cancellationOutcome({ status: 'PAYMENT_CONFIRMED', scheduled_date: '2026-12-20', scheduled_time: '10:00' }, 100000, null, new Date('2026-12-19T20:00:00Z'));
  assert.equal(o.fee, 10000); assert.equal(o.refund, 90000);
});
test('cancelling once the provider is en route keeps the higher fee; a started job cannot be cancelled', () => {
  const o = L.cancellationOutcome({ status: 'PROVIDER_EN_ROUTE', scheduled_date: '2026-12-20' }, 100000, null, new Date('2026-12-20T08:00:00Z'));
  assert.equal(o.fee, 50000);
  assert.equal(L.cancellationOutcome({ status: 'IN_PROGRESS' }, 100000).allowed, false);
});

// ── matching ──
test('a verified, online provider offering the service in range is matched', () => {
  const m = L.matchProviders(booking(), [provider()], [5, 10, 20], ctx);
  assert.equal(m.providers.length, 1); assert.equal(m.radius, 5);
});
test('unverified, suspended, offline and wrong-service providers are never matched', () => {
  const ps = [provider({ id: 'a', status: 'pending' }), provider({ id: 'b', status: 'suspended' }), provider({ id: 'c', is_online: false }),
    provider({ id: 'd', services: [{ subcategory_code: 'clean_carpet' }] }), provider({ id: 'e', category_id: 'moving' })];
  assert.equal(L.matchProviders(booking(), ps, [5, 10, 20], ctx).providers.length, 0);
});
test('search expands 5 -> 10 -> 20 km until someone qualifies', () => {
  // provider ~8 km away (0.072 deg lat ~ 8 km)
  const p = provider({ areas: [{ city: 'Abuja', lat: 9.0765 + 0.072, lng: 7.3986, radius_km: 30 }] });
  const m = L.matchProviders(booking(), [p], [5, 10, 20], ctx);
  assert.equal(m.radius, 10); assert.deepEqual(m.tried, [5, 10]);
  const far = provider({ areas: [{ city: 'Abuja', lat: 9.0765 + 0.3, lng: 7.3986, radius_km: 50 }] });
  assert.equal(L.matchProviders(booking(), [far], [5, 10, 20], ctx).providers.length, 0);
});
test('a provider whose own coverage does not reach the customer is not matched, however close the search radius', () => {
  const p = provider({ areas: [{ city: 'Kano', state: 'Kano', lat: 9.0765 + 0.05, lng: 7.3986, radius_km: 2 }] });
  assert.equal(L.matchProviders(booking(), [p], [5, 10, 20], ctx).providers.length, 0);
});
test('fully booked and outside-hours providers are skipped', () => {
  assert.equal(L.matchProviders(booking(), [provider({ jobs_on_date: 2 })], [5], ctx).providers.length, 0);
  const sunday = '2026-12-20'; // a Sunday
  const wd = new Date(sunday + 'T12:00:00+01:00').getUTCDay();
  assert.equal(L.matchProviders(booking(), [provider({ availability: [{ weekday: (wd + 1) % 7, start_time: '08:00', end_time: '18:00' }] })], [5], ctx).providers.length, 0);
  assert.equal(L.matchProviders(booking(), [provider({ availability: [{ weekday: wd, start_time: '08:00', end_time: '18:00' }] })], [5], ctx).providers.length, 1);
});
test('ranking prefers closer, better-rated providers', () => {
  const near = provider({ id: 'near', rating_avg: 4.0 });
  const far = provider({ id: 'far', areas: [{ city: 'Abuja', lat: 9.0765 + 0.03, lng: 7.3986, radius_km: 30 }] });
  const m = L.matchProviders(booking(), [far, near], [10], ctx);
  assert.equal(m.providers[0].provider.id, 'near');
});
test('city-only providers (no coordinates) still match by city but rank below coordinate matches', () => {
  const noCoords = provider({ id: 'city', areas: [{ city: 'Abuja', radius_km: 20 }] });
  const withCoords = provider({ id: 'gps' });
  const m = L.matchProviders(booking(), [noCoords, withCoords], [5], ctx);
  assert.equal(m.providers.length, 2); assert.equal(m.providers[0].provider.id, 'gps');
});
test('fumigation needs an approved permit', () => {
  const b = booking({ category_id: 'fumigation', subcategory_code: 'fum_termite' });
  const p = provider({ category_id: 'fumigation', services: [{ subcategory_code: 'fum_termite' }], has_approved_permit: false });
  assert.equal(L.matchProviders(b, [p], [5], ctx).providers.length, 0);
  p.has_approved_permit = true;
  assert.equal(L.matchProviders(b, [p], [5], ctx).providers.length, 1);
});

// ── moving: vehicle suitability ──
const mover = function (type, workers) { return provider({ id: type, category_id: 'moving', services: [{ subcategory_code: 'moving_standard' }],
  vehicles: [{ vehicle_type: type, active: true, workers_available: workers || 3 }] }); };
const mbooking = function (details) { return booking({ category_id: 'moving', subcategory_code: 'moving_standard', details: details }); };
test('a small van is never assigned to a 3-bedroom move', () => {
  const m = L.matchProviders(mbooking({ bedrooms: 3 }), [mover('small_van'), mover('pickup')], [5], ctx);
  assert.equal(m.providers.length, 0);
});
test('3-bedroom move needs a medium truck or bigger; larger trucks may serve smaller jobs', () => {
  assert.equal(L.minVehicleRank({ bedrooms: 3 }, VT), 4);
  const m = L.matchProviders(mbooking({ bedrooms: 3 }), [mover('medium_truck'), mover('large_truck'), mover('small_truck')], [5], ctx);
  assert.deepEqual(m.providers.map(x => x.provider.id).sort(), ['large_truck', 'medium_truck']);
});
test('heavy items force at least a medium truck, a full load bumps one size', () => {
  assert.equal(L.minVehicleRank({ bedrooms: 1, heavy_items: true }, VT), 4);
  assert.equal(L.minVehicleRank({ bedrooms: 2, volume: 'full' }, VT), 4);
  assert.equal(L.minVehicleRank({ bedrooms: 1, estimated_volume_m3: 30 }, VT), 5);
});
test('goods weight picks a vehicle that can carry it', () => {
  const kgTypes = VT.map((t, i) => Object.assign({}, t, { capacity_kg: [500, 1000, 2000, 5000, 10000, 20000][i] }));
  assert.equal(L.minVehicleRank({ move_kind: 'goods', goods_weight: 'under_500kg' }, kgTypes), 1);
  assert.equal(L.minVehicleRank({ move_kind: 'goods', goods_weight: '1t_3t' }, kgTypes), 4);
  assert.equal(L.minVehicleRank({ move_kind: 'goods', goods_weight: 'over_10t' }, kgTypes), 6);
});
test('provider with too few workers is skipped', () => {
  assert.equal(L.matchProviders(mbooking({ bedrooms: 1, workers_needed: 4 }), [mover('pickup', 2)], [5], ctx).providers.length, 0);
});

// ── pricing ──
test('moving price grows with distance and vehicle size', () => {
  const a = L.priceFor('moving', {}, 10, {}, { vehicle_type: 'pickup' }).amount;
  const b = L.priceFor('moving', {}, 30, {}, { vehicle_type: 'pickup' }).amount;
  const c = L.priceFor('moving', {}, 10, {}, { vehicle_type: 'large_truck' }).amount;
  assert.ok(b > a && c > a);
});
test('a provider cannot price outside the admin-approved band', () => {
  const cheap = L.priceFor('cleaning', { bedrooms: 2 }, 0, { unit_price: 10 }, null).amount;
  const floor = L.priceFor('cleaning', { bedrooms: 2 }, 0, { unit_price: 1500 }, null).amount;
  assert.equal(cheap, floor);
  const greedy = L.priceFor('cleaning', { bedrooms: 2 }, 0, { unit_price: 999999 }, null).amount;
  const cap = L.priceFor('cleaning', { bedrooms: 2 }, 0, { unit_price: 15000 }, null).amount;
  assert.equal(greedy, cap);
});
test('the estimate is a range and is always flagged as an estimate', () => {
  const e = L.estimateRange('fumigation', { bedrooms: 3, severity: 'high' }, 0);
  assert.ok(e.is_estimate && e.low < e.high);
});
test('admin pricing rules override defaults', () => {
  const base = L.priceFor('cleaning', { bedrooms: 1 }, 0, {}, null).amount;
  const more = L.priceFor('cleaning', { bedrooms: 1 }, 0, {}, null, { cleaning: { base: 50000 } }).amount;
  assert.ok(more > base);
});

// ── geography ──
test('haversine: Abuja to Lagos is roughly 530 km straight line', () => {
  const d = L.haversineKm(9.0765, 7.3986, 6.5244, 3.3792);
  assert.ok(d > 500 && d < 560);
  assert.equal(L.haversineKm(null, 1, 2, 3), null);
});

// ── service fee, radar bearing ──
test('cancelling free refunds the job price AND the service fee', () => {
  const o = L.cancellationSettlement({ status: 'PAYMENT_CONFIRMED', scheduled_date: '2026-12-20', scheduled_time: '10:00' }, 102000, 2000, null, new Date('2026-12-18T10:00:00Z'));
  assert.deepEqual([o.cancel_fee, o.booking_fee_kept, o.refund], [0, 0, 102000]);
});
test('a late cancellation charges the fee on the job price only and GetHome keeps the service fee', () => {
  const o = L.cancellationSettlement({ status: 'PAYMENT_CONFIRMED', scheduled_date: '2026-12-20', scheduled_time: '10:00' }, 102000, 2000, null, new Date('2026-12-19T20:00:00Z'));
  assert.equal(o.cancel_fee, 10000); assert.equal(o.booking_fee_kept, 2000); assert.equal(o.refund, 90000);
  assert.equal(o.cancel_fee + o.booking_fee_kept + o.refund, 102000);
});
test('a started job cannot be cancelled even with a service fee', () => {
  assert.equal(L.cancellationSettlement({ status: 'IN_PROGRESS' }, 102000, 2000).allowed, false);
});
test('unpaid cancellation with a configured service fee costs nothing', () => {
  const o = L.cancellationSettlement({ status: 'PAYMENT_PENDING', scheduled_date: '2026-12-20' }, 0, 2000);
  assert.deepEqual([o.allowed, o.cancel_fee, o.refund], [true, 0, 0]);
});
test('compass bearing: north 0, east 90, south 180, west 270', () => {
  assert.equal(Math.round(L.bearingDeg(9, 7, 10, 7)), 0);
  assert.equal(Math.round(L.bearingDeg(9, 7, 9, 8)), 90);
  assert.equal(Math.round(L.bearingDeg(9, 7, 8, 7)), 180);
  assert.equal(Math.round(L.bearingDeg(9, 7, 9, 6)), 270);
  assert.equal(L.bearingDeg(null, 7, 9, 6), null);
});

test('route price: the provider\'s own route price replaces base + distance, vehicle-specific wins, extras are added', () => {
  const L = require('../services/logic');
  const routes = [
    { from_area: 'Kuje', to_area: 'Lugbe', vehicle_type: null, price: 14000, active: true },
    { from_area: 'Kuje', to_area: 'Guzape', vehicle_type: null, price: 21000, active: true },
    { from_area: 'Kuje', to_area: 'Lugbe', vehicle_type: 'pickup', price: 12000, active: true },
    { from_area: 'Kuje', to_area: 'Wuse', vehicle_type: null, price: 9000, active: false },
  ];
  assert.equal(L.routePriceFor(routes, 'small_truck', 'Kuje, Abuja', 'Lugbe Estate'), 14000);
  assert.equal(L.routePriceFor(routes, 'pickup', 'Kuje', 'Lugbe'), 12000);            // vehicle-specific beats any-vehicle
  assert.equal(L.routePriceFor(routes, 'small_truck', 'Kuje', 'Guzape, Abuja'), 21000); // a farther destination costs more
  assert.equal(L.routePriceFor(routes, 'small_truck', 'Kuje', 'Wuse'), null);          // inactive route ignored
  assert.equal(L.routePriceFor(routes, 'small_truck', 'Gwarinpa', 'Lugbe'), null);     // other pickup area
  const veh = { vehicle_type: 'small_truck' };
  const plain = L.priceFor('moving', { electronics: true }, 12, { route_price: 14000, extras: { electronics: 2000 } }, veh);
  assert.equal(plain.amount, 16000);
  assert.ok(plain.breakdown.some(function (b) { return b.label === 'Route price' && b.amount === 14000; }));
  const noElectronics = L.priceFor('moving', {}, 12, { route_price: 14000, extras: { electronics: 2000 } }, veh);
  assert.equal(noElectronics.amount, 14000);                                            // extra only when the customer ticked it
  const byKm = L.priceFor('moving', {}, 12, { base_price: 10000, unit_price: 300 }, veh);
  assert.ok(byKm.amount > 0 && !byKm.breakdown.some(function (b) { return b.label === 'Route price'; }));
});

test('currency follows the state: Ghana regions use cedis', () => {
  assert.equal(L.currencyOfState('Greater Accra'), 'GHS');
  assert.equal(L.currencyOfState('Ashanti Region'), 'GHS');
  assert.equal(L.currencyOfState('Lagos'), 'NGN');
  assert.equal(L.currencyOfState(''), 'NGN');
});
test('Ghana prices use the separate cedi rules', () => {
  const ghs = L.priceFor('cleaning', { bedrooms: 2 }, 0, {}, null, { __currency: 'GHS' });
  const ngn = L.priceFor('cleaning', { bedrooms: 2 }, 0, {}, null, {});
  assert.ok(ghs.amount < 1000 && ngn.amount > 10000);
  const est = L.estimateRange('moving', {}, 20, 'small_truck', { __currency: 'GHS' });
  assert.ok(est.high < 5000);
});

test('same-state providers match even outside their radius, and a travel state (state only) matches the whole state', () => {
  const b = Object.assign(booking(), { state: 'FCT', city: 'Gwagwalada' });
  const sameState = provider({ areas: [{ city: 'Abuja', state: 'Federal Capital Territory', lat: 9.0765 + 0.3, lng: 7.3986, radius_km: 5 }] });
  assert.equal(L.matchProviders(b, [sameState], [5, 10, 20], ctx).providers.length, 1);
  const travels = provider({ areas: [{ city: 'Kano', state: 'Kano', lat: 12, lng: 8.5, radius_km: 10 }, { city: '', state: 'FCT', lat: null, lng: null, radius_km: 20 }] });
  assert.equal(L.matchProviders(b, [travels], [5, 10, 20], ctx).providers.length, 1);
  const elsewhere = provider({ areas: [{ city: 'Kano', state: 'Kano', lat: 12, lng: 8.5, radius_km: 10 }] });
  assert.equal(L.matchProviders(b, [elsewhere], [5, 10, 20], ctx).providers.length, 0);
});

test('extras: priced extras are added, unpriced ones are reported and never charged', () => {
  const d = { bedrooms: 2, cleaning_options: ['laundry_ironing', 'inside_oven'] };
  const r = L.priceFor('cleaning', d, 0, { extras: { laundry_ironing: 3000 } }, null, {});
  assert.ok(r.breakdown.some(b => b.label === 'Laundry and ironing' && b.amount === 3000));
  assert.deepEqual(r.unavailable.map(u => u.key), ['inside_oven']);
  const base = L.priceFor('cleaning', { bedrooms: 2 }, 0, {}, null, {});
  assert.equal(r.amount - base.amount, 3000);
  const m = L.priceFor('moving', { packing_help: true, stairs: true }, 10, { extras: { stairs: 2500 } }, { vehicle_type: 'small_van' }, {});
  assert.deepEqual(m.unavailable.map(u => u.key), ['packing_help']);
  const f = L.priceFor('fumigation', { bedrooms: 2, fumigation_options: ['follow_up_visit'] }, 0, { extras: { follow_up_visit: 5000 } }, null, {});
  assert.ok(f.breakdown.some(b => b.amount === 5000) && f.unavailable.length === 0);
});

test('a provider is only matched for services the admin has approved', () => {
  const b = booking({ category_id: 'solar', subcategory_code: 'solar_home' });
  const base = { category_id: 'solar', services: [{ subcategory_code: 'solar_home', active: true, approval_status: 'pending' }] };
  assert.equal(L.eligibility(provider(base), b, { vehicleTypes: [] }).ok, false);
  base.services[0].approval_status = 'rejected';
  assert.equal(L.eligibility(provider(base), b, { vehicleTypes: [] }).ok, false);
  base.services[0].approval_status = 'approved';
  assert.equal(L.eligibility(provider(base), b, { vehicleTypes: [] }).ok, true);
  base.services[0].approval_status = undefined;                        // older rows without the field keep working
  assert.equal(L.eligibility(provider(base), b, { vehicleTypes: [] }).ok, true);
});
