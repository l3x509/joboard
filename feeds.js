// feeds.js
//
// Job sources beyond Adzuna and the Greenhouse/Lever/Ashby/SmartRecruiters boards
// in sources.js. Only documented or public, no-login endpoints:
//
//   No key needed (on by default)
//     - Workday career sites   {host}/wday/cxs/{tenant}/{site}/jobs  (hospitals + medtech)
//     - Remotive               remotive.com/api/remote-jobs            (remote)
//     - Himalayas              himalayas.app/jobs/api                  (remote)
//     - Jobicy                 jobicy.com/api/v2/remote-jobs           (remote, US)
//     - Remote OK              remoteok.com/api                        (remote)
//
//   Free key needed (off until the env var is set in Railway)
//     - USAJOBS   USAJOBS_API_KEY + USAJOBS_EMAIL   developer.usajobs.gov  (VA hospitals, federal IT)
//     - Jooble    JOOBLE_API_KEY                    jooble.org/api/about   (aggregates many job boards)
//     - JSearch   RAPIDAPI_KEY                      rapidapi.com → JSearch (Google for Jobs: LinkedIn,
//                 Indeed, Glassdoor, ZipRecruiter…). Free tier is small, so it ONLY runs when you
//                 click "Search everywhere" and stops at JSEARCH_MONTHLY_LIMIT calls.
//
// Every job comes out in the same shape as Adzuna jobs, is put in a lane by its TITLE
// (sources.classifyLane) and kept only if it is in New England or remote-US.
// Feeds refresh in the background; requests never wait on them.

const fetch = require('node-fetch');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { classifyLane, locationOk } = require('./sources');

const DATA_DIR = process.env.DATA_DIR || os.tmpdir();
const STATE_FILE = path.join(DATA_DIR, 'opsboard-feeds.json');
const UA = 'Mozilla/5.0 (compatible; OpsBoard personal job dashboard; single user)';
const HOUR = 3600000, DAY = 24 * HOUR;
const MAX_AGE_DAYS = 45;
const HOME = process.env.FEEDS_HOME || 'Massachusetts'; // statewide; every API below accepts a state name

// Search phrases per lane for the keyword-search feeds (USAJOBS, Jooble, JSearch).
const TERMS = {
  netqeng: ['network engineer', 'network infrastructure engineer', 'network support engineer'],
  noc: ['NOC engineer', 'network operations engineer', 'network operations analyst', 'network monitoring engineer'],
  infra: ['infrastructure engineer', 'infrastructure operations engineer', 'systems administrator'],
  voip: ['VoIP engineer', 'unified communications engineer', 'telecommunications engineer'],
  netadmin: ['network administrator'],
  field: ['field service engineer', 'field service technician', 'imaging service engineer'],
  cyber: ['SOC analyst', 'cybersecurity analyst'],
  e911: ['NG911 911 engineer'],
  desktop: ['desktop support technician', 'deployment technician'],
  mdcs: ['medical device cybersecurity'],
  bmet: ['biomedical equipment technician', 'clinical engineering technician'],
  healthit: ['Epic analyst', 'clinical systems analyst'],
  cloudsec: ['cloud security engineer'],
  clinapp: ['clinical applications specialist'],
  ophth: ['ophthalmic technician service'],
};

// Top-priority lanes (sent by the dashboard). Keyword feeds with a quota search these first,
// and JSearch searches ONLY these, so its small free quota goes where it matters.
let topLanes = (process.env.TOP_LANES || require('./profile').DEFAULT_PREFS.topLanes.join(',')).split(',').map(x => x.trim());
function setTop(list) { if (Array.isArray(list) && list.length) topLanes = list.filter(k => TERMS[k]); }
function termsInOrder(onlyTop = false) {
  const keys = [...topLanes, ...Object.keys(TERMS).filter(k => !topLanes.includes(k))];
  return (onlyTop ? topLanes : keys).filter(k => TERMS[k]).map(k => TERMS[k]);
}

// ---------------------------------------------------------------------------
// Persisted state: jobs per feed, status, call counters
// ---------------------------------------------------------------------------
const state = (() => { try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch (_) { return {}; } })();
state.feeds = state.feeds || {};
state.calls = state.calls || {};
function save() { try { fs.writeFileSync(STATE_FILE, JSON.stringify(state)); } catch (e) { console.error('feeds save', e.message); } }
function feed(name) { return (state.feeds[name] = state.feeds[name] || { jobs: [], fetchedAt: 0, okAt: 0, error: null, detail: null }); }
function countCall(name) { (state.calls[name] = state.calls[name] || []).push(Date.now()); state.calls[name] = state.calls[name].filter(t => Date.now() - t < 32 * DAY); }
function callsSince(name, ms) { return (state.calls[name] || []).filter(t => Date.now() - t < ms).length; }
function callsThisMonth(name) { const m = new Date().toISOString().slice(0, 7); return (state.calls[name] || []).filter(t => new Date(t).toISOString().slice(0, 7) === m).length; }

// One request at a time across all feeds, with a short gap. Polite and avoids bursts.
let tail = Promise.resolve();
function queued(fn, gap = 350) {
  const run = tail.then(fn);
  tail = run.then(() => new Promise(r => setTimeout(r, gap)), () => new Promise(r => setTimeout(r, gap)));
  return run;
}
async function http(url, opts = {}, gap = 350) {
  return queued(async () => {
    const res = await fetch(url, { timeout: 20000, ...opts, headers: { 'User-Agent': UA, Accept: 'application/json', ...(opts.headers || {}) } });
    const text = await res.text();
    if (!res.ok) {
      const title = (text.match(/<title>([^<]*)<\/title>/i) || [])[1];
      const e = new Error(`HTTP ${res.status}${title ? ` (${title.trim().slice(0, 80)})` : text ? `: ${text.replace(/\s+/g, ' ').slice(0, 120)}` : ''}`);
      e.status = res.status; throw e;
    }
    try { return JSON.parse(text); } catch (_) { throw new Error('Not JSON: ' + text.slice(0, 80)); }
  }, gap);
}

function strip(html) {
  return String(html || '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/\s+/g, ' ').trim();
}
function job({ id, title, company, location, created, url, text, source, salaryMin, salaryMax, contractType, lat, lon, remote }) {
  const plain = strip(text);
  return {
    id: String(id), title: strip(title), company: company || '', location: location || '',
    salaryMin: Number(salaryMin) || null, salaryMax: Number(salaryMax) || null,
    created: created || null, url, description: plain.slice(0, 280), text: plain.slice(0, 1500),
    contractType: contractType || null, contractTime: null, salaryPredicted: false, category: null, source,
    ...(Number.isFinite(Number(lat)) && lat !== null && lat !== '' ? { lat: Number(lat), lon: Number(lon) } : {}),
    ...(remote === true ? { remote: true } : {}),
  };
}
function fresh(j) {
  if (!j.created) return true;
  const t = new Date(j.created).getTime();
  return !Number.isFinite(t) || Date.now() - t < MAX_AGE_DAYS * DAY;
}
// Keep a job if it fits a lane by title and is in New England / remote-US.
function keep(j) { return j.url && classifyLane(j.title) && locationOk(j.location, j.title) && fresh(j); }

// ---------------------------------------------------------------------------
// Workday career sites (no key). Most big hospitals and device makers use Workday.
// Candidates are probed; ones that do not answer are reported in Sources and skipped.
// region 'ne' = every location is New England, so "3 Locations" postings are kept.
// ---------------------------------------------------------------------------
const WORKDAY = [
  { company: 'Mass General Brigham', host: 'massgeneralbrigham.wd1.myworkdayjobs.com', tenant: 'massgeneralbrigham', site: 'MGBExternal', region: 'ne' },
  { company: 'GE HealthCare', host: 'gehc.wd5.myworkdayjobs.com', tenant: 'gehc', site: 'GEHC_ExternalSite' },
  { company: 'Philips', host: 'philips.wd3.myworkdayjobs.com', tenant: 'philips', site: 'jobs-and-careers' },
  { company: 'Thermo Fisher Scientific', host: 'thermofisher.wd5.myworkdayjobs.com', tenant: 'thermofisher', site: 'ThermoFisherCareers' },
  { company: 'Medtronic', host: 'medtronic.wd1.myworkdayjobs.com', tenant: 'medtronic', site: 'MedtronicCareers' },
  { company: 'Stryker', host: 'stryker.wd1.myworkdayjobs.com', tenant: 'stryker', site: 'StrykerCareers' },
  { company: 'Baxter', host: 'baxter.wd1.myworkdayjobs.com', tenant: 'baxter', site: 'baxter' },
  { company: 'BD (Becton Dickinson)', host: 'bdx.wd1.myworkdayjobs.com', tenant: 'bdx', site: 'EXTERNAL_CAREER_SITE_USA' },
  { company: 'Abbott', host: 'abbott.wd5.myworkdayjobs.com', tenant: 'abbott', site: 'abbottcareers' },
  { company: 'Insulet', host: 'insulet.wd5.myworkdayjobs.com', tenant: 'insulet', site: 'insuletcareers' },
  { company: 'State Street', host: 'statestreet.wd1.myworkdayjobs.com', tenant: 'statestreet', site: 'Global' },
  { company: 'CVS Health', host: 'cvshealth.wd1.myworkdayjobs.com', tenant: 'cvshealth', site: 'CVS_Health_Careers' },
];
// Extra tenants without a code change: WORKDAY_EXTRA="Company|host|tenant|site|ne;Company2|..."
(process.env.WORKDAY_EXTRA || '').split(';').map(s => s.trim()).filter(Boolean).forEach(s => {
  const [company, host, tenant, site, region] = s.split('|').map(x => (x || '').trim());
  if (company && host && tenant && site) WORKDAY.push({ company, host, tenant, site, region: region || '' });
});
const WD_TERMS = ['network', 'infrastructure', 'NOC', 'telecom', 'field service', 'technician', 'security', 'IT support', 'systems administrator', 'Epic', 'biomedical', 'clinical engineer'];

function workdayPosted(s) {
  const t = String(s || '').toLowerCase();
  if (t.includes('today')) return new Date().toISOString();
  if (t.includes('yesterday')) return new Date(Date.now() - DAY).toISOString();
  const m = t.match(/(\d+)\+?\s*days?/);
  return m ? new Date(Date.now() - Number(m[1]) * DAY).toISOString() : null;
}
// Workday rate-limits fast callers (HTTP 429), so go slowly and back off once on 429.
async function workdaySearch(c, searchText, limit = 20) {
  const call = () => { countCall('workday'); return http(`https://${c.host}/wday/cxs/${c.tenant}/${c.site}/jobs`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'Accept-Language': 'en-US' },
    body: JSON.stringify({ appliedFacets: {}, limit, offset: 0, searchText }),
  }, 1500); };
  try { return await call(); }
  catch (e) { if (e.status !== 429) throw e; await new Promise(r => setTimeout(r, 20000)); return call(); }
}
async function fetchWorkday() {
  const out = [], perTenant = [];
  for (const c of WORKDAY) {
    const row = { company: c.company, host: c.host, site: c.site, ok: false, total: 0, kept: 0, error: null };
    try {
      const probe = await workdaySearch(c, '', 1);
      row.ok = true; row.total = probe.total || 0;
      const seen = new Set();
      for (const term of WD_TERMS) {
        let data;
        try { data = await workdaySearch(c, term, 20); } catch (e) { continue; }
        for (const p of data.jobPostings || []) {
          const key = p.externalPath; if (!key || seen.has(key)) continue; seen.add(key);
          const multi = /^\d+\s+locations?$/i.test(p.locationsText || '');
          const location = multi && c.region === 'ne' ? `${p.locationsText} (Massachusetts)` : (p.locationsText || '');
          const j = job({ id: `wd-${c.tenant}-${(p.bulletFields && p.bulletFields[0]) || key}`, title: p.title, company: c.company, location,
            created: workdayPosted(p.postedOn), url: `https://${c.host}/${c.site}${key}`, text: '', source: `${c.company} (Workday)` });
          if (keep(j)) { out.push(j); row.kept++; }
        }
      }
    } catch (e) { row.error = e.message; }
    perTenant.push(row);
  }
  return { jobs: out, detail: perTenant };
}

// ---------------------------------------------------------------------------
// USAJOBS (free key). Federal jobs: VA medical centers (biomed, IT), DHS, FAA…
// ---------------------------------------------------------------------------
async function fetchUsajobs() {
  const key = process.env.USAJOBS_API_KEY, email = process.env.USAJOBS_EMAIL;
  if (!key || !email) return { skipped: 'Set USAJOBS_API_KEY and USAJOBS_EMAIL (free at developer.usajobs.gov)' };
  const out = [];
  for (const phrases of termsInOrder()) {
    for (const phrase of phrases) {
      const u = new URL('https://data.usajobs.gov/api/search');
      u.searchParams.set('Keyword', phrase);
      u.searchParams.set('LocationName', HOME);
      u.searchParams.set('ResultsPerPage', '50');
      u.searchParams.set('DatePosted', '30');
      countCall('usajobs');
      const data = await http(u.toString(), { headers: { Host: 'data.usajobs.gov', 'User-Agent': email, 'Authorization-Key': key } });
      for (const it of ((data.SearchResult || {}).SearchResultItems || [])) {
        const d = it.MatchedObjectDescriptor || {};
        const pay = (d.PositionRemuneration || [])[0] || {};
        const yearly = pay.RateIntervalCode === 'PA';
        const where = (d.PositionLocation || [])[0] || {};
        out.push(job({ id: `usaj-${d.PositionID || it.MatchedObjectId}`, title: d.PositionTitle, company: d.OrganizationName || d.DepartmentName,
          location: d.PositionLocationDisplay, created: d.PublicationStartDate, url: d.PositionURI,
          text: ((d.UserArea || {}).Details || {}).JobSummary || d.QualificationSummary, source: 'USAJOBS',
          salaryMin: yearly ? pay.MinimumRange : null, salaryMax: yearly ? pay.MaximumRange : null,
          lat: where.Latitude, lon: where.Longitude, remote: /remote/i.test(where.LocationName || '') || undefined }));
      }
    }
  }
  return { jobs: out.filter(keep) };
}

// ---------------------------------------------------------------------------
// Jooble (free key). Aggregates thousands of job boards and career sites.
// ---------------------------------------------------------------------------
async function fetchJooble() {
  const key = process.env.JOOBLE_API_KEY;
  if (!key) return { skipped: 'Set JOOBLE_API_KEY (free at jooble.org/api/about)' };
  const dailyCap = Number(process.env.JOOBLE_DAILY_LIMIT || 60);
  const out = [];
  for (const phrases of termsInOrder()) {
    for (const phrase of phrases) {
      if (callsSince('jooble', DAY) >= dailyCap) break;
      countCall('jooble');
      const data = await http(`https://jooble.org/api/${encodeURIComponent(key)}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ keywords: phrase, location: HOME, page: '1', ResultOnPage: '50' }),
      });
      for (const j of data.jobs || []) {
        out.push(job({ id: `jooble-${j.id}`, title: j.title, company: j.company, location: j.location, created: j.updated,
          url: j.link, text: j.snippet, source: j.source ? `Jooble · ${j.source}` : 'Jooble' }));
      }
    }
  }
  out.forEach(j => { j.source = 'Jooble'; }); // one source name so it can be hidden as a group
  return { jobs: out.filter(keep) };
}

// ---------------------------------------------------------------------------
// JSearch on RapidAPI (free key, small quota). Google for Jobs results, which include
// LinkedIn, Indeed, Glassdoor, ZipRecruiter and company sites. On demand only.
// ---------------------------------------------------------------------------
async function fetchJsearch() {
  const key = process.env.RAPIDAPI_KEY;
  if (!key) return { skipped: 'Set RAPIDAPI_KEY and subscribe to JSearch (free plan) on rapidapi.com' };
  const cap = Number(process.env.JSEARCH_MONTHLY_LIMIT || 150);
  const out = [];
  let stopped = null;
  for (const phrases of termsInOrder(true)) {
    if (callsThisMonth('jsearch') >= cap) { stopped = `Monthly limit of ${cap} calls reached`; break; }
    const u = new URL('https://jsearch.p.rapidapi.com/search');
    u.searchParams.set('query', `${phrases.join(' OR ')} in ${HOME}`);
    u.searchParams.set('page', '1'); u.searchParams.set('num_pages', '1');
    u.searchParams.set('date_posted', 'week'); u.searchParams.set('country', 'us');
    countCall('jsearch');
    const data = await http(u.toString(), { headers: { 'X-RapidAPI-Key': key, 'X-RapidAPI-Host': 'jsearch.p.rapidapi.com' } });
    for (const j of data.data || []) {
      const loc = j.job_is_remote ? `Remote${j.job_country ? ', ' + j.job_country : ''}` : [j.job_city, j.job_state].filter(Boolean).join(', ');
      out.push(job({ id: `js-${j.job_id}`, title: j.job_title, company: j.employer_name, location: loc, created: j.job_posted_at_datetime_utc,
        url: j.job_apply_link || j.job_google_link, text: j.job_description, source: 'JSearch (Google Jobs)',
        lat: j.job_latitude, lon: j.job_longitude, remote: j.job_is_remote === true || undefined,
        salaryMin: j.job_salary_period === 'YEAR' ? j.job_min_salary : null, salaryMax: j.job_salary_period === 'YEAR' ? j.job_max_salary : null }));
    }
  }
  return { jobs: out.filter(keep), detail: { callsThisMonth: callsThisMonth('jsearch'), monthlyLimit: cap, stopped } };
}

// ---------------------------------------------------------------------------
// Remote job boards (no key). Location is prefixed "Remote" so remote-US filtering works.
// ---------------------------------------------------------------------------
const remoteLoc = loc => `Remote${loc ? ' — ' + loc : ''}`;
async function fetchRemotive() {
  const out = [];
  for (const q of ['category=devops', 'category=customer-support', 'search=security']) {
    countCall('remotive');
    const data = await http(`https://remotive.com/api/remote-jobs?${q}&limit=150`);
    for (const j of data.jobs || []) out.push(job({ id: `remotive-${j.id}`, title: j.title, company: j.company_name, location: remoteLoc(j.candidate_required_location),
      created: j.publication_date, url: j.url, text: j.description, remote: true, source: 'Remotive' }));
  }
  return { jobs: out.filter(keep) };
}
async function fetchHimalayas() {
  const out = [];
  for (let offset = 0; offset < 100; offset += 20) {
    countCall('himalayas');
    const data = await http(`https://himalayas.app/jobs/api?limit=20&offset=${offset}`);
    for (const j of data.jobs || []) {
      const where = (j.locationRestrictions || []).join(', ');
      if (where && !/united states|usa|\bus\b|north america|americas/i.test(where)) continue;
      out.push(job({ id: `himalayas-${j.guid || j.applicationLink}`, title: j.title, company: j.companyName, location: remoteLoc(where || 'Anywhere'),
        created: j.pubDate ? new Date(Number(j.pubDate) * (Number(j.pubDate) < 1e12 ? 1000 : 1)).toISOString() : null,
        url: j.applicationLink || j.guid, text: j.excerpt || j.description, remote: true, source: 'Himalayas', salaryMin: j.minSalary, salaryMax: j.maxSalary }));
    }
    if (!(data.jobs || []).length) break;
  }
  return { jobs: out.filter(keep) };
}
async function fetchJobicy() {
  countCall('jobicy');
  const data = await http('https://jobicy.com/api/v2/remote-jobs?count=100&geo=usa');
  return { jobs: (data.jobs || []).map(j => job({ id: `jobicy-${j.id}`, title: j.jobTitle, company: j.companyName, location: remoteLoc(j.jobGeo),
    created: j.pubDate, url: j.url, text: j.jobExcerpt || j.jobDescription, remote: true, source: 'Jobicy', salaryMin: j.annualSalaryMin, salaryMax: j.annualSalaryMax })).filter(keep) };
}
async function fetchRemoteOk() {
  countCall('remoteok');
  const data = await http('https://remoteok.com/api');
  return { jobs: (Array.isArray(data) ? data : []).filter(j => j && j.position).map(j => job({ id: `remoteok-${j.id}`, title: j.position, company: j.company,
    location: remoteLoc(j.location), created: j.date, url: j.url || j.apply_url, text: j.description, remote: true, source: 'Remote OK', salaryMin: j.salary_min, salaryMax: j.salary_max })).filter(keep) };
}

// ---------------------------------------------------------------------------
// Registry, refresh loop, and what server.js reads
// ---------------------------------------------------------------------------
const FEEDS = {
  workday:   { label: 'Company career sites (Workday)', fn: fetchWorkday, ttl: 12 * HOUR, note: 'Hospitals and device makers — no key' },
  usajobs:   { label: 'USAJOBS', fn: fetchUsajobs, ttl: 12 * HOUR, note: 'Federal jobs incl. VA hospitals — free key' },
  jooble:    { label: 'Jooble', fn: fetchJooble, ttl: 12 * HOUR, note: 'Aggregates many job boards — free key' },
  jsearch:   { label: 'JSearch (Google Jobs)', fn: fetchJsearch, ttl: 7 * DAY, onDemand: true, note: 'LinkedIn, Indeed, Glassdoor, ZipRecruiter via Google Jobs — free key, runs only when you click Search everywhere' },
  remotive:  { label: 'Remotive', fn: fetchRemotive, ttl: 24 * HOUR, note: 'Remote jobs — no key' },
  himalayas: { label: 'Himalayas', fn: fetchHimalayas, ttl: 12 * HOUR, note: 'Remote jobs — no key' },
  jobicy:    { label: 'Jobicy', fn: fetchJobicy, ttl: 12 * HOUR, note: 'Remote US jobs — no key' },
  remoteok:  { label: 'Remote OK', fn: fetchRemoteOk, ttl: 12 * HOUR, note: 'Remote jobs — no key' },
};
const running = {};

async function runFeed(name) {
  if (running[name]) return running[name];
  const f = feed(name);
  running[name] = (async () => {
    try {
      const r = await FEEDS[name].fn();
      f.fetchedAt = Date.now();
      if (r.skipped) { f.error = null; f.skipped = r.skipped; f.jobs = []; }
      else { const ids = new Set(); f.jobs = (r.jobs || []).filter(j => !ids.has(j.id) && ids.add(j.id)); f.okAt = Date.now(); f.error = null; f.skipped = null; f.detail = r.detail || null; }
    } catch (e) {
      f.fetchedAt = Date.now(); f.error = e.message; // keep the last good jobs
    } finally { save(); delete running[name]; }
  })();
  return running[name];
}

// Start stale feeds in the background. deep=true also runs on-demand feeds (JSearch).
function refresh({ force = false, deep = false } = {}) {
  const started = [];
  for (const [name, def] of Object.entries(FEEDS)) {
    if (def.onDemand && !deep) continue;
    const f = feed(name);
    const due = force || deep && def.onDemand || Date.now() - f.fetchedAt > def.ttl;
    if (due && !running[name]) { runFeed(name); started.push(name); }
  }
  return started;
}

// All feed jobs grouped into lanes. Never waits on the network.
function lanes() {
  const out = {}, seen = new Set();
  for (const name of Object.keys(FEEDS)) {
    for (const j of feed(name).jobs || []) {
      if (seen.has(j.id)) continue; seen.add(j.id);
      const lane = classifyLane(j.title); if (!lane) continue;
      (out[lane] = out[lane] || []).push(j.fetchedAt ? j : { ...j, fetchedAt: feed(name).okAt || feed(name).fetchedAt || null });
    }
  }
  return out;
}

function status() {
  return Object.entries(FEEDS).map(([name, def]) => {
    const f = feed(name);
    const newest = (f.jobs || []).reduce((m, j) => Math.max(m, new Date(j.created || 0).getTime() || 0), 0) || null;
    return { name, label: def.label, note: def.note, onDemand: !!def.onDemand, running: !!running[name], jobs: (f.jobs || []).length,
      fetchedAt: f.fetchedAt || null, okAt: f.okAt || null, error: f.error, skipped: f.skipped || null, newestPosting: newest,
      calls24h: callsSince(name, DAY), detail: f.detail || null };
  });
}

// Background loop: check every 30 minutes which feeds are due.
setTimeout(() => refresh(), 15000);
setInterval(() => refresh(), 30 * 60 * 1000).unref();

module.exports = { refresh, lanes, status, runFeed, setTop, FEEDS };
