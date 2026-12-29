// Cold callers: admin manages callers and their daily quota; callers sign in at /caller, get numbers
// shared automatically, make the calls and log each outcome (optionally with the recording).
// Tables/functions: migrations/2026_12_gx_callers.sql. Admin routes need role 'admin'.
'use strict';
const crypto = require('crypto');
const express = require('express');
const multer = require('multer');
const bcrypt = require('bcryptjs');
const createAuth = require('../middleware/auth');
const { limiter } = require('../middleware/security');
const portalHtml = require('./callerPortal');
const { stopForProspect } = require('./outreachCore');

const OUTCOMES = ['answered_interested', 'answered_not_interested', 'callback', 'no_answer', 'busy', 'voicemail', 'wrong_number', 'do_not_call'];
const STAGE_ORDER = ['new', 'qualified', 'permission_obtained', 'campaign_ready', 'contacted', 'interested', 'applied', 'approved', 'subscribed', 'lost'];
const BUCKET = 'call-recordings';
const SESSION_DAYS = 3650; // stay signed in until they sign out (or the admin deactivates / resets their password)

const clip = (v, n) => { if (v == null) return null; const s = String(v).trim(); return s ? s.slice(0, n || 200) : null; };
const isUuid = (s) => typeof s === 'string' && /^[0-9a-f-]{36}$/i.test(s);
const validEmail = (e) => typeof e === 'string' && e.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);
const sha = (t) => crypto.createHash('sha256').update(t).digest('hex');
const lagosDate = (d) => new Date(d || Date.now()).toLocaleDateString('en-CA', { timeZone: 'Africa/Lagos' }); // YYYY-MM-DD

module.exports = function mountCallers(app, db) {
  const auth = createAuth(db);
  const manage = auth.requireRole('admin');
  const admin = express.Router();
  const caller = express.Router();
  const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 30 * 1024 * 1024, files: 1 },
    fileFilter: (req, file, cb) => (/^audio\//.test(file.mimetype) || file.mimetype === 'video/mp4' ? cb(null, true) : cb(new Error('Recording must be an audio file'))),
  });

  const publicCaller = (c) => ({ id: c.id, full_name: c.full_name, email: c.email, phone: c.phone, daily_quota: c.daily_quota, active: c.active, last_login_at: c.last_login_at, created_at: c.created_at });
  async function topup(callerId) {
    const { data, error } = await db.rpc('gx_call_topup', { p_caller: callerId });
    if (error) throw new Error(error.message);
    return data || 0;
  }

  // ================= Admin =================
  // List callers with today's progress and the last 7 days.
  admin.get('/callers', manage, async (req, res) => {
    try {
      const { data: callers, error } = await db.from('gx_callers').select('*').order('created_at', { ascending: true });
      if (error) throw error;
      const { data: report, error: e2 } = await db.rpc('gx_call_report', { p_days: 7 });
      if (e2) throw e2;
      const { data: open, error: e3 } = await db.from('gx_call_assignments').select('caller_id').eq('status', 'pending').limit(20000);
      if (e3) throw e3;
      const { data: pool } = await db.rpc('gx_call_pool_size');
      const today = lagosDate();
      const openBy = {}; (open || []).forEach((r) => { openBy[r.caller_id] = (openBy[r.caller_id] || 0) + 1; });
      const out = (callers || []).map((c) => {
        const days = (report || []).filter((r) => r.caller_id === c.id);
        const t = days.find((r) => r.day === today) || { calls: 0, answered: 0, interested: 0, talk_seconds: 0, recordings: 0 };
        return Object.assign(publicCaller(c), {
          today: { calls: t.calls, answered: t.answered, interested: t.interested, talk_seconds: t.talk_seconds, recordings: t.recordings, target: c.daily_quota, completed: t.calls >= c.daily_quota },
          waiting: openBy[c.id] || 0,
          days_met_7: days.filter((r) => r.calls >= c.daily_quota).length,
          history: days.map((r) => ({ day: r.day, calls: r.calls, answered: r.answered, interested: r.interested })).sort((a, b) => (a.day < b.day ? 1 : -1)),
        });
      });
      res.json({ callers: out, pool_available: pool || 0, today });
    } catch (e) { console.error('callers list:', e.message); res.status(500).json({ error: 'Could not load callers' }); }
  });

  admin.post('/callers', manage, limiter(60 * 1000, 30), async (req, res) => {
    try {
      const b = req.body || {};
      const full_name = clip(b.full_name, 100), email = clip(b.email, 254) && b.email.trim().toLowerCase();
      const quota = Number(b.daily_quota == null ? 30 : b.daily_quota);
      if (!full_name) return res.status(400).json({ error: 'Name is required' });
      if (!validEmail(email)) return res.status(400).json({ error: 'A valid email is required' });
      if (typeof b.password !== 'string' || b.password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' });
      if (!Number.isInteger(quota) || quota < 1 || quota > 500) return res.status(400).json({ error: 'Daily quota must be a whole number from 1 to 500' });
      const password_hash = await bcrypt.hash(b.password, 10);
      const { data, error } = await db.from('gx_callers').insert([{ full_name, email, phone: clip(b.phone, 30), password_hash, daily_quota: quota, created_by: (req.admin && (req.admin.email || req.admin.id)) || null }]).select('*').single();
      if (error) return res.status(error.code === '23505' ? 409 : 500).json({ error: error.code === '23505' ? 'A caller with that email already exists' : 'Could not add caller' });
      let given = 0; try { given = await topup(data.id); } catch (e) { console.error('topup after add:', e.message); }
      res.json({ caller: publicCaller(data), numbers_given: given });
    } catch (e) { console.error('add caller:', e.message); res.status(500).json({ error: 'Could not add caller' }); }
  });

  admin.patch('/callers/:id', manage, async (req, res) => {
    try {
      if (!isUuid(req.params.id)) return res.status(400).json({ error: 'Bad id' });
      const b = req.body || {}, upd = {};
      if (b.full_name != null) { const v = clip(b.full_name, 100); if (!v) return res.status(400).json({ error: 'Name cannot be empty' }); upd.full_name = v; }
      if (b.phone !== undefined) upd.phone = clip(b.phone, 30);
      if (b.daily_quota != null) { const q = Number(b.daily_quota); if (!Number.isInteger(q) || q < 1 || q > 500) return res.status(400).json({ error: 'Daily quota must be a whole number from 1 to 500' }); upd.daily_quota = q; }
      if (b.active != null) upd.active = !!b.active;
      if (b.password != null) { if (typeof b.password !== 'string' || b.password.length < 8) return res.status(400).json({ error: 'Password must be at least 8 characters' }); upd.password_hash = await bcrypt.hash(b.password, 10); }
      if (!Object.keys(upd).length) return res.status(400).json({ error: 'Nothing to change' });
      const { data, error } = await db.from('gx_callers').update(upd).eq('id', req.params.id).select('*').maybeSingle();
      if (error) throw error;
      if (!data) return res.status(404).json({ error: 'Caller not found' });
      if (upd.password_hash || upd.active === false) await db.from('gx_caller_sessions').delete().eq('caller_id', data.id); // sign them out
      let given = 0;
      if (data.active) { try { given = await topup(data.id); } catch (e) { console.error('topup after edit:', e.message); } }
      if (upd.active === false) await db.from('gx_call_assignments').delete().eq('caller_id', data.id).eq('status', 'pending'); // numbers go back to the pool
      res.json({ caller: publicCaller(data), numbers_given: given });
    } catch (e) { console.error('edit caller:', e.message); res.status(500).json({ error: 'Could not update caller' }); }
  });

  // Share numbers to every active caller now (this also happens automatically).
  admin.post('/callers/distribute', manage, async (req, res) => {
    try {
      const { data, error } = await db.rpc('gx_call_topup_all');
      if (error) throw error;
      res.json({ numbers_given: data || 0 });
    } catch (e) { console.error('distribute:', e.message); res.status(500).json({ error: 'Could not share numbers' }); }
  });

  // One caller's call records (newest first).
  admin.get('/callers/:id/calls', manage, async (req, res) => {
    try {
      if (!isUuid(req.params.id)) return res.status(400).json({ error: 'Bad id' });
      const days = Math.min(Math.max(parseInt(req.query.days, 10) || 14, 1), 90);
      const since = lagosDate(Date.now() - days * 86400000);
      const { data, error } = await db.from('gx_call_assignments')
        .select('id, outcome, notes, duration_seconds, recording_path, completed_at, completed_date, prospect:gx_prospects(name, agency_name, phone, city, state, category, type)')
        .eq('caller_id', req.params.id).eq('status', 'done').gte('completed_date', since)
        .order('completed_at', { ascending: false }).limit(500);
      if (error) throw error;
      res.json({ calls: (data || []).map((r) => ({ id: r.id, outcome: r.outcome, notes: r.notes, duration_seconds: r.duration_seconds, has_recording: !!r.recording_path, completed_at: r.completed_at, day: r.completed_date, prospect: r.prospect })) });
    } catch (e) { console.error('caller calls:', e.message); res.status(500).json({ error: 'Could not load call records' }); }
  });

  // Short-lived link to play one recording.
  admin.get('/callers/recording/:assignmentId', manage, async (req, res) => {
    try {
      if (!isUuid(req.params.assignmentId)) return res.status(400).json({ error: 'Bad id' });
      const { data: a } = await db.from('gx_call_assignments').select('recording_path').eq('id', req.params.assignmentId).maybeSingle();
      if (!a || !a.recording_path) return res.status(404).json({ error: 'No recording for this call' });
      const { data, error } = await db.storage.from(BUCKET).createSignedUrl(a.recording_path, 600);
      if (error) throw error;
      res.json({ url: data.signedUrl });
    } catch (e) { console.error('recording url:', e.message); res.status(500).json({ error: 'Could not open the recording' }); }
  });

  // ================= Caller (own sign-in, not a Supabase account) =================
  async function requireCaller(req, res, next) {
    try {
      const t = (req.headers.authorization || '').replace(/^Bearer\s+/i, '').trim();
      if (!t) return res.status(401).json({ error: 'Please sign in' });
      const { data: s } = await db.from('gx_caller_sessions').select('caller_id, expires_at').eq('token_hash', sha(t)).gt('expires_at', new Date().toISOString()).maybeSingle();
      if (!s) return res.status(401).json({ error: 'Please sign in again' });
      const { data: c } = await db.from('gx_callers').select('*').eq('id', s.caller_id).maybeSingle();
      if (!c || !c.active) return res.status(401).json({ error: 'This account is not active' });
      req.caller = c; req.callerToken = t; next();
    } catch (e) { res.status(500).json({ error: 'Auth check failed' }); }
  }

  caller.post('/login', limiter(15 * 60 * 1000, 15, 'Too many sign-in attempts. Wait a few minutes.'), async (req, res) => {
    try {
      const email = clip(req.body && req.body.email, 254), pw = req.body && req.body.password;
      if (!email || typeof pw !== 'string') return res.status(400).json({ error: 'Enter your email and password' });
      const { data: c } = await db.from('gx_callers').select('*').eq('email', email.toLowerCase()).maybeSingle();
      const ok = c && c.active && await bcrypt.compare(pw, c.password_hash);
      if (!ok) return res.status(401).json({ error: 'Wrong email or password' });
      const token = crypto.randomBytes(32).toString('hex');
      await db.from('gx_caller_sessions').delete().lt('expires_at', new Date().toISOString());
      await db.from('gx_caller_sessions').insert([{ token_hash: sha(token), caller_id: c.id, expires_at: new Date(Date.now() + SESSION_DAYS * 86400000).toISOString() }]);
      await db.from('gx_callers').update({ last_login_at: new Date().toISOString() }).eq('id', c.id);
      res.json({ token, caller: publicCaller(c) });
    } catch (e) { console.error('caller login:', e.message); res.status(500).json({ error: 'Sign-in failed' }); }
  });

  caller.post('/logout', requireCaller, async (req, res) => {
    await db.from('gx_caller_sessions').delete().eq('token_hash', sha(req.callerToken));
    res.json({ ok: true });
  });

  // The caller's screen: today's progress and the numbers waiting (topped up on every load).
  caller.get('/me', requireCaller, async (req, res) => {
    try {
      try { await topup(req.caller.id); } catch (e) { console.error('topup on load:', e.message); }
      const today = lagosDate();
      const { data: waiting, error } = await db.from('gx_call_assignments')
        .select('*, prospect:gx_prospects(name, agency_name, phone, city, state, notes, category, type, next_follow_up)')
        .eq('caller_id', req.caller.id).eq('status', 'pending').order('assigned_at', { ascending: true }).limit(500);
      if (error) throw error;
      // Tell the caller when the email we hold bounced, so they can ask for the right one.
      const ids = (waiting || []).map((w) => w.prospect_id).filter(Boolean);
      if (ids.length) {
        const { data: bad } = await db.from('gx_prospect_contacts').select('prospect_id, value').eq('channel', 'email').eq('verification_status', 'bounced').in('prospect_id', ids);
        const by = {}; (bad || []).forEach((c) => { by[c.prospect_id] = c.value; });
        waiting.forEach((w) => { if (by[w.prospect_id]) w.bounced_email = by[w.prospect_id]; });
      }
      const { count: done } = await db.from('gx_call_assignments').select('id', { count: 'exact', head: true }).eq('caller_id', req.caller.id).eq('completed_date', today);
      res.json({
        caller: publicCaller(req.caller),
        progress: { done: done || 0, target: req.caller.daily_quota, completed: (done || 0) >= req.caller.daily_quota },
        waiting: waiting || [], outcomes: OUTCOMES,
      });
    } catch (e) { console.error('caller me:', e.message); res.status(500).json({ error: 'Could not load your numbers' }); }
  });

  // Log the outcome of one call (multipart: outcome, notes, duration_seconds, callback_at, recording).
  caller.post('/calls/:id/complete', requireCaller, limiter(60 * 1000, 60), (req, res, next) => {
    upload.single('recording')(req, res, (err) => (err ? res.status(400).json({ error: err.message }) : next()));
  }, async (req, res) => {
    try {
      if (!isUuid(req.params.id)) return res.status(400).json({ error: 'Bad id' });
      const b = req.body || {};
      if (!OUTCOMES.includes(b.outcome)) return res.status(400).json({ error: 'Choose what happened on the call' });
      let callbackAt = null;
      if (b.outcome === 'callback') {
        const d = new Date(b.callback_at);
        if (!b.callback_at || isNaN(d.getTime()) || d.getTime() < Date.now() - 3600000) return res.status(400).json({ error: 'Choose when to call back' });
        callbackAt = d.toISOString();
      }
      const notes = clip(b.notes, 2000);
      if (b.outcome === 'answered_interested' && !notes) return res.status(400).json({ error: 'Add a short note about what they said' });
      let dur = b.duration_seconds === '' || b.duration_seconds == null ? null : Math.round(Number(b.duration_seconds));
      if (dur != null && (!Number.isFinite(dur) || dur < 0 || dur > 14400)) dur = null;

      const { data: a } = await db.from('gx_call_assignments').select('id, prospect_id, status, caller_id').eq('id', req.params.id).eq('caller_id', req.caller.id).maybeSingle();
      if (!a) return res.status(404).json({ error: 'That number is not on your list' });
      if (a.status !== 'pending') return res.status(409).json({ error: 'This call is already logged' });

      let path = null;
      if (req.file) {
        const ext = (req.file.mimetype.split('/')[1] || 'm4a').replace(/[^a-z0-9]/gi, '').slice(0, 5) || 'm4a';
        path = req.caller.id + '/' + a.id + '.' + ext;
        let up = await db.storage.from(BUCKET).upload(path, req.file.buffer, { contentType: req.file.mimetype, upsert: true });
        if (up.error && /not found|bucket/i.test(up.error.message)) { // first ever recording: create the private bucket
          await db.storage.createBucket(BUCKET, { public: false });
          up = await db.storage.from(BUCKET).upload(path, req.file.buffer, { contentType: req.file.mimetype, upsert: true });
        }
        if (up.error) { console.error('recording upload:', up.error.message); return res.status(502).json({ error: 'Recording could not be saved. Try again, or log the call without it.' }); }
      }

      const now = new Date().toISOString();
      const { data: done, error } = await db.from('gx_call_assignments').update({
        status: 'done', outcome: b.outcome, notes, duration_seconds: dur, recording_path: path,
        call_started_at: b.call_started_at && !isNaN(new Date(b.call_started_at)) ? new Date(b.call_started_at).toISOString() : null,
        completed_at: now, completed_date: lagosDate(),
      }).eq('id', a.id).eq('status', 'pending').select('id').maybeSingle();
      if (error) throw error;
      if (!done) return res.status(409).json({ error: 'This call is already logged' });

      // Reflect the result on the prospect record.
      try {
        const { data: p } = await db.from('gx_prospects').select('stage, notes').eq('id', a.prospect_id).maybeSingle();
        if (p) {
          const upd = { last_contacted_at: now };
          const idx = STAGE_ORDER.indexOf(p.stage);
          const answered = ['answered_interested', 'answered_not_interested', 'callback'].includes(b.outcome);
          if (answered) upd.contacted_at = now;
          if (p.stage !== 'lost' && idx < STAGE_ORDER.indexOf('interested')) {
            if (b.outcome === 'answered_interested') upd.stage = 'interested';
            else if (answered && idx < STAGE_ORDER.indexOf('contacted')) upd.stage = 'contacted';
          }
          if (b.outcome === 'callback') upd.next_follow_up = callbackAt;
          if (b.outcome === 'answered_not_interested' && !['applied', 'approved', 'subscribed'].includes(p.stage)) { upd.stage = 'lost'; upd.lost_reason = 'not interested (call)'; }
          if (b.outcome === 'do_not_call') upd.do_not_contact = true;
          await db.from('gx_prospects').update(upd).eq('id', a.prospect_id);
          if (b.outcome === 'answered_not_interested' || b.outcome === 'do_not_call') await stopForProspect(db, a.prospect_id, 'reply');
          await db.from('gx_prospect_activity').insert([{ prospect_id: a.prospect_id, activity: 'contacted', actor: 'caller:' + req.caller.id, payload: { channel: 'phone', outcome: b.outcome, notes, duration_seconds: dur, recorded: !!path } }]);
        }
      } catch (e) { console.error('prospect update after call:', e.message); }

      try { await topup(req.caller.id); } catch (e) { /* next load tops up */ }
      res.json({ ok: true });
    } catch (e) { console.error('complete call:', e.message); res.status(500).json({ error: 'Could not save this call' }); }
  });

  app.use('/api/growth', admin);
  app.use('/api/caller', caller);
  app.get('/caller.webmanifest', (req, res) => {
    res.type('application/manifest+json').send(JSON.stringify({
      name: 'GetHome Callers', short_name: 'GH Callers', start_url: '/caller', scope: '/caller', display: 'standalone',
      background_color: '#ffffff', theme_color: '#0a2240',
      icons: [192, 512].map((s) => ({ src: '/caller-icon.png', sizes: s + 'x' + s, type: 'image/png', purpose: 'any' })),
    }));
  });
  // The GetHome pin is shipped with the backend (growth/assets/caller-icon.png) and served from this site, so the
  // home-screen icon always shows (phones drop icons that live on another domain or that fail to load).
  const iconBuf = require('fs').readFileSync(require('path').join(__dirname, 'assets', 'caller-icon.png'));
  // Tight crop of the same pin, used as the default logo on social posters until a full logo is uploaded.
  const pinBuf = require('fs').readFileSync(require('path').join(__dirname, 'assets', 'gethome-pin.png'));
  app.get('/gethome-pin.png', (req, res) => { res.set('Cache-Control', 'public, max-age=86400').type('image/png').send(pinBuf); });
  app.get('/caller-icon.png', (req, res) => {
    res.set('Cache-Control', 'public, max-age=86400').type('image/png').send(iconBuf);
  });
  app.get('/caller', (req, res) => { res.set('Cache-Control', 'no-store'); res.type('html').send(portalHtml); });

  // Numbers are shared automatically: every 30 minutes, top every active caller up to their quota.
  const timer = setInterval(() => { db.rpc('gx_call_topup_all').then(({ error }) => { if (error) console.error('caller auto-share:', error.message); }); }, 30 * 60 * 1000);
  if (timer.unref) timer.unref();
};
module.exports.OUTCOMES = OUTCOMES;
