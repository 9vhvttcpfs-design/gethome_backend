// GetHome Services - shared server-side helpers: settings, notifications, audit, status changes,
// provider dispatch, Flutterwave payments / refunds / payouts. Business rules live in logic.js.
const L = require('./logic');

const ACTIVE_JOB = ['PROVIDER_ACCEPTED', 'PAYMENT_PENDING', 'PAYMENT_CONFIRMED', 'PROVIDER_EN_ROUTE', 'IN_PROGRESS'];
const BUCKET = 'service-files';

module.exports = function createCore(db, hooks) {
  hooks = hooks || {};
  const FLW = 'https://api.flutterwave.com/v3';
  const flwHeaders = function () { return { Authorization: 'Bearer ' + process.env.FLW_SECRET_KEY, 'Content-Type': 'application/json' }; };

  // ── settings (app_settings, svc_* keys) ──
  let cache = null, cacheAt = 0;
  async function settings(force) {
    if (!force && cache && Date.now() - cacheAt < 15000) return cache;
    const { data, error } = await db.from('app_settings').select('setting_key, setting_value, setting_json').like('setting_key', 'svc\\_%');
    // A failed read must never be mistaken for "no settings": that silently reset the search radius (and fees) to the defaults for a while.
    const failed = !!error || !Array.isArray(data);
    if (failed) {
      console.error('svc settings read failed:', error && error.message);
      if (cache) { cacheAt = Date.now() - 10000; return cache; }       // keep the last good settings and retry in a few seconds
    }
    const m = {};
    (data || []).forEach(function (r) { m[r.setting_key] = r.setting_json || r.setting_value; });
    const num = function (k, d) { const n = parseFloat(m[k]); return isFinite(n) ? n : d; };
    const steps = String(m.svc_radius_steps_km || '5,10,20').split(',').map(function (x) { return parseFloat(x); }).filter(function (x) { return x > 0; });
    cache = {
      enabled: String(m.svc_enabled) !== 'false',
      commission_pct: Math.min(100, Math.max(0, num('svc_commission_pct', 20))),
      radius_steps: steps.length ? steps : [5, 10, 20],
      accept_window_minutes: num('svc_accept_window_minutes', 10),
      quote_window_hours: num('svc_quote_window_hours', 24),
      auto_confirm_hours: num('svc_auto_confirm_hours', 48),
      min_payout: num('svc_min_payout', 5000),
      booking_fee: Math.max(0, num('svc_booking_fee', 0)),
      pilot_cities: String(m.svc_pilot_cities || '').split(',').map(function (x) { return x.trim().toLowerCase(); }).filter(Boolean),
      cancel_policy: typeof m.svc_cancel_policy === 'object' && m.svc_cancel_policy ? m.svc_cancel_policy : {},
      price_rules: typeof m.svc_price_rules === 'object' && m.svc_price_rules ? m.svc_price_rules : {},
      // Ghana (cedi) settings are separate: amounts are entered in GHS, never converted from naira.
      min_payout_gh: num('svc_min_payout_gh', 50),
      booking_fee_gh: Math.max(0, num('svc_booking_fee_gh', 0)),
      price_rules_gh: typeof m.svc_price_rules_gh === 'object' && m.svc_price_rules_gh ? m.svc_price_rules_gh : {},
      templates: typeof m.svc_templates === 'object' && m.svc_templates ? m.svc_templates : {},
    };
    cacheAt = failed ? Date.now() - 12000 : Date.now();      // after a failed first read, retry within seconds
    return cache;
  }
  function bust() { cache = null; }
  // ── currency: NGN for Nigeria, GHS for Ghana regions ──
  const curOf = function (x) { return L.currencyOfState(x && (x.state || x.base_state)); };
  const rulesFor = function (s, cur) { return cur === 'GHS' ? Object.assign({ __currency: 'GHS' }, s.price_rules_gh) : s.price_rules; };
  const feeFor = function (s, cur) { return cur === 'GHS' ? s.booking_fee_gh : s.booking_fee; };
  const minPayoutFor = function (s, cur) { return cur === 'GHS' ? s.min_payout_gh : s.min_payout; };
  async function bookingCur(id) { const { data } = await db.from('svc_bookings').select('state').eq('id', id).maybeSingle(); return curOf(data); }
  async function providerCur(id) { const { data } = await db.from('svc_providers').select('base_state').eq('id', id).maybeSingle(); return curOf(data); }
  const money = function (cur, n) { return (cur === 'GHS' ? 'GHS ' : 'NGN ') + (Math.round(Number(n) * 100) / 100).toLocaleString(); };

  // ── audit / history ──
  async function audit(actorId, role, action, entity, entityId, data) {
    try { await db.from('svc_audit_log').insert([{ actor_id: actorId || null, actor_role: role || null, action: action, entity: entity || null, entity_id: entityId ? String(entityId) : null, data: data || null }]); }
    catch (e) { console.error('svc audit failed:', e.message); }
  }
  async function history(bookingId, from, to, actorType, actorId, note) {
    try { await db.from('svc_status_history').insert([{ booking_id: bookingId, from_status: from, to_status: to, actor_type: actorType, actor_id: actorId || null, note: note || null }]); }
    catch (e) { console.error('svc history failed:', e.message); }
  }
  // Atomic status change: only succeeds if the booking is still in `from`. Returns the updated row or null.
  async function transition(bookingId, from, to, actorType, actorId, extra, note) {
    if (!L.canTransition(from, to)) throw new Error('Illegal status change ' + from + ' -> ' + to);
    const patch = Object.assign({}, extra || {}, { status: to, updated_at: new Date().toISOString() });
    const { data, error } = await db.from('svc_bookings').update(patch).eq('id', bookingId).eq('status', from).select().maybeSingle();
    if (error) throw new Error(error.message);
    if (data) await history(bookingId, from, to, actorType, actorId, note);
    return data || null;
  }

  // ── notifications: in-app row + email (push is not configured in this project) ──
  async function emailOf(userId) {
    if (!userId) return null;
    try {
      const { data: p } = await db.from('profiles').select('email').eq('id', userId).maybeSingle();
      if (p && p.email) return p.email;
      const { data: a } = await db.auth.admin.getUserById(userId);
      return (a && a.user && a.user.email) || null;
    } catch (e) { return null; }
  }
  function render(tpl, vars) { return String(tpl).replace(/\{(\w+)\}/g, function (_, k) { return vars && vars[k] !== undefined ? vars[k] : ''; }); }
  async function notify(userId, audience, bookingId, type, title, message, vars) {
    try {
      const s = await settings();
      const t = s.templates[type];
      if (t) { title = render(t.title || title, vars); message = render(t.message || message, vars); }
      await db.from('svc_notifications').insert([{ user_id: userId || null, audience: audience, booking_id: bookingId || null, type: type, title: title, message: message }]);
      if (audience === 'admin') { if (hooks.sendAdminEmail) await hooks.sendAdminEmail('GetHome Services: ' + title, message); }
      else if (hooks.sendCustomerEmail) { const to = await emailOf(userId); if (to) await hooks.sendCustomerEmail(to, 'GetHome Services: ' + title, message + '\n\nGetHome Services\nhttps://trygethome.online'); }
    } catch (e) { console.error('svc notify failed:', e.message); }
  }

  // ── provider candidates + dispatch ──
  async function loadCandidates(booking) {
    const { data, error } = await db.from('svc_providers')
      .select('*, svc_provider_services(*), svc_provider_vehicles(*), svc_provider_areas(*), svc_provider_availability(*), svc_provider_documents(doc_type,status), svc_provider_routes(*)')
      .eq('category_id', booking.category_id).eq('status', 'verified').eq('is_online', true);
    if (error) throw new Error(error.message);
    const list = data || [];
    const ids = list.map(function (p) { return p.id; });
    const busy = {};
    if (ids.length) {
      const { data: jobs } = await db.from('svc_bookings').select('provider_id').in('provider_id', ids)
        .eq('scheduled_date', booking.scheduled_date).in('status', ACTIVE_JOB).neq('id', booking.id || '00000000-0000-0000-0000-000000000000');
      (jobs || []).forEach(function (j) { busy[j.provider_id] = (busy[j.provider_id] || 0) + 1; });
    }
    return list.map(function (p) {
      return Object.assign({}, p, {
        services: p.svc_provider_services, vehicles: p.svc_provider_vehicles, areas: p.svc_provider_areas, availability: p.svc_provider_availability, routes: p.svc_provider_routes || [],
        jobs_on_date: busy[p.id] || 0,
        has_approved_permit: (p.svc_provider_documents || []).some(function (d) { return d.doc_type === 'permit' && d.status === 'approved'; }),
      });
    });
  }
  async function vehicleTypes() {
    const { data } = await db.from('svc_vehicle_types').select('*').eq('active', true).order('rank');
    return data || [];
  }
  // Price a provider would charge for this booking (used for instant bookings and offer previews).
  function providerPrice(booking, provider, vehicle, rules) {
    const svc = (provider.services || provider.svc_provider_services || []).find(function (x) { return x.subcategory_code === booking.subcategory_code; }) || {};
    let routePrice = null;
    if (booking.category_id === 'moving') {
      routePrice = L.routePriceFor(provider.routes || provider.svc_provider_routes, vehicle && vehicle.vehicle_type,
        [booking.pickup_area, booking.address, booking.city].join(' '), [booking.dest_area, booking.dest_address].join(' '));
    }
    return L.priceFor(booking.category_id, booking.details || {}, Number(booking.distance_km) || 0,
      { base_price: Number(svc.base_price) || 0, unit_price: Number(svc.unit_price) || 0, route_price: routePrice, extras: svc.extras || {} }, vehicle, rules);
  }

  // Every provider (and, for moving, every vehicle of theirs that fits) that can do this job, each with its OWN price,
  // cheapest first. Used so the customer can compare and pick. Nothing is assigned here.
  // `exclude` is a set of provider ids that must not be offered again (already declined or timed out for this booking).
  async function priceOptions(booking, exclude) {
    const s = await settings();
    const vts = await vehicleTypes();
    const maxR = s.radius_steps[s.radius_steps.length - 1] || 20;
    const out = [];
    const cands = await loadCandidates(booking);
    cands.forEach(function (p) {
      if (exclude && exclude.has(p.id)) return;
      const svc = (p.services || []).find(function (x) { return x.subcategory_code === booking.subcategory_code; });
      if (!svc || svc.quote_only) return;                                          // quotation-only services are not instantly priced
      const e = L.eligibility(p, booking, { vehicleTypes: vts });
      if (!e.ok) return;
      const loc = L.areaDistance(p, booking);
      if (loc.distance === null && !loc.cityOnly) return;
      if (loc.distance !== null && loc.distance > maxR && !loc.cityOnly) return;
      let vehicles = [null];
      if (booking.category_id === 'moving') {
        const minRank = L.minVehicleRank(booking.details || {}, vts);
        const need = parseInt((booking.details || {}).workers_needed, 10) || 0;
        vehicles = (p.vehicles || []).filter(function (v) { return L.vehicleFits(v, vts, minRank) && (v.workers_available || 0) >= need; }).slice(0, 4);
      }
      vehicles.forEach(function (v) {
        let pr;
        try { pr = providerPrice(booking, p, v, rulesFor(s, curOf(booking))); } catch (err) { return; }
        out.push({ provider_id: p.id, vehicle_id: v ? v.id : null, vehicle_type: v ? v.vehicle_type : null, name: p.business_name || p.full_name,
          rating_avg: p.rating_avg, rating_count: p.rating_count, jobs_completed: p.jobs_completed, team_size: p.team_size,
          distance_km: loc.distance === null ? null : Math.round(loc.distance * 10) / 10, price: pr.amount, breakdown: pr.breakdown,
          route_price: pr.breakdown.some(function (b) { return b.label === 'Route price'; }), unavailable: pr.unavailable || [], _p: p, _v: v });
      });
    });
    out.sort(function (a, b) { return a.price - b.price || (b.rating_avg || 0) - (a.rating_avg || 0); });
    if (out.length) out[0].best = true;
    return out;
  }
  // Sends the job to ONE provider the customer picked, at that provider's own price.
  async function dispatchTo(bookingId, opt) {
    const { data: b } = await db.from('svc_bookings').select('*').eq('id', bookingId).maybeSingle();
    if (!b || (b.status !== 'REQUESTED' && b.status !== 'MATCHING')) return { matched: 0 };
    const s = await settings();
    const expires = new Date(Date.now() + s.accept_window_minutes * 60000).toISOString();
    const round = (b.search_round || 0) + 1;
    const ins = await db.from('svc_booking_offers').upsert([{ booking_id: b.id, provider_id: opt.provider_id, status: 'offered', distance_km: opt.distance_km, proposed_amount: opt.price,
      vehicle_id: opt.vehicle_id, round: round, expires_at: expires }], { onConflict: 'booking_id,provider_id', ignoreDuplicates: true });
    if (ins.error) throw new Error(ins.error.message);
    const firstSearch = b.status === 'REQUESTED';
    if (firstSearch) await transition(b.id, 'REQUESTED', 'MATCHING', 'system', null, {}, 'Customer chose ' + opt.name);
    await db.from('svc_bookings').update({ preferred_provider_id: opt.provider_id, search_round: round, offer_expires_at: expires, updated_at: new Date().toISOString() }).eq('id', b.id);
    await notify(opt._p.user_id, 'provider', b.id, 'new_request', 'A customer chose you: ' + b.category_id + ' job',
      'A customer chose you for a ' + b.category_id + ' job in ' + b.city + ' on ' + String(b.scheduled_date).slice(0, 10) + '. Price ' + money(curOf(b), Math.round(opt.price)) +
      ', you would earn about ' + money(curOf(b), Math.round(opt.price * (1 - s.commission_pct / 100))) + '. Open your provider dashboard to accept.', { ref: b.ref });
    if (firstSearch) await notify(null, 'admin', b.id, 'new_booking', 'New booking ' + b.ref, b.category_id + ' booking in ' + b.city + ' for ' + String(b.scheduled_date).slice(0, 10) + '.', { ref: b.ref });
    return { matched: 1 };
  }
  // The chosen provider did not take the job. Do NOT silently hand it to someone else: tell the customer to choose again.
  async function chosenProviderFailed(b, why) {
    await db.from('svc_bookings').update({ offer_expires_at: null, updated_at: new Date().toISOString() }).eq('id', b.id);
    await notify(b.customer_id, 'customer', b.id, 'choose_again', 'Please choose another provider', why + ' Open booking ' + b.ref + ' to compare other providers and pick one.', { ref: b.ref });
  }

  // Find providers and send offers. Called on creation, after expiry, after a rejection and on retry.
  async function dispatch(bookingId) {
    const { data: b } = await db.from('svc_bookings').select('*').eq('id', bookingId).maybeSingle();
    if (!b || (b.status !== 'REQUESTED' && b.status !== 'MATCHING')) return { matched: 0 };
    const s = await settings();
    const { data: prior } = await db.from('svc_booking_offers').select('provider_id').eq('booking_id', b.id);
    const tried = new Set((prior || []).map(function (o) { return o.provider_id; }));
    const vts = await vehicleTypes();
    let providers = (await loadCandidates(b)).filter(function (p) { return !tried.has(p.id); });
    if (b.pricing_mode === 'instant') {
      providers = providers.filter(function (p) {
        const svc = p.services.find(function (x) { return x.subcategory_code === b.subcategory_code; });
        return svc && !svc.quote_only;
      });
    }
    const m = L.matchProviders(b, providers, s.radius_steps, { vehicleTypes: vts });
    const limit = b.pricing_mode === 'instant' ? 5 : 8;
    const chosen = m.providers.slice(0, limit);
    const firstSearch = b.status === 'REQUESTED';
    if (firstSearch) await transition(b.id, 'REQUESTED', 'MATCHING', 'system', null, {}, 'Searching for providers');
    if (!chosen.length) {
      await db.from('svc_bookings').update({ offer_expires_at: null, search_radius_km: s.radius_steps[s.radius_steps.length - 1], updated_at: new Date().toISOString() }).eq('id', b.id);
      const { count } = await db.from('svc_booking_offers').select('id', { count: 'exact', head: true }).eq('booking_id', b.id).in('status', ['offered', 'quoted']);
      if (!count) {
        await notify(b.customer_id, 'customer', b.id, 'no_provider', 'No provider available yet',
          'We could not find an available provider for booking ' + b.ref + ' within ' + s.radius_steps[s.radius_steps.length - 1] + ' km. You can request quotations, choose another date, or try again.', { ref: b.ref });
        await notify(null, 'admin', b.id, 'no_provider', 'Booking with no provider: ' + b.ref, 'Booking ' + b.ref + ' (' + b.category_id + ', ' + b.city + ') has no matching provider. You can assign one manually.', { ref: b.ref });
      }
      return { matched: 0 };
    }
    const mins = b.pricing_mode === 'instant' ? s.accept_window_minutes : s.quote_window_hours * 60;
    const expires = new Date(Date.now() + mins * 60000).toISOString();
    const round = (b.search_round || 0) + 1;
    const rules = rulesFor(s, curOf(b));
    const rows = chosen.map(function (c) {
      let amount = null;
      if (b.pricing_mode === 'instant') { try { amount = providerPrice(b, c.provider, c.vehicle, rules).amount; } catch (e) { amount = null; } }
      return { booking_id: b.id, provider_id: c.provider.id, status: 'offered', distance_km: c.distance === null ? null : Math.round(c.distance * 10) / 10,
        proposed_amount: amount, vehicle_id: c.vehicle ? c.vehicle.id : null, round: round, expires_at: expires };
    });
    const ins = await db.from('svc_booking_offers').upsert(rows, { onConflict: 'booking_id,provider_id', ignoreDuplicates: true });
    if (ins.error) throw new Error(ins.error.message);
    await db.from('svc_bookings').update({ search_radius_km: m.radius, search_round: round, offer_expires_at: expires, updated_at: new Date().toISOString() }).eq('id', b.id);
    await Promise.all(chosen.map(function (c) {
      const earn = rows.find(function (r) { return r.provider_id === c.provider.id; }).proposed_amount;
      return notify(c.provider.user_id, 'provider', b.id, 'new_request', 'New ' + b.category_id + ' request',
        'New ' + (b.pricing_mode === 'instant' ? 'job' : 'quotation request') + ' in ' + b.city + ' on ' + String(b.scheduled_date).slice(0, 10) +
        (earn ? '. You would earn about ' + money(curOf(b), Math.round(earn * (1 - s.commission_pct / 100))) + '.' : '.') + ' Open your provider dashboard to respond.', { ref: b.ref });
    }));
    if (firstSearch) await notify(null, 'admin', b.id, 'new_booking', 'New booking ' + b.ref, b.category_id + ' booking in ' + b.city + ' for ' + String(b.scheduled_date).slice(0, 10) + '.', { ref: b.ref });
    return { matched: chosen.length, radius: m.radius };
  }

  // ── Flutterwave ──
  async function flwCall(method, path, body) {
    if (!process.env.FLW_SECRET_KEY) throw new Error('Payment provider is not configured');
    const r = await fetch(FLW + path, { method: method, headers: flwHeaders(), body: body ? JSON.stringify(body) : undefined });
    const j = await r.json().catch(function () { return {}; });
    return { ok: r.ok && j.status === 'success', json: j };
  }
  async function createPaymentLink(booking, user, amount) {
    const reference = 'GHSVC-' + booking.ref.replace(/[^A-Z0-9]/gi, '') + '-' + Date.now().toString(36).toUpperCase();
    const ins = await db.from('svc_payments').insert([{ booking_id: booking.id, reference: reference, amount: amount, status: 'pending' }]).select().single();
    if (ins.error) throw new Error(ins.error.message);
    const r = await flwCall('POST', '/payments', {
      tx_ref: reference, amount: amount, currency: curOf(booking) === 'GHS' ? 'GHS' : 'NGN',
      redirect_url: 'https://trygethome.online/?services_payment=' + encodeURIComponent(booking.id),
      customer: { email: user.email, name: user.email },
      customizations: { title: 'GetHome Services', description: booking.category_id + ' booking ' + booking.ref },
      meta: { payment_type: 'service_booking', booking_id: booking.id },
    });
    if (!r.ok || !r.json.data || !r.json.data.link) {
      await db.from('svc_payments').update({ status: 'failed' }).eq('id', ins.data.id);
      throw new Error('Could not start payment. Please try again.');
    }
    return { link: r.json.data.link, reference: reference };
  }

  // Idempotent: safe to call from the webhook AND the customer's "verify" button, any number of times.
  async function handlePayment(tx) {
    const ref = tx.tx_ref;
    const { data: pay } = await db.from('svc_payments').select('*').eq('reference', ref).maybeSingle();
    if (!pay) return { handled: false };
    if (pay.status === 'paid' || pay.status === 'refunded' || pay.status === 'partially_refunded') return { handled: true, duplicate: true };
    const { data: b } = await db.from('svc_bookings').select('*').eq('id', pay.booking_id).maybeSingle();
    const st = String(tx.status || '').toLowerCase();
    if (st !== 'successful') {
      if (st === 'failed' || st === 'cancelled') {
        const u = await db.from('svc_payments').update({ status: 'failed' }).eq('id', pay.id).eq('status', 'pending').select('id');
        if (u.data && u.data.length && b) {
          await notify(b.customer_id, 'customer', b.id, 'payment_failed', 'Payment not completed', 'Your payment for booking ' + b.ref + ' did not go through. You can try again from your bookings.', { ref: b.ref });
          await notify(null, 'admin', b.id, 'payment_failed', 'Payment failed: ' + b.ref, 'A payment attempt failed for booking ' + b.ref + '.', { ref: b.ref });
        }
      }
      return { handled: true, paid: false };
    }
    if (Number(tx.amount) + 0.001 < Number(pay.amount) || (tx.currency && String(tx.currency).toUpperCase() !== curOf(b))) {
      await notify(null, 'admin', pay.booking_id, 'payment_mismatch', 'Payment amount mismatch', 'Payment ' + ref + ' reported ' + tx.amount + ' ' + tx.currency + ' but ' + pay.amount + ' ' + curOf(b) + ' was expected. Not confirmed; please review.', {});
      return { handled: true, paid: false, mismatch: true };
    }
    // Only the first caller flips pending -> paid; everyone else sees duplicate.
    const flip = await db.from('svc_payments').update({ status: 'paid', paid_at: new Date().toISOString(), flw_tx_id: tx.id ? String(tx.id) : null })
      .eq('id', pay.id).eq('status', 'pending').select('id');
    if (!flip.data || !flip.data.length) return { handled: true, duplicate: true };
    const s = await settings();
    const startCode = L.genCode(4);
    const upd = await transition(b.id, 'PAYMENT_PENDING', 'PAYMENT_CONFIRMED', 'system', null, { start_code: startCode }, 'Payment ' + ref);
    if (!upd) {
      // Paid for a booking that is no longer waiting for payment (cancelled / reassigned): queue a refund, tell the admin.
      await db.from('svc_refunds').insert([{ booking_id: b.id, payment_id: pay.id, amount: pay.amount, reason: 'Payment received for a booking that was no longer awaiting payment', status: 'pending' }]);
      await notify(null, 'admin', b.id, 'payment_orphan', 'Refund needed: ' + b.ref, 'Payment ' + ref + ' (' + money(curOf(b), pay.amount) + ') arrived for booking ' + b.ref + ' in status ' + b.status + '. A refund is queued in Financials.', { ref: b.ref });
      return { handled: true, paid: true, orphan: true };
    }
    const calc = L.calcCommission(b.agreed_amount, s.commission_pct);   // rate is locked in at payment time
    const serviceFee = Math.max(0, Math.round((Number(pay.amount) - Number(b.agreed_amount)) * 100) / 100);   // what was paid on top of the job price
    await db.from('svc_commissions').upsert([{ booking_id: b.id, provider_id: b.provider_id, gross_amount: calc.gross, commission_pct: calc.commission_pct,
      commission_amount: calc.commission, provider_amount: calc.provider, booking_fee: serviceFee, status: 'held' }], { onConflict: 'booking_id' });
    const { data: prov } = await db.from('svc_providers').select('user_id').eq('id', b.provider_id).maybeSingle();
    await notify(b.customer_id, 'customer', b.id, 'payment_confirmed', 'Payment confirmed',
      'We received ' + money(curOf(b), pay.amount) + ' for booking ' + b.ref + '. Your confirmation code is ' + startCode + '. Give it to the provider when they arrive to start the job.', { ref: b.ref });
    if (prov) await notify(prov.user_id, 'provider', b.id, 'payment_confirmed', 'Booking paid: ' + b.ref, 'The customer has paid for ' + b.ref + '. Full address and contact details are now visible in your dashboard.', { ref: b.ref });
    return { handled: true, paid: true };
  }

  async function refundPayment(bookingId, amount, reason, actorId) {
    const { data: pay } = await db.from('svc_payments').select('*').eq('booking_id', bookingId).in('status', ['paid', 'partially_refunded']).order('paid_at', { ascending: false }).limit(1).maybeSingle();
    if (!pay) throw new Error('No paid payment found for this booking');
    const remaining = Number(pay.amount) - Number(pay.refunded_amount || 0);
    const amt = Math.min(Number(amount), remaining);
    if (!(amt > 0)) throw new Error('Nothing left to refund');
    const ins = await db.from('svc_refunds').insert([{ booking_id: bookingId, payment_id: pay.id, amount: amt, reason: reason || null, created_by: actorId || null }]).select().single();
    if (ins.error) throw new Error(ins.error.message);
    return processRefund(ins.data, pay);
  }
  async function processRefund(refund, pay) {
    pay = pay || (await db.from('svc_payments').select('*').eq('id', refund.payment_id).maybeSingle()).data;
    if (!pay || !pay.flw_tx_id) {
      await db.from('svc_refunds').update({ status: 'failed', error: 'No Flutterwave transaction id on file' }).eq('id', refund.id);
      await notify(null, 'admin', refund.booking_id, 'refund_failed', 'Refund failed', 'Refund of ' + money(await bookingCur(refund.booking_id), refund.amount) + ' could not be sent: no payment transaction id. Refund manually in Flutterwave.', {});
      return { ok: false, error: 'no transaction id' };
    }
    const claim = await db.from('svc_refunds').update({ status: 'pending', error: null }).eq('id', refund.id).neq('status', 'processed').select('id');
    if (!claim.data || !claim.data.length) return { ok: true, duplicate: true };
    const r = await flwCall('POST', '/transactions/' + pay.flw_tx_id + '/refund', { amount: Number(refund.amount) });
    if (!r.ok) {
      const msg = (r.json && r.json.message) || 'Refund rejected by Flutterwave';
      await db.from('svc_refunds').update({ status: 'failed', error: msg }).eq('id', refund.id);
      await notify(null, 'admin', refund.booking_id, 'refund_failed', 'Refund failed', 'Refund of ' + money(await bookingCur(refund.booking_id), refund.amount) + ' failed: ' + msg, {});
      return { ok: false, error: msg };
    }
    await db.from('svc_refunds').update({ status: 'processed', flw_refund_id: r.json.data && r.json.data.id ? String(r.json.data.id) : null, error: null }).eq('id', refund.id);
    const total = Number(pay.refunded_amount || 0) + Number(refund.amount);
    await db.from('svc_payments').update({ refunded_amount: total, status: total >= Number(pay.amount) - 0.001 ? 'refunded' : 'partially_refunded' }).eq('id', pay.id);
    const { data: b } = await db.from('svc_bookings').select('customer_id, ref, status, state').eq('id', refund.booking_id).maybeSingle();
    if (b) await notify(b.customer_id, 'customer', refund.booking_id, 'refund_update', 'Refund processed', money(curOf(b), refund.amount) + ' has been refunded for booking ' + b.ref + '. Banks can take a few working days to show it.', { ref: b.ref });
    return { ok: true };
  }

  async function startPayoutTransfer(payout, adminId) {
    const claim = await db.from('svc_payouts').update({ status: 'processing', processed_by: adminId }).eq('id', payout.id).eq('status', 'requested').select('id');
    if (!claim.data || !claim.data.length) throw new Error('This payout is already being processed');
    const r = await flwCall('POST', '/transfers', {
      account_bank: payout.bank_code, account_number: payout.account_number, amount: Number(payout.amount), currency: (await providerCur(payout.provider_id)) === 'GHS' ? 'GHS' : 'NGN',
      narration: 'GetHome Services earnings', reference: payout.reference, beneficiary_name: payout.account_name,
    });
    if (!r.ok) {
      await db.rpc('svc_finish_payout', { p_payout: payout.id, p_ok: false, p_note: (r.json && r.json.message) || 'Transfer rejected', p_admin: adminId });
      throw new Error('Transfer failed: ' + ((r.json && r.json.message) || 'unknown error'));
    }
    await db.from('svc_payouts').update({ flw_transfer_id: r.json.data && r.json.data.id ? String(r.json.data.id) : null }).eq('id', payout.id);
    return { processing: true };
  }
  // Flutterwave transfer webhook (reference starts GHSVP-)
  async function handleTransfer(data) {
    const { data: p } = await db.from('svc_payouts').select('*').eq('reference', data.reference).maybeSingle();
    if (!p) return { handled: false };
    const st = String(data.status || '').toUpperCase();
    let changed = false;
    if (st === 'SUCCESSFUL') changed = (await db.rpc('svc_finish_payout', { p_payout: p.id, p_ok: true, p_note: null, p_admin: null })).data === true;
    else if (st === 'FAILED') {
      changed = (await db.rpc('svc_finish_payout', { p_payout: p.id, p_ok: false, p_note: data.complete_message || 'Transfer failed', p_admin: null })).data === true;
      if (changed) await notify(null, 'admin', null, 'settlement_failed', 'Payout failed', 'Payout ' + p.reference + ' of ' + money(await providerCur(p.provider_id), p.amount) + ' failed. The earnings are back in the provider balance.', {});
    }
    if (changed) {
      const { data: prov } = await db.from('svc_providers').select('user_id').eq('id', p.provider_id).maybeSingle();
      const pm = money(await providerCur(p.provider_id), p.amount);
      if (prov) await notify(prov.user_id, 'provider', null, 'payout_update', st === 'SUCCESSFUL' ? 'Payout sent' : 'Payout failed',
        st === 'SUCCESSFUL' ? pm + ' has been sent to your account.' : 'Your payout of ' + pm + ' failed and was returned to your balance. Check your payout details.', {});
    }
    return { handled: true };
  }

  // ── files ──
  async function signPaths(paths, ttl) {
    const out = {};
    const list = (paths || []).filter(Boolean);
    if (!list.length) return out;
    const { data } = await db.storage.from(BUCKET).createSignedUrls(list, ttl || 3600);
    (data || []).forEach(function (d) { if (d.signedUrl) out[d.path] = d.signedUrl; });
    return out;
  }

  // Cancel + refund policy shared by customer cancel, admin cancel and auto-expiry.
  async function cancelBooking(b, actorType, actorId, reason, waiveFee) {
    const s = await settings();
    const { data: pay } = await db.from('svc_payments').select('amount, refunded_amount, status').eq('booking_id', b.id).in('status', ['paid', 'partially_refunded']).limit(1).maybeSingle();
    const paid = pay ? Number(pay.amount) - Number(pay.refunded_amount || 0) : 0;
    const { data: cm } = paid > 0 ? await db.from('svc_commissions').select('booking_fee').eq('booking_id', b.id).maybeSingle() : { data: null };
    const feePart = paid > 0 ? Math.min(paid, Number((cm && cm.booking_fee) || 0)) : 0;
    const out = L.cancellationSettlement(b, paid, feePart, s.cancel_policy, new Date());
    if (!out.allowed && actorType !== 'admin') return { error: out.reason };
    const waived = !!waiveFee || !out.allowed;
    const fee = waived ? 0 : out.cancel_fee;            // cancellation fee on the job price
    const keptServiceFee = fee > 0 ? feePart : 0;
    const refundAmt = Math.round((paid - fee - keptServiceFee) * 100) / 100;
    const row = await transition(b.id, b.status, 'CANCELLED', actorType, actorId, { cancel_reason: reason || null, cancelled_by: actorType, cancelled_at: new Date().toISOString() }, reason || null);
    if (!row) return { error: 'This booking just changed. Please refresh.' };
    await db.from('svc_booking_offers').update({ status: 'withdrawn' }).eq('booking_id', b.id).in('status', ['offered', 'quoted']);
    await db.from('svc_booking_quotes').update({ status: 'expired' }).eq('booking_id', b.id).eq('status', 'submitted');
    if (paid > 0) {
      if (fee > 0) {                                  // the retained fee is shared like any other earning
        const calc = L.calcCommission(fee, s.commission_pct);
        await db.from('svc_commissions').update({ gross_amount: calc.gross, commission_pct: calc.commission_pct, commission_amount: calc.commission,
          provider_amount: calc.provider, booking_fee: keptServiceFee, status: 'earned', earned_at: new Date().toISOString() }).eq('booking_id', b.id);
      } else await db.from('svc_commissions').update({ status: 'reversed', booking_fee: 0 }).eq('booking_id', b.id);
      if (refundAmt > 0) {
        const r = await refundPayment(b.id, refundAmt, 'Cancellation: ' + (reason || ''), actorId);
        if (r.ok) await transition(b.id, 'CANCELLED', 'REFUNDED', 'system', null, {}, 'Refund processed');
      }
    }
    if (b.provider_id) {
      const { data: prov } = await db.from('svc_providers').select('user_id').eq('id', b.provider_id).maybeSingle();
      if (prov) await notify(prov.user_id, 'provider', b.id, 'booking_cancelled', 'Booking cancelled: ' + b.ref, 'Booking ' + b.ref + ' was cancelled.' + (fee > 0 ? ' You receive your share of the cancellation fee.' : ''), { ref: b.ref });
    }
    await notify(b.customer_id, 'customer', b.id, 'booking_cancelled', 'Booking cancelled: ' + b.ref,
      'Booking ' + b.ref + ' was cancelled.' + (paid > 0 ? (refundAmt > 0 ? ' A refund of ' + money(curOf(b), refundAmt) + ' is on its way.' : '') + (fee > 0 ? ' A cancellation fee of ' + money(curOf(b), fee) + ' applied.' : '') : ''), { ref: b.ref });
    return { ok: true, fee: fee, refund: Math.max(0, refundAmt) };
  }

  // Background sweeps: expired offers, auto-confirmation, expired quote requests.
  async function sweep() {
    try {
      const s = await settings(true);
      const now = new Date().toISOString();
      const { data: stale } = await db.from('svc_bookings').select('id, ref, customer_id, pricing_mode, search_round, preferred_provider_id').eq('status', 'MATCHING').lt('offer_expires_at', now);
      for (const b of stale || []) {
        await db.from('svc_booking_offers').update({ status: 'expired' }).eq('booking_id', b.id).eq('status', 'offered').lt('expires_at', now);
        const { count } = await db.from('svc_booking_quotes').select('id', { count: 'exact', head: true }).eq('booking_id', b.id).eq('status', 'submitted');
        if (b.pricing_mode === 'quote' && count) { await db.from('svc_bookings').update({ offer_expires_at: null }).eq('id', b.id); continue; }
        if (b.pricing_mode === 'quote') {
          await cancelBooking(Object.assign({ status: 'MATCHING', provider_id: null }, b), 'system', null, 'No quotation was received in time', true);
          continue;
        }
        if (b.preferred_provider_id) { await chosenProviderFailed(b, 'The provider you chose did not reply in time.'); continue; }
        await dispatch(b.id);                                // widen the search
      }
      const { data: due } = await db.from('svc_bookings').select('id').eq('status', 'COMPLETED').lt('auto_confirm_at', now);
      for (const b of due || []) await settleBooking(b.id, 'system');
    } catch (e) { console.error('svc sweep failed:', e.message); }
  }
  async function settleBooking(bookingId, who) {
    const { data, error } = await db.rpc('svc_settle', { p_booking: bookingId });
    if (error) throw new Error(error.message);
    if (data === true) {
      const { data: b } = await db.from('svc_bookings').select('ref, customer_id, provider_id, state').eq('id', bookingId).maybeSingle();
      const { data: c } = await db.from('svc_commissions').select('provider_amount').eq('booking_id', bookingId).maybeSingle();
      const { data: prov } = await db.from('svc_providers').select('user_id').eq('id', b.provider_id).maybeSingle();
      if (prov) await notify(prov.user_id, 'provider', bookingId, 'payment_settled', 'Earnings available: ' + b.ref, money(curOf(b), (c && c.provider_amount) || 0) + ' from ' + b.ref + ' is now available for withdrawal.', { ref: b.ref });
      await audit(null, who, 'settle', 'booking', bookingId, null);
    }
    return data === true;
  }

  return { L, BUCKET, ACTIVE_JOB, settings, bust, audit, history, transition, notify, emailOf, loadCandidates, vehicleTypes, providerPrice, priceOptions, dispatchTo, chosenProviderFailed, dispatch,
    flwCall, curOf, rulesFor, feeFor, minPayoutFor, money, bookingCur, providerCur, createPaymentLink, handlePayment, refundPayment, processRefund, startPayoutTransfer, handleTransfer, signPaths, cancelBooking, sweep, settleBooking };
};
