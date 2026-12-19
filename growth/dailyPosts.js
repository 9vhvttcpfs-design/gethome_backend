// Daily social posts: every day, one ready-to-post item per platform, in GetHome's fixed poster style.
// Words come from a library of approved copy (always available) and, when ANTHROPIC_API_KEY is set, are freshened by the AI within
// strict rules (brand facts only, no invented numbers or promises). The poster itself is drawn in the admin's browser from the
// poster spec saved on each item, using the real logo and photos uploaded to the Brand kit, so the logo is never redrawn or changed.
// The admin posts it, then taps "Posted" (the existing publish status). Facebook/Instagram can still be posted in one click when linked.
'use strict';
const express = require('express');
const createAuth = require('../middleware/auth');
const social = require('./social');

const KEY = 'daily_posts', BRAND_KEY = 'brand_kit', STATUS_KEY = 'daily_posts_status';
const LAGOS = 60 * 60 * 1000;
const SITE = 'https://trygethome.online';
const PLATFORMS = ['instagram', 'facebook', 'x', 'tiktok', 'whatsapp', 'youtube'];
const TALL = ['tiktok', 'whatsapp', 'youtube'];            // 9:16 platforms
const THEMES = {
  customer_traction: { label: 'Customer traction (find a home)', goal: 'customer_acquisition' },
  services_customers: { label: 'GetHome Services (customers)', goal: 'customer_acquisition' },
  trust_tips: { label: 'Trust and house-hunting tips', goal: 'brand_awareness' },
  agent_signups: { label: 'Agent sign-ups', goal: 'agent_recruitment' },
  provider_signups: { label: 'Service provider sign-ups', goal: 'agent_recruitment' },
  shortlet_hosts: { label: 'Shortlet agents', goal: 'agent_recruitment' },
};
const DEFAULTS = {
  enabled: false, hour: 6, options: 1, platforms: ['instagram', 'facebook', 'whatsapp'], themes: ['customer_traction', 'agent_signups', 'provider_signups', 'services_customers'],
  agent_offer: '3 FREE Listings', agent_offer_small: 'on Approval!', whatsapp: '+234 913 064 9368', website: 'trygethome.online',
  tagline: 'Together, let\'s make real estate easier.', slogan: 'Connect. List. Grow.',
};
const DEFAULT_BRAND = { logo_url: null, heroes: [], examples: [] };

// Approved copy. Only facts GetHome can stand behind; the offer text comes from the admin's settings.
function library(cfg) {
  const offer = { big: cfg.agent_offer, small: cfg.agent_offer_small, tag: 'gift' };
  return {
    agent_signups: [
      { headline: 'Agents,', highlight: 'Register with', headline2: 'GetHome!', sub: 'Showcase your properties to more serious buyers and renters across Nigeria.', offer,
        benefits: [['house', 'Reach More Buyers'], ['shield', 'Build Your Credibility'], ['chart', 'Grow Your Business'], ['hands', 'Be Part of a Trusted Network']], cta: 'Register Now',
        caption: 'Real estate agents and agencies: list your properties on GetHome and get in front of more serious buyers and renters across Nigeria. Register today and get ' + cfg.agent_offer + ' ' + cfg.agent_offer_small, link: SITE + '/' },
      { headline: 'Agencies,', highlight: 'Grow Your Reach', headline2: 'on GetHome', sub: 'Put your listings where property seekers are already looking.', offer,
        benefits: [['house', 'List Your Properties'], ['shield', 'Show You Are Verified'], ['chart', 'Get More Enquiries'], ['hands', 'Join a Trusted Network']], cta: 'Register Now',
        caption: 'Growing an agency? GetHome helps you reach more property seekers and show customers you are verified. Register and get ' + cfg.agent_offer + ' ' + cfg.agent_offer_small, link: SITE + '/' },
    ],
    customer_traction: [
      { headline: 'Find Your', highlight: 'Next Home', headline2: 'with GetHome', sub: 'Homes for rent, sale and shortlets from verified agents across Nigeria.', offer: null,
        benefits: [['shield', 'Verified Agents'], ['house', 'Book Inspections'], ['chart', 'Fees Shown Upfront'], ['hands', 'Trusted Network']], cta: 'Start Searching',
        caption: 'Looking for a place to rent, buy or stay? Search homes and shortlets from verified agents across Nigeria on GetHome, and book an inspection before you pay.', link: SITE + '/' },
      { headline: 'Rent. Buy.', highlight: 'Stay.', headline2: 'All on GetHome', sub: 'Search properties, see the fees up front and book your inspection in a few taps.', offer: null,
        benefits: [['house', 'Houses & Apartments'], ['shield', 'Verified Agents'], ['chart', 'Clear Fees'], ['hands', 'Book Inspections']], cta: 'Browse Homes',
        caption: 'Houses, apartments, lands and shortlets in one app. See fees up front and book an inspection with a verified agent. Start on GetHome.', link: SITE + '/' },
    ],
    services_customers: [
      { headline: 'Home Services,', highlight: 'Done Right', headline2: 'on GetHome', sub: 'Book moving, cleaning, fumigation, interior decor, security systems and solar installation.', offer: null,
        benefits: [['house', 'Movers & Cleaners'], ['shield', 'Approved Providers'], ['chart', 'Decor & Security'], ['hands', 'Solar Installation']], cta: 'Book a Service',
        caption: 'Moving, cleaning, fumigation, interior decor, CCTV and security systems or solar installation? Find approved providers on GetHome Services.', link: SITE + '/?tab=services' },
    ],
    provider_signups: [
      { headline: 'Service Providers,', highlight: 'Join', headline2: 'GetHome Services', sub: 'Get more customers for moving, cleaning, fumigation, interior decor, security systems and solar.', offer: null,
        benefits: [['chart', 'Get More Customers'], ['house', 'Show Your Work Photos'], ['shield', 'Get Approved'], ['hands', 'Choose Your Services']], cta: 'Become a Provider',
        caption: 'Run a moving, cleaning, fumigation, interior decor, security or solar business? Join GetHome Services: offer one or more services, show photos of your work and reach customers looking for you.', link: SITE + '/?tab=services&join=provider' },
    ],
    shortlet_hosts: [
      { headline: 'Shortlet Agents,', highlight: 'List', headline2: 'on GetHome', sub: 'Show your shortlets to guests and mark them booked in one tap.', offer,
        benefits: [['house', 'List Shortlets'], ['shield', 'Build Credibility'], ['chart', 'Reach More Guests'], ['hands', 'Trusted Network']], cta: 'Register Now',
        caption: 'Shortlet agents: list your apartments on GetHome, reach more guests and mark a listing booked when it is taken. Register and get ' + cfg.agent_offer + ' ' + cfg.agent_offer_small, link: SITE + '/' },
    ],
    trust_tips: [
      { headline: 'Never Pay', highlight: 'Before You See', headline2: 'the Property', sub: 'Book an inspection on GetHome and check it with a verified agent first.', offer: null,
        benefits: [['house', 'Inspect First'], ['shield', 'Verified Agents'], ['chart', 'Fees Shown Upfront'], ['hands', 'Trusted Network']], cta: 'Book an Inspection',
        caption: 'House-hunting tip: never pay for a property you have not seen. Book an inspection on GetHome and see it with a verified agent first.', link: SITE + '/' },
      { headline: 'Know Who', highlight: 'You Are', headline2: 'Dealing With', sub: 'Check that an agent is verified before you talk money. On GetHome you can.', offer: null,
        benefits: [['shield', 'Verified Agents'], ['house', 'Real Listings'], ['chart', 'Clear Fees'], ['hands', 'Trusted Network']], cta: 'Search Safely',
        caption: 'Before you talk money, check who you are dealing with. GetHome shows verified agents and agencies so you can search with confidence.', link: SITE + '/' },
    ],
  };
}

const dayNumber = () => Math.floor((Date.now() + LAGOS) / 86400000);
const lagosDay = () => new Date(Date.now() + LAGOS).toISOString().slice(0, 10);
const httpsUrl = (u) => (typeof u === 'string' && /^https:\/\/[^\s]+$/i.test(u.trim()) ? u.trim().slice(0, 600) : null);

module.exports = function mountDailyPosts(app, db, deps) {
  const auth = createAuth(db);
  const router = express.Router();
  router.use('/marketing/daily', auth.requireAdmin);
  let running = false;

  async function getJson(key, dflt) { const { data } = await db.from('gx_settings').select('value').eq('key', key).maybeSingle(); return (data && data.value) || dflt; }
  async function setJson(key, value, by) { const { error } = await db.from('gx_settings').upsert([{ key, value, updated_by: by || 'daily-posts', updated_at: new Date().toISOString() }], { onConflict: 'key' }); if (error) throw new Error(error.message); }
  const loadCfg = async () => Object.assign({}, DEFAULTS, await getJson(KEY, {}));
  const loadBrand = async () => Object.assign({}, DEFAULT_BRAND, await getJson(BRAND_KEY, {}));

  // Freshen the approved copy with the AI, never letting it add numbers, links or promises. Falls back to the approved copy.
  async function freshen(base, theme, brand) {
    if (!process.env.ANTHROPIC_API_KEY) return base;
    try {
      const Anthropic = require('@anthropic-ai/sdk');
      const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
      const notes = (brand.examples || []).map((e) => e.note).filter(Boolean).slice(0, 5);
      const r = await client.messages.create({
        model: 'claude-haiku-4-5', max_tokens: 700,
        system: 'You write short social media poster copy for GetHome Realestate Ltd, a Nigerian property marketplace. Friendly Nigerian English. Use ONLY the facts in the base copy. Never add numbers, prices, statistics, guarantees, testimonials or new offers. No links, no hashtags, no emojis. Keep every field about the same length as the base. Return ONLY a JSON object with the same keys: headline, highlight, headline2, sub, caption.',
        messages: [{ role: 'user', content: JSON.stringify({ theme, base: { headline: base.headline, highlight: base.highlight, headline2: base.headline2, sub: base.sub, caption: base.caption }, style_notes_from_admin_examples: notes.length ? notes : undefined, instruction: 'Rewrite with a fresh angle; keep headline under 22 characters, highlight under 20, headline2 under 22, sub under 95, caption under 280.' }) }],
      });
      const m = ((r.content && r.content[0] && r.content[0].text) || '').match(/\{[\s\S]*\}/);
      const j = m ? JSON.parse(m[0]) : null;
      if (!j) return base;
      const out = Object.assign({}, base), lim = { headline: 26, highlight: 24, headline2: 26, sub: 110, caption: 340 };
      for (const k of Object.keys(lim)) {
        const v = String(j[k] || '').trim();
        if (!v || v.length > lim[k]) return base;
        if (/\d|https?:|#|₦|guarantee|100%|risk[- ]free|act now/i.test(v) && !(k === 'caption' && base.caption === v)) return base;
        out[k] = v;
      }
      // The caption must keep the offer wording that the base caption carried.
      if (base.offer && !out.caption.toLowerCase().includes(String(base.offer.big).toLowerCase())) out.caption = out.caption + ' Get ' + base.offer.big + ' ' + base.offer.small;
      return out;
    } catch (e) { return base; }
  }

  async function generate(cfg, opts) {
    opts = opts || {};
    const brand = await loadBrand();
    const lib = library(cfg);
    const themes = (cfg.themes || []).filter((t) => lib[t]);
    if (!themes.length) return { created: 0, note: 'No themes are switched on' };
    const day = lagosDay();
    const platforms = (opts.platform ? [opts.platform] : cfg.platforms).filter((p) => PLATFORMS.includes(p));
    let created = 0;
    const want = opts.add || opts.replaceId ? 1 : Math.min(Math.max(parseInt(cfg.options) || 1, 1), 3);
    for (let pi = 0; pi < platforms.length; pi++) {
      const platform = platforms[pi];
      const { data: have } = await db.from('gx_content_items').select('id, context').eq('platform', platform).contains('context', { daily: true, day }).limit(20);
      const taken = new Set((have || []).map((r) => r.context && r.context.theme + '|' + r.context.base_headline));
      const need = opts.add || opts.replaceId ? 1 : Math.max(0, want - (have || []).length);
      // Every option for a platform differs: a different theme, or another wording of the same theme.
      const combos = [];
      themes.forEach((t) => lib[t].forEach((v, vi) => combos.push({ theme: t, vi })));
      const start = dayNumber() + pi + (opts.shift || 0);
      if (opts.avoid) taken.add(opts.avoid);
      let made = 0;
      for (let k = 0; k < combos.length && made < need; k++) {
        const c = combos[(start + k) % combos.length];
        if (opts.theme && themes.includes(opts.theme) && c.theme !== opts.theme) continue;
        const base = lib[c.theme][c.vi];
        if (taken.has(c.theme + '|' + base.headline)) continue;
        const theme = c.theme;
        const copy = await freshen(base, theme, brand);
        const goal = THEMES[theme].goal;
        const qs = 'utm_source=' + platform + '&utm_medium=social&utm_campaign=daily_' + theme;
        const link = base.link + (base.link.indexOf('?') === -1 ? '?' : '&') + qs;
        const body = copy.caption + '\n\n' + link + (platform === 'whatsapp' || platform === 'facebook' ? '\nWhatsApp: ' + cfg.whatsapp : '');
        const tags = platform === 'whatsapp' ? '' : social.finalTags(social.cleanTags([]), social.ruleTags({ text: copy.caption + ' ' + copy.sub, goal }), platform);
        const poster = {
          theme, tall: TALL.includes(platform), headline: base.headline, highlight: copy.highlight, headline2: copy.headline2, sub: copy.sub,
          offer: base.offer, benefits: base.benefits.map((b) => ({ icon: b[0], label: b[1] })), cta: base.cta, website: cfg.website, whatsapp: cfg.whatsapp,
          tagline: cfg.tagline, slogan: cfg.slogan, hero: (brand.heroes || []).length ? ((start + k) % brand.heroes.length) : null,
        };
        poster.headline = copy.headline;
        const { error } = await db.from('gx_content_items').insert([{ kind: 'social_post', platform, title: 'Daily ' + day + ': ' + THEMES[theme].label, body, hashtags: tags || null, status: 'draft', generated_by: 'ai', link_url: link, created_by: 'daily-posts', context: { daily: true, day, theme, goal, base_headline: base.headline, poster } }]);
        if (error) console.error('[daily-posts] insert', error.message); else { created++; made++; taken.add(theme + '|' + base.headline); }
      }
    }
    return { created };
  }

  async function tick(force, by) {
    if (running) return { skipped: 'already running' };
    running = true;
    try {
      const cfg = await loadCfg();
      if (!force) {
        if (!cfg.enabled) return { skipped: 'off' };
        if (new Date(Date.now() + LAGOS).getUTCHours() < cfg.hour) return { skipped: 'too early' };
      }
      const st = await getJson(STATUS_KEY, {});
      if (!force && st.day === lagosDay()) return { skipped: 'done today' };
      const r = await generate(cfg, { force: false });
      if (!force || r.created) { st.day = lagosDay(); st.created = r.created; st.at = new Date().toISOString(); st.by = by || 'schedule'; await setJson(STATUS_KEY, st); }
      if (!force && r.created && deps && deps.sendAdminEmail) { try { await deps.sendAdminEmail('Today\'s social posts are ready', r.created + ' post' + (r.created === 1 ? ' is' : 's are') + ' ready in Admin Tools > Growth > Daily Posts. Post them and tap Posted.'); } catch (e) { /* best effort */ } }
      return r;
    } catch (e) { console.error('[daily-posts]', e.message); return { error: e.message }; } finally { running = false; }
  }

  router.get('/marketing/daily', async (req, res) => {
    try {
      const day = lagosDay();
      const { data: today } = await db.from('gx_content_items').select('*').contains('context', { daily: true, day }).order('platform');
      const { data: recent } = await db.from('gx_content_items').select('id, platform, title, status, published_at, context').contains('context', { daily: true }).neq('status', 'draft').order('published_at', { ascending: false, nullsFirst: false }).limit(15);
      res.json({ config: await loadCfg(), brand: await loadBrand(), today: today || [], recent: recent || [], themes: Object.keys(THEMES).map((k) => ({ id: k, label: THEMES[k].label })), platforms: PLATFORMS, status: await getJson(STATUS_KEY, {}), ai: !!process.env.ANTHROPIC_API_KEY });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
  router.put('/marketing/daily', async (req, res) => {
    try {
      const b = req.body || {}; const c = {};
      c.enabled = b.enabled === true;
      c.hour = Math.min(Math.max(parseInt(b.hour), 0), 22); if (!Number.isFinite(c.hour)) c.hour = DEFAULTS.hour;
      c.platforms = (Array.isArray(b.platforms) ? b.platforms : []).filter((p) => PLATFORMS.includes(p));
      c.themes = (Array.isArray(b.themes) ? b.themes : []).filter((t) => THEMES[t]);
      c.options = Math.min(Math.max(parseInt(b.options) || 1, 1), 3);
      const txt = (k, n) => { const v = String(b[k] == null ? DEFAULTS[k] : b[k]).trim().slice(0, n); return v || DEFAULTS[k]; };
      c.agent_offer = txt('agent_offer', 40); c.agent_offer_small = txt('agent_offer_small', 40); c.whatsapp = txt('whatsapp', 30); c.website = txt('website', 60); c.tagline = txt('tagline', 80); c.slogan = txt('slogan', 40);
      await setJson(KEY, c, req.admin.email || req.admin.id);
      res.json({ success: true, config: c });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
  router.put('/marketing/daily/brand', async (req, res) => {
    try {
      const b = req.body || {};
      const brand = { logo_url: b.logo_url ? httpsUrl(b.logo_url) : null, heroes: (Array.isArray(b.heroes) ? b.heroes : []).map(httpsUrl).filter(Boolean).slice(0, 12),
        examples: (Array.isArray(b.examples) ? b.examples : []).map((e) => ({ url: httpsUrl(e && e.url), note: String((e && e.note) || '').trim().slice(0, 300) })).filter((e) => e.url).slice(0, 12) };
      await setJson(BRAND_KEY, brand, req.admin.email || req.admin.id);
      res.json({ success: true, brand });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
  router.post('/marketing/daily/run', async (req, res) => {
    const cfg = await loadCfg(); const b = req.body || {};
    if (b.platform || b.theme) {
      // One more option for a platform, or replace one unposted draft with a different version.
      try {
        const day = lagosDay();
        const opts = { platform: b.platform, theme: b.theme, shift: Math.floor(Math.random() * 7) + 1, force: true };
        if (b.replace_id) { const { data: old } = await db.from('gx_content_items').select('context').eq('id', b.replace_id).maybeSingle(); if (old && old.context) opts.avoid = old.context.theme + '|' + old.context.base_headline; await db.from('gx_content_items').delete().eq('id', b.replace_id).eq('status', 'draft').contains('context', { daily: true, day }); opts.replaceId = b.replace_id; } else opts.add = true;
        return res.json(await generate(cfg, opts));
      } catch (e) { return res.status(500).json({ error: e.message }); }
    }
    res.json(await tick(true, req.admin.email || req.admin.id));
  });

  app.use('/api/growth', router);
  return { tick: () => tick(false), generate };
};
module.exports.library = library;
