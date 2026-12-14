// Identity name checks for agents and service providers: compares the name a user typed with the Prembly (NIMC / CAC) name,
// lets admins request a correction or accept a difference, and lets users fix their own details.
// Review state lives in identity_reviews (migrations/2026_12_identity_reviews.sql); everything degrades to "no reviews" if it is missing.
const nameMatch = require('./nameMatch');

const isUuid = function (s) { return typeof s === 'string' && /^[0-9a-f-]{36}$/i.test(s); };
const KINDS = ['nin', 'cac'];
const TYPES = ['agent', 'provider'];
const BAD = ['partial', 'mismatch'];

module.exports = function createIdentity(app, db, core, hooks, auth) {
  hooks = hooks || {};
  const fail = function (status, msg) { const e = new Error(msg); e.status = status; throw e; };
  const wrap = function (fn) {
    return function (req, res) {
      Promise.resolve(fn(req, res)).catch(function (e) {
        if (e && e.status) return res.status(e.status).json({ error: e.message });
        console.error('identity error:', req.method, req.path, e && e.message);
        res.status(500).json({ error: 'Something went wrong' });
      });
    };
  };
  const clean = function (v, n) { const s = String(v == null ? '' : v).trim(); return s ? s.slice(0, n) : null; };
  const digits = function (v) { return String(v || '').replace(/\D/g, ''); };

  // ── reviews ──
  async function reviewsFor(type, ids) {
    const out = {};
    if (!ids.length) return out;
    for (let i = 0; i < ids.length; i += 200) {
      const { data, error } = await db.from('identity_reviews').select('*').eq('subject_type', type).in('subject_id', ids.slice(i, i + 200));
      if (error) return out;                                   // table missing -> no reviews
      (data || []).forEach(function (r) { out[r.subject_id + ':' + r.kind] = r; });
    }
    return out;
  }
  // Applies a review to a raw match. An acceptance only counts while both names are unchanged; a correction request disappears once the names agree.
  function resolve(match, review, userName, verifiedName) {
    const bad = BAD.indexOf(match) !== -1;
    if (review && bad && review.status === 'accepted' && review.snapshot === nameMatch.snap(userName, verifiedName)) return { name_match: 'accepted', review_status: 'accepted', review_note: review.note || null };
    if (review && bad && review.status === 'correction_requested') return { name_match: match, review_status: 'correction_requested', review_note: review.note || null };
    return { name_match: match, review_status: null, review_note: null };
  }

  // ── verified-name lookups ──
  async function ninRows(nins) {
    const out = {}; const list = Array.from(new Set(nins.filter(Boolean)));
    for (let i = 0; i < list.length; i += 200) { const { data } = await db.from('nin_verifications').select('nin, verified_name, reference, verified_at').in('nin', list.slice(i, i + 200)); (data || []).forEach(function (r) { out[r.nin] = r; }); }
    return out;
  }
  async function cacRows(keys) {
    const out = {}; const list = Array.from(new Set(keys.filter(Boolean)));
    for (let i = 0; i < list.length; i += 200) { const { data } = await db.from('cac_verifications').select('cac_key, company_name, company_status, reference, verified_at').in('cac_key', list.slice(i, i + 200)); (data || []).forEach(function (r) { out[r.cac_key] = r; }); }
    return out;
  }

  // ── providers ── status: 'verified' (Prembly record found) | 'unverified' (none on file) | 'not_checked' (ID type we do not verify)
  async function providerChecks(provs) {
    const nins = await ninRows(provs.map(function (p) { return p.id_type === 'NIN' ? digits(p.id_number) : ''; }));
    const cacs = await cacRows(provs.map(function (p) { return nameMatch.cacKey(p.business_reg_no); }));
    const revs = await reviewsFor('provider', provs.map(function (p) { return p.id; }));
    const rank = { mismatch: 3, partial: 2, unverified: 1 };
    const out = {};
    provs.forEach(function (p) {
      const id = { type: p.id_type || null, status: 'not_checked', verified_name: null, name_match: 'unknown', review_status: null, review_note: null };
      if (p.id_type === 'NIN') {
        const r = nins[digits(p.id_number)];
        if (r) { id.status = 'verified'; id.verified_name = r.verified_name; id.reference = r.reference; id.verified_at = r.verified_at; Object.assign(id, resolve(nameMatch.person(p.full_name, r.verified_name), revs[p.id + ':nin'], p.full_name, r.verified_name)); }
        else id.status = 'unverified';
      }
      let biz = null;
      if (p.business_reg_no) {
        biz = { reg_no: p.business_reg_no, status: 'unverified', verified_name: null, company_status: null, name_match: 'unknown', review_status: null, review_note: null };
        const r = cacs[nameMatch.cacKey(p.business_reg_no)];
        if (r) { biz.status = 'verified'; biz.verified_name = r.company_name; biz.company_status = r.company_status; biz.reference = r.reference; biz.verified_at = r.verified_at; Object.assign(biz, resolve(nameMatch.company(p.business_name, r.company_name), revs[p.id + ':cac'], p.business_name, r.company_name)); }
      }
      const flags = [id.name_match, biz && biz.name_match, id.status === 'unverified' && 'unverified', biz && biz.status === 'unverified' && 'unverified'].filter(Boolean);
      const worst = flags.sort(function (a, b) { return (rank[b] || 0) - (rank[a] || 0); })[0];
      const compared = id.name_match !== 'unknown' || (biz && biz.name_match !== 'unknown');
      const pending = (id.review_status === 'correction_requested') || (biz && biz.review_status === 'correction_requested');
      out[p.id] = { id: id, business: biz, overall: rank[worst] ? worst : (compared ? (flags.indexOf('accepted') !== -1 ? 'accepted' : 'match') : 'unknown'), correction_requested: !!pending };
    });
    return out;
  }

  // ── agents ── profiles hold the typed name; Prembly's name sits on agents (or in the nin/cac stores)
  async function agentChecks(ids) {
    const out = {};
    if (!ids.length) return out;
    const { data: profs } = await db.from('profiles').select('id, full_name, agency_name, agent_type, nin_number, cac_number, cac_verified_name').in('id', ids);
    const { data: ags } = await db.from('agents').select('id, nin_verified_name').in('id', ids);
    const agMap = {}; (ags || []).forEach(function (a) { agMap[a.id] = a; });
    const nins = await ninRows((profs || []).map(function (p) { return digits(p.nin_number); }));
    const cacs = await cacRows((profs || []).map(function (p) { return nameMatch.cacKey(p.cac_number); }));
    const revs = await reviewsFor('agent', ids);
    (profs || []).forEach(function (p) {
      const ninName = (agMap[p.id] && agMap[p.id].nin_verified_name) || (nins[digits(p.nin_number)] || {}).verified_name || null;
      const cacRow = cacs[nameMatch.cacKey(p.cac_number)];
      const cacName = (cacRow && cacRow.company_name) || p.cac_verified_name || null;
      const nin = ninName ? Object.assign({ verified_name: ninName, user_name: p.full_name }, resolve(nameMatch.person(p.full_name, ninName), revs[p.id + ':nin'], p.full_name, ninName)) : null;
      const cac = (p.agent_type === 'agency' && cacName) ? Object.assign({ verified_name: cacName, user_name: p.agency_name }, resolve(nameMatch.company(p.agency_name, cacName), revs[p.id + ':cac'], p.agency_name, cacName)) : null;
      out[p.id] = { nin: nin, cac: cac };
    });
    return out;
  }
  // Human-readable reasons an approval must wait (only a hard mismatch blocks; "partial" is just a warning for the admin).
  async function blockersFor(type, id) {
    const msgs = [];
    if (type === 'agent') {
      const c = (await agentChecks([id]))[id] || {};
      if (c.nin && c.nin.name_match === 'mismatch') msgs.push('Name "' + c.nin.user_name + '" does not match the NIMC record "' + c.nin.verified_name + '"');
      if (c.cac && c.cac.name_match === 'mismatch') msgs.push('Agency name "' + c.cac.user_name + '" does not match the CAC record "' + c.cac.verified_name + '"');
    }
    return msgs.length ? msgs.join('; ') + '. Request a correction or accept the difference first.' : null;
  }

  // NIMC often returns person names in capitals; company names are kept exactly as registered.
  function officialName(v, kind) {
    const n = clean(v, 120).replace(/\s+/g, ' ');
    if (kind !== 'nin' || n !== n.toUpperCase()) return n;
    return n.toLowerCase().replace(/(^|[\s-])(\p{L})/gu, function (m, sep, c) { return sep + c.toUpperCase(); });
  }

  // ── resolving one subject/kind ──
  async function subject(type, id, kind) {
    if (TYPES.indexOf(type) === -1 || KINDS.indexOf(kind) === -1 || !isUuid(id)) fail(400, 'Invalid request');
    if (type === 'agent') {
      const { data: p } = await db.from('profiles').select('id, full_name, agency_name, email, nin_number, cac_number, cac_verified_name, agent_type').eq('id', id).maybeSingle();
      if (!p) fail(404, 'Agent not found');
      let verified = null, userName = null, kindLabel;
      if (kind === 'nin') {
        const { data: a } = await db.from('agents').select('nin_verified_name').eq('id', id).maybeSingle();
        verified = (a && a.nin_verified_name) || (await ninRows([digits(p.nin_number)]))[digits(p.nin_number)]?.verified_name || null;
        userName = p.full_name; kindLabel = 'name';
      } else { const r = (await cacRows([nameMatch.cacKey(p.cac_number)]))[nameMatch.cacKey(p.cac_number)]; verified = (r && r.company_name) || p.cac_verified_name || null; userName = p.agency_name; kindLabel = 'agency name'; }
      return { type: type, id: id, kind: kind, userId: id, email: p.email, userName: userName, verifiedName: verified, kindLabel: kindLabel };
    }
    const { data: p } = await db.from('svc_providers').select('id, user_id, full_name, business_name, email, id_type, id_number, business_reg_no').eq('id', id).maybeSingle();
    if (!p) fail(404, 'Provider not found');
    let verified = null;
    if (kind === 'nin') { if (p.id_type === 'NIN') verified = (await ninRows([digits(p.id_number)]))[digits(p.id_number)]?.verified_name || null; }
    else verified = (await cacRows([nameMatch.cacKey(p.business_reg_no)]))[nameMatch.cacKey(p.business_reg_no)]?.company_name || null;
    return { type: type, id: id, kind: kind, userId: p.user_id, email: p.email, userName: kind === 'nin' ? p.full_name : p.business_name, verifiedName: verified, kindLabel: kind === 'nin' ? 'name' : 'business name' };
  }
  async function tell(s, title, message) {
    if (s.type === 'provider') return core.notify(s.userId, 'provider', null, 'identity_review', title, message, {});
    if (s.email && hooks.sendCustomerEmail) { try { await hooks.sendCustomerEmail(s.email, title, message + '\n\nGetHome\nhttps://trygethome.online'); } catch (e) { console.error('identity email failed:', e.message); } }
  }

  // Write a corrected name onto the account (and the agents mirror copy).
  async function saveName(s, name) {
    if (s.type === 'provider') return db.from('svc_providers').update(s.kind === 'nin' ? { full_name: name, updated_at: new Date().toISOString() } : { business_name: name, updated_at: new Date().toISOString() }).eq('id', s.id);
    const patch = s.kind === 'nin' ? { full_name: name } : { agency_name: name };
    const r = await db.from('profiles').update(patch).eq('id', s.id);
    if (!r.error) await db.from('agents').update(patch).eq('id', s.id);   // mirror copy; ignored if the column is not there
    return r;
  }

  // ── admin: request a correction / use the official name / accept a difference / clear ──
  app.post('/api/identity/admin/review', auth.requireAdmin, wrap(async function (req, res) {
    const b = req.body || {};
    const s = await subject(b.subject_type, b.subject_id, b.kind);
    const action = b.action, note = clean(b.note, 500);
    const where = { subject_type: s.type, subject_id: s.id, kind: s.kind };
    if (action === 'clear') { await db.from('identity_reviews').delete().match(where); return res.json({ success: true }); }
    // The name comes only from the stored Prembly record, never from the request, so an admin cannot type in a different identity.
    if (action === 'use_official') {
      if (!s.verifiedName) fail(400, 'There is no Prembly record to copy the name from yet');
      const name = officialName(s.verifiedName, s.kind);
      if ((await saveName(s, name)).error) fail(500, 'Could not save');
      await db.from('identity_reviews').delete().match(where);
      console.log('identity: admin ' + req.admin.id + ' changed ' + s.type + ' ' + s.id + ' ' + s.kind + ' name from "' + (s.userName || '') + '" to "' + name + '"');
      await tell(s, 'Your ' + s.kindLabel + ' was updated', 'GetHome changed your ' + s.kindLabel + ' from "' + (s.userName || '') + '" to "' + name + '" to match your official record. If this record is not yours, contact us.');
      return res.json({ success: true, name: name, name_match: s.kind === 'nin' ? nameMatch.person(name, s.verifiedName) : nameMatch.company(name, s.verifiedName) });
    }
    if (['request_correction', 'accept'].indexOf(action) === -1) fail(400, 'Unknown action');
    if (!note) fail(400, action === 'accept' ? 'Give a reason for accepting this difference' : 'Tell the user what to correct');
    if (!s.verifiedName) fail(400, 'There is no Prembly record to compare against yet');
    const row = Object.assign({}, where, { status: action === 'accept' ? 'accepted' : 'correction_requested', note: note, snapshot: nameMatch.snap(s.userName, s.verifiedName), reviewed_by: req.admin.id, updated_at: new Date().toISOString() });
    const up = await db.from('identity_reviews').upsert([row], { onConflict: 'subject_type,subject_id,kind' });
    if (up.error) { console.error('identity_reviews upsert:', up.error.message); fail(500, 'Could not save. Has migrations/2026_12_identity_reviews.sql been run?'); }
    if (action === 'request_correction') await tell(s, 'Please correct your ' + s.kindLabel, 'Your ' + s.kindLabel + ' "' + (s.userName || '') + '" does not match your official record "' + s.verifiedName + '". ' + note + '\nLog in with your email and password to update it so we can finish verifying you. You can do this even while your account is waiting for approval.');
    res.json({ success: true, status: row.status });
  }));

  // ── user: see what needs fixing, then fix it ──
  async function userFrom(req) {
    const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
    if (!token) fail(401, 'Please log in to continue');
    const { data, error } = await db.auth.getUser(token);
    if (error || !data || !data.user) fail(401, 'Your session has expired. Please log in again.');
    return { id: data.user.id, email: data.user.email };
  }
  async function ownSubjects(user) {
    const out = [];
    const { data: prof } = await db.from('profiles').select('id, role, is_gethome_staff').eq('id', user.id).maybeSingle();
    // GetHome staff agents carry GetHome's own name and CAC: there is nothing for them to edit or correct.
    if (prof && prof.is_gethome_staff !== true && ['agent', 'agency'].indexOf(prof.role) !== -1) out.push({ type: 'agent', id: user.id });
    const { data: provs } = await db.from('svc_providers').select('id, category_id').eq('user_id', user.id);
    (provs || []).forEach(function (p) { out.push({ type: 'provider', id: p.id, category: p.category_id }); });
    return out;
  }
  app.get('/api/identity/me', wrap(async function (req, res) {
    const user = await userFrom(req);
    const subs = await ownSubjects(user);
    const checks = [];
    for (const sb of subs) {
      if (sb.type === 'agent') {
        const c = (await agentChecks([sb.id]))[sb.id] || {};
        [['nin', c.nin, 'Your name'], ['cac', c.cac, 'Agency name']].forEach(function (x) { if (x[1]) checks.push({ subject_type: 'agent', subject_id: sb.id, kind: x[0], label: x[2], your_value: x[1].user_name, official_value: x[1].verified_name, name_match: x[1].name_match, review_status: x[1].review_status, note: x[1].review_note }); });
      } else {
        const { data: p } = await db.from('svc_providers').select('id, full_name, business_name, id_type, id_number, business_reg_no').eq('id', sb.id).maybeSingle();
        const c = p ? (await providerChecks([p]))[p.id] : null;
        if (c && c.id.status === 'verified') checks.push({ subject_type: 'provider', subject_id: sb.id, kind: 'nin', label: 'Your name (' + sb.category + ' provider)', your_value: p.full_name, official_value: c.id.verified_name, name_match: c.id.name_match, review_status: c.id.review_status, note: c.id.review_note });
        if (c && c.business && c.business.status === 'verified') checks.push({ subject_type: 'provider', subject_id: sb.id, kind: 'cac', label: 'Business name (' + sb.category + ' provider)', your_value: p.business_name, official_value: c.business.verified_name, name_match: c.business.name_match, review_status: c.business.review_status, note: c.business.review_note });
      }
    }
    res.json({ checks: checks, needs_attention: checks.some(function (c) { return BAD.indexOf(c.name_match) !== -1; }) });
  }));
  async function ownedSubject(user, b) {
    const s = await subject(b.subject_type, b.subject_id, b.kind);
    if (s.userId !== user.id) fail(403, 'This is not your account');
    if (s.type === 'agent') {
      const { data: p } = await db.from('profiles').select('is_gethome_staff').eq('id', s.id).maybeSingle();
      if (p && p.is_gethome_staff === true) fail(403, 'GetHome agent names are managed by GetHome admin');
    }
    return s;
  }
  async function pingAdmin(s, what) {
    if (s.type === 'provider') return core.notify(null, 'admin', null, 'identity_fixed', 'Identity details updated', what);
    if (hooks.sendAdminEmail) { try { await hooks.sendAdminEmail('GetHome: identity details updated', what); } catch (e) { /* best effort */ } }
  }
  // Fix a typed name so it matches the official record.
  app.post('/api/identity/me/fix-name', wrap(async function (req, res) {
    const user = await userFrom(req);
    const b = req.body || {};
    const s = await ownedSubject(user, b);
    const name = clean(b.name, 120);
    if (!name || name.length < 2) fail(400, 'Enter the name exactly as it appears on your official record');
    // Users can only set a name that matches the official record; anything else would be a false identity.
    if (!s.verifiedName) fail(400, 'There is no official record to check this name against yet');
    if ((s.kind === 'nin' ? nameMatch.person : nameMatch.company)(name, s.verifiedName) !== 'match') fail(400, 'That name does not match your official record "' + s.verifiedName + '"');
    const r = await saveName(s, name);
    if (r.error) fail(500, 'Could not save');
    await pingAdmin(s, s.kindLabel + ' updated from "' + (s.userName || '') + '" to "' + name + '" (' + s.type + ' ' + s.id + '). Official record: "' + (s.verifiedName || '') + '".');
    res.json({ success: true, name_match: s.kind === 'nin' ? nameMatch.person(name, s.verifiedName) : nameMatch.company(name, s.verifiedName) });
  }));
  // Replace a wrong NIN / RC number. The new number must already have passed Prembly (verify-nin / verify-cac), so nothing unverified gets in.
  app.post('/api/identity/me/fix-id', wrap(async function (req, res) {
    const user = await userFrom(req);
    const b = req.body || {};
    const s = await ownedSubject(user, b);
    if (s.kind === 'nin') {
      const nin = digits(b.number);
      if (nin.length !== 11) fail(400, 'A NIN is exactly 11 digits');
      const row = (await ninRows([nin]))[nin];
      if (!row) fail(400, 'This NIN has not been verified yet. Tap "Verify NIN" first, then save it.');
      if (s.type === 'provider') await db.from('svc_providers').update({ id_type: 'NIN', id_number: nin, updated_at: new Date().toISOString() }).eq('id', s.id);
      else {
        await db.from('profiles').update({ nin_number: nin, nin_verified: true, nin_verified_name: row.verified_name }).eq('id', s.id);
        await db.from('agents').update({ nin_number: nin }).eq('id', s.id);        // may not exist on agents; separate so it cannot block the rest
        await db.from('agents').update({ nin_verified: true, nin_verified_at: row.verified_at, nin_verified_name: row.verified_name, nin_verification_ref: row.reference }).eq('id', s.id);
      }
      await pingAdmin(s, 'NIN replaced for ' + s.type + ' ' + s.id + '. New official name: "' + row.verified_name + '".');
      return res.json({ success: true, name_match: nameMatch.person(s.userName, row.verified_name), official_value: row.verified_name });
    }
    const key = nameMatch.cacKey(b.number);
    const row = key ? (await cacRows([key]))[key] : null;
    if (!row) fail(400, 'This RC/BN number has not been verified yet. Verify it first, then save it.');
    const raw = clean(b.number, 40);
    if (s.type === 'provider') await db.from('svc_providers').update({ business_reg_no: raw, updated_at: new Date().toISOString() }).eq('id', s.id);
    else {
      await db.from('profiles').update({ cac_number: raw, cac_verified: true, cac_verified_name: row.company_name }).eq('id', s.id);
      await db.from('agents').update({ cac_number: raw }).eq('id', s.id);
      await db.from('agents').update({ cac_verified: true, cac_verified_name: row.company_name, cac_verified_status: row.company_status, cac_verification_ref: row.reference }).eq('id', s.id);
    }
    await pingAdmin(s, 'RC/BN number replaced for ' + s.type + ' ' + s.id + '. New official name: "' + row.company_name + '".');
    res.json({ success: true, name_match: nameMatch.company(s.userName, row.company_name), official_value: row.company_name });
  }));

  return { providerChecks: providerChecks, agentChecks: agentChecks, blockersFor: blockersFor, reviewsFor: reviewsFor, resolve: resolve };
};
