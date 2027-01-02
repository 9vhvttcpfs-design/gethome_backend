// Outreach Autopilot: finds prospects and emails them on a schedule, without anyone clicking.
// It only calls the same code the buttons call (discovery runJob, campaign enrol, prepareCampaign, processQueue), so every
// consent, suppression, opt-out, daily-limit and stop-on-reply rule still applies. OFF until the admin switches it on.
// Each "plan" is one audience in one state: estate agents, or one GetHome Services trade (movers, cleaners, ...).
'use strict';
const createAuth = require('../middleware/auth');
const ST = require('./serviceTargets');

const KEY = 'autopilot', STATUS_KEY = 'autopilot_status';
const LAGOS = 60 * 60 * 1000; // Africa/Lagos is UTC+1, no daylight saving
const AUDIENCES = ['agency', 'agent', 'both'];
// Who an agents/agencies plan may email (prospects with no type are included).
const AGENT_CATEGORIES = ['independent_agent', 'established_agency', 'commercial_agent', 'residential_agent', 'property_consultant'];
const RETRY_DAYS = 30; // one more email this long after a sequence ends with no reply and no sign-up
const DEFAULTS = { enabled: false, auto_send: false, start_hour: 8, end_hour: 17, emails_per_run: 20, plans: [] };
const clip = (v, n) => { if (v == null) return null; const s = String(v).trim(); return s ? s.slice(0, n || 100) : null; };
const lagosNow = () => new Date(Date.now() + LAGOS);
const lagosDay = () => lagosNow().toISOString().slice(0, 10);

function retryCopy(audience) {
  const svc = audience === 'shortlet' ? null : ST.SERVICES[audience];
  const what = audience === 'shortlet' ? 'listing your shortlet apartments on GetHome' : svc ? 'joining GetHome Services as a ' + svc.label.toLowerCase() + ' provider' : 'listing your properties on GetHome';
  return {
    subject: 'One more note from GetHome, {{business_name}}',
    body: 'Hello {{contact_name}},\n\nI wrote to you some weeks ago about ' + what + '. In case the timing was not right then, here is the link again: {{link}}\n\nThis is my last note on this. If it is not relevant, reply or use the unsubscribe link below.\n\nKind regards,\n{{sender_name}}',
  };
}

function copyFor(audience) {
  if (audience === 'shortlet') {
    return {
      key: audience,
      s1: 'List your shortlet on GetHome, {{business_name}}',
      b1: 'Hello {{contact_name}},\n\nI am writing from GetHome, a Nigerian property marketplace where people search for shortlets as well as homes to rent and buy. We are inviting {{business_name}}{{in_location}} to list your shortlet apartments with us.\n\nYou can show your apartments, reach more guests and mark a listing booked in one tap.\n\nRegister here: {{link}}\n\nIf this is not relevant to you, just reply or use the unsubscribe link below and we will not contact you again.\n\nKind regards,\n{{sender_name}}',
      s2: 'Following up: GetHome for {{business_name}}',
      b2: 'Hello {{contact_name}},\n\nA quick follow-up on my earlier email about listing your shortlet apartments on GetHome. You can register here: {{link}}\n\nIf you are not interested, reply or use the unsubscribe link below and we will stop.\n\nKind regards,\n{{sender_name}}',
      s3: 'Still have apartments to fill, {{business_name}}?',
      b3: 'Hello {{contact_name}},\n\nIt has been a little while since I first wrote about listing your shortlet apartments on GetHome. Registration takes a few minutes: {{link}}\n\nIf this is not relevant, reply or use the unsubscribe link below and we will stop.\n\nKind regards,\n{{sender_name}}',
    };
  }
  const svc = ST.SERVICES[audience];
  if (svc) {
    const what = svc.label.toLowerCase();
    return {
      key: audience,
      s1: 'Get more customers for your ' + what + ' business on GetHome',
      b1: 'Hello {{contact_name}},\n\nI am writing from GetHome, a Nigerian property platform. Our GetHome Services marketplace connects people who need ' + what + ' with trusted local providers, and we are inviting businesses like {{business_name}}{{in_location}} to join.\n\nYou choose the services you offer, set your own prices or send quotes, and upload photos of your work for customers to see. Our team approves every provider, so customers know who they are booking.\n\nRegister here: {{link}}\n\nIf this is not relevant to you, just reply or use the unsubscribe link below and we will not contact you again.\n\nKind regards,\n{{sender_name}}',
      s3: 'Still interested in GetHome Services, {{business_name}}?',
      b3: 'Hello {{contact_name}},\n\nIt has been a little while since I first wrote about joining GetHome Services as a ' + what + ' provider. Customers in your area are already asking for ' + what + ' on GetHome, and registration is free to start: {{link}}\n\nIf the timing was not right before, this is a good moment to take another look. If you are not interested, reply or use the unsubscribe link below and we will stop.\n\nKind regards,\n{{sender_name}}',
      s2: 'Following up: GetHome Services for {{business_name}}',
      b2: 'Hello {{contact_name}},\n\nA quick follow-up on my earlier email about joining GetHome Services as a ' + what + ' provider. Registration is free to start and takes a few minutes: {{link}}\n\nIf you are not interested, reply or use the unsubscribe link below and we will stop.\n\nKind regards,\n{{sender_name}}',
    };
  }
  return {
    key: 'agents',
    s1: 'List your properties on GetHome, {{business_name}}',
    b1: 'Hello {{contact_name}},\n\nI am writing from GetHome, the Nigerian property marketplace that connects seekers with verified agents and agencies. We are inviting {{business_name}}{{in_location}} to list properties with us.\n\nRegister here: {{link}}\n\nIf this is not relevant to you, just reply or use the unsubscribe link below and we will not contact you again.\n\nKind regards,\n{{sender_name}}',
    s3: 'Still interested in listing on GetHome, {{business_name}}?',
    b3: 'Hello {{contact_name}},\n\nIt has been a little while since I first wrote about listing properties on GetHome. Seekers are searching for properties in your area every day, and registration takes only a few minutes: {{link}}\n\nIf the timing was not right before, this is a good moment to take another look. If this is not relevant, reply or use the unsubscribe link below and we will not contact you again.\n\nKind regards,\n{{sender_name}}',
    s2: 'Following up: GetHome for {{business_name}}',
    b2: 'Hello {{contact_name}},\n\nI am following up on my earlier email about listing properties on GetHome. You can register here: {{link}}\n\nIf this is not relevant, reply or use the unsubscribe link below and we will not contact you again.\n\nKind regards,\n{{sender_name}}',
  };
}

module.exports = function mountAutopilot(app, db, deps) {
  const { discovery, messaging, sendAdminEmail } = deps;
  const auth = createAuth(db);
  const manage = auth.requireRole('admin');
  const express = require('express');
  const router = express.Router();
  let running = false;

  async function getJson(key, dflt) {
    const { data } = await db.from('gx_settings').select('value').eq('key', key).maybeSingle();
    return (data && data.value) || dflt;
  }
  async function setJson(key, value, actor) {
    await db.from('gx_settings').upsert([{ key, value, updated_by: actor || 'autopilot', updated_at: new Date().toISOString() }], { onConflict: 'key' });
  }
  const loadCfg = async () => Object.assign({}, DEFAULTS, await getJson(KEY, {}));

  function cleanPlan(p, old) {
    const audience = String(p.audience || '');
    if (!AUDIENCES.includes(audience) && !ST.SERVICES[audience]) return { error: 'Unknown audience' };
    const state = clip(p.state, 60); if (!state) return { error: 'Every plan needs a state' };
    const id = (old && old.id) || ('p' + Math.random().toString(36).slice(2, 10));
    return { plan: { id, audience, state, city: clip(p.city, 60), daily_new: Math.min(Math.max(parseInt(p.daily_new) || 30, 5), 150), followups: Math.min(Math.max(p.followups === undefined || p.followups === '' ? 1 : parseInt(p.followups) || 0, 0), 2), followup_days: Math.min(Math.max(parseInt(p.followup_days) || 4, 1), 30), recheck_days: (() => { const v = p.recheck_days === undefined || p.recheck_days === '' || p.recheck_days === null ? 7 : parseInt(p.recheck_days) || 0; return v <= 0 ? 0 : Math.min(Math.max(v, 3), 30); })(), active: p.active !== false, campaign_id: (old && old.campaign_id) || null } };
  }
  const planLabel = (p) => (ST.SERVICES[p.audience] ? ST.SERVICES[p.audience].label : p.audience === 'both' ? 'Agents and agencies' : p.audience === 'agent' ? 'Individual agents' : 'Agencies') + ' in ' + (p.city ? p.city + ', ' : '') + p.state;

  function stepsFor(plan, inviteId, followId, checkId, retryId) {
    const n = plan.followups === undefined ? 1 : plan.followups, d = plan.followup_days || 4;
    const steps = [{ step: 1, channel: 'email', template_id: inviteId, delay_days: 0 }];
    for (let i = 0; i < n; i++) steps.push({ step: i + 2, channel: 'email', template_id: followId, delay_days: d });
    // One last check-in after a quiet spell, only if they still have not signed up (replies, opt-outs and sign-ups stop the sequence).
    if (plan.recheck_days > 0 && checkId) steps.push({ step: steps.length + 1, channel: 'email', template_id: checkId, delay_days: plan.recheck_days });
    if (retryId) steps.push({ step: steps.length + 1, channel: 'email', template_id: retryId, delay_days: RETRY_DAYS });
    return steps;
  }
  // Keep the sequence in step with the plan's follow-up settings (they can be changed at any time).
  async function syncSequence(plan, camp) {
    const { data: seq } = await db.from('gx_sequences').select('*').eq('id', camp.sequence_id).maybeSingle();
    if (!seq || !(seq.steps || []).length) return;
    const { data: tpls } = await db.from('gx_message_templates').select('id, name').in('id', seq.steps.map((x) => x.template_id));
    const nameOf = (id) => ((tpls || []).find((x) => x.id === id) || {}).name || '';
    const find = (re) => (seq.steps.find((x) => re.test(nameOf(x.template_id))) || {}).template_id || null;
    const first = seq.steps[0].template_id;
    const t = copyFor(plan.audience);
    const create = async (name, subject, body) => { const { data } = await db.from('gx_message_templates').insert([{ name, channel: 'email', prospect_type: null, subject, body, created_by: 'autopilot' }]).select().single(); return data && data.id; };
    let followId = find(/^Autopilot follow-up/), checkId = find(/^Autopilot check-in/);
    if (!followId && (plan.followups === undefined ? 1 : plan.followups) > 0) followId = await create('Autopilot follow-up: ' + t.key, t.s2, t.b2);
    if (!checkId && plan.recheck_days > 0) checkId = await create('Autopilot check-in: ' + t.key, t.s3, t.b3);
    let retryId = find(/^Autopilot retry/);
    if (!retryId) { const r = retryCopy(plan.audience); retryId = await create('Autopilot retry: ' + t.key, r.subject, r.body); }
    const want = stepsFor(plan, first, followId, checkId, retryId);
    if (JSON.stringify(want) !== JSON.stringify(seq.steps)) await db.from('gx_sequences').update({ steps: want, max_attempts: want.length }).eq('id', seq.id);
    // The sender never goes past the max_email_attempts setting (default 2), so raise it to fit this sequence.
    const { data: cap } = await db.from('gx_settings').select('value').eq('key', 'max_email_attempts').maybeSingle();
    if ((Number(cap && cap.value) || 2) < want.length) await setJson('max_email_attempts', want.length, 'autopilot');
    if (retryId) await reviveQuiet(camp, want[want.length - 1]);
  }

  // Sequences that finished before the 30-day retry existed (or ended one step short of it) are picked up again once.
  async function reviveQuiet(camp, retry) {
    const { data: done } = await db.from('gx_sequence_enrollments').select('id').eq('campaign_id', camp.id).eq('status', 'completed').lt('current_step', retry.step).limit(100);
    for (const en of done || []) {
      const { data: sent } = await db.from('gx_messages').select('sent_at, template_id').eq('enrollment_id', en.id).not('sent_at', 'is', null).order('sent_at', { ascending: false }).limit(10);
      if (!sent || !sent.length || sent.some((m) => m.template_id === retry.template_id)) continue;
      const due = Math.max(Date.now(), new Date(sent[0].sent_at).getTime() + retry.delay_days * 86400000);
      await db.from('gx_sequence_enrollments').update({ status: 'active', current_step: retry.step, next_send_at: new Date(due).toISOString() }).eq('id', en.id);
    }
  }

  // Earlier runs of agent plans also picked up movers, cleaners and other trades: stop what is still due to them.
  async function dropNonAgents(camp) {
    const { data: active } = await db.from('gx_sequence_enrollments').select('id, prospect_id').eq('campaign_id', camp.id).eq('status', 'active').limit(1000);
    let n = 0;
    for (let i = 0; i < (active || []).length; i += 100) {
      const part = active.slice(i, i + 100);
      const { data: ps } = await db.from('gx_prospects').select('id, category').in('id', part.map((e) => e.prospect_id));
      const wrong = new Set((ps || []).filter((p) => p.category && !AGENT_CATEGORIES.includes(p.category)).map((p) => p.id));
      for (const en of part.filter((e) => wrong.has(e.prospect_id))) {
        await db.from('gx_sequence_enrollments').update({ status: 'stopped', stop_reason: 'admin', next_send_at: null }).eq('id', en.id);
        await db.from('gx_messages').update({ status: 'cancelled', last_error: 'not an agent' }).eq('enrollment_id', en.id).in('status', ['draft', 'pending_approval', 'approved', 'queued']);
        n++;
      }
    }
    return n;
  }

  // Each plan gets its own templates, sequence (invite + one follow-up after 4 days) and campaign, created once.
  async function ensureCampaign(plan, cfg) {
    if (plan.campaign_id) {
      const { data } = await db.from('gx_recruit_campaigns').select('*').eq('id', plan.campaign_id).maybeSingle();
      if (data && data.status !== 'stopped') return data;
    }
    const t = copyFor(plan.audience);
    const mk = async (name, subject, body) => {
      const { data, error } = await db.from('gx_message_templates').insert([{ name, channel: 'email', prospect_type: null, subject, body, created_by: 'autopilot' }]).select().single();
      if (error) throw new Error('template: ' + error.message);
      return data;
    };
    const a = await mk('Autopilot invite: ' + t.key, t.s1, t.b1);
    const b = await mk('Autopilot follow-up: ' + t.key, t.s2, t.b2);
    const c = plan.recheck_days > 0 ? await mk('Autopilot check-in: ' + t.key, t.s3, t.b3) : null;
    const rc = retryCopy(plan.audience);
    const d = await mk('Autopilot retry: ' + t.key, rc.subject, rc.body);
    const steps = stepsFor(plan, a.id, b.id, c && c.id, d.id);
    const { data: seq, error: e2 } = await db.from('gx_sequences').insert([{ name: 'Autopilot: ' + t.key, steps, max_attempts: steps.length, created_by: 'autopilot' }]).select().single();
    if (e2) throw new Error('sequence: ' + e2.message);
    const row = { name: 'Autopilot: ' + planLabel(plan), channel: 'email', target_type: ST.SERVICES[plan.audience] ? 'agency' : plan.audience, state: plan.state, city: plan.city, sequence_id: seq.id, daily_send_limit: 100, approval_required: !cfg.auto_send, status: 'active', started_at: new Date().toISOString(), created_by: 'autopilot' };
    const { data: camp, error: e3 } = await db.from('gx_recruit_campaigns').insert([row]).select().single();
    if (e3) throw new Error('campaign: ' + e3.message);
    plan.campaign_id = camp.id;
    const all = await loadCfg(); const i = all.plans.findIndex((x) => x.id === plan.id);
    if (i >= 0) { all.plans[i].campaign_id = camp.id; await setJson(KEY, all); }
    return camp;
  }

  async function discoverFor(plan, log, totals) {
    const dayStart = new Date(Date.parse(lagosDay() + 'T00:00:00Z') - LAGOS).toISOString();
    const svc = ST.SERVICES[plan.audience] ? plan.audience : null;
    // Every source that is switched on (API key present), best data first; the web search and OpenStreetMap always run.
    const adapters = ['google_places', 'serper_maps', 'apollo', 'serper_web', 'web', 'osm'].filter((id) => discovery.adapters[id] && (!discovery.adapters[id].configured || discovery.adapters[id].configured()));
    for (const adapter of adapters) {
      const { data: jobs } = await db.from('gx_discovery_jobs').select('*').eq('adapter', adapter).gte('created_at', dayStart).order('created_at', { ascending: false }).limit(50);
      let job = (jobs || []).find((j) => j.params && j.params.autopilot === plan.id);
      if (job && !['queued', 'running'].includes(job.status)) continue; // done for today
      if (!job) {
        const d = await discovery.dailyRemaining();
        if (d.remaining <= 0) { log.push('Discovery limit reached for today'); return; }
        const params = { autopilot: plan.id, auto_qualify: true }; if (svc) params.service = svc;
        const { data, error } = await db.from('gx_discovery_jobs').insert([{ adapter, state: plan.state, city: plan.city, target: svc ? 'agency' : plan.audience, params, limit_count: plan.daily_new, created_by: 'autopilot' }]).select().single();
        if (error) { log.push('Could not start ' + adapter + ' search: ' + error.message); continue; }
        job = data;
      }
      const r = await discovery.runJob(job.id, 'autopilot');
      if (r.code === 200) totals.found += r.body.inserted || 0;
      if (r.code === 200) log.push(planLabel(plan) + ' (' + adapter + '): found ' + r.body.found + ', added ' + r.body.inserted);
      else log.push(planLabel(plan) + ' (' + adapter + '): ' + (r.body && r.body.error));
      if (r.code === 429) return;
    }
  }

  async function tick(force, actor) {
    if (running) return { skipped: 'already running' };
    running = true;
    const log = [], totals = { found: 0, enrolled: 0, prepared: 0, sent: 0, blocked: 0, failed: 0 };
    try {
      const cfg = await loadCfg();
      if (!force) {
        if (!cfg.enabled) return { skipped: 'off' };
        const h = lagosNow().getUTCHours();
        if (h < cfg.start_hour || h >= cfg.end_hour) return { skipped: 'outside hours' };
      }
      const plans = (cfg.plans || []).filter((p) => p.active !== false);
      if (!plans.length) { log.push('No active plans'); }
      const camps = [];
      for (const plan of plans) {
        try {
          const camp = await ensureCampaign(plan, cfg);
          if (camp.approval_required !== !cfg.auto_send) { await db.from('gx_recruit_campaigns').update({ approval_required: !cfg.auto_send }).eq('id', camp.id); camp.approval_required = !cfg.auto_send; }
          camps.push(camp);
          await syncSequence(plan, camp);
          if (!ST.SERVICES[plan.audience]) { const n = await dropNonAgents(camp); if (n) log.push(planLabel(plan) + ': stopped emails to ' + n + ' businesses that are not agents'); }
          await discoverFor(plan, log, totals);
          const svc = ST.SERVICES[plan.audience];
          const r = await messaging.enrollCore(camp, { state: plan.state, category: svc ? svc.category : undefined, categories: svc ? undefined : AGENT_CATEGORIES, fresh_only: true, limit: 50 }, 'autopilot');
          if (r.code === 200) { totals.enrolled += r.body.enrolled; if (r.body.enrolled) log.push(planLabel(plan) + ': ' + r.body.enrolled + ' prospects queued for email'); }
        } catch (e) { log.push(planLabel(plan) + ': ' + e.message); }
      }
      if (plans.length && discovery.findPhones) { try { const f = await discovery.findPhones(15, 'autopilot'); if (f.checked) log.push('Phone finder: checked ' + f.checked + ', found ' + f.found + ' phone numbers (' + f.remaining_without_phone + ' prospects still have none)'); } catch (e) { log.push('Phone finder failed: ' + e.message); } }
      for (const c of camps) { try { const r = await messaging.prepareCampaign(c, 100); totals.prepared += r.prepared; } catch (e) { log.push('Prepare failed: ' + e.message); } }
      if (cfg.auto_send) {
        if (!process.env.API_PUBLIC_URL && !process.env.RENDER_EXTERNAL_URL) log.push('Not sending: set API_PUBLIC_URL on the server so the unsubscribe link works');
        else {
          const host = (process.env.API_PUBLIC_URL || process.env.RENDER_EXTERNAL_URL).replace(/^https?:\/\//, '');
          const fakeReq = { protocol: 'https', get: () => host };
          const s = await messaging.processQueue(fakeReq, { max: Math.min(Math.max(Number(cfg.emails_per_run) || 20, 1), 100) });
          totals.sent = s.sent; totals.blocked = s.blocked; totals.failed = s.failed;
          if (s.sent || s.failed) log.push('Emails sent: ' + s.sent + (s.failed ? ', failed: ' + s.failed : ''));
          if (s.stopped_reason) log.push('Sending stopped: ' + s.stopped_reason + (s.last_error ? ' (' + s.last_error + ')' : ''));
        }
      } else if (totals.prepared) log.push(totals.prepared + ' emails waiting for your approval (Outreach > Pending approval)');
      const st = await getJson(STATUS_KEY, { runs: [], digest_day: null, day: null, day_totals: {} });
      const today = lagosDay();
      if (st.day !== today) { st.day = today; st.day_totals = {}; }
      Object.keys(totals).forEach((k) => { st.day_totals[k] = (st.day_totals[k] || 0) + totals[k]; });
      st.runs = [{ at: new Date().toISOString(), by: actor || 'schedule', totals, log }].concat(st.runs || []).slice(0, 30);
      if (!force && st.digest_day !== today && lagosNow().getUTCHours() >= cfg.end_hour - 1 && sendAdminEmail) {
        st.digest_day = today;
        const t = st.day_totals;
        try { await sendAdminEmail('Autopilot summary for ' + today, 'Prospects found: ' + (t.found || 0) + '\nQueued for email: ' + (t.enrolled || 0) + '\nEmails prepared: ' + (t.prepared || 0) + '\nEmails sent: ' + (t.sent || 0) + '\nBlocked by consent rules: ' + (t.blocked || 0) + '\nFailed: ' + (t.failed || 0) + (cfg.auto_send ? '' : '\n\nAuto-send is off, so prepared emails are waiting for your approval.')); } catch (e) { /* digest is best effort */ }
      }
      await setJson(STATUS_KEY, st);
      return { totals, log };
    } catch (e) {
      console.error('[autopilot]', e.message);
      return { error: e.message };
    } finally { running = false; }
  }

  router.get('/autopilot', manage, async (req, res) => {
    const cfg = await loadCfg();
    const st = await getJson(STATUS_KEY, { runs: [], day_totals: {} });
    const audiences = [{ id: 'agency', label: 'Real estate agencies' }, { id: 'agent', label: 'Individual agents' }, { id: 'both', label: 'Agents and agencies' }]
      .concat(ST.SERVICE_KEYS.map((k) => ({ id: k, label: ST.SERVICES[k].label })));
    res.json({ config: cfg, runs: st.runs || [], day: st.day, day_totals: st.day === lagosDay() ? st.day_totals || {} : {}, audiences, send_ready: !!(process.env.API_PUBLIC_URL || process.env.RENDER_EXTERNAL_URL) });
  });
  router.put('/autopilot', manage, async (req, res) => {
    try {
      const b = req.body || {}; const old = await loadCfg();
      const cfg = { enabled: b.enabled === true, auto_send: b.auto_send === true, start_hour: Math.min(Math.max(parseInt(b.start_hour), 0), 23), end_hour: Math.min(Math.max(parseInt(b.end_hour), 1), 24), emails_per_run: Math.min(Math.max(parseInt(b.emails_per_run) || 20, 1), 100), plans: [] };
      if (!Number.isFinite(cfg.start_hour)) cfg.start_hour = 8; if (!Number.isFinite(cfg.end_hour)) cfg.end_hour = 17;
      if (cfg.end_hour <= cfg.start_hour) return res.status(400).json({ error: 'The end hour must be after the start hour' });
      const list = Array.isArray(b.plans) ? b.plans.slice(0, 20) : [];
      for (const p of list) {
        const prev = (old.plans || []).find((x) => x.id === p.id);
        const r = cleanPlan(p, prev); if (r.error) return res.status(400).json({ error: r.error });
        cfg.plans.push(r.plan);
      }
      await setJson(KEY, cfg, (req.admin && (req.admin.email || req.admin.id)) || 'admin');
      res.json({ success: true, config: cfg });
    } catch (e) { res.status(500).json({ error: 'Could not save' }); }
  });
  router.post('/autopilot/run', manage, async (req, res) => {
    res.json(await tick(true, (req.admin && (req.admin.email || req.admin.id)) || 'admin'));
  });

  app.use('/api/growth', router);
  return { tick: () => tick(false) };
};
