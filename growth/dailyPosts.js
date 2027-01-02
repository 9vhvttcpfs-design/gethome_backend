// Daily post ideas: every day, a funny video or image idea for each category (home seekers, agents, shortlet hosts and each
// service trade), with the script or picture layout and a caption. The team films or designs it, posts it, then taps "Posted".
// Ideas come from the built-in bank (dailyIdeas.js) and, when ANTHROPIC_API_KEY is set, are written fresh by AI within strict
// rules (brand facts only, no invented figures or promises).
'use strict';
const express = require('express');
const createAuth = require('../middleware/auth');
const social = require('./social');
const { CATEGORIES, BANK } = require('./dailyIdeas');

const KEY = 'daily_posts', BRAND_KEY = 'brand_kit', STATUS_KEY = 'daily_posts_status';
const LAGOS = 60 * 60 * 1000;
const SITE = 'https://trygethome.online';
const FORMATS = ['video', 'image'];
const PLATFORM = { video: 'tiktok', image: 'instagram' };  // where the draft is filed; it can be posted anywhere
const DEFAULTS = {
  enabled: false, hour: 6, per_category: 1, categories: Object.keys(CATEGORIES), formats: FORMATS,
  agent_offer: '3 FREE Listings', agent_offer_small: 'on Approval!', whatsapp: '+234 913 064 9368',
};
const DEFAULT_BRAND = { logo_url: null, heroes: [], examples: [] };
// Formats that work for property and home service pages; the AI picks one and writes its own joke.
const STYLES = ['POV skit', 'expectation vs reality', 'things people say, acted out', 'two characters arguing', 'dramatic movie trailer parody', 'this or that vote', 'fill in the blank', 'fake official letter or notice', 'starter pack', 'chat screenshot story', 'before and after'];

const dayNumber = () => Math.floor((Date.now() + LAGOS) / 86400000);
const lagosDay = () => new Date(Date.now() + LAGOS).toISOString().slice(0, 10);
const httpsUrl = (u) => (typeof u === 'string' && /^https:\/\/[^\s]+$/i.test(u.trim()) ? u.trim().slice(0, 600) : null);
const pick = (list, all) => (Array.isArray(list) ? list : []).filter((x) => all.includes(x));

// Returns the checked idea, or a string saying why the AI reply was not used.
function checkIdea(j, format) {
  if (!j || typeof j !== 'object') return 'reply was not in the expected shape';
  const claim = /https?:|₦|%|guarantee|risk[- ]free/i;
  const out = { format };
  const fields = { title: 60, hook: 160, caption: 400, tip: 200 };
  if (format === 'image') Object.assign(fields, { visual: 400, image_text: 220 });
  for (const k of Object.keys(fields)) {
    const v = String(j[k] || '').trim();
    // Posted words must carry no figures; directions for the team ("cut after 2 seconds") may.
    if (!v || v.length > fields[k] || claim.test(v) || ((k === 'caption' || k === 'image_text') && /\d/.test(v))) return k + ' failed the checks';
    out[k] = v;
  }
  if (format === 'video') {
    const s = (Array.isArray(j.scenes) ? j.scenes : []).map((v) => String(v || '').trim()).filter(Boolean);
    if (s.length < 3 || s.length > 7 || s.some((v) => v.length > 300 || claim.test(v))) return 'scenes failed the checks';
    out.scenes = s;
  }
  return out;
}

module.exports = function mountDailyPosts(app, db, deps) {
  const auth = createAuth(db);
  const router = express.Router();
  router.use('/marketing/daily', auth.requireAdmin);
  let running = false;

  async function getJson(key, dflt) { const { data } = await db.from('gx_settings').select('value').eq('key', key).maybeSingle(); return (data && data.value) || dflt; }
  async function setJson(key, value, by) { const { error } = await db.from('gx_settings').upsert([{ key, value, updated_by: by || 'daily-posts', updated_at: new Date().toISOString() }], { onConflict: 'key' }); if (error) throw new Error(error.message); }
  const loadCfg = async () => Object.assign({}, DEFAULTS, await getJson(KEY, {}));
  const loadBrand = async () => Object.assign({}, DEFAULT_BRAND, await getJson(BRAND_KEY, {}));

  async function freshIdea(base, category, avoid) {
    if (!process.env.ANTHROPIC_API_KEY) return base;
    const reject = (why) => { console.error('[daily-posts] ai idea not used (' + category + '): ' + why); return base; };
    try {
      const Anthropic = require('@anthropic-ai/sdk');
      const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
      const c = CATEGORIES[category];
      const keys = base.format === 'video' ? 'title, hook (the first line or on-screen text), scenes (array of 4 to 6 short directions with the spoken lines), caption, tip (filming or sound advice)' : 'title, hook, visual (what the picture shows), image_text (the words on the picture), caption, tip';
      const r = await client.messages.create({
        model: process.env.DAILY_IDEAS_MODEL || 'claude-haiku-4-5', max_tokens: 1200,
        system: 'You are the comedy content creator for GetHome, a Nigerian property and home services marketplace. Invent one original, genuinely funny, eye-catching ' + base.format + ' post idea that a small team can make with a phone. Use Nigerian everyday life and friendly Nigerian English. Be playful, never insulting, and no jokes about tribe, religion, gender or bodies. Never name or copy another company, brand or comedian. Use ONLY the facts given about GetHome. Never add prices, statistics, guarantees, testimonials or offers. No links, hashtags or emojis. Return ONLY a JSON object with the keys: ' + keys + '.',
        messages: [{ role: 'user', content: JSON.stringify({ audience: c.who, facts: c.facts, post_style: STYLES[Math.floor(Math.random() * STYLES.length)], example_of_the_tone: base, do_not_repeat_these_ideas: avoid.length ? avoid.slice(0, 40) : undefined }) }],
      });
      const text = ((r.content || []).find((b) => b.type === 'text') || {}).text || '';
      const m = text.match(/\{[\s\S]*\}/);
      const idea = checkIdea(m ? JSON.parse(m[0]) : null, base.format);
      return typeof idea === 'string' ? reject(idea) : idea;
    } catch (e) { return reject(e.message); }
  }

  async function ideasSince(days) {
    const from = new Date(Date.now() + LAGOS - days * 86400000).toISOString().slice(0, 10);
    const { data } = await db.from('gx_content_items').select('context').contains('context', { daily: true }).gte('context->>day', from).limit(400);
    return (data || []).map((r) => r.context).filter((c) => c && c.idea);
  }

  async function makeOne(cfg, category, format, used, shift) {
    const all = BANK[category].filter((i) => i.format === format);
    const start = dayNumber() + (shift || 0);
    // The bank rotates, skipping ideas used recently while there is still an unused one.
    const base = all.map((_, k) => all[(start + k) % all.length]).find((i) => !used.includes(i.title)) || all[start % all.length];
    const idea = await freshIdea(base, category, used);
    used.push(idea.title);
    const c = CATEGORIES[category];
    const platform = PLATFORM[format];
    const goal = category === 'home_seekers' ? 'customer_acquisition' : category === 'agents' || category === 'shortlet_hosts' ? 'agent_recruitment' : 'brand_awareness';
    const link = SITE + c.path + (c.path.includes('?') ? '&' : '?') + 'utm_source=' + platform + '&utm_medium=social&utm_campaign=daily_' + category;
    const offer = c.offer ? ' Register and get ' + cfg.agent_offer + ' ' + cfg.agent_offer_small : '';
    const body = idea.caption + offer + '\n\n' + link + '\nWhatsApp: ' + cfg.whatsapp;
    const tags = social.finalTags(social.cleanTags([]), social.ruleTags({ text: idea.caption, goal }), platform);
    const day = lagosDay();
    const { error } = await db.from('gx_content_items').insert([{ kind: 'social_post', platform, title: 'Daily ' + day + ': ' + c.label + ' ' + format + ' idea', body, hashtags: tags || null, status: 'draft', generated_by: 'ai', link_url: link, created_by: 'daily-posts', context: { daily: true, day, category, format, goal, idea } }]);
    if (error) console.error('[daily-posts] insert', error.message);
    return !error;
  }

  // Without opts: tops up today to the wanted number per category. With opts.category: makes exactly one more.
  async function generate(cfg, opts) {
    opts = opts || {};
    const categories = pick(opts.category ? [opts.category] : cfg.categories, Object.keys(CATEGORIES));
    const formats = pick(opts.format ? [opts.format] : cfg.formats, FORMATS);
    if (!categories.length || !formats.length) return { created: 0, note: 'Switch on at least one category and one format' };
    const day = lagosDay();
    const recent = await ideasSince(14);
    const used = recent.map((c) => c.idea.title);
    const want = opts.category ? 1 : Math.min(Math.max(parseInt(cfg.per_category) || 1, 1), 3);
    const results = await Promise.all(categories.map(async (category, ci) => {
      const have = recent.filter((c) => c.day === day && c.category === category).length;
      let made = 0;
      for (let n = opts.category ? 0 : have; made < want - (opts.category ? 0 : have); n++) {
        const format = formats[(dayNumber() + ci + n + (opts.shift || 0)) % formats.length];
        if (!(await makeOne(cfg, category, format, used, ci + n + (opts.shift || 0)))) break;
        made++;
      }
      return made;
    }));
    return { created: results.reduce((a, b) => a + b, 0) };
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
      const r = await generate(cfg);
      if (!force || r.created) { st.day = lagosDay(); st.created = r.created; st.at = new Date().toISOString(); st.by = by || 'schedule'; await setJson(STATUS_KEY, st); }
      if (!force && r.created && deps && deps.sendAdminEmail) { try { await deps.sendAdminEmail('Today\'s post ideas are ready', r.created + ' video and image idea' + (r.created === 1 ? ' is' : 's are') + ' ready in Admin Tools > Growth > Daily Posts.'); } catch (e) { /* best effort */ } }
      return r;
    } catch (e) { console.error('[daily-posts]', e.message); return { error: e.message }; } finally { running = false; }
  }

  router.get('/marketing/daily', async (req, res) => {
    try {
      const { data: today } = await db.from('gx_content_items').select('*').contains('context', { daily: true, day: lagosDay() }).order('title');
      const { data: recent } = await db.from('gx_content_items').select('id, platform, title, status, published_at, context').contains('context', { daily: true }).neq('status', 'draft').order('published_at', { ascending: false, nullsFirst: false }).limit(15);
      res.json({ config: await loadCfg(), brand: await loadBrand(), today: (today || []).filter((i) => i.context && i.context.idea), recent: recent || [], categories: Object.keys(CATEGORIES).map((k) => ({ id: k, label: CATEGORIES[k].label })), formats: FORMATS, status: await getJson(STATUS_KEY, {}), ai: !!process.env.ANTHROPIC_API_KEY });
    } catch (e) { res.status(500).json({ error: e.message }); }
  });
  router.put('/marketing/daily', async (req, res) => {
    try {
      const b = req.body || {}; const c = {};
      c.enabled = b.enabled === true;
      c.hour = Math.min(Math.max(parseInt(b.hour), 0), 22); if (!Number.isFinite(c.hour)) c.hour = DEFAULTS.hour;
      c.categories = pick(b.categories, Object.keys(CATEGORIES));
      c.formats = pick(b.formats, FORMATS);
      c.per_category = Math.min(Math.max(parseInt(b.per_category) || 1, 1), 3);
      const txt = (k, n) => { const v = String(b[k] == null ? DEFAULTS[k] : b[k]).trim().slice(0, n); return v || DEFAULTS[k]; };
      c.agent_offer = txt('agent_offer', 40); c.agent_offer_small = txt('agent_offer_small', 40); c.whatsapp = txt('whatsapp', 30);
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
    try {
      const b = req.body || {};
      if (!b.category) return res.json(await tick(true, req.admin.email || req.admin.id));
      // One more idea for a category, or swap an unposted one for another.
      const out = await generate(await loadCfg(), { category: b.category, shift: 1 + Math.floor(Math.random() * 7) });
      // The old idea is removed only once its replacement exists.
      if (b.replace_id && out.created) await db.from('gx_content_items').delete().eq('id', b.replace_id).eq('status', 'draft').contains('context', { daily: true });
      res.json(out);
    } catch (e) { res.status(500).json({ error: e.message }); }
  });

  app.use('/api/growth', router);
  return { tick: () => tick(false), generate };
};
module.exports.checkIdea = checkIdea;
