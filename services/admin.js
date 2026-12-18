// GetHome Services - admin API (mounted at /api/services/admin). Admin = profiles.role 'admin' (same check as the rest of GetHome).
const createAuth = require('../middleware/auth');

const isUuid = function (s) { return typeof s === 'string' && /^[0-9a-f-]{36}$/i.test(s); };
const str = function (v, n) { if (v === undefined || v === null) return null; const s = String(v).trim(); return s ? s.slice(0, n || 500) : null; };

module.exports = function mountAdmin(app, db, core, identity) {
  const auth = createAuth(db);
  const L = core.L;
  const base = '/api/services/admin';
  const guard = auth.requireAdmin;
  const wrap = function (fn) {
    return function (req, res) {
      Promise.resolve(fn(req, res)).catch(function (e) {
        if (e && e.status) return res.status(e.status).json({ error: e.message });
        console.error('services admin error:', req.method, req.path, e && e.message);
        res.status(500).json({ error: e && e.message ? e.message : 'Something went wrong' });
      });
    };
  };
  const bad = function (status, msg) { const e = new Error(msg); e.status = status; throw e; };
  const act = function (req, action, entity, id, data) { return core.audit(req.admin.id, 'admin', action, entity, id, data); };

  // ───────── overview ─────────
  app.get(base + '/overview', guard, wrap(async function (req, res) {
    const { data: b } = await db.from('svc_bookings').select('status, category_id, agreed_amount').limit(20000);
    const rows = b || [];
    const cnt = function (f) { return rows.filter(f).length; };
    const pending = ['REQUESTED', 'MATCHING', 'PROVIDER_ACCEPTED', 'PAYMENT_PENDING'];
    const active = ['PAYMENT_CONFIRMED', 'PROVIDER_EN_ROUTE', 'IN_PROGRESS'];
    const done = ['COMPLETED', 'SETTLEMENT_PENDING', 'SETTLED'];
    const { data: comm } = await db.from('svc_commissions').select('gross_amount, commission_amount, provider_amount, booking_fee, status');
    const sum = function (arr, k, f) { return (arr || []).filter(f || function () { return true; }).reduce(function (t, r) { return t + Number(r[k]); }, 0); };
    const { count: pendingProviders } = await db.from('svc_providers').select('id', { count: 'exact', head: true }).in('status', ['pending', 'under_review']);
    const { count: openDisputes } = await db.from('svc_disputes').select('id', { count: 'exact', head: true }).eq('status', 'open');
    const { count: payoutReq } = await db.from('svc_payouts').select('id', { count: 'exact', head: true }).eq('status', 'requested');
    const { count: failedRefunds } = await db.from('svc_refunds').select('id', { count: 'exact', head: true }).in('status', ['failed', 'pending']);
    const real = ['earned', 'paid_out'];
    res.json({
      total: rows.length, moving: cnt(function (x) { return x.category_id === 'moving'; }), cleaning: cnt(function (x) { return x.category_id === 'cleaning'; }), fumigation: cnt(function (x) { return x.category_id === 'fumigation'; }), interior_decor: cnt(function (x) { return x.category_id === 'interior_decor'; }), security_systems: cnt(function (x) { return x.category_id === 'security_systems'; }), solar: cnt(function (x) { return x.category_id === 'solar'; }),
      pending: cnt(function (x) { return pending.indexOf(x.status) !== -1; }), active: cnt(function (x) { return active.indexOf(x.status) !== -1; }),
      completed: cnt(function (x) { return done.indexOf(x.status) !== -1; }), cancelled: cnt(function (x) { return ['CANCELLED', 'REFUNDED', 'REJECTED'].indexOf(x.status) !== -1; }), disputed: cnt(function (x) { return x.status === 'DISPUTED'; }),
      transaction_value: sum(comm, 'gross_amount', function (c) { return c.status !== 'reversed'; }),
      commission_revenue: sum(comm, 'commission_amount', function (c) { return real.indexOf(c.status) !== -1; }),
      commission_pending: sum(comm, 'commission_amount', function (c) { return c.status === 'held'; }),
      service_fee_revenue: sum(comm, 'booking_fee', function (c) { return real.indexOf(c.status) !== -1; }),
      provider_payouts: sum(comm, 'provider_amount', function (c) { return c.status === 'paid_out'; }),
      provider_owed: sum(comm, 'provider_amount', function (c) { return c.status === 'earned'; }),
      pending_providers: pendingProviders || 0, open_disputes: openDisputes || 0, payout_requests: payoutReq || 0, refunds_needing_attention: failedRefunds || 0,
    });
  }));

  // ───────── providers ─────────
  // Name checks (typed vs Prembly NIMC/CAC name) and admin reviews live in identity.js.
  const identityChecks = identity.providerChecks;
  // How many safety reports each user has had made against them (table missing -> zeros).
  async function reportCounts(userIds) {
    const out = {};
    const ids = Array.from(new Set(userIds.filter(Boolean)));
    for (let i = 0; i < ids.length; i += 200) {
      const { data } = await db.from('svc_safety_reports').select('reported_user_id, status').in('reported_user_id', ids.slice(i, i + 200));
      (data || []).forEach(function (r) { const c = out[r.reported_user_id] || (out[r.reported_user_id] = { total: 0, open: 0 }); c.total++; if (r.status === 'open' || r.status === 'reviewing') c.open++; });
    }
    return out;
  }
  app.get(base + '/providers', guard, wrap(async function (req, res) {
    let q = db.from('svc_providers').select('id, user_id, category_id, business_name, full_name, phone, email, status, status_note, is_online, base_city, rating_avg, rating_count, jobs_completed, created_at, verified_at, id_type, id_number, business_reg_no').order('created_at', { ascending: false }).limit(300);
    if (req.query.status) q = q.eq('status', String(req.query.status));
    if (req.query.category) q = q.eq('category_id', String(req.query.category));
    const { data } = await q;
    const rows = data || [];
    const checks = await identityChecks(rows);
    const rc = await reportCounts(rows.map(function (p) { return p.user_id; }));
    res.json(rows.map(function (p) { const c = checks[p.id]; const o = Object.assign({}, p, { identity_check: c, name_match: c.overall, safety_reports: rc[p.user_id] || { total: 0, open: 0 } }); return o; }));
  }));
  app.get(base + '/providers/:id', guard, wrap(async function (req, res) {
    if (!isUuid(req.params.id)) bad(400, 'Invalid id');
    const { data: p } = await db.from('svc_providers').select('*, svc_provider_services(*), svc_provider_vehicles(*), svc_provider_areas(*), svc_provider_availability(*), svc_provider_routes(*), svc_provider_documents(*)').eq('id', req.params.id).maybeSingle();
    if (!p) bad(404, 'Provider not found');
    const paths = [].concat((p.svc_provider_documents || []).map(function (d) { return d.file_path; }), [].concat.apply([], (p.svc_provider_vehicles || []).map(function (v) { return [].concat(v.photo_paths || [], v.doc_paths || []); })));
    const urls = await core.signPaths(paths, 900);
    p.svc_provider_documents = (p.svc_provider_documents || []).map(function (d) { return Object.assign({}, d, { url: urls[d.file_path] || null }); });
    p.svc_provider_vehicles = (p.svc_provider_vehicles || []).map(function (v) { return Object.assign({}, v, { photo_urls: (v.photo_paths || []).map(function (x) { return urls[x]; }).filter(Boolean), doc_urls: (v.doc_paths || []).map(function (x) { return urls[x]; }).filter(Boolean) }); });
    const { data: perf } = await db.from('svc_bookings').select('status').eq('provider_id', p.id);
    const { data: reviews } = await db.from('svc_reviews').select('rating, comment, created_at').eq('provider_id', p.id).order('created_at', { ascending: false }).limit(20);
    p.performance = { total_jobs: (perf || []).length, completed: (perf || []).filter(function (x) { return ['COMPLETED', 'SETTLEMENT_PENDING', 'SETTLED'].indexOf(x.status) !== -1; }).length,
      cancelled: (perf || []).filter(function (x) { return x.status === 'CANCELLED'; }).length, disputed: (perf || []).filter(function (x) { return x.status === 'DISPUTED'; }).length };
    p.reviews = reviews || [];
    const { data: shots } = await db.from('svc_provider_portfolio').select('id, file_path, caption').eq('provider_id', p.id).order('sort', { ascending: true }).limit(40);
    const shotUrls = (shots || []).length ? await core.signPaths((shots || []).map(function (x) { return x.file_path; }), 900) : {};
    p.portfolio = (shots || []).map(function (x) { return { id: x.id, caption: x.caption, url: shotUrls[x.file_path] || null }; }).filter(function (x) { return x.url; });
    p.identity_check = (await identityChecks([p]))[p.id];
    const { data: sr } = await db.from('svc_safety_reports').select('id, booking_id, category, status, created_at').eq('reported_user_id', p.user_id).order('created_at', { ascending: false }).limit(50);
    p.safety_reports = { total: (sr || []).length, open: (sr || []).filter(function (r) { return r.status === 'open' || r.status === 'reviewing'; }).length, items: sr || [] };
    res.json(p);
  }));
  // Approve or reject one service a provider offers. Only approved services are matched or sent quotation requests.
  app.post(base + '/providers/:id/services/:code/review', guard, wrap(async function (req, res) {
    if (!isUuid(req.params.id)) bad(400, 'Invalid id');
    const decision = req.body.decision;
    if (['approved', 'rejected', 'pending'].indexOf(decision) === -1) bad(400, 'Choose approve or reject');
    const note = str(req.body.note, 300);
    if (decision === 'rejected' && !note) bad(400, 'Give the provider a short reason');
    const { data: p } = await db.from('svc_providers').select('id, user_id, business_name, full_name').eq('id', req.params.id).maybeSingle();
    if (!p) bad(404, 'Provider not found');
    const { data: row } = await db.from('svc_provider_services').update({ approval_status: decision, review_note: note, reviewed_at: new Date().toISOString() }).eq('provider_id', p.id).eq('subcategory_code', req.params.code).select('id').maybeSingle();
    if (!row) bad(404, 'Service not found');
    await act(req, 'provider_service_' + decision, 'provider', p.id, { service: req.params.code, note: note });
    if (decision !== 'pending') await core.notify(p.user_id, 'provider', null, 'provider_service_' + decision, 'Service ' + decision + ': ' + req.params.code.replace(/_/g, ' '), decision === 'approved' ? 'GetHome approved this service. You can now receive requests for it.' : 'GetHome did not approve this service. ' + note, {});
    res.json({ success: true });
  }));
  // Remove an inappropriate work photo.
  app.delete(base + '/providers/:id/portfolio/:itemId', guard, wrap(async function (req, res) {
    if (!isUuid(req.params.id) || !isUuid(req.params.itemId)) bad(400, 'Invalid id');
    await db.from('svc_provider_portfolio').delete().eq('id', req.params.itemId).eq('provider_id', req.params.id);
    await act(req, 'provider_portfolio_removed', 'provider', req.params.id, { item: req.params.itemId });
    res.json({ success: true });
  }));
  app.post(base + '/providers/:id/status', guard, wrap(async function (req, res) {
    const status = req.body.status;
    if (['under_review', 'verified', 'rejected', 'suspended', 'pending'].indexOf(status) === -1) bad(400, 'Invalid status');
    const { data: p } = await db.from('svc_providers').select('*').eq('id', req.params.id).maybeSingle();
    if (!p) bad(404, 'Provider not found');
    if (status === 'verified') {
      const need = { moving: ['id', 'drivers_licence', 'vehicle_papers'], cleaning: ['id'], fumigation: ['id', 'permit'] }[p.category_id] || ['id'];
      const { data: docs } = await db.from('svc_provider_documents').select('doc_type, status').eq('provider_id', p.id);
      const missing = need.filter(function (t) { return !(docs || []).some(function (d) { return d.doc_type === t && d.status === 'approved'; }); });
      if (missing.length) bad(400, 'Approve these documents first: ' + missing.join(', '));
    }
    if (status === 'verified') {
      const chk = (await identityChecks([p]))[p.id];
      const why = [];
      if (chk.id.name_match === 'mismatch') why.push('Provider name "' + p.full_name + '" does not match the NIMC record "' + chk.id.verified_name + '"');
      if (chk.business && chk.business.name_match === 'mismatch') why.push('Business name "' + p.business_name + '" does not match the CAC record "' + chk.business.verified_name + '"');
      if (why.length) bad(400, why.join('; ') + '. Request a correction or accept the difference first.');
    }
    const patch = { status: status, status_note: str(req.body.note, 500), updated_at: new Date().toISOString() };
    if (status === 'verified') { patch.verified_at = new Date().toISOString(); patch.verified_by = req.admin.id; }
    if (status !== 'verified') patch.is_online = false;
    await db.from('svc_providers').update(patch).eq('id', p.id);
    // Verifying a provider approves the services they signed up with; services added later wait for their own approval.
    if (status === 'verified') await db.from('svc_provider_services').update({ approval_status: 'approved', reviewed_at: new Date().toISOString() }).eq('provider_id', p.id).eq('approval_status', 'pending');
    await act(req, 'provider_' + status, 'provider', p.id, { note: patch.status_note });
    const msg = { verified: 'Your GetHome Services provider account is verified. You can now go online and receive bookings.', rejected: 'Your provider registration was not approved. ' + (patch.status_note || ''),
      suspended: 'Your provider account has been suspended. ' + (patch.status_note || '') + ' Contact GetHome support.', under_review: 'Your documents are being reviewed.', pending: 'Please complete your registration.' }[status];
    await core.notify(p.user_id, 'provider', null, 'provider_' + status, 'Provider account: ' + status.replace('_', ' '), msg, {});
    if (status === 'suspended') {                                  // pull their open offers
      await db.from('svc_booking_offers').update({ status: 'withdrawn' }).eq('provider_id', p.id).in('status', ['offered', 'quoted']);
    }
    res.json({ success: true });
  }));
  app.post(base + '/documents/:id/review', guard, wrap(async function (req, res) {
    if (['approved', 'rejected', 'pending'].indexOf(req.body.status) === -1) bad(400, 'Invalid status');
    const { data } = await db.from('svc_provider_documents').update({ status: req.body.status, note: str(req.body.note, 300), reviewed_by: req.admin.id, reviewed_at: new Date().toISOString() }).eq('id', req.params.id).select('provider_id').maybeSingle();
    if (!data) bad(404, 'Document not found');
    await act(req, 'document_' + req.body.status, 'document', req.params.id, null);
    res.json({ success: true });
  }));
  app.post(base + '/providers/:id/areas', guard, wrap(async function (req, res) {
    const areas = (Array.isArray(req.body.areas) ? req.body.areas : []).slice(0, 30).map(function (a) { return { provider_id: req.params.id, state: str(a.state, 80), city: str(a.city, 80), lat: isFinite(+a.lat) && a.lat !== '' && a.lat !== null ? +a.lat : null, lng: isFinite(+a.lng) && a.lng !== '' && a.lng !== null ? +a.lng : null, radius_km: Math.min(200, Math.max(1, +a.radius_km || 20)) }; });
    await db.from('svc_provider_areas').delete().eq('provider_id', req.params.id);
    if (areas.length) await db.from('svc_provider_areas').insert(areas);
    await act(req, 'areas_updated', 'provider', req.params.id, { count: areas.length });
    res.json({ success: true });
  }));

  // ───────── bookings ─────────
  app.get(base + '/bookings', guard, wrap(async function (req, res) {
    let q = db.from('svc_bookings').select('id, ref, category_id, subcategory_code, status, pricing_mode, city, state, scheduled_date, agreed_amount, estimate_low, estimate_high, provider_id, preferred_provider_id, customer_id, search_round, created_at, svc_providers(business_name, full_name)').order('created_at', { ascending: false }).limit(300);
    ['status', 'category', 'provider'].forEach(function (k) { if (req.query[k]) q = q.eq(k === 'category' ? 'category_id' : k === 'provider' ? 'provider_id' : 'status', String(req.query[k])); });
    if (req.query.city) q = q.ilike('city', '%' + String(req.query.city).replace(/[%,]/g, '') + '%');
    if (req.query.q) q = q.ilike('ref', '%' + String(req.query.q).replace(/[%,]/g, '') + '%');
    const { data } = await q;
    const rows = data || [];
    // The customer's chosen provider (kept as a plain id, so it is looked up separately).
    const pids = Array.from(new Set(rows.map(function (r) { return r.preferred_provider_id; }).filter(Boolean)));
    const names = {};
    if (pids.length) { const { data: ps } = await db.from('svc_providers').select('id, business_name, full_name').in('id', pids); (ps || []).forEach(function (p) { names[p.id] = p.business_name || p.full_name; }); }
    res.json(rows.map(function (r) { return Object.assign({}, r, { chosen_provider_name: r.preferred_provider_id ? (names[r.preferred_provider_id] || null) : null }); }));
  }));
  app.get(base + '/bookings/:id', guard, wrap(async function (req, res) {
    if (!isUuid(req.params.id)) bad(400, 'Invalid id');
    const { data: b } = await db.from('svc_bookings').select('*').eq('id', req.params.id).maybeSingle();
    if (!b) bad(404, 'Booking not found');
    const [hist, pay, comm, offers, quotes, disp, refunds, msgs, cust] = await Promise.all([
      db.from('svc_status_history').select('*').eq('booking_id', b.id).order('id'), db.from('svc_payments').select('*').eq('booking_id', b.id).order('created_at'),
      db.from('svc_commissions').select('*').eq('booking_id', b.id).maybeSingle(), db.from('svc_booking_offers').select('*, svc_providers(business_name, full_name)').eq('booking_id', b.id),
      db.from('svc_booking_quotes').select('*').eq('booking_id', b.id), db.from('svc_disputes').select('*').eq('booking_id', b.id).order('created_at'),
      db.from('svc_refunds').select('*').eq('booking_id', b.id).order('created_at'), db.from('svc_messages').select('*').eq('booking_id', b.id).order('id'),
      db.from('profiles').select('full_name, email, phone').eq('id', b.customer_id).maybeSingle(),
    ]);
    const photos = await core.signPaths([].concat(b.photo_paths || [], b.completion_photo_paths || [], b.before_photo_paths || []), 900);
    let chosen = null;
    if (b.preferred_provider_id) { const { data: cp } = await db.from('svc_providers').select('id, business_name, full_name').eq('id', b.preferred_provider_id).maybeSingle(); if (cp) chosen = { id: cp.id, name: cp.business_name || cp.full_name }; }
    res.json({ chosen_provider: chosen, booking: b, customer: cust.data, history: hist.data || [], payments: pay.data || [], commission: comm.data, offers: offers.data || [], quotes: quotes.data || [], disputes: disp.data || [], refunds: refunds.data || [], messages: msgs.data || [],
      photo_urls: (b.photo_paths || []).map(function (p) { return photos[p]; }).filter(Boolean), completion_photo_urls: (b.completion_photo_paths || []).map(function (p) { return photos[p]; }).filter(Boolean), before_photo_urls: (b.before_photo_paths || []).map(function (p) { return photos[p]; }).filter(Boolean) });
  }));
  // Manual assignment: admin picks a verified provider and the price; the customer then confirms and pays.
  app.post(base + '/bookings/:id/assign', guard, wrap(async function (req, res) {
    const { data: b } = await db.from('svc_bookings').select('*').eq('id', req.params.id).maybeSingle();
    if (!b) bad(404, 'Booking not found');
    if (['REQUESTED', 'MATCHING', 'PROVIDER_ACCEPTED'].indexOf(b.status) === -1) bad(400, 'This booking can no longer be reassigned');
    const { data: p } = await db.from('svc_providers').select('id, user_id, status, category_id, business_name, full_name').eq('id', req.body.provider_id).maybeSingle();
    if (!p || p.status !== 'verified' || p.category_id !== b.category_id) bad(400, 'Choose a verified provider in the same category');
    const amount = +req.body.amount;
    if (!(amount > 0)) bad(400, 'Enter the price for the customer');
    if (b.status === 'REQUESTED') await core.transition(b.id, 'REQUESTED', 'MATCHING', 'admin', req.admin.id, {}, 'Manual assignment');
    const cur = b.status === 'PROVIDER_ACCEPTED' ? 'PROVIDER_ACCEPTED' : 'MATCHING';
    if (cur === 'PROVIDER_ACCEPTED') await core.transition(b.id, 'PROVIDER_ACCEPTED', 'MATCHING', 'admin', req.admin.id, {}, 'Reassigned by admin');
    const { data: won } = await db.from('svc_bookings').update({ provider_id: p.id, agreed_amount: amount, status: 'PROVIDER_ACCEPTED', offer_expires_at: null, updated_at: new Date().toISOString() }).eq('id', b.id).eq('status', 'MATCHING').select().maybeSingle();
    if (!won) bad(409, 'Booking changed, please refresh');
    await core.history(b.id, 'MATCHING', 'PROVIDER_ACCEPTED', 'admin', req.admin.id, 'Assigned to ' + (p.business_name || p.full_name));
    await db.from('svc_booking_offers').update({ status: 'withdrawn' }).eq('booking_id', b.id).in('status', ['offered', 'quoted']);
    await db.from('svc_booking_offers').upsert([{ booking_id: b.id, provider_id: p.id, status: 'accepted', proposed_amount: amount, expires_at: new Date().toISOString(), responded_at: new Date().toISOString() }], { onConflict: 'booking_id,provider_id' });
    await core.notify(b.customer_id, 'customer', b.id, 'provider_accepted', 'Provider found: ' + b.ref, (p.business_name || p.full_name) + ' will handle your booking. Price: ' + core.money(core.curOf(b), amount) + '. Open GetHome Services to confirm and pay.', { ref: b.ref });
    await core.notify(p.user_id, 'provider', b.id, 'booking_accepted', 'Job assigned: ' + b.ref, 'GetHome assigned you booking ' + b.ref + '. You will be notified when the customer pays.', { ref: b.ref });
    await act(req, 'assign', 'booking', b.id, { provider_id: p.id, amount: amount });
    res.json({ success: true });
  }));
  app.post(base + '/bookings/:id/cancel', guard, wrap(async function (req, res) {
    const { data: b } = await db.from('svc_bookings').select('*').eq('id', req.params.id).maybeSingle();
    if (!b) bad(404, 'Booking not found');
    if (['CANCELLED', 'REFUNDED', 'REJECTED', 'SETTLED', 'SETTLEMENT_PENDING'].indexOf(b.status) !== -1) bad(400, 'This booking cannot be cancelled');
    const r = await core.cancelBooking(b, 'admin', req.admin.id, str(req.body.reason, 300), req.body.waive_fee === true);
    if (r.error) bad(400, r.error);
    await act(req, 'cancel', 'booking', b.id, { reason: req.body.reason, waive_fee: req.body.waive_fee === true });
    res.json(r);
  }));
  app.post(base + '/bookings/:id/redispatch', guard, wrap(async function (req, res) {
    const { data: b } = await db.from('svc_bookings').select('id, status').eq('id', req.params.id).maybeSingle();
    if (!b || ['REQUESTED', 'MATCHING'].indexOf(b.status) === -1) bad(400, 'Booking is not searching');
    await db.from('svc_bookings').update({ search_round: 0 }).eq('id', b.id);
    await db.from('svc_booking_offers').delete().eq('booking_id', b.id).in('status', ['rejected', 'expired', 'withdrawn']);
    res.json(await core.dispatch(b.id));
  }));

  // ───────── disputes + refunds ─────────
  // ───────── safety reports (conduct concerns raised by customers / providers; the booking itself is not frozen) ─────────
  app.get(base + '/safety-reports', guard, wrap(async function (req, res) {
    let q = db.from('svc_safety_reports').select('*, svc_bookings(ref, category_id, status, scheduled_date, city)').order('created_at', { ascending: false }).limit(300);
    if (req.query.status) q = q.eq('status', String(req.query.status));
    const { data } = await q;
    const rows = data || [];
    const counts = await reportCounts(rows.map(function (r) { return r.reported_user_id; }));
    const pids = Array.from(new Set(rows.map(function (r) { return r.reported_provider_id; }).filter(Boolean)));
    const names = {};
    if (pids.length) { const { data: ps } = await db.from('svc_providers').select('id, business_name, full_name, phone').in('id', pids); (ps || []).forEach(function (p) { names[p.id] = p; }); }
    const urls = await core.signPaths([].concat.apply([], rows.map(function (r) { return r.photo_paths || []; })), 900);
    // Open and under-review reports first, then newest.
    const rank = { open: 0, reviewing: 1, resolved: 2, dismissed: 3 };
    rows.sort(function (a, b) { return (rank[a.status] - rank[b.status]) || String(b.created_at).localeCompare(String(a.created_at)); });
    res.json(rows.map(function (r) { const p = names[r.reported_provider_id]; return Object.assign({}, r, { photo_urls: (r.photo_paths || []).map(function (x) { return urls[x]; }).filter(Boolean),
      reported_name: p ? (p.business_name || p.full_name) : null, reported_phone: p ? p.phone : null, reports_against_this_user: counts[r.reported_user_id] || { total: 0, open: 0 } }); }));
  }));
  app.post(base + '/safety-reports/:id/status', guard, wrap(async function (req, res) {
    if (!isUuid(req.params.id)) bad(400, 'Invalid id');
    const status = req.body.status;
    if (['open', 'reviewing', 'resolved', 'dismissed'].indexOf(status) === -1) bad(400, 'Invalid status');
    const note = str(req.body.note, 1000);
    if ((status === 'resolved' || status === 'dismissed') && !note) bad(400, 'Add a note saying what was decided');
    const done = status === 'resolved' || status === 'dismissed';
    const { data } = await db.from('svc_safety_reports').update({ status: status, admin_note: note, resolved_by: done ? req.admin.id : null, resolved_at: done ? new Date().toISOString() : null }).eq('id', req.params.id).select('id, reporter_id, reporter_role, booking_id').maybeSingle();
    if (!data) bad(404, 'Report not found');
    await act(req, 'safety_report_' + status, 'safety_report', data.id, { note: note });
    if (done) await core.notify(data.reporter_id, data.reporter_role, data.booking_id, 'safety_report_update', 'Update on your safety report', 'The GetHome team has looked at your report. ' + (note || ''), {});
    res.json({ success: true });
  }));
  app.get(base + '/disputes', guard, wrap(async function (req, res) {
    let q = db.from('svc_disputes').select('*, svc_bookings(ref, category_id, status, agreed_amount, provider_id)').order('created_at', { ascending: false }).limit(200);
    if (req.query.status) q = q.eq('status', String(req.query.status));
    const { data } = await q;
    const paths = [].concat.apply([], (data || []).map(function (d) { return d.photo_paths || []; }));
    const urls = await core.signPaths(paths, 900);
    res.json((data || []).map(function (d) { return Object.assign({}, d, { photo_urls: (d.photo_paths || []).map(function (p) { return urls[p]; }).filter(Boolean) }); }));
  }));
  // outcome: 'refund' (full), 'provider' (release to provider), 'split' (refund_amount to customer, rest settles)
  app.post(base + '/disputes/:id/resolve', guard, wrap(async function (req, res) {
    const { data: d } = await db.from('svc_disputes').select('*').eq('id', req.params.id).maybeSingle();
    if (!d || d.status !== 'open') bad(400, 'Dispute not found or already resolved');
    const { data: b } = await db.from('svc_bookings').select('*').eq('id', d.booking_id).maybeSingle();
    if (b.status !== 'DISPUTED') bad(400, 'Booking is not in dispute');
    const outcome = req.body.outcome, note = str(req.body.note, 1000);
    if (['refund', 'provider', 'split'].indexOf(outcome) === -1) bad(400, 'Choose an outcome');
    const { data: c } = await db.from('svc_commissions').select('*').eq('booking_id', b.id).maybeSingle();
    const { data: pay } = await db.from('svc_payments').select('amount, refunded_amount').eq('booking_id', b.id).in('status', ['paid', 'partially_refunded']).limit(1).maybeSingle();
    if (!c || !pay) bad(400, 'No paid booking to settle');
    const paid = Number(pay.amount) - Number(pay.refunded_amount || 0);
    const feePart = Math.min(paid, Number(c.booking_fee || 0));
    const paidBase = paid - feePart;                       // the job price; the service fee is only refunded on a full refund
    let refundAmt = 0, status = '';
    if (outcome === 'refund') { refundAmt = paid; status = 'resolved_refund'; }
    else if (outcome === 'split') { refundAmt = Math.round(+req.body.refund_amount * 100) / 100; if (!(refundAmt > 0 && refundAmt < paidBase)) bad(400, 'Partial refund must be more than 0 and less than the job price of NGN ' + paidBase); status = 'resolved_split'; }
    else { if (!b.provider_completed_at) bad(400, 'The provider never marked this job complete. Refund the customer or send it back to the provider.'); status = 'resolved_provider'; }
    if (refundAmt > 0) {
      const r = await core.refundPayment(b.id, refundAmt, 'Dispute: ' + (note || d.reason), req.admin.id);
      if (!r.ok) bad(502, 'The refund could not be sent: ' + r.error + '. Nothing was changed; retry it from Financials.');
    }
    if (outcome === 'refund') {
      await db.from('svc_commissions').update({ status: 'reversed', booking_fee: 0 }).eq('booking_id', b.id);
      await core.transition(b.id, 'DISPUTED', 'REFUNDED', 'admin', req.admin.id, {}, 'Dispute resolved: refund');
    } else {
      const left = paidBase - refundAmt;
      const calc = L.calcCommission(left, c.commission_pct);          // same locked-in rate on what remains
      await db.from('svc_commissions').update({ gross_amount: calc.gross, commission_amount: calc.commission, provider_amount: calc.provider, status: 'earned', earned_at: new Date().toISOString() }).eq('booking_id', b.id);
      await core.transition(b.id, 'DISPUTED', 'SETTLEMENT_PENDING', 'admin', req.admin.id, { customer_confirmed_at: new Date().toISOString() }, 'Dispute resolved: ' + outcome);
    }
    await db.from('svc_disputes').update({ status: status, resolution_note: note, refund_amount: refundAmt || null, resolved_by: req.admin.id, resolved_at: new Date().toISOString() }).eq('id', d.id);
    await act(req, 'dispute_' + outcome, 'dispute', d.id, { refund: refundAmt });
    await core.notify(b.customer_id, 'customer', b.id, 'dispute_resolved', 'Your report was resolved: ' + b.ref, 'Outcome: ' + outcome + (refundAmt ? '. Refund: ' + core.money(core.curOf(b), refundAmt) : '') + (note ? '. ' + note : ''), { ref: b.ref });
    const { data: prov } = await db.from('svc_providers').select('user_id').eq('id', b.provider_id).maybeSingle();
    if (prov) await core.notify(prov.user_id, 'provider', b.id, 'dispute_resolved', 'Dispute resolved: ' + b.ref, 'Outcome: ' + outcome + (note ? '. ' + note : ''), { ref: b.ref });
    res.json({ success: true });
  }));
  app.get(base + '/refunds', guard, wrap(async function (req, res) {
    const { data } = await db.from('svc_refunds').select('*, svc_bookings(ref)').order('created_at', { ascending: false }).limit(200);
    res.json(data || []);
  }));
  app.post(base + '/refunds', guard, wrap(async function (req, res) {
    const amt = +req.body.amount;
    if (!isUuid(req.body.booking_id) || !(amt > 0)) bad(400, 'booking_id and a positive amount are required');
    const r = await core.refundPayment(req.body.booking_id, amt, str(req.body.reason, 300) || 'Admin refund', req.admin.id);
    await act(req, 'refund', 'booking', req.body.booking_id, { amount: amt, ok: r.ok });
    if (!r.ok) bad(502, r.error);
    res.json({ success: true });
  }));
  app.post(base + '/refunds/:id/retry', guard, wrap(async function (req, res) {
    const { data: rf } = await db.from('svc_refunds').select('*').eq('id', req.params.id).maybeSingle();
    if (!rf || rf.status === 'processed') bad(400, 'Nothing to retry');
    const r = await core.processRefund(rf);
    await act(req, 'refund_retry', 'refund', rf.id, { ok: r.ok });
    if (!r.ok) bad(502, r.error);
    const { data: bk } = await db.from('svc_bookings').select('status').eq('id', rf.booking_id).maybeSingle();
    if (bk && bk.status === 'CANCELLED') await core.transition(rf.booking_id, 'CANCELLED', 'REFUNDED', 'system', null, {}, 'Refund processed');
    res.json({ success: true });
  }));

  // ───────── finance ─────────
  async function financeRows(q) {
    let sel = db.from('svc_commissions').select('booking_id, provider_id, gross_amount, commission_pct, commission_amount, provider_amount, booking_fee, status, earned_at, payout_id, created_at, svc_bookings(ref, category_id, city, status, customer_id, scheduled_date), svc_providers(business_name, full_name)').order('created_at', { ascending: false }).limit(5000);
    if (q.from) sel = sel.gte('created_at', String(q.from)); if (q.to) sel = sel.lte('created_at', String(q.to) + 'T23:59:59');
    if (q.provider) sel = sel.eq('provider_id', String(q.provider)); if (q.status) sel = sel.eq('status', String(q.status));
    const { data } = await sel;
    let rows = data || [];
    if (q.category) rows = rows.filter(function (r) { return r.svc_bookings && r.svc_bookings.category_id === q.category; });
    const ids = rows.map(function (r) { return r.booking_id; });
    const pays = {};
    if (ids.length) { const { data: p } = await db.from('svc_payments').select('booking_id, reference, status, amount, refunded_amount').in('booking_id', ids.slice(0, 1000)).in('status', ['paid', 'partially_refunded', 'refunded']); (p || []).forEach(function (x) { pays[x.booking_id] = x; }); }
    return rows.map(function (r) { return Object.assign({}, r, { payment: pays[r.booking_id] || null }); });
  }
  app.get(base + '/finance', guard, wrap(async function (req, res) {
    const rows = await financeRows(req.query);
    const sum = function (k, f) { return rows.filter(f || function () { return true; }).reduce(function (t, r) { return t + Number(r[k]); }, 0); };
    const { data: payouts } = await db.from('svc_payouts').select('*, svc_providers(business_name, full_name)').order('requested_at', { ascending: false }).limit(100);
    const { data: pend } = await db.from('svc_payments').select('reference, amount, created_at, booking_id').eq('status', 'pending').lt('created_at', new Date(Date.now() - 10 * 60000).toISOString()).limit(100);
    res.json({ gross: sum('gross_amount', function (r) { return r.status !== 'reversed'; }), commission: sum('commission_amount', function (r) { return r.status === 'earned' || r.status === 'paid_out'; }),
      service_fees: sum('booking_fee', function (r) { return r.status === 'earned' || r.status === 'paid_out'; }),
      commission_held: sum('commission_amount', function (r) { return r.status === 'held'; }), provider_earnings: sum('provider_amount', function (r) { return r.status === 'earned' || r.status === 'paid_out'; }),
      provider_paid_out: sum('provider_amount', function (r) { return r.status === 'paid_out'; }), rows: rows, payouts: payouts || [], stale_pending_payments: pend || [] });
  }));
  app.get(base + '/finance.csv', guard, wrap(async function (req, res) {
    const rows = await financeRows(req.query);
    const esc = function (v) { const s = v === null || v === undefined ? '' : String(v); return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : /^[=+\-@]/.test(s) ? "'" + s : s; };   // also blocks spreadsheet formula injection
    const head = ['Booking', 'Service', 'City', 'Date', 'Provider', 'Gross', 'Commission %', 'GetHome commission', 'Service fee', 'Provider earnings', 'Ledger status', 'Booking status', 'Payment ref', 'Payment status', 'Refunded'];
    const lines = [head.join(',')].concat(rows.map(function (r) {
      const b = r.svc_bookings || {}, p = r.svc_providers || {}, pay = r.payment || {};
      return [b.ref, b.category_id, b.city, b.scheduled_date, p.business_name || p.full_name, r.gross_amount, r.commission_pct, r.commission_amount, r.booking_fee, r.provider_amount, r.status, b.status, pay.reference, pay.status, pay.refunded_amount].map(esc).join(',');
    }));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8'); res.setHeader('Content-Disposition', 'attachment; filename="gethome-services-finance.csv"');
    res.send(lines.join('\n'));
  }));
  // Pending payments whose webhook never arrived: ask Flutterwave and apply the same idempotent handler.
  app.post(base + '/reconcile', guard, wrap(async function (req, res) {
    const { data: pend } = await db.from('svc_payments').select('reference').eq('status', 'pending').lt('created_at', new Date(Date.now() - 5 * 60000).toISOString()).limit(50);
    let fixed = 0;
    for (const p of pend || []) {
      const r = await core.flwCall('GET', '/transactions/verify_by_reference?tx_ref=' + encodeURIComponent(p.reference));
      const d = r.json && r.json.data;
      if (r.ok && d) { const out = await core.handlePayment({ tx_ref: p.reference, status: d.status, amount: d.amount, currency: d.currency, id: d.id }); if (out.paid) fixed++; }
    }
    await act(req, 'reconcile', 'payments', null, { checked: (pend || []).length, fixed: fixed });
    res.json({ checked: (pend || []).length, confirmed: fixed });
  }));
  app.post(base + '/payouts/:id/pay', guard, wrap(async function (req, res) {
    const { data: p } = await db.from('svc_payouts').select('*').eq('id', req.params.id).maybeSingle();
    if (!p) bad(404, 'Payout not found');
    if (p.status !== 'requested') bad(400, 'This payout is ' + p.status);
    await act(req, 'payout_pay', 'payout', p.id, { amount: p.amount });
    try { await core.startPayoutTransfer(p, req.admin.id); } catch (e) { await core.notify(null, 'admin', null, 'settlement_failed', 'Payout failed', e.message, {}); bad(502, e.message); }
    res.json({ success: true, message: 'Transfer started. The provider is notified when it completes.' });
  }));
  // For payouts made outside the Flutterwave dashboard (manual bank transfer), or to close a failed one.
  app.post(base + '/payouts/:id/finish', guard, wrap(async function (req, res) {
    const ok = req.body.ok === true;
    const { data } = await db.rpc('svc_finish_payout', { p_payout: req.params.id, p_ok: ok, p_note: str(req.body.note, 300), p_admin: req.admin.id });
    if (data !== true) bad(400, 'This payout is already finished');
    await act(req, ok ? 'payout_marked_paid' : 'payout_marked_failed', 'payout', req.params.id, { note: req.body.note });
    const { data: p } = await db.from('svc_payouts').select('amount, provider_id').eq('id', req.params.id).maybeSingle();
    const { data: prov } = p ? await db.from('svc_providers').select('user_id').eq('id', p.provider_id).maybeSingle() : { data: null };
    if (prov) await core.notify(prov.user_id, 'provider', null, 'payout_update', ok ? 'Payout sent' : 'Payout not completed', ok ? core.money(await core.providerCur(p.provider_id), p.amount) + ' has been paid to your account.' : 'Your payout was not completed and the amount is back in your balance.', {});
    res.json({ success: true });
  }));
  app.post(base + '/payouts/:id/reject', guard, wrap(async function (req, res) {
    const { data } = await db.rpc('svc_finish_payout', { p_payout: req.params.id, p_ok: false, p_note: 'Rejected: ' + (str(req.body.note, 200) || ''), p_admin: req.admin.id });
    if (data !== true) bad(400, 'This payout is already finished');
    await db.from('svc_payouts').update({ status: 'rejected' }).eq('id', req.params.id);
    await act(req, 'payout_rejected', 'payout', req.params.id, null);
    res.json({ success: true });
  }));

  // ───────── configuration ─────────
  const NUMERIC = { svc_commission_pct: [0, 100], svc_accept_window_minutes: [1, 240], svc_quote_window_hours: [1, 168], svc_auto_confirm_hours: [1, 336], svc_min_payout: [0, 10000000], svc_booking_fee: [0, 100000], svc_min_payout_gh: [0, 1000000], svc_booking_fee_gh: [0, 10000] };
  app.get(base + '/config', guard, wrap(async function (req, res) {
    const s = await core.settings(true);
    const [c, sc, v] = await Promise.all([db.from('svc_categories').select('*').order('sort'), db.from('svc_subcategories').select('*').order('sort'), db.from('svc_vehicle_types').select('*').order('rank')]);
    res.json({ settings: s, categories: c.data || [], subcategories: sc.data || [], vehicle_types: v.data || [] });
  }));
  app.post(base + '/config', guard, wrap(async function (req, res) {
    const b = req.body || {}, rows = [];
    Object.keys(NUMERIC).forEach(function (k) {
      if (b[k] === undefined) return;
      const n = parseFloat(b[k]);
      if (!isFinite(n) || n < NUMERIC[k][0] || n > NUMERIC[k][1]) bad(400, k.replace('svc_', '').replace(/_/g, ' ') + ' must be between ' + NUMERIC[k][0] + ' and ' + NUMERIC[k][1]);
      rows.push({ setting_key: k, setting_value: String(n) });
    });
    if (b.svc_enabled !== undefined) rows.push({ setting_key: 'svc_enabled', setting_value: b.svc_enabled === true || b.svc_enabled === 'true' ? 'true' : 'false' });
    if (b.svc_radius_steps_km !== undefined) {
      const steps = String(b.svc_radius_steps_km).split(',').map(function (x) { return parseFloat(x); });
      if (!steps.length || steps.some(function (x) { return !(x > 0 && x <= 200); })) bad(400, 'Radius steps must be numbers between 1 and 200, like 5,10,20');
      rows.push({ setting_key: 'svc_radius_steps_km', setting_value: steps.join(',') });
    }
    if (b.svc_pilot_cities !== undefined) rows.push({ setting_key: 'svc_pilot_cities', setting_value: String(b.svc_pilot_cities).slice(0, 300) });
    ['svc_cancel_policy', 'svc_price_rules', 'svc_price_rules_gh', 'svc_templates'].forEach(function (k) {
      if (b[k] === undefined) return;
      const v = typeof b[k] === 'string' ? safeJson(b[k]) : b[k];
      if (!v || typeof v !== 'object' || Array.isArray(v)) bad(400, k + ' must be a JSON object');
      if (k === 'svc_cancel_policy') ['free_before_hours', 'late_fee_pct', 'en_route_fee_pct'].forEach(function (f) { if (v[f] !== undefined && !(+v[f] >= 0 && +v[f] <= (f.endsWith('pct') ? 100 : 720))) bad(400, 'Invalid ' + f); });
      rows.push({ setting_key: k, setting_json: v });
    });
    if (!rows.length) bad(400, 'Nothing to save');
    const up = await db.from('app_settings').upsert(rows, { onConflict: 'setting_key' });
    if (up.error) bad(500, up.error.message);
    core.bust();
    await act(req, 'config', 'settings', null, rows.map(function (r) { return r.setting_key; }));
    res.json({ success: true, settings: await core.settings(true) });
  }));
  function safeJson(s) { try { return JSON.parse(s); } catch (e) { return null; } }
  app.post(base + '/catalog', guard, wrap(async function (req, res) {
    const t = req.body.type === 'category' ? 'svc_categories' : req.body.type === 'subcategory' ? 'svc_subcategories' : req.body.type === 'vehicle' ? 'svc_vehicle_types' : null;
    if (!t) bad(400, 'Invalid type');
    const key = t === 'svc_categories' ? 'id' : 'code';
    const patch = {};
    if (req.body.active !== undefined) patch.active = req.body.active === true;
    if (req.body.name) patch.name = str(req.body.name, 100);
    if (!Object.keys(patch).length) bad(400, 'Nothing to change');
    await db.from(t).update(patch).eq(key, String(req.body.id));
    await act(req, 'catalog', t, req.body.id, patch);
    res.json({ success: true });
  }));
  app.get(base + '/notifications', guard, wrap(async function (req, res) {
    const { data } = await db.from('svc_notifications').select('*').eq('audience', 'admin').order('created_at', { ascending: false }).limit(100);
    res.json(data || []);
  }));
  app.get(base + '/audit', guard, wrap(async function (req, res) {
    const { data } = await db.from('svc_audit_log').select('*').order('id', { ascending: false }).limit(200);
    res.json(data || []);
  }));
};
