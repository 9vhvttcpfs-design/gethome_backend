// Monthly goals with progress and pace, the "Today" list of what needs doing, and an optional morning email of it.
// Read-only apart from the targets and the email setting, both kept in gx_settings. Admin only.
'use strict';
const express = require('express');
const createAuth = require('../middleware/auth');

const LAGOS = 3600000; // Nigeria is UTC+1 all year
const DAY = 86400000;
const GOALS_KEY = 'marketing_goals';
const EMAIL_KEY = 'today_email';
const SHOW = 30;
const METRICS = [
  { key: 'customers', label: 'New customer signups' },
  { key: 'leads', label: 'New leads' },
  { key: 'agents', label: 'New agents and agencies' },
  { key: 'listings', label: 'New listings' },
  { key: 'paying_agents', label: 'Agents with an active subscription', total: true }, // a level to reach, not a monthly count
];

// The month and day on a Nigerian clock, with the matching UTC limits.
function calendar(now) {
  const local = new Date(now.getTime() + LAGOS);
  const y = local.getUTCFullYear(), m = local.getUTCMonth(), day = local.getUTCDate();
  const iso = (ms) => new Date(ms - LAGOS).toISOString();
  return {
    month: local.toISOString().slice(0, 7), today: local.toISOString().slice(0, 10), hour: local.getUTCHours(), day,
    days_in_month: new Date(Date.UTC(y, m + 1, 0)).getUTCDate(),
    monthStart: iso(Date.UTC(y, m, 1)), monthEnd: iso(Date.UTC(y, m + 1, 1)), todayEnd: iso(Date.UTC(y, m, day) + DAY),
  };
}

function progress(metric, actual, target, c) {
  const out = { key: metric.key, label: metric.label, total: !!metric.total, actual, target: target || null };
  if (!target) return out;
  const left = c.days_in_month - c.day + 1; // today still counts
  out.percent = Math.round((actual / target) * 100);
  out.to_go = Math.max(0, target - actual);
  if (metric.total) { out.on_track = actual >= target; return out; }
  out.expected_by_today = Math.round((target * c.day) / c.days_in_month);
  out.projected = Math.round((actual / c.day) * c.days_in_month);
  out.per_day_needed = Math.round((out.to_go / left) * 10) / 10;
  out.on_track = actual >= out.expected_by_today;
  return out;
}

module.exports = function mountGoals(app, db, deps) {
  deps = deps || {};
  const now = () => (deps.now ? deps.now() : new Date());
  const auth = createAuth(db);
  const router = express.Router();
  router.use(['/goals', '/today'], auth.requireAdmin);
  const fail = (res, e, tag) => { console.error('[goals/' + tag + ']', e.message || e); res.status(500).json({ error: 'Request failed' }); };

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
  const count = async (q) => { const { count: n, error } = await q; if (error) throw error; return n || 0; };
  const rows = async (q) => { const { data, error, count: n } = await q; if (error) throw error; return { list: data || [], total: n == null ? (data || []).length : n }; };
  async function setting(key) {
    const { data, error } = await db.from('gx_settings').select('value').eq('key', key).maybeSingle();
    if (error) throw error;
    return (data && data.value) || {};
  }
  async function saveSetting(key, value, actor) {
    const { error } = await db.from('gx_settings').upsert([{ key, value, updated_by: actor, updated_at: now().toISOString() }], { onConflict: 'key' });
    if (error) throw error;
  }
  const actorOf = (req) => (req.admin && (req.admin.email || req.admin.id)) || 'unknown';

  // A new month starts with the most recent earlier targets, so they only need setting once.
  function targetsFor(all, month) {
    const from = Object.keys(all).filter((k) => k <= month).sort().pop();
    return { values: (from && all[from]) || {}, from: from || null };
  }

  async function report() {
    const c = calendar(now());
    const made = (table) => db.from(table).select('id', { count: 'exact', head: true }).gte('created_at', c.monthStart).lt('created_at', c.monthEnd);
    const [customers, agents, leads, listings, agentRows, leadRows, saved] = await Promise.all([
      count(made('profiles').eq('role', 'customer')),
      count(made('profiles').eq('role', 'agent')),
      count(made('gx_leads')),
      count(made('properties').or('is_deleted.eq.false,is_deleted.is.null')),
      fetchAll(() => db.from('profiles').select('status, agent_type, subscription_tier, subscription_status, subscription_end, is_unlimited, unlimited_expires_at').eq('role', 'agent')),
      fetchAll(() => db.from('gx_leads').select('source, utm_source').gte('created_at', c.monthStart).lt('created_at', c.monthEnd)),
      setting(GOALS_KEY),
    ]);
    const actual = { customers, agents, leads, listings, paying_agents: agentRows.filter((a) => deps.isAgentSubActive(a, now())).length };
    const t = targetsFor(saved, c.month);
    const channels = {};
    leadRows.forEach((l) => { const k = l.utm_source || l.source || 'unknown'; channels[k] = (channels[k] || 0) + 1; });
    return {
      month: c.month, day: c.day, days_in_month: c.days_in_month, targets_from: t.from,
      metrics: METRICS.map((m) => progress(m, actual[m.key], t.values[m.key], c)),
      leads_by_channel: Object.entries(channels).sort((a, b) => b[1] - a[1]).map(([channel, total]) => ({ channel, total })),
    };
  }

  router.get('/goals', async (req, res) => {
    try { res.json(await report()); } catch (e) { fail(res, e, 'report'); }
  });

  router.put('/goals', async (req, res) => {
    try {
      const given = (req.body && req.body.targets) || {}, values = {};
      for (const m of METRICS) {
        const v = given[m.key];
        if (v === undefined || v === null || v === '') continue;
        const n = Number(v);
        if (!Number.isInteger(n) || n < 0 || n > 10000000) return res.status(400).json({ error: m.label + ': enter a whole number' });
        if (n) values[m.key] = n;
      }
      const all = await setting(GOALS_KEY);
      all[calendar(now()).month] = values;
      await saveSetting(GOALS_KEY, all, actorOf(req));
      res.json(await report());
    } catch (e) { fail(res, e, 'save'); }
  });

  async function todayList() {
    const c = calendar(now());
    const lead = 'id, name, phone, email, segment, source, utm_source, status, next_follow_up, created_at, do_not_contact';
    const exact = { count: 'exact' };
    const [fresh, due, prospects, posts, approvals] = await Promise.all([
      rows(db.from('gx_leads').select(lead, exact).eq('status', 'new').or('do_not_contact.eq.false,do_not_contact.is.null').order('created_at', { ascending: false }).limit(SHOW)),
      rows(db.from('gx_leads').select(lead, exact).lt('next_follow_up', c.todayEnd).not('status', 'in', '(new,converted,dead)').or('do_not_contact.eq.false,do_not_contact.is.null').order('next_follow_up', { ascending: true }).limit(SHOW)),
      rows(db.from('gx_prospects').select('id, name, agency_name, phone, email, stage, next_follow_up', exact).lt('next_follow_up', c.todayEnd).not('stage', 'in', '(subscribed,lost)').eq('do_not_contact', false).order('next_follow_up', { ascending: true }).limit(SHOW)),
      rows(db.from('gx_content_items').select('id, title, kind, platform, scheduled_for, status', exact).lt('scheduled_for', c.todayEnd).not('status', 'in', '(published,rejected)').order('scheduled_for', { ascending: true }).limit(SHOW)),
      count(db.from('gx_messages').select('id', { count: 'exact', head: true }).eq('status', 'pending_approval')),
    ]);
    return { date: c.today, new_leads: fresh, follow_ups: due, prospects, posts, messages_to_approve: approvals };
  }

  async function emailView() {
    const s = await setting(EMAIL_KEY);
    return { enabled: !!s.enabled, hour: s.hour || 8, last: s.last || null, ready: !!process.env.ADMIN_EMAIL };
  }

  router.get('/today', async (req, res) => {
    try { res.json(Object.assign(await todayList(), { email: await emailView() })); } catch (e) { fail(res, e, 'today'); }
  });

  router.put('/today/email', async (req, res) => {
    try {
      const enabled = !!(req.body && req.body.enabled === true), hour = Number(req.body && req.body.hour) || 8;
      if (!Number.isInteger(hour) || hour < 5 || hour > 20) return res.status(400).json({ error: 'Choose a time between 5am and 8pm' });
      const s = await setting(EMAIL_KEY);
      await saveSetting(EMAIL_KEY, { enabled, hour, last: s.last || null }, actorOf(req));
      res.json(await emailView());
    } catch (e) { fail(res, e, 'email'); }
  });

  // Names come from public forms, so anything that could act as markup or a link in the email is removed.
  const plain = (v) => String(v || '').replace(/[^\p{L}\p{M} '-]/gu, '').trim().slice(0, 40) || 'No name';
  function emailText(t, g) {
    const names = (list, of) => (list.length ? ': ' + list.slice(0, 5).map((x) => plain(of(x))).join(', ') : '');
    const lines = [
      'Today at GetHome (' + t.date + ')', '',
      'New leads not yet contacted: ' + t.new_leads.total + names(t.new_leads.list, (x) => x.name),
      'Lead follow-ups due: ' + t.follow_ups.total + names(t.follow_ups.list, (x) => x.name),
      'Agent follow-ups due: ' + t.prospects.total + names(t.prospects.list, (x) => x.name || x.agency_name),
      'Posts due: ' + t.posts.total,
      'Messages waiting for approval: ' + t.messages_to_approve,
    ];
    const set = g.metrics.filter((m) => m.target);
    if (set.length) lines.push('', 'Goals this month:', ...set.map((m) => m.label + ': ' + m.actual + ' of ' + m.target + (m.on_track ? ' (on track)' : ' (behind)')));
    lines.push('', 'Open Admin Tools, then Growth, then Today.');
    return lines.join('\n');
  }

  // Called every few minutes by the server; sends at most one email a day, from the chosen hour.
  let busy = false;
  async function runDaily() {
    if (busy || !process.env.ADMIN_EMAIL || !deps.sendAdminEmail) return;
    busy = true;
    try {
      const s = await setting(EMAIL_KEY), c = calendar(now());
      if (!s.enabled || c.hour < s.hour || s.last === c.today) return;
      const text = emailText(await todayList(), await report());
      // Recorded first, so a failure cannot turn into an email every ten minutes.
      await saveSetting(EMAIL_KEY, Object.assign({}, s, { last: c.today }), 'daily-email');
      await deps.sendAdminEmail('GetHome: your list for today', text);
    } catch (e) { console.error('[goals/daily]', e.message); }
    finally { busy = false; }
  }

  app.use('/api/growth', router);
  return { runDaily };
};

Object.assign(module.exports, { calendar, progress });
