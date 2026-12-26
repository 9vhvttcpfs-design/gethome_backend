// Automatic emails that need nobody to write them:
//  - customers: every few weeks, an invitation to find a home (rent, buy, shortlet, commercial) and to book
//    GetHome Services (moving, cleaning, fumigation), with a few of the newest listings;
//  - agents and agencies: a nudge to subscribe (free accounts), reminders before a plan ends, and reminders to
//    renew after it has ended.
// Each send is recorded in gx_events under a unique id first, so nobody gets the same email twice. People on the
// gx_suppressions list (unsubscribed or bounced) are never emailed, and every email carries an unsubscribe link.
// Admin can switch each group on or off (gx_settings key 'lifecycle_mail').
'use strict';
const express = require('express');
const createAuth = require('../middleware/auth');
const { limiter } = require('../middleware/security');
const C = require('./consent');
const Mail = require('./email');
const D = require('./dedupe');
const { signToken } = require('./optout');
const { hiddenCustomaryIds, withoutHidden } = require('./customary');

const SITE = 'https://trygethome.online';
const PROVIDER = 'lifecycle_mail';
const SETTINGS_KEY = 'lifecycle_mail';
const DEFAULTS = { customers: true, agents: true, customer_every_days: 14 };
const LAGOS = 3600000;                 // Nigeria is UTC+1 all year
const SEND_FROM_HOUR = 8, SEND_TO_HOUR = 19;
const BATCH = 40;
const DAY = 86400000;

const clip = (v, n) => (v == null ? '' : String(v).trim().slice(0, n));
const firstName = (p) => clip(p && p.full_name, 80).split(/\s+/)[0] || 'there';
const link = (query, campaign) => SITE + '/?' + query + '&utm_source=auto_email&utm_medium=email&utm_campaign=' + campaign;
const dateText = (d) => new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Africa/Lagos' });

// Which agent email (if any) is due. Returns { stage, key } or null. key makes the send unique per plan period.
function agentStage(a, nowMs) {
  if (a.is_unlimited && (!a.unlimited_expires_at || Date.parse(a.unlimited_expires_at) > nowMs)) return null;
  const endRaw = a.is_unlimited || a.subscription_tier === 'unlimited' ? (a.unlimited_expires_at || a.subscription_end) : a.subscription_end;
  const end = endRaw ? Date.parse(endRaw) : NaN;
  const paidTier = a.subscription_tier && a.subscription_tier !== 'free';
  if (paidTier && isFinite(end)) {
    const endDay = new Date(end).toISOString().slice(0, 10);
    const left = (end - nowMs) / DAY;
    if (left > 0) {
      if (left <= 1.5) return { stage: 'ending_1', key: 'ending_1:' + endDay, end };
      if (left <= 7) return { stage: 'ending_7', key: 'ending_7:' + endDay, end };
      return null;
    }
    const ago = -left;
    if (ago < 7) return { stage: 'ended', key: 'ended_0:' + endDay, end };
    if (ago < 30) return { stage: 'ended', key: 'ended_7:' + endDay, end };
    const month = Math.floor(ago / 30);
    if (month <= 6) return { stage: 'ended', key: 'ended_m' + month + ':' + endDay, end };
    return null;                                         // after six months, stop
  }
  // Never paid: once a month, starting a few days after they joined.
  if (a.created_at && nowMs - Date.parse(a.created_at) < 3 * DAY) return null;
  return { stage: 'free', key: 'free:' + new Date(nowMs + LAGOS).toISOString().slice(0, 7) };
}

function agentMessage(a, st) {
  const name = firstName(a);
  const agency = a.agent_type === 'agency';
  const plans = agency ? 'Premium or Agency plan' : 'Premium plan';
  const subscribe = link('tab=agent', 'agent_' + st.stage);
  if (st.stage === 'free') return {
    subject: 'Get more clients with a GetHome ' + (agency ? 'plan' : 'Premium plan'),
    text: 'Hi ' + name + ',\n\nPeople search GetHome every day for homes to rent, buy and shortlet. With a ' + plans + ' you can list more properties, reach more clients and feature your best listings at the top of the page.\n\nSubscribe in a few minutes from your GetHome account.',
    button: ['See plans and subscribe', subscribe],
  };
  if (st.stage === 'ending_7' || st.stage === 'ending_1') return {
    subject: st.stage === 'ending_1' ? 'Your GetHome plan ends tomorrow' : 'Your GetHome plan ends on ' + dateText(st.end),
    text: 'Hi ' + name + ',\n\nYour GetHome ' + (a.subscription_tier || 'Premium') + ' plan ends on ' + dateText(st.end) + '. Renew now so you can keep posting new listings without a break.',
    button: ['Renew my plan', subscribe],
  };
  return {
    subject: 'Renew your GetHome plan',
    text: 'Hi ' + name + ',\n\nYour GetHome ' + (a.subscription_tier || 'Premium') + ' plan ended on ' + dateText(st.end) + '. Renew to post new listings again and keep reaching clients who are searching right now. Your existing listings are still in your account: you can feature them, mark them sold or delete them at any time.',
    button: ['Renew my plan', subscribe],
  };
}

const CUSTOMER_BUTTONS = [
  ['Find a home to rent', 'tab=rent'], ['Buy a property', 'tab=sale'], ['Book a shortlet', 'tab=shortlet'],
  ['Book movers', 'tab=services'], ['Book cleaning', 'tab=services'], ['Book fumigation', 'tab=services'],
];
function customerMessage(p) {
  return {
    subject: 'Moving, renting or buying? GetHome has you covered',
    text: 'Hi ' + firstName(p) + ',\n\nWhatever your next move is, GetHome can help:\n\n- Find a home to rent, a property to buy, a shortlet or a commercial space from verified agents.\n- Book GetHome Services: movers and trucks, home and office cleaning, and fumigation, with clear prices and secure payment.\n\nHere are some of the newest listings.',
    buttons: CUSTOMER_BUTTONS.map(([label, q]) => [label, link(q, 'customer_digest')]),
  };
}

function render(msg, listings, unsubUrl, logoUrl) {
  const e = Mail.esc;
  const btns = msg.buttons || [msg.button];
  const logo = Mail.httpsUrl(logoUrl);
  const cards = (listings || []).map((l) => '<a href="' + e(l.url) + '" style="display:block;text-decoration:none;color:#374151;border:1px solid #e2e8f0;border-radius:8px;padding:10px;margin:0 0 12px">' +
    '<img src="' + e(l.image) + '" alt="' + e(l.title) + '" style="display:block;width:100%;height:auto;border:0;border-radius:8px;margin:0 0 8px"><strong>' + e(l.title) + '</strong><br>' + e([l.location, l.price].filter(Boolean).join(' · ')) + '</a>').join('');
  const html = '<div style="font-family:Arial,sans-serif;max-width:560px;margin:0 auto;padding:20px;color:#374151;line-height:1.6">' +
    (logo ? '<p style="margin:0 0 16px"><img src="' + e(logo) + '" alt="GetHome" style="max-height:48px;max-width:200px;border:0"></p>' : '<h2 style="color:#0a2240;margin:0 0 16px">GetHome</h2>') +
    '<p>' + e(msg.text).replace(/\n/g, '<br>') + '</p>' + cards +
    '<p style="margin:20px 0">' + btns.map(([label, url]) => '<a href="' + e(url) + '" style="display:inline-block;background:#0a7d4f;color:#fff;text-decoration:none;padding:10px 16px;border-radius:6px;margin:0 6px 8px 0;font-size:14px">' + e(label) + '</a>').join('') + '</p>' +
    '<hr style="border:none;border-top:1px solid #e2e8f0;margin:24px 0"><p style="color:#94a3b8;font-size:12px">GetHome Realestate Ltd, trygethome.online<br>You are receiving this because you have a GetHome account. <a href="' + e(unsubUrl) + '">Unsubscribe</a>.</p></div>';
  const text = msg.text + ((listings || []).length ? '\n\n' + listings.map((l) => '- ' + [l.title, l.location, l.price].filter(Boolean).join(', ') + ': ' + l.url).join('\n') : '') +
    '\n\n' + btns.map(([label, url]) => label + ': ' + url).join('\n') + '\n\n--\nGetHome Realestate Ltd, trygethome.online\nUnsubscribe: ' + unsubUrl;
  return { html, text };
}

module.exports = function mountLifecycleMail(app, db, deps) {
  deps = deps || {};
  const now = () => (deps.now ? deps.now() : new Date());
  const auth = createAuth(db);
  const router = express.Router();
  router.use('/lifecycle-mail', auth.requireAdmin);
  let running = false;

  async function loadSettings() {
    const { data } = await db.from('gx_settings').select('value').eq('key', SETTINGS_KEY).maybeSingle();
    return Object.assign({}, DEFAULTS, (data && data.value) || {});
  }
  async function fetchAll(build) {
    let all = [];
    for (let from = 0; ; from += 1000) {
      const { data, error } = await build().range(from, from + 999);
      if (error) throw error;
      all = all.concat(data || []);
      if (!data || data.length < 1000) break;
    }
    return all;
  }
  async function suppressed(emails) {
    const out = new Set();
    for (let i = 0; i < emails.length; i += 200) {
      const { data } = await db.from('gx_suppressions').select('value').in('value', emails.slice(i, i + 200));
      (data || []).forEach((s) => out.add(s.value));
    }
    return out;
  }
  async function latestListings(count) {
    const { data } = await withoutHidden(db.from('properties').select('title, location, purpose, rent, price, cost_per_night, currency_symbol, image_urls, image_url, created_at')
      .or('is_deleted.eq.false,is_deleted.is.null').or('is_sold.eq.false,is_sold.is.null').order('created_at', { ascending: false }).limit(40), await hiddenCustomaryIds(db));
    return (data || []).map((p) => {
      const image = [].concat(p.image_urls || [], p.image_url || []).map(Mail.httpsUrl).find(Boolean);
      const n = Number(p.purpose === 'shortlet' ? p.cost_per_night : (p.purpose === 'sale' ? (p.price || p.rent) : (p.rent || p.price)));
      const tab = ['rent', 'sale', 'shortlet'].includes(p.purpose) ? p.purpose : 'rent';
      return image && p.title ? { title: p.title, location: p.location || '', image, url: link('tab=' + tab + '&q=' + encodeURIComponent(p.title), 'customer_digest'),
        price: n > 0 ? (p.currency_symbol || '₦') + n.toLocaleString('en-NG') + (p.purpose === 'shortlet' ? ' per night' : '') : '' } : null;
    }).filter(Boolean).slice(0, count);
  }

  // Everyone who is due an email right now, agents first (their reminders are time-sensitive).
  async function due(settings) {
    const nowMs = now().getTime();
    const list = [];
    if (settings.agents) {
      const agents = await fetchAll(() => db.from('profiles').select('id, email, full_name, status, agent_type, subscription_tier, subscription_status, subscription_end, is_unlimited, unlimited_expires_at, created_at, is_deleted')
        .eq('role', 'agent').order('id', { ascending: true }));
      agents.forEach((a) => {
        if (a.is_deleted || String(a.status || '').toLowerCase() !== 'approved') return;
        const st = agentStage(a, nowMs);
        if (st) list.push({ who: a, kind: 'agent', id: 'agent:' + a.id + ':' + st.key, msg: agentMessage(a, st) });
      });
    }
    if (settings.customers) {
      const every = Math.min(Math.max(parseInt(settings.customer_every_days, 10) || 14, 7), 90);
      const period = Math.floor(nowMs / (every * DAY));
      const customers = await fetchAll(() => db.from('profiles').select('id, email, full_name, created_at, is_deleted').eq('role', 'customer').order('id', { ascending: true }));
      // Not right after they joined, and not if an admin email reached them in the last few days.
      const recent = new Set();
      const since = new Date(nowMs - 5 * DAY).toISOString();
      (await fetchAll(() => db.from('gx_events').select('payload').eq('provider', 'customer_mail').gte('occurred_at', since).order('occurred_at', { ascending: true })))
        .forEach((h) => recent.add((h.payload || {}).user_id));
      customers.forEach((c) => {
        if (c.is_deleted || recent.has(c.id) || (c.created_at && nowMs - Date.parse(c.created_at) < 3 * DAY)) return;
        list.push({ who: c, kind: 'customer', id: 'customer:' + c.id + ':' + every + 'd:' + period, msg: null });
      });
    }
    // Drop anyone already sent this exact email, without an address, or unsubscribed.
    const withEmail = list.map((x) => Object.assign(x, { email: D.normEmail(x.who.email) })).filter((x) => x.email);
    const blocked = await suppressed([...new Set(withEmail.map((x) => x.email))]);
    const sent = new Set();
    const ids = withEmail.map((x) => x.id);
    for (let i = 0; i < ids.length; i += 200) {
      const { data } = await db.from('gx_events').select('provider_event_id').eq('provider', PROVIDER).in('provider_event_id', ids.slice(i, i + 200));
      (data || []).forEach((r) => sent.add(r.provider_event_id));
    }
    const seenEmail = new Set();
    return withEmail.filter((x) => {
      if (blocked.has(x.email) || sent.has(x.id) || seenEmail.has(x.email)) return false;
      seenEmail.add(x.email); return true;
    });
  }

  // How many more emails today, sharing the daily limit with outreach and admin customer emails.
  async function allowance(settings) {
    const today = new Date(now().getTime() + LAGOS).toISOString().slice(0, 10);
    const start = new Date(Date.parse(today + 'T00:00:00Z') - LAGOS).toISOString();
    const [{ count: a }, { count: b }] = await Promise.all([
      db.from('gx_events').select('id', { count: 'exact', head: true }).in('provider', [PROVIDER, 'customer_mail']).gte('occurred_at', start),
      db.from('gx_messages').select('id', { count: 'exact', head: true }).eq('channel', 'email').gte('sent_at', start),
    ]);
    return Math.max(0, Number(settings.daily_email_limit || 100) - (a || 0) - (b || 0));
  }

  async function run(opts) {
    opts = opts || {};
    if (running) return { skipped: 'busy' };
    const hour = new Date(now().getTime() + LAGOS).getUTCHours();
    if (!opts.force && (hour < SEND_FROM_HOUR || hour >= SEND_TO_HOUR)) return { skipped: 'outside_hours' };
    running = true;
    try {
      const mine = await loadSettings();
      if (!mine.customers && !mine.agents) return { skipped: 'off' };
      const gx = await C.getSettings(db);
      const provider = gx.email_provider || 'resend';
      if (!deps.sendEmail && !Mail.configured(provider)) return { skipped: 'email_not_configured' };
      const sendFn = deps.sendEmail || ((m) => Mail.send(provider, m));
      let left = Math.min(BATCH, await allowance(gx));
      const queue = await due(mine);
      const base = (process.env.API_PUBLIC_URL || process.env.RENDER_EXTERNAL_URL || '').replace(/\/$/, '');
      let listings = null;
      const out = { sent: 0, failed: 0, waiting: queue.length };
      for (const x of queue) {
        if (left <= 0) break;
        const { error } = await db.from('gx_events').insert([{ type: 'auto_email', provider: PROVIDER, provider_event_id: x.id, payload: { user_id: x.who.id, kind: x.kind }, occurred_at: now().toISOString() }]);
        if (error) { if (error.code === '23505') { out.waiting--; continue; } throw error; }
        const unsub = (base || SITE) + '/api/growth/customer-unsubscribe/' + signToken(x.who.id);
        let msg = x.msg, items = [];
        if (x.kind === 'customer') { msg = customerMessage(x.who); if (listings === null) listings = await latestListings(3); items = listings; }
        const r = render(msg, items, unsub, gx.email_logo_url);
        try {
          await sendFn({ from: Mail.fromAddress(gx.email_sender_name), to: x.email, subject: msg.subject, text: r.text, html: r.html, replyTo: gx.reply_to_email, headers: { 'List-Unsubscribe': '<' + unsub + '>' } });
          out.sent++; out.waiting--; left--;
        } catch (e) {
          await db.from('gx_events').delete().eq('provider', PROVIDER).eq('provider_event_id', x.id);   // try again next run
          out.failed++;
          if (out.failed >= 3) break;
        }
        if (!deps.sendEmail) await new Promise((r) => setTimeout(r, Number(gx.send_spacing_ms) || 700));
      }
      if (out.sent || out.failed) console.log('[lifecycle-mail] sent ' + out.sent + ', failed ' + out.failed + ', waiting ' + out.waiting);
      return out;
    } finally { running = false; }
  }

  router.get('/lifecycle-mail', async (req, res) => {
    try { res.json(await loadSettings()); } catch (e) { res.status(500).json({ error: 'Request failed' }); }
  });
  router.put('/lifecycle-mail', limiter(60 * 1000, 20), async (req, res) => {
    try {
      const b = req.body || {};
      const cur = await loadSettings();
      const next = {
        customers: typeof b.customers === 'boolean' ? b.customers : cur.customers,
        agents: typeof b.agents === 'boolean' ? b.agents : cur.agents,
        customer_every_days: b.customer_every_days != null ? Math.min(Math.max(parseInt(b.customer_every_days, 10) || 14, 7), 90) : cur.customer_every_days,
      };
      const actor = (req.admin && (req.admin.email || req.admin.id)) || 'unknown';
      const { error } = await db.from('gx_settings').upsert([{ key: SETTINGS_KEY, value: next, updated_by: actor, updated_at: now().toISOString() }], { onConflict: 'key' });
      if (error) throw error;
      res.json(next);
    } catch (e) { res.status(500).json({ error: 'Request failed' }); }
  });

  app.use('/api/growth', router);
  return { run: function () { return run().catch((e) => { console.error('[lifecycle-mail]', e.message); }); }, runNow: run };
};
module.exports.agentStage = agentStage;
module.exports.render = render;
