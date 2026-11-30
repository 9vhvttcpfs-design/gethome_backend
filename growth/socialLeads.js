// Prospects from social media: a public lead form to link from posts and bios, quick add for people who comment or
// message, comments on our own Facebook and Instagram posts, and Meta lead ads. Everything lands in gx_leads.
// Only people who give us their details or interact with our own pages are saved: nothing is scraped.
//   Lead ads need META_APP_SECRET and META_VERIFY_TOKEN, and the Page linked under Linked social accounts.
'use strict';
const express = require('express');
const createAuth = require('../middleware/auth');
const { limiter } = require('../middleware/security');
const social = require('./social');
const { verifyMetaSignature } = require('./whatsapp');

const SITE = 'https://trygethome.online';
const PLATFORMS = ['tiktok', 'instagram', 'facebook', 'x', 'youtube', 'whatsapp', 'other'];
const SEGMENTS = ['renter', 'buyer', 'shortlet', 'seller', 'investor', 'agent_prospect'];
const UNIQUE_VIA = ['leadgen_id', 'comment_id'];

const clip = (v, n) => { if (v == null) return null; const s = String(v).trim(); return s ? s.slice(0, n || 200) : null; };
const slug = (v) => String(v || '').toLowerCase().replace(/[^a-z0-9_]/g, '').slice(0, 40);
const platformOf = (v) => (PLATFORMS.includes(v) ? v : 'other');
const segmentOf = (v) => (SEGMENTS.includes(v) ? v : 'buyer');
const validEmail = (e) => typeof e === 'string' && e.length <= 254 && /^[^\s@,()]+@[^\s@,()]+\.[^\s@,()]+$/.test(e);
function normPhone(p) {
  const d = String(p || '').replace(/\D/g, '');
  if (d.startsWith('234')) return d.length >= 12 && d.length <= 13 ? d : null;
  if (d.startsWith('0') && d.length === 11) return '234' + d.slice(1);
  if (d.length === 10) return '234' + d;
  return d.length >= 8 && d.length <= 15 ? d : null;
}

// The public form. Nothing from the address bar is written into the page except two slugs.
function formPage(platform, campaign) {
  const opt = (list) => list.map((o) => '<option value="' + o[0] + '">' + o[1] + '</option>').join('');
  return '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<title>Tell GetHome what you are looking for</title><style>body{font-family:system-ui,sans-serif;background:#f1f5f9;margin:0;color:#0a2240}' +
    'main{max-width:420px;margin:0 auto;padding:20px}label{display:block;margin:12px 0 4px;font-weight:600;font-size:14px}' +
    'input,select,textarea{width:100%;box-sizing:border-box;padding:11px;border:1px solid #cbd5e1;border-radius:8px;font:inherit}' +
    '.row{display:flex;gap:8px;align-items:flex-start;margin:14px 0;font-size:13px}.row input{width:auto;margin-top:3px}' +
    'button{width:100%;padding:13px;border:0;border-radius:8px;background:#0a2240;color:#fff;font:inherit;font-weight:700}' +
    '.hp{position:absolute;left:-9999px}#msg{margin-top:12px;font-weight:600}</style></head><body><main>' +
    '<h1>Find your next home with GetHome</h1><p>Tell us what you are looking for and we will get in touch.</p>' +
    '<form id="f"><label for="segment">I want to</label><select id="segment">' +
    opt([['renter', 'Rent a home'], ['buyer', 'Buy a property'], ['shortlet', 'Book a shortlet'], ['seller', 'Sell or let my property'], ['agent_prospect', 'Join as an agent or agency']]) + '</select>' +
    '<label for="name">Name</label><input id="name" required maxlength="120" autocomplete="name">' +
    '<label for="phone">Phone or WhatsApp number</label><input id="phone" type="tel" maxlength="20" autocomplete="tel">' +
    '<label for="email">Email (optional if you gave a phone number)</label><input id="email" type="email" maxlength="200" autocomplete="email">' +
    '<label for="city">City or area</label><input id="city" maxlength="60">' +
    '<label for="note">Anything else? (budget, bedrooms, when you need it)</label><textarea id="note" rows="3" maxlength="600"></textarea>' +
    '<input class="hp" id="website" tabindex="-1" autocomplete="off" aria-hidden="true">' +
    '<div class="row"><input type="checkbox" id="consent" required><label for="consent" style="margin:0;font-weight:400">GetHome may contact me about my request. <a href="' + SITE + '/privacy">Privacy policy</a></label></div>' +
    '<button id="send">Send</button><div id="msg" role="status"></div></form></main><script>' +
    'var f=document.getElementById("f"),m=document.getElementById("msg"),b=document.getElementById("send");' +
    'function v(i){return document.getElementById(i).value;}' +
    'f.onsubmit=function(e){e.preventDefault();b.disabled=true;m.textContent="Sending...";' +
    'fetch(location.pathname,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({segment:v("segment"),name:v("name"),phone:v("phone"),email:v("email"),city:v("city"),note:v("note"),website:v("website"),consent:document.getElementById("consent").checked,s:"' + platform + '",c:"' + campaign + '"})})' +
    '.then(function(r){return r.json().then(function(j){if(!r.ok)throw new Error(j.error||"Please try again.");});})' +
    '.then(function(){f.innerHTML="<p><b>Thank you.</b> We have your request and will be in touch.</p><p><a href=\\"' + SITE + '\\">See properties on GetHome</a></p>";})' +
    '.catch(function(err){b.disabled=false;m.textContent=err.message;});};' +
    '</script></body></html>';
}

module.exports = function mountSocialLeads(app, db, deps) {
  deps = deps || {};
  const auth = createAuth(db);
  const router = express.Router();
  const doFetch = (u, o) => (deps.fetchImpl || fetch)(u, o);
  const graphBase = () => 'https://graph.facebook.com/' + (process.env.META_GRAPH_VERSION || 'v23.0');
  const baseUrl = (req) => (process.env.API_PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || (req.protocol + '://' + req.get('host'))).replace(/\/$/, '');
  const actorOf = (req) => (req.admin && (req.admin.email || req.admin.id)) || 'unknown';

  async function graph(method, path, token, params) {
    const qs = new URLSearchParams(params || {}).toString();
    const r = await doFetch(graphBase() + path + (method === 'GET' && qs ? '?' + qs : ''), {
      method, headers: Object.assign({ Authorization: 'Bearer ' + token }, method === 'POST' ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}), body: method === 'POST' ? qs : undefined,
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.error) throw new Error((j.error && (j.error.error_user_msg || j.error.message)) || ('HTTP ' + r.status));
    return j;
  }

  async function linkedPage() {
    const { data, error } = await db.from('gx_settings').select('value').eq('key', social.SETTINGS_KEY).maybeSingle();
    if (error) throw error;
    const meta = data && data.value && data.value.meta;
    const token = meta && social.decrypt(meta.token);
    return token ? Object.assign({}, meta, { token }) : null;
  }

  async function addEvent(leadId, type, actor, payload) {
    try { await db.from('gx_lead_events').insert([{ lead_id: leadId, event_type: type, actor, payload: payload || {} }]); } catch (e) { /* timeline is best-effort */ }
  }

  // An open lead from the last 30 days with the same phone or email, or the same comment / ad submission ever.
  async function findExisting(row) {
    for (const k of UNIQUE_VIA) {
      if (!row.source_detail[k]) continue;
      const { data, error } = await db.from('gx_leads').select('id').eq('source_detail->>' + k, row.source_detail[k]).limit(1);
      if (error) throw error;
      if (data && data.length) return data[0];
    }
    const since = new Date(Date.now() - 30 * 86400000).toISOString();
    for (const k of ['phone', 'email']) {
      if (!row[k]) continue;
      const { data, error } = await db.from('gx_leads').select('id').eq(k, row[k]).gte('created_at', since).not('status', 'in', '(converted,dead)').limit(1);
      if (error) throw error;
      if (data && data.length) return data[0];
    }
    return null;
  }

  // "source" is limited by the database to known values, so the social details sit in utm_source and source_detail.
  async function saveLead(x, actor) {
    const requirements = {};
    if (x.city) requirements.city = x.city;
    if (x.note) requirements.location = x.note.slice(0, 120);
    const row = {
      source: x.source, segment: x.segment, name: x.name || null, phone: x.phone || null, email: x.email || null, requirements,
      utm_source: x.platform, utm_medium: x.medium, utm_campaign: x.campaign || null, notes: x.note || null, consent_basis: x.consent,
      source_detail: Object.assign({ via: x.via, platform: x.platform }, x.detail),
    };
    const dup = await findExisting(row);
    if (dup) { await addEvent(dup.id, 'note_added', actor, { message: 'Contacted us again (' + x.via + ', ' + x.platform + ')', note: x.note || undefined }); return { id: dup.id, existing: true }; }
    const { data, error } = await db.from('gx_leads').insert([row]).select('id').single();
    if (error) throw error;
    await addEvent(data.id, 'created', actor, { via: x.via, platform: x.platform });
    return { id: data.id, existing: false };
  }

  // ---------- 1. Public lead form ----------
  app.get('/find', (req, res) => {
    res.set('Cache-Control', 'no-store').type('html').send(formPage(slug(req.query.s), slug(req.query.c)));
  });
  app.post('/find', limiter(10 * 60 * 1000, 10), async (req, res) => {
    try {
      const b = req.body || {};
      if (b.website) return res.json({ ok: true }); // hidden field only bots fill in
      const name = clip(b.name, 120), phone = normPhone(b.phone), email = validEmail(clip(b.email, 254)) ? clip(b.email, 254).toLowerCase() : null;
      if (!name) return res.status(400).json({ error: 'Please enter your name.' });
      if (!phone && !email) return res.status(400).json({ error: 'Please enter a valid phone number or email.' });
      if (b.consent !== true) return res.status(400).json({ error: 'Please tick the box so we can contact you.' });
      await saveLead({
        source: 'signup_form', via: 'social_form', platform: platformOf(slug(b.s)), medium: 'social', campaign: slug(b.c),
        segment: segmentOf(b.segment), name, phone, email, city: clip(b.city, 60), note: clip(b.note, 600), consent: 'user_submitted',
      }, 'system');
      res.json({ ok: true });
    } catch (e) { console.error('[social-leads/form]', e.message); res.status(500).json({ error: 'Could not save your request. Please try again.' }); }
  });

  router.use('/marketing/social-leads', auth.requireAdmin);

  router.get('/marketing/social-leads', async (req, res) => {
    try {
      const { data, error } = await db.from('gx_leads').select('id, name, phone, email, segment, status, notes, utm_source, source_detail, requirements, created_at')
        .in('source_detail->>via', ['social_form', 'quick_add', 'comment', 'lead_ad']).order('created_at', { ascending: false }).limit(50);
      if (error) throw error;
      const page = await linkedPage().catch(() => null);
      res.json({
        leads: data || [], form_url: baseUrl(req) + '/find',
        lead_ads: { app_secret: !!process.env.META_APP_SECRET, verify_token: !!process.env.META_VERIFY_TOKEN, page_linked: !!page, webhook_url: baseUrl(req) + '/api/growth/webhooks/meta-leads' },
      });
    } catch (e) { console.error('[social-leads/list]', e.message); res.status(500).json({ error: 'Could not load social leads' }); }
  });

  // ---------- 2. Quick add ----------
  router.post('/marketing/social-leads', limiter(60 * 1000, 40), async (req, res) => {
    try {
      const b = req.body || {};
      const name = clip(b.name, 120), handle = clip(b.handle, 100), email = clip(b.email, 254);
      const phone = normPhone(b.phone);
      if (b.phone && !phone) return res.status(400).json({ error: 'That phone number is not valid' });
      if (email && !validEmail(email)) return res.status(400).json({ error: 'That email is not valid' });
      if (!phone && !email && !handle) return res.status(400).json({ error: 'Enter a handle, phone number or email' });
      const out = await saveLead({
        source: 'manual', via: 'quick_add', platform: platformOf(b.platform), medium: 'social', segment: segmentOf(b.segment),
        name: name || handle, phone, email: email ? email.toLowerCase() : null, city: clip(b.city, 60), note: clip(b.note, 600),
        consent: 'contacted_us_on_social', detail: handle ? { handle } : {},
      }, actorOf(req));
      res.json(out);
    } catch (e) { console.error('[social-leads/add]', e.message); res.status(500).json({ error: 'Could not save the lead' }); }
  });

  // ---------- 4. Comments on our own Facebook and Instagram posts ----------
  router.get('/marketing/social-leads/comments', limiter(60 * 1000, 6), async (req, res) => {
    try {
      const page = await linkedPage();
      if (!page) return res.status(409).json({ error: 'Link your Facebook Page first, under Linked social accounts.' });
      const comments = [], errors = [];
      try {
        const j = await graph('GET', '/' + page.page_id + '/published_posts', page.token, { limit: 15, fields: 'message,permalink_url,comments.limit(30).order(reverse_chronological){id,from,message,created_time,permalink_url}' });
        (j.data || []).forEach((p) => ((p.comments && p.comments.data) || []).forEach((c) => {
          if (c.from && c.from.id === page.page_id) return;
          comments.push({ id: c.id, platform: 'facebook', author: (c.from && c.from.name) || '', text: c.message || '', at: c.created_time, url: c.permalink_url || p.permalink_url, post: clip(p.message, 90) || '' });
        }));
      } catch (e) { errors.push('Facebook: ' + e.message); }
      if (page.ig_id) {
        try {
          const j = await graph('GET', '/' + page.ig_id + '/media', page.token, { limit: 15, fields: 'caption,permalink,comments.limit(30){id,username,text,timestamp}' });
          (j.data || []).forEach((p) => ((p.comments && p.comments.data) || []).forEach((c) => {
            if (c.username && c.username === page.ig_username) return;
            comments.push({ id: c.id, platform: 'instagram', author: c.username || '', text: c.text || '', at: c.timestamp, url: p.permalink, post: clip(p.caption, 90) || '' });
          }));
        } catch (e) { errors.push('Instagram: ' + e.message); }
      }
      comments.sort((a, b) => new Date(b.at) - new Date(a.at));
      const shown = comments.slice(0, 100), saved = new Set();
      if (shown.length) {
        const { data, error } = await db.from('gx_leads').select('source_detail').in('source_detail->>comment_id', shown.map((c) => c.id));
        if (error) throw error;
        (data || []).forEach((l) => saved.add(l.source_detail.comment_id));
      }
      res.json({ comments: shown.map((c) => Object.assign(c, { saved: saved.has(c.id) })), errors });
    } catch (e) { console.error('[social-leads/comments]', e.message); res.status(500).json({ error: 'Could not read the comments' }); }
  });

  router.post('/marketing/social-leads/comments/save', limiter(60 * 1000, 40), async (req, res) => {
    try {
      const b = req.body || {}, id = clip(b.id, 60);
      if (!id || !/^[0-9_]{5,60}$/.test(id)) return res.status(400).json({ error: 'Invalid comment' });
      const author = clip(b.author, 100);
      res.json(await saveLead({
        source: 'manual', via: 'comment', platform: b.platform === 'instagram' ? 'instagram' : 'facebook', medium: 'social', segment: segmentOf(b.segment),
        name: author || 'Social commenter', note: clip(b.text, 600), consent: 'commented_on_our_post',
        detail: { comment_id: id, handle: author, url: /^https:\/\//.test(b.url || '') ? clip(b.url, 400) : null },
      }, actorOf(req)));
    } catch (e) { console.error('[social-leads/save-comment]', e.message); res.status(500).json({ error: 'Could not save the lead' }); }
  });

  router.post('/marketing/social-leads/comments/reply', limiter(60 * 1000, 20), async (req, res) => {
    try {
      const b = req.body || {}, id = clip(b.id, 60), message = clip(b.message, 1000);
      if (!id || !/^[0-9_]{5,60}$/.test(id)) return res.status(400).json({ error: 'Invalid comment' });
      if (!message) return res.status(400).json({ error: 'Write a reply first' });
      const page = await linkedPage();
      if (!page) return res.status(409).json({ error: 'Link your Facebook Page first' });
      try { await graph('POST', '/' + id + (b.platform === 'instagram' ? '/replies' : '/comments'), page.token, { message }); }
      catch (e) { return res.status(502).json({ error: 'The reply was refused: ' + e.message }); }
      res.json({ ok: true });
    } catch (e) { console.error('[social-leads/reply]', e.message); res.status(500).json({ error: 'Could not send the reply' }); }
  });

  // ---------- 3. Meta lead ads ----------
  router.post('/marketing/social-leads/lead-ads/subscribe', limiter(60 * 1000, 6), async (req, res) => {
    try {
      const page = await linkedPage();
      if (!page) return res.status(409).json({ error: 'Link your Facebook Page first' });
      try { await graph('POST', '/' + page.page_id + '/subscribed_apps', page.token, { subscribed_fields: 'leadgen' }); }
      catch (e) { return res.status(502).json({ error: 'Facebook refused: ' + e.message }); }
      res.json({ ok: true });
    } catch (e) { console.error('[social-leads/subscribe]', e.message); res.status(500).json({ error: 'Could not turn on lead ads' }); }
  });

  app.get('/api/growth/webhooks/meta-leads', (req, res) => {
    const expected = process.env.META_VERIFY_TOKEN;
    if (req.query['hub.mode'] === 'subscribe' && expected && req.query['hub.verify_token'] === expected) return res.status(200).type('text').send(String(req.query['hub.challenge'] || ''));
    res.status(403).json({ error: 'Verification failed' });
  });

  // Answers 500 when a lead could not be fetched or saved, so that Meta sends it again.
  app.post('/api/growth/webhooks/meta-leads', async (req, res) => {
    if (!process.env.META_APP_SECRET) return res.status(503).json({ error: 'Webhook not configured' });
    const raw = Buffer.isBuffer(req.body) ? req.body : Buffer.from('');
    if (!verifyMetaSignature(process.env.META_APP_SECRET, raw, req.headers['x-hub-signature-256'])) return res.status(401).json({ error: 'Invalid signature' });
    let body;
    try { body = JSON.parse(raw.toString('utf8')); } catch (e) { return res.status(400).json({ error: 'Invalid body' }); }
    try {
      const changes = [];
      (body.entry || []).forEach((en) => (en.changes || []).forEach((c) => { if (c.field === 'leadgen' && c.value && /^\d+$/.test(String(c.value.leadgen_id))) changes.push(c.value); }));
      if (!changes.length) return res.json({ ok: true });
      const page = await linkedPage();
      if (!page) throw new Error('No Facebook Page is linked');
      for (const v of changes) {
        if (String(v.page_id) !== String(page.page_id)) continue;
        const lead = await graph('GET', '/' + v.leadgen_id, page.token, { fields: 'field_data,platform,ad_name,campaign_name,form_id' });
        const fields = {};
        (lead.field_data || []).forEach((f) => { fields[f.name] = clip((f.values || []).join(', '), 300); });
        const email = clip(fields.email, 254);
        const extra = Object.keys(fields).filter((k) => !['full_name', 'first_name', 'last_name', 'email', 'phone_number', 'city'].includes(k)).map((k) => k.replace(/_/g, ' ') + ': ' + fields[k]).join('; ');
        await saveLead({
          source: 'signup_form', via: 'lead_ad', platform: lead.platform === 'ig' ? 'instagram' : 'facebook', medium: 'paid_social', segment: 'buyer',
          name: fields.full_name || [fields.first_name, fields.last_name].filter(Boolean).join(' '), phone: normPhone(fields.phone_number),
          email: validEmail(email) ? email.toLowerCase() : null, city: clip(fields.city, 60), note: clip(extra, 600), consent: 'user_submitted',
          detail: { leadgen_id: String(v.leadgen_id), ad: lead.ad_name || null, ad_campaign: lead.campaign_name || null },
        }, 'system');
      }
      res.json({ ok: true });
    } catch (e) { console.error('[social-leads/webhook]', e.message); res.status(500).json({ error: 'Could not process the lead' }); }
  });

  app.use('/api/growth', router);
};

Object.assign(module.exports, { formPage, normPhone });
