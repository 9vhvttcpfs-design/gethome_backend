// Extra prospect sources. Each one is optional and switches on when its API key is set on the server (Render env).
//   GOOGLE_PLACES_API_KEY  Google Maps business listings (name, phone, website, address)    - Places API (New)
//   SERPER_API_KEY         Google Maps and Google Search results through serper.dev (cheaper, no Google Cloud setup)
//   APOLLO_API_KEY         Apollo.io company search (coverage of Nigerian small businesses is thin)
//   HUNTER_API_KEY         Hunter.io: finds published business emails for a company website
// Every source feeds the same ingestion path as the others, so duplicates, consent, suppression and daily limits all apply.
// Candidates only carry what the source publicly lists; emails are read from the business's own website (robots.txt obeyed)
// or, when none is found there, from Hunter if configured. Check each provider's terms for how long its data may be stored.
'use strict';

const PAGE_CAP = 3;      // result pages per job (Google/Serper return up to ~20 per page)

module.exports = function registerSources(kit) {
  const { registerAdapter, safeFetch, crawlMany, catFor, ST, D } = kit;

  const phrase = (ctx) => {
    const svc = ST.SERVICES[(ctx.params || {}).service];
    if (svc) return svc.noun;
    return ctx.target === 'agent' ? 'real estate agents' : 'real estate agencies';
  };
  const where = (ctx) => [ctx.city, ctx.state].filter(Boolean).join(', ') + ', Nigeria';
  const json = async (url, opts, ctx, label) => {
    const r = await safeFetch(url, opts, Object.assign({ timeoutMs: 30000, maxBytes: 3000000, retries: 1 }, ctx.net));
    if (!r.ok) throw new Error(label + ' returned HTTP ' + r.status + (r.text ? ': ' + String(r.text).slice(0, 160) : ''));
    try { return JSON.parse(r.text); } catch (e) { throw new Error(label + ' sent an unreadable response'); }
  };
  const hostOf = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch (e) { return null; } };
  // Social pages and listing portals are not the business's own website, so they are not crawled for emails.
  const NOT_OWN_SITE = /(facebook|instagram|twitter|x|linkedin|tiktok|youtube|wa|t)\.(com|me)$|nigeriapropertycentre|propertypro|jiji|olist|google\.|yellowpages|businesslist/i;

  // Turns raw listings into candidates, reading each website for published emails and falling back to Hunter.
  async function toItems(listings, ctx, src) {
    const withSite = listings.filter((l) => l.website && !NOT_OWN_SITE.test(hostOf(l.website) || ''));
    const crawled = withSite.length ? await crawlMany(withSite.slice(0, 20).map((l) => ({ url: l.website, name: l.name, city: l.city })), ctx) : { items: [], notes: [] };
    const byHost = {}; crawled.items.forEach((i) => { byHost[hostOf(i.website)] = i; });
    const items = [];
    for (const l of listings) {
      const read = l.website ? byHost[hostOf(l.website)] : null;
      const contacts = (l.phone ? [{ channel: 'phone', value: l.phone, source_url: l.source_url }] : []).concat(read ? read.contacts : []);
      if (!contacts.some((c) => c.channel === 'email') && l.website && process.env.HUNTER_API_KEY && !NOT_OWN_SITE.test(hostOf(l.website) || '')) {
        try {
          const j = await json('https://api.hunter.io/v2/domain-search?limit=5&domain=' + encodeURIComponent(hostOf(l.website)) + '&api_key=' + encodeURIComponent(process.env.HUNTER_API_KEY), {}, ctx, 'Hunter');
          ((j.data && j.data.emails) || []).forEach((e) => { if (e.value && (e.confidence == null || e.confidence >= 60)) contacts.push({ channel: 'email', value: e.value, label: [e.first_name, e.last_name].filter(Boolean).join(' ') || null, source_url: 'https://hunter.io' }); });
        } catch (e) { /* Hunter is a bonus; keep the listing */ }
      }
      items.push({ name: l.name, category: catFor(ctx), state: ctx.state, city: l.city || ctx.city, website: l.website || null, source_url: l.source_url || l.website, contacts, raw: { from: src, address: l.address || null }, notes: 'Source: ' + src });
    }
    return { items, notes: crawled.notes };
  }

  // ---------------- Google Places (official) ----------------
  registerAdapter({
    id: 'google_places', label: 'Google Maps listings (Places API)', needs: 'GOOGLE_PLACES_API_KEY',
    configured: () => !!process.env.GOOGLE_PLACES_API_KEY,
    description: 'Businesses listed on Google Maps for the state or city you choose, with their phone number and website. Websites are then read for published emails.',
    limits: 'Billed per search by Google. Up to ' + PAGE_CAP + ' pages (about 60 businesses) per job.',
    async run(ctx) {
      if (!process.env.GOOGLE_PLACES_API_KEY) throw new Error('Add GOOGLE_PLACES_API_KEY on the server to use Google Maps listings.');
      if (!ctx.state && !ctx.city) throw new Error('Choose a state or city');
      const page = Number((ctx.params || {}).page) || 0, token = (ctx.params || {}).token || null;
      const body = { textQuery: phrase(ctx) + ' in ' + where(ctx), regionCode: 'NG', pageSize: 20 };
      if (token) body.pageToken = token;
      const j = await json('https://places.googleapis.com/v1/places:searchText', {
        method: 'POST', body: JSON.stringify(body),
        headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': process.env.GOOGLE_PLACES_API_KEY, 'X-Goog-FieldMask': 'places.displayName,places.formattedAddress,places.websiteUri,places.nationalPhoneNumber,places.internationalPhoneNumber,places.googleMapsUri,nextPageToken' },
      }, ctx, 'Google Places');
      const listings = (j.places || []).map((p) => ({ name: p.displayName && p.displayName.text, address: p.formattedAddress, website: p.websiteUri, phone: p.internationalPhoneNumber || p.nationalPhoneNumber, source_url: p.googleMapsUri })).filter((l) => l.name);
      const r = await toItems(listings, ctx, 'Google Maps');
      const next = j.nextPageToken || null;
      return { items: r.items, done: !next || page + 1 >= PAGE_CAP, params: { page: page + 1, token: next }, notes: r.notes.join('; ') };
    },
  });

  // ---------------- Serper.dev: Google Maps + Google Search ----------------
  registerAdapter({
    id: 'serper_maps', label: 'Google Maps through Serper', needs: 'SERPER_API_KEY',
    configured: () => !!process.env.SERPER_API_KEY,
    description: 'The same Google Maps business listings through serper.dev, which needs no Google Cloud account and is cheaper per search.',
    limits: 'Billed per search by Serper. Up to ' + PAGE_CAP + ' pages per job.',
    async run(ctx) {
      if (!process.env.SERPER_API_KEY) throw new Error('Add SERPER_API_KEY on the server to use this source.');
      if (!ctx.state && !ctx.city) throw new Error('Choose a state or city');
      const page = Number((ctx.params || {}).page) || 0;
      const j = await json('https://google.serper.dev/maps', { method: 'POST', body: JSON.stringify({ q: phrase(ctx) + ' in ' + where(ctx), gl: 'ng', page: page + 1 }), headers: { 'Content-Type': 'application/json', 'X-API-KEY': process.env.SERPER_API_KEY } }, ctx, 'Serper');
      const listings = (j.places || []).map((p) => ({ name: p.title, address: p.address, website: p.website, phone: p.phoneNumber, source_url: p.cid ? 'https://www.google.com/maps?cid=' + p.cid : null })).filter((l) => l.name);
      const r = await toItems(listings, ctx, 'Google Maps');
      return { items: r.items, done: !listings.length || page + 1 >= PAGE_CAP, params: { page: page + 1 }, notes: r.notes.join('; ') };
    },
  });

  registerAdapter({
    id: 'serper_web', label: 'Google Search through Serper', needs: 'SERPER_API_KEY',
    configured: () => !!process.env.SERPER_API_KEY,
    description: 'Google search results for the business type and place. Each result website is read for its public contact details. Finds businesses that are not on Google Maps.',
    limits: 'Billed per search by Serper. Up to ' + PAGE_CAP + ' pages per job. Directories and social networks are skipped.',
    async run(ctx) {
      if (!process.env.SERPER_API_KEY) throw new Error('Add SERPER_API_KEY on the server to use this source.');
      if (!ctx.state && !ctx.city) throw new Error('Choose a state or city');
      const page = Number((ctx.params || {}).page) || 0;
      const known = new Set(ctx.knownDomains || []);
      const j = await json('https://google.serper.dev/search', { method: 'POST', body: JSON.stringify({ q: phrase(ctx) + ' ' + where(ctx) + ' contact', gl: 'ng', num: 20, page: page + 1 }), headers: { 'Content-Type': 'application/json', 'X-API-KEY': process.env.SERPER_API_KEY } }, ctx, 'Serper');
      const seen = new Set();
      const listings = (j.organic || []).map((o) => ({ name: String(o.title || '').split(/ [-|–] /)[0].slice(0, 120), website: o.link, source_url: o.link })).filter((l) => {
        const h = hostOf(l.website); if (!h || seen.has(h) || known.has(h) || NOT_OWN_SITE.test(h)) return false; seen.add(h); return !!l.name;
      });
      const r = await toItems(listings, ctx, 'Google Search');
      return { items: r.items, done: !(j.organic || []).length || page + 1 >= PAGE_CAP, params: { page: page + 1 }, notes: r.notes.join('; ') };
    },
  });

  // ---------------- Apollo.io ----------------
  registerAdapter({
    id: 'apollo', label: 'Apollo.io companies', needs: 'APOLLO_API_KEY',
    configured: () => !!process.env.APOLLO_API_KEY,
    description: 'Companies from Apollo.io in the place you choose. Apollo has limited coverage of small Nigerian businesses, so use it alongside Google Maps. Only company details are pulled; no paid contact unlocks.',
    limits: 'Uses your Apollo plan. Up to ' + PAGE_CAP + ' pages per job.',
    async run(ctx) {
      if (!process.env.APOLLO_API_KEY) throw new Error('Add APOLLO_API_KEY on the server to use Apollo.');
      if (!ctx.state && !ctx.city) throw new Error('Choose a state or city');
      const page = Number((ctx.params || {}).page) || 0;
      const j = await json('https://api.apollo.io/api/v1/mixed_companies/search', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Api-Key': process.env.APOLLO_API_KEY, 'Cache-Control': 'no-cache' },
        body: JSON.stringify({ page: page + 1, per_page: 25, organization_locations: [where(ctx)], q_organization_keyword_tags: [phrase(ctx)] }),
      }, ctx, 'Apollo');
      const orgs = j.organizations || j.accounts || [];
      const listings = orgs.map((o) => ({ name: o.name, website: o.website_url, phone: o.primary_phone && (o.primary_phone.number || o.primary_phone), address: [o.city, o.state].filter(Boolean).join(', '), source_url: o.website_url || o.linkedin_url })).filter((l) => l.name);
      const r = await toItems(listings, ctx, 'Apollo.io');
      return { items: r.items, done: !orgs.length || page + 1 >= PAGE_CAP, params: { page: page + 1 }, notes: r.notes.join('; ') };
    },
  });
};
