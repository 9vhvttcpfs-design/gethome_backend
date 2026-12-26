// Image posts: material for posters made from real listing photos, optional AI-drawn illustrations, and the
// latest app version that the Android and iPhone apps check on opening.
//   AI-drawn images need OPENAI_API_KEY (charged per image). OPENAI_IMAGE_MODEL changes the model.
//   AI videos need GEMINI_API_KEY (charged per second of video). GEMINI_VIDEO_MODEL changes the model.
'use strict';
const express = require('express');
const crypto = require('crypto');
const createAuth = require('../middleware/auth');
const { limiter } = require('../middleware/security');
const social = require('./social');
const { hiddenCustomaryIds, withoutHidden } = require('./customary');

const BUCKET = process.env.SUPABASE_STORAGE_BUCKET || 'property-media';
const SITE = 'https://trygethome.online';
const AI_IMAGES_PER_DAY = 20;
const AI_VIDEOS_PER_DAY = 5;
const VIDEO_SECONDS = [5, 10];
const GEMINI = 'https://generativelanguage.googleapis.com/v1beta';
const VERSION_KEY = 'app_version';
const STORES = {
  android: 'https://play.google.com/store/apps/details?id=online.trygethome.app',
  ios: 'https://apps.apple.com/ng/app/gethome-realestate/id6813032600',
};
const LISTING_FIELDS = 'id, title, location, purpose, property_type, bedrooms, rent, price, cost_per_night, currency_symbol, image_url, image_urls, video_url';

const clip = (v, n) => { if (v == null) return ''; return String(v).trim().slice(0, n); };
const isVersion = (v) => /^\d{1,4}(\.\d{1,4}){0,2}$/.test(v);
function compareVersions(a, b) {
  const x = String(a).split('.').map(Number), y = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) { const d = (x[i] || 0) - (y[i] || 0); if (d) return d < 0 ? -1 : 1; }
  return 0;
}

function priceLabel(p) {
  const amount = Number(p.purpose === 'shortlet' ? p.cost_per_night : (p.purpose === 'sale' ? (p.price || p.rent) : (p.rent || p.price)));
  if (!(amount > 0)) return '';
  return (p.currency_symbol || '₦') + amount.toLocaleString('en-NG') + (p.purpose === 'shortlet' ? ' per night' : '');
}
function listingView(p) {
  const images = (Array.isArray(p.image_urls) ? p.image_urls : []).concat(p.image_url || []).filter((u) => /^https:\/\//.test(u || ''));
  const video = /^https:\/\//.test(p.video_url || '') ? p.video_url : null;
  const kind = p.purpose === 'shortlet' ? 'Shortlet' : p.purpose === 'sale' ? 'For sale' : 'For rent';
  return { id: p.id, title: p.title || p.property_type || 'Property', location: p.location || '', purpose: p.purpose || null, badge: kind, price: priceLabel(p), bedrooms: p.bedrooms || null, property_type: p.property_type || null, images: [...new Set(images)], video };
}

// Used when there is no AI key or the AI reply cannot be read.
function plainCopy(l) {
  return {
    headline: l.title.slice(0, 60),
    caption: [l.badge + ': ' + l.title, l.location, l.price, 'See it on GetHome: ' + SITE].filter(Boolean).join('\n'),
  };
}

module.exports = function mountStudio(app, db, deps) {
  deps = deps || {};
  const auth = createAuth(db);
  const router = express.Router();
  const doFetch = (u, o) => (deps.fetchImpl || fetch)(u, o);
  let drawn = { day: '', count: 0 };

  router.use('/marketing/studio', auth.requireAdmin);

  router.get('/marketing/studio/listings', async (req, res) => {
    try {
      const { data, error } = await withoutHidden(db.from('properties').select(LISTING_FIELDS)
        .or('is_deleted.eq.false,is_deleted.is.null').or('is_sold.eq.false,is_sold.is.null').order('created_at', { ascending: false }).limit(300), await hiddenCustomaryIds(db));
      if (error) throw error;
      res.json({ listings: (data || []).map(listingView).filter((l) => l.images.length || l.video), ai_images: !!process.env.OPENAI_API_KEY, ai_videos: !!process.env.GEMINI_API_KEY });
    } catch (e) { console.error('[studio/listings]', e.message); res.status(500).json({ error: 'Could not load the listings' }); }
  });

  router.post('/marketing/studio/copy', limiter(60 * 1000, 10), async (req, res) => {
    try {
      const id = clip(req.body && req.body.property_id, 40);
      if (!id) return res.status(400).json({ error: 'Choose a listing' });
      const { data: p, error } = await db.from('properties').select(LISTING_FIELDS).eq('id', id).maybeSingle();
      if (error) throw error;
      if (!p) return res.status(404).json({ error: 'Listing not found' });
      const l = listingView(p);
      let out = plainCopy(l);
      if (process.env.ANTHROPIC_API_KEY) {
        try {
          const Anthropic = require('@anthropic-ai/sdk');
          const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
          const resp = await client.messages.create({
            model: 'claude-haiku-4-5', max_tokens: 500,
            system: 'You write one social media post for GetHome, a Nigerian property marketplace. Use ONLY the facts given. Never invent a price, feature, statistic or guarantee. Return ONLY JSON: {"headline": "at most 8 words for the poster", "caption": "at most 60 words, ending with the link, no hashtags"}.',
            messages: [{ role: 'user', content: JSON.stringify({ title: l.title, offer: l.badge, location: l.location, price: l.price || null, bedrooms: l.bedrooms, property_type: l.property_type, link: SITE }) }],
          });
          const m = ((resp.content && resp.content[0] && resp.content[0].text) || '').match(/\{[\s\S]*\}/);
          const j = m && JSON.parse(m[0]);
          if (j && j.headline && j.caption) out = { headline: clip(j.headline, 60), caption: clip(j.caption, 600) };
        } catch (e) { console.error('[studio/copy]', e.message); }
      }
      out.hashtags = await social.suggestHashtags({ text: out.caption, city: '', purpose: l.purpose });
      res.json(out);
    } catch (e) { console.error('[studio/copy]', e.message); res.status(500).json({ error: 'Could not write the post' }); }
  });

  router.post('/marketing/studio/ai-image', limiter(60 * 1000, 4), async (req, res) => {
    try {
      if (!process.env.OPENAI_API_KEY) return res.status(503).json({ error: 'AI-drawn images are off. Add OPENAI_API_KEY on Render.' });
      const prompt = clip(req.body && req.body.prompt, 600);
      if (prompt.length < 8) return res.status(400).json({ error: 'Describe the picture you want' });
      const day = new Date().toISOString().slice(0, 10);
      if (drawn.day !== day) drawn = { day, count: 0 };
      if (drawn.count >= AI_IMAGES_PER_DAY) return res.status(429).json({ error: 'Daily limit of ' + AI_IMAGES_PER_DAY + ' AI images reached' });
      drawn.count++;
      const r = await doFetch('https://api.openai.com/v1/images/generations', {
        method: 'POST', headers: { Authorization: 'Bearer ' + process.env.OPENAI_API_KEY, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: process.env.OPENAI_IMAGE_MODEL || 'gpt-image-2.5-sunburst', size: '1024x1280', quality: 'high', output_format: 'jpeg',
          prompt: prompt + '\n\nAn eye-catching marketing image for a Nigerian property company: photorealistic, sharp focus, fine detail, warm natural light, rich colour, one clear subject, uncluttered. Keep the lower third calm so words can be placed over it. Do not draw any words, letters, logos or watermarks.',
        }),
      });
      const j = await r.json().catch(() => ({}));
      const b64 = j.data && j.data[0] && j.data[0].b64_json;
      if (!r.ok || !b64) { drawn.count--; return res.status(502).json({ error: 'The image service refused: ' + ((j.error && j.error.message) || ('HTTP ' + r.status)) }); }
      const path = 'marketing/' + day.slice(0, 7) + '/ai-' + crypto.randomUUID() + '.jpg';
      const { data, error } = await db.storage.from(BUCKET).upload(path, Buffer.from(b64, 'base64'), { contentType: 'image/jpeg', cacheControl: '31536000', upsert: false });
      if (error) throw error;
      res.json({ url: db.storage.from(BUCKET).getPublicUrl(data.path).data.publicUrl });
    } catch (e) { console.error('[studio/ai-image]', e.message); res.status(500).json({ error: 'Could not create the image' }); }
  });

  // ---------- AI video ----------
  // Making a video takes minutes, so it runs in the background and the page asks for the result.
  const jobs = new Map();
  let filmed = { day: '', count: 0 };
  const pause = () => new Promise((done) => setTimeout(done, deps.pollMs == null ? 5000 : deps.pollMs));

  async function makeVideo(prompt, seconds, day) {
    const headers = { 'x-goog-api-key': process.env.GEMINI_API_KEY, 'Content-Type': 'application/json' };
    const r = await doFetch(GEMINI + '/interactions', {
      method: 'POST', headers,
      body: JSON.stringify({
        model: process.env.GEMINI_VIDEO_MODEL || 'gemini-omni-1.2-flash',
        input: prompt + '\n\nAn eye-catching short marketing video for a Nigerian property company: photorealistic, crisp and sharp, warm natural light, rich colour, smooth steady camera movement, one clear subject, a strong first second. Do not show any words, letters, logos or watermarks.',
        response_format: { type: 'video', aspect_ratio: '9:16', resolution: '1080p', duration: seconds + 's', delivery: 'uri' },
      }),
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) {
      if (filmed.day === day) filmed.count--;
      throw new Error('The video service refused: ' + ((j.error && j.error.message) || ('HTTP ' + r.status)));
    }
    const video = (j.steps || []).filter((s) => s.type === 'model_output').flatMap((s) => s.content || []).find((c) => c.type === 'video');
    if (video && video.data) return Buffer.from(video.data, 'base64');
    const uri = String((video && video.uri) || '');
    const file = uri.startsWith(GEMINI + '/files/') && uri.match(/files\/([^:?\/]+)/);
    if (!file) throw new Error('No video came back. The description may have been blocked; try different words.');
    for (let i = 0; i < 60; i++) {
      const f = await (await doFetch(GEMINI + '/files/' + file[1], { headers })).json().catch(() => ({}));
      if (f.state === 'FAILED' || f.error) throw new Error('The video service could not finish this video');
      if (f.state === 'ACTIVE') {
        const d = await doFetch(GEMINI + '/files/' + file[1] + ':download?alt=media', { headers });
        if (!d.ok) throw new Error('Could not download the video: HTTP ' + d.status);
        return Buffer.from(await d.arrayBuffer());
      }
      await pause();
    }
    throw new Error('The video took too long');
  }

  router.post('/marketing/studio/ai-video', limiter(60 * 1000, 3), (req, res) => {
    if (!process.env.GEMINI_API_KEY) return res.status(503).json({ error: 'AI videos are off. Add GEMINI_API_KEY on Render.' });
    const prompt = clip(req.body && req.body.prompt, 600);
    if (prompt.length < 8) return res.status(400).json({ error: 'Describe the video you want' });
    const seconds = VIDEO_SECONDS.includes(Number(req.body.seconds)) ? Number(req.body.seconds) : VIDEO_SECONDS[0];
    if ([...jobs.values()].some((x) => x.status === 'working')) return res.status(409).json({ error: 'A video is still being made. Wait for it to finish.' });
    const day = new Date().toISOString().slice(0, 10);
    if (filmed.day !== day) filmed = { day, count: 0 };
    if (filmed.count >= AI_VIDEOS_PER_DAY) return res.status(429).json({ error: 'Daily limit of ' + AI_VIDEOS_PER_DAY + ' AI videos reached' });
    filmed.count++;
    const id = crypto.randomUUID(), job = { status: 'working' };
    jobs.set(id, job);
    if (jobs.size > 20) jobs.delete(jobs.keys().next().value);
    makeVideo(prompt, seconds, day).then(async (bytes) => {
      const file = 'marketing/' + day.slice(0, 7) + '/ai-' + id + '.mp4';
      const { data, error } = await db.storage.from(BUCKET).upload(file, bytes, { contentType: 'video/mp4', cacheControl: '31536000', upsert: false });
      if (error) throw new Error('Could not store the video: ' + error.message);
      Object.assign(job, { status: 'done', url: db.storage.from(BUCKET).getPublicUrl(data.path).data.publicUrl });
    }).catch((e) => { console.error('[studio/ai-video]', e.message); Object.assign(job, { status: 'failed', error: e.message }); });
    res.status(202).json({ id });
  });

  router.get('/marketing/studio/ai-video/:id', (req, res) => {
    const job = jobs.get(req.params.id);
    if (!job) return res.status(404).json({ error: 'That video was lost because the server restarted. Try again.' });
    res.json(job);
  });

  // ---------- app versions ----------
  async function versions() {
    const { data, error } = await db.from('gx_settings').select('value').eq('key', VERSION_KEY).maybeSingle();
    if (error) throw error;
    const v = (data && data.value) || {};
    const of = (k) => ({ latest: (v[k] && v[k].latest) || '', minimum: (v[k] && v[k].minimum) || '', url: STORES[k] });
    return { android: of('android'), ios: of('ios'), notes: v.notes || '' };
  }

  // Public: the apps ask this on opening.
  app.get('/api/app-version', async (req, res) => {
    try { res.json(await versions()); } catch (e) { console.error('[app-version]', e.message); res.status(500).json({ error: 'Unavailable' }); }
  });

  router.use('/marketing/app-version', auth.requireAdmin);
  router.put('/marketing/app-version', async (req, res) => {
    try {
      const b = req.body || {}, value = { notes: clip(b.notes, 300) };
      for (const k of ['android', 'ios']) {
        const latest = clip(b[k] && b[k].latest, 20), minimum = clip(b[k] && b[k].minimum, 20);
        if ((latest && !isVersion(latest)) || (minimum && !isVersion(minimum))) return res.status(400).json({ error: 'Versions look like 3.1 or 3.1.0' });
        if (minimum && (!latest || compareVersions(minimum, latest) > 0)) return res.status(400).json({ error: 'The required version cannot be newer than the latest version' });
        value[k] = { latest, minimum };
      }
      const { error } = await db.from('gx_settings').upsert([{ key: VERSION_KEY, value, updated_by: (req.admin && (req.admin.email || req.admin.id)) || 'unknown', updated_at: new Date().toISOString() }], { onConflict: 'key' });
      if (error) throw error;
      res.json(await versions());
    } catch (e) { console.error('[app-version/save]', e.message); res.status(500).json({ error: 'Could not save' }); }
  });

  app.use('/api/growth', router);
};

Object.assign(module.exports, { listingView, compareVersions });
