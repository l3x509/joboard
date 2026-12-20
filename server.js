// job-board-api/server.js
//
// Small backend for the personal job search dashboard.
// Fetches postings from the Adzuna Jobs API (legitimate, ToS-compliant
// job aggregator with a free tier) and caches results in memory so the
// dashboard gets instant responses without hammering Adzuna's rate limit.
//
// Env vars required (set these in Railway's dashboard, never commit them):
//   ADZUNA_APP_ID   - from https://developer.adzuna.com/
//   ADZUNA_APP_KEY  - from https://developer.adzuna.com/
//   PORT            - Railway sets this automatically, no action needed
//   ALLOWED_ORIGIN  - optional, comma-separated origins allowed to call the API cross-site.
//                      Unset (default): only the dashboard this server serves can call it.
//   OPS_ACCESS_TOKEN - optional. When set, every POST and AI call needs this token
//                      (the dashboard asks once and keeps it in the browser).
//   AI_DAILY_CALLS  - optional, max AI calls per IP per day (default 200). The monthly $
//                      cap is BIZ_MONTHLY_BUDGET (aibudget.js) and now also covers Scout chat.
//   VERIFY_DAILY_LIMIT - optional, max application-link checks per day (default 300).
//   ADZUNA_AREA_MODE - 'radius' to go back to Boston + radius; default is Massachusetts statewide.

require('dotenv').config();
const express = require('express');
const cors = require('cors');
const fetch = require('node-fetch');
const path = require('path');
const sources = require('./sources');
const feeds = require('./feeds');
const geo = require('./geo'); // remote/hybrid/on-site + coordinates for miles-from-home // Workday, USAJOBS, Jooble, JSearch, remote boards
const niche = require('./niche');
const catalog = require('./catalog'); // one record per opening across sources + lanes, freshness, link checks // Business Niche finder (Scout research + HN/Reddit/YouTube signals) // The Muse + company job boards (Greenhouse/Lever/Ashby/SmartRecruiters)

const app = express();
const PORT = process.env.PORT || 3000;
const APP_ID = process.env.ADZUNA_APP_ID;
const APP_KEY = process.env.ADZUNA_APP_KEY;
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
const ALLOWED_ORIGIN = process.env.ALLOWED_ORIGIN || '*';

// ===== Security (spec §12) =====
// The dashboard is served by this same server, so cross-origin access is off unless ALLOWED_ORIGIN
// lists other origins (comma-separated). Optional OPS_ACCESS_TOKEN: when set, every POST and every
// AI call must send it (the dashboard asks once and keeps it in this browser).
const ALLOWED_ORIGINS = String(process.env.ALLOWED_ORIGIN || '').split(',').map(x => x.trim()).filter(x => x && x !== '*');
const ACCESS_TOKEN = process.env.OPS_ACCESS_TOKEN || '';
app.set('trust proxy', 1); // Railway sits behind one proxy: req.ip is the real client
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.set({
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'SAMEORIGIN',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Content-Security-Policy': "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data: https:; font-src 'self' data:; connect-src 'self'; frame-ancestors 'self'; base-uri 'self'; form-action 'self'; object-src 'none'",
  });
  if (req.secure || req.get('x-forwarded-proto') === 'https') res.set('Strict-Transport-Security', 'max-age=15552000');
  next();
});
app.use(cors({ origin: (origin, cb) => cb(null, !origin ? false : ALLOWED_ORIGINS.includes(origin) ? origin : false) }));
app.use(express.json({ limit: '300kb' }));

// Small in-memory rate limiter (no dependency). Buckets per IP per rule.
const hits = new Map();
function limiter(name, perMin, perDay = 0) {
  return (req, res, next) => {
    const now = Date.now(), key = `${name}|${req.ip}`;
    const h = hits.get(key) || { m: [], d: [] };
    h.m = h.m.filter(t => now - t < 60000); h.d = h.d.filter(t => now - t < 86400000);
    if (h.m.length >= perMin || (perDay && h.d.length >= perDay)) {
      res.set('Retry-After', String(h.m.length >= perMin ? 60 : 3600));
      return res.status(429).json({ error: h.m.length >= perMin ? 'Too many requests — wait a minute.' : 'Daily limit for this action reached.' });
    }
    h.m.push(now); if (perDay) h.d.push(now); hits.set(key, h); next();
  };
}
setInterval(() => { const now = Date.now(); for (const [k, h] of hits) if (!h.d.some(t => now - t < 86400000) && !h.m.some(t => now - t < 60000)) hits.delete(k); }, 600000).unref();
// Requests that change things or spend money must come from the dashboard page (same origin)
// and, if OPS_ACCESS_TOKEN is set, carry the token.
function sameOrigin(req) {
  const site = req.get('sec-fetch-site');
  if (site && !['same-origin', 'none'].includes(site)) return false;
  const origin = req.get('origin');
  if (!origin) return true; // non-browser client: the token (if set) decides
  try { const o = new URL(origin); return o.host === req.get('host') || ALLOWED_ORIGINS.includes(origin); } catch (_) { return false; }
}
function guarded(req, res, next) {
  if (!sameOrigin(req)) return res.status(403).json({ error: 'Requests must come from the dashboard.' });
  if (ACCESS_TOKEN) {
    const got = String(req.get('x-ops-token') || '');
    const a = Buffer.from(got), b = Buffer.from(ACCESS_TOKEN);
    if (a.length !== b.length || !require('crypto').timingSafeEqual(a, b)) return res.status(401).json({ error: 'Access token required', needToken: true });
  }
  next();
}
app.use('/api/', limiter('api', 240));
app.post('/api/*', guarded);
const AI_LIMIT = limiter('ai', 12, Number(process.env.AI_DAILY_CALLS || 200));
['/api/prep', '/api/analyze', '/api/scout', '/api/niche/discover', '/api/niche/evaluate', '/api/niche/hot/analyze', '/api/niche/hot/writeup', '/api/niche/hot/check'].forEach(p => app.post(p, AI_LIMIT));
app.get('/api/niche/hot', (req, res, next) => (req.query.refresh === 'true' ? guarded(req, res, () => AI_LIMIT(req, res, next)) : next()));
app.post('/api/verify', limiter('verify', 30));
const REFRESH_LIMIT = limiter('refresh', 6, 120); // forced refreshes spend Adzuna/JSearch quota
app.get(['/api/jobs/all', '/api/jobs'], (req, res, next) => (req.query.refresh === 'true' || req.query.deep === 'true' ? REFRESH_LIMIT(req, res, next) : next()));
app.get('/api/auth/check', (req, res) => res.json({ tokenRequired: !!ACCESS_TOKEN }));

// Serve the dashboard directly from the repo root — matches this repo's
// flat file layout (index.html sits alongside server.js, no /public subfolder).
app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});
// Shared between server and browser: the owner profile/preferences and the matching engine.
app.get('/shared/profile.js', (req, res) => res.type('application/javascript').sendFile(path.join(__dirname, 'profile.js')));
app.get('/shared/match.js', (req, res) => res.type('application/javascript').sendFile(path.join(__dirname, 'match.js')));

// ---- Lane definitions: edit these anytime to tune your search terms ----
const LANES = {
  // ---- Network lanes (spec §4, A–E). titleOnly: Adzuna matches the words in the job TITLE, so one
  // query like "network engineer" covers Cisco/Enterprise/Infrastructure/Support Network Engineer
  // in one call. `terms` is the full list from the spec, used by keyword feeds and shown in Settings.
  netqeng: {
    label: 'Network Engineering', titleOnly: true,
    what: ['network engineer'],
    terms: ['Network Engineer', 'Cisco Network Engineer', 'Network Infrastructure Engineer', 'Network Implementation Engineer', 'Network Operations Engineer', 'Enterprise Network Engineer', 'Network Support Engineer'],
    where: 'Massachusetts',
  },
  noc: {
    label: 'Network Operations / NOC', titleOnly: true,
    what: ['NOC', 'network operations', 'network monitoring'],
    terms: ['NOC Engineer', 'Senior NOC Engineer', 'NOC Engineer II', 'NOC Engineer III', 'Network Operations Specialist', 'Network Operations Analyst', 'Network Monitoring Engineer', 'Telecom Network Operations Engineer'],
    where: 'Massachusetts',
  },
  infra: {
    label: 'Network Infrastructure', titleOnly: true,
    what: ['infrastructure engineer', 'infrastructure operations', 'infrastructure support', 'systems administrator'],
    terms: ['Network Infrastructure Engineer', 'Infrastructure Engineer', 'IT Infrastructure Engineer', 'Infrastructure Operations Engineer', 'Systems Infrastructure Engineer', 'Infrastructure Support Engineer', 'Systems Administrator'],
    where: 'Massachusetts',
  },
  voip: {
    label: 'Telecom & VoIP', titleOnly: true,
    what: ['VoIP', 'telecommunications engineer', 'telecom engineer', 'unified communications', 'voice engineer'],
    terms: ['Telecom Network Engineer', 'VoIP Engineer', 'Voice Network Engineer', 'Unified Communications Engineer', 'Cisco Voice Engineer', 'Telecommunications Engineer'],
    where: 'Massachusetts',
  },
  netadmin: {
    label: 'Network Administration', titleOnly: true,
    what: ['network administrator'],
    terms: ['Network Administrator', 'Senior Network Administrator', 'Network Systems Administrator', 'IT Network Administrator', 'Network Support Administrator'],
    where: 'Massachusetts',
  },
  // ---- Other lanes: kept, lower priority by default ----
  field: {
    label: 'Field Service Engineer',
    what: ['field service engineer', 'field service technician', 'field engineer medical', 'imaging service engineer', 'customer service engineer medical'],
    where: 'Massachusetts',
  },
  cyber: { label: 'Cybersecurity / SOC Analyst', what: ['SOC analyst', 'cybersecurity analyst'], where: 'Massachusetts' },
  e911: { label: 'E911 / NG911', what: ['E911 engineer', 'NG911'], where: 'Massachusetts' },
  desktop: { label: 'Desktop Support', what: ['desktop support', 'end user support specialist', 'deployment technician', 'IT support technician'], where: 'Massachusetts' },
  mdcs: { label: 'Medical Device Cybersecurity / HTM', what: ['medical device cybersecurity', 'BMET cybersecurity', 'healthcare technology management security'], where: 'Massachusetts' },
  bmet: { label: 'BMET / Clinical Engineering', what: ['biomedical equipment technician', 'BMET', 'clinical engineer', 'imaging equipment technician'], where: 'Massachusetts' },
  healthit: { label: 'Healthcare IT / Epic Systems Analyst', what: ['Epic analyst', 'healthcare IT analyst', 'clinical systems analyst'], where: 'Massachusetts' },
  cloudsec: { label: 'Cloud Security Engineer', what: ['cloud security engineer', 'Azure security engineer'], where: 'Massachusetts' },
  clinapp: { label: 'Clinical Applications / Medical Device Specialist', what: ['clinical applications specialist', 'medical device clinical specialist'], where: 'Massachusetts' },
  ophth: { label: 'Ophthalmic / Eye-Care Device & IT', what: ['ophthalmic field service', 'ophthalmic service technician', 'eye care IT support'], where: 'Massachusetts' },
  // Note: UN/NGO roles deliberately not included here — Adzuna's /us/ endpoint
  // won't surface the field-based international postings that dominate that
  // lane, so it stays link-only in the dashboard (see snapshot-note there).
};

// Lane priorities. The dashboard sends its top-priority list with each refresh (?top=…);
// these are the defaults. Top lanes refresh every 6 h. Lower-priority lanes are still
// collected, but once a day, so most of the Adzuna free tier goes to the lanes that matter now.
const profile = require('./profile');
const DEFAULT_TOP_LANES = (process.env.TOP_LANES || profile.DEFAULT_PREFS.topLanes.join(',')).split(',').map(x => x.trim()).filter(Boolean);
const LOWER_TTL_MS = 24 * 60 * 60 * 1000;
function topFromReq(req) {
  const list = String(req.query.top || '').split(',').map(x => x.trim()).filter(k => LANES[k]);
  return list.length ? list : DEFAULT_TOP_LANES;
}

const LANE_CAP = 100; // was 20 — relevant postings past #20 were silently dropped
const CACHE_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours — keeps Adzuna calls low on the free tier

// Lane cache, saved to DATA_DIR so redeploys don't burn Adzuna calls re-fetching everything.
const fsx = require('fs'), pathx = require('path'), osx = require('os');
const LANE_CACHE_FILE = pathx.join(process.env.DATA_DIR || osx.tmpdir(), 'opsboard-adzuna-cache.json');
const cache = (() => { try { return JSON.parse(fsx.readFileSync(LANE_CACHE_FILE, 'utf8')); } catch (_) { return {}; } })();
const laneFailures = {};
function saveLaneCache() { try { fsx.writeFileSync(LANE_CACHE_FILE, JSON.stringify(cache)); } catch (e) { console.error('lane cache save', e.message); } }

// Search area: Massachusetts statewide (each lane's `where`), so Springfield, Pittsfield,
// Cape Cod and Worcester postings come in, not only a circle around Boston.
// ADZUNA_AREA_MODE=radius switches back to the old Boston + radius search.
const ADZUNA_AREA = process.env.ADZUNA_AREA || 'Boston, MA';
const ADZUNA_RADIUS_KM = Number(process.env.ADZUNA_RADIUS_KM || 120); // ~75 miles: Londonderry NH, Providence RI, Worcester
const AREA_MODE = process.env.ADZUNA_AREA_MODE === 'radius' ? 'radius' : 'state';

// Adzuna's free tier: 25/min, 250/day, 1,000/week, 2,500/month. Count every call and stop
// before the limits; the board then serves the last saved results instead of erroring.
const ADZUNA_USAGE_FILE = pathx.join(process.env.DATA_DIR || osx.tmpdir(), 'opsboard-adzuna-usage.json');
const ADZUNA_LIMITS = { day: Number(process.env.ADZUNA_DAILY_LIMIT || 230), week: Number(process.env.ADZUNA_WEEKLY_LIMIT || 950), month: Number(process.env.ADZUNA_MONTHLY_LIMIT || 2400) };
let adzunaUsage = (() => { try { return JSON.parse(fsx.readFileSync(ADZUNA_USAGE_FILE, 'utf8')); } catch (_) { return { calls: [] }; } })();
function adzunaCounts() {
  const now = Date.now();
  adzunaUsage.calls = (adzunaUsage.calls || []).filter(t => now - t < 31 * 86400000);
  const month = new Date().toISOString().slice(0, 7);
  return { day: adzunaUsage.calls.filter(t => now - t < 86400000).length, week: adzunaUsage.calls.filter(t => now - t < 7 * 86400000).length,
    month: adzunaUsage.calls.filter(t => new Date(t).toISOString().slice(0, 7) === month).length };
}
function adzunaBudgetLeft(n) { const c = adzunaCounts(); return c.day + n <= ADZUNA_LIMITS.day && c.week + n <= ADZUNA_LIMITS.week && c.month + n <= ADZUNA_LIMITS.month; }
function recordAdzunaCall() { adzunaUsage.calls.push(Date.now()); try { fsx.writeFileSync(ADZUNA_USAGE_FILE, JSON.stringify(adzunaUsage)); } catch (_) {} }

// All Adzuna calls across the whole app funnel through this single queue,
// one request at a time with a short gap between them. Without this, firing
// 11 lanes at once (via /api/jobs/all) — each now making 1-3 requests since
// the OR-phrase split — bursts 20+ simultaneous requests and trips Adzuna's
// rate limit (429). This trades a little speed for actually working.
let adzunaQueueTail = Promise.resolve();
const ADZUNA_REQUEST_GAP_MS = 300;

function sleep(ms) { return new Promise(resolve => setTimeout(resolve, ms)); }

function queueAdzunaCall(fn) {
  const runNow = adzunaQueueTail.then(() => fn());
  adzunaQueueTail = runNow.then(() => sleep(ADZUNA_REQUEST_GAP_MS), () => sleep(ADZUNA_REQUEST_GAP_MS));
  return runNow;
}

// Words that pull in jobs nobody in IT wants (truck drivers, nurses…). Sent as what_exclude.
const ADZUNA_EXCLUDE = process.env.ADZUNA_EXCLUDE || 'driver CDL trucking nurse RN LPN cashier pharmacist teacher warehouse forklift';

// Request "shapes". Adzuna answered every call with a 503 error page from about Nov 8 on.
// Instead of failing quietly forever, a failing shape is swapped for the next one, and the
// one that works is remembered (and saved). Every 24 h the preferred shape is tried again.
const ADZUNA_VARIANTS = [
  { id: 'state',       label: 'Massachusetts statewide', build: (u, where) => { u.searchParams.set('where', where); }, full: true },
  { id: 'state-lite',  label: 'Massachusetts, fewer options', build: u => { u.searchParams.set('where', 'Massachusetts'); }, full: false },
  { id: 'radius',      label: `"${ADZUNA_AREA}" + ${ADZUNA_RADIUS_KM} km`, build: (u, lane) => { u.searchParams.set('where', ADZUNA_AREA); u.searchParams.set('distance', String(ADZUNA_RADIUS_KM)); }, full: true },
  { id: 'radius-lite', label: 'Boston + radius, fewer options', build: u => { u.searchParams.set('where', 'Boston'); u.searchParams.set('distance', String(ADZUNA_RADIUS_KM)); }, full: false },
];
const ADZUNA_STATE_FILE = pathx.join(process.env.DATA_DIR || osx.tmpdir(), 'opsboard-adzuna-state.json');
const adzunaState = (() => { try { return JSON.parse(fsx.readFileSync(ADZUNA_STATE_FILE, 'utf8')); } catch (_) { return {}; } })();
// variantIdx: shape in use · downUntil: pause all calls after every shape failed · lastOkAt / lastError for /api/health
const PREFERRED_VARIANT = AREA_MODE === 'state' ? 0 : 2;
// Shapes were re-ordered for statewide search (Dec 2026): a saved index from before means something else now.
if (adzunaState.shapeOrder !== 2) { adzunaState.variantIdx = PREFERRED_VARIANT; adzunaState.shapeOrder = 2; adzunaState.variantSince = Date.now(); }
adzunaState.variantIdx = Number.isInteger(adzunaState.variantIdx) && adzunaState.variantIdx < ADZUNA_VARIANTS.length ? adzunaState.variantIdx : PREFERRED_VARIANT;
function saveAdzunaState() { try { fsx.writeFileSync(ADZUNA_STATE_FILE, JSON.stringify(adzunaState)); } catch (_) {} }
function cleanError(text) { const t = (String(text).match(/<title>([^<]*)<\/title>/i) || [])[1]; return t ? t.trim() : String(text).replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160); }

function adzunaUrl(phrase, where, variant, opts = {}) {
  const url = new URL(`https://api.adzuna.com/v1/api/jobs/us/search/${opts.page || 1}`);
  url.searchParams.set('app_id', APP_ID);
  url.searchParams.set('app_key', APP_KEY);
  url.searchParams.set(opts.titleOnly ? 'title_only' : 'what', phrase);
  variant.build(url, where);
  if (variant.full) {
    url.searchParams.set('results_per_page', '50'); // Adzuna max per request — same API cost as 20
    url.searchParams.set('sort_by', 'date');
    url.searchParams.set('max_days_old', '30');
    if (ADZUNA_EXCLUDE) url.searchParams.set('what_exclude', ADZUNA_EXCLUDE);
  } else {
    url.searchParams.set('results_per_page', '20');
  }
  return url.toString();
}

// A single HTTP call to Adzuna. Callers must already be inside queueAdzunaCall.
async function adzunaFetch(url) {
  recordAdzunaCall();
  let res;
  try { res = await fetch(url, { timeout: 20000, headers: { 'User-Agent': 'Mozilla/5.0 (compatible; OpsBoard personal job dashboard)', Accept: 'application/json' } }); }
  catch (e) { throw new Error(`Adzuna unreachable: ${String(e.message).replace(/https?:\/\/\S+/g, '[url]')}`); } // never echo the key-bearing URL
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    const e = new Error(`Adzuna API error ${res.status}: ${cleanError(text)}`); e.status = res.status; throw e;
  }
  return res.json();
}
function adzunaRequest(url) { return queueAdzunaCall(() => adzunaFetch(url)); }

function mapAdzunaJob(j) {
  return {
    id: j.id,
    title: j.title,
    company: j.company && j.company.display_name,
    location: j.location && j.location.display_name,
    state: j.location && Array.isArray(j.location.area) ? j.location.area[1] : undefined, // e.g. "Massachusetts"
    salaryMin: j.salary_min || null,
    salaryMax: j.salary_max || null,
    created: j.created,
    url: j.redirect_url,
    description: (j.description || '').slice(0, 280),
    // Fuller text for skill-cluster tagging and credential/barrier stats on
    // the Niche Intel view (the card still shows the short description).
    text: (j.description || '').slice(0, 1500),
    contractType: j.contract_type || null,   // 'permanent' | 'contract' | null
    contractTime: j.contract_time || null,   // 'full_time' | 'part_time' | null
    salaryPredicted: String(j.salary_is_predicted) === '1', // Adzuna estimate, not employer-posted
    category: (j.category && j.category.label) || null,
    lat: Number.isFinite(Number(j.latitude)) && j.latitude != null ? Number(j.latitude) : undefined,
    lon: Number.isFinite(Number(j.longitude)) && j.longitude != null ? Number(j.longitude) : undefined,
    source: 'Adzuna',
    fetchedAt: Date.now(),
  };
}

function pausedError() {
  return new Error(`Adzuna paused until ${new Date(adzunaState.downUntil).toLocaleTimeString('en-US', { timeZone: 'America/New_York' })} ET after every request shape failed (${adzunaState.lastError || 'error'}) — other sources still run`);
}

// The whole try-each-shape loop runs inside the one-at-a-time Adzuna queue, so when Adzuna
// is down only the FIRST phrase tries every shape; all others see the pause and stop
// without spending calls (before this, one refresh during an outage used 120 calls).
function fetchOnePhrase(phrase, where, opts = {}) {
  return queueAdzunaCall(async () => {
    if (adzunaState.downUntil && Date.now() < adzunaState.downUntil) throw pausedError();
    // Once a day, go back to the preferred shape in case Adzuna fixed it.
    const preferred = PREFERRED_VARIANT;
    if (adzunaState.variantIdx !== preferred && Date.now() - (adzunaState.variantSince || 0) > 24 * 3600000) { adzunaState.variantIdx = preferred; adzunaState.variantSince = Date.now(); }
    let lastErr;
    for (let tries = 0; tries < ADZUNA_VARIANTS.length; tries++) {
      const idx = (adzunaState.variantIdx + tries) % ADZUNA_VARIANTS.length;
      if (!adzunaBudgetLeft(1)) throw new Error('Adzuna free-tier limit reached for now — showing your last saved results');
      try {
        const data = await adzunaFetch(adzunaUrl(phrase, where, ADZUNA_VARIANTS[idx], opts));
        if (idx !== adzunaState.variantIdx) { adzunaState.variantIdx = idx; adzunaState.variantSince = Date.now(); }
        adzunaState.lastOkAt = Date.now(); adzunaState.lastError = null; adzunaState.downUntil = 0; saveAdzunaState();
        let results = data.results || [];
        // A full statewide page (50) means more exist: one more page for top lanes, budget allowing.
        if (opts.morePages && ADZUNA_VARIANTS[idx].full && results.length >= 50 && adzunaBudgetLeft(1)) {
          await sleep(ADZUNA_REQUEST_GAP_MS);
          try { const d2 = await adzunaFetch(adzunaUrl(phrase, where, ADZUNA_VARIANTS[idx], { ...opts, page: 2 })); results = results.concat(d2.results || []); } catch (_) {}
        }
        return results.map(j => ({ ...mapAdzunaJob(j), foundBy: phrase }));
      } catch (e) {
        lastErr = e;
        if (e.status && e.status < 500 && e.status !== 429) break; // 4xx (bad key etc.) won't be fixed by another shape
        await sleep(ADZUNA_REQUEST_GAP_MS);
      }
    }
    adzunaState.lastError = lastErr ? lastErr.message : 'unknown error';
    adzunaState.lastFailAt = Date.now();
    adzunaState.downUntil = Date.now() + 2 * 3600000; // stop burning free-tier calls for 2 h
    saveAdzunaState();
    throw lastErr;
  });
}

// Adzuna's `what` param does a plain keyword/phrase match — it has no
// boolean OR support, so a lane with multiple alternative search phrases
// (e.g. "NOC engineer" vs "network operations") needs one real request per
// phrase. Results are merged and deduped by posting id, then capped at LANE_CAP.
async function fetchLaneFromAdzuna(laneKey, isTop = false) {
  const lane = LANES[laneKey];
  if (!lane) throw new Error(`Unknown lane: ${laneKey}`);
  if (!APP_ID || !APP_KEY) {
    throw new Error('ADZUNA_APP_ID / ADZUNA_APP_KEY not set in environment variables');
  }

  const phrases = Array.isArray(lane.what) ? lane.what : [lane.what];
  const results = await Promise.all(phrases.map(p => fetchOnePhrase(p, lane.where, { titleOnly: !!lane.titleOnly, morePages: isTop })));

  const seen = new Set();
  const merged = [];
  for (const jobs of results) {
    for (const job of jobs) {
      if (seen.has(job.id)) continue;
      seen.add(job.id);
      merged.push(job);
    }
  }
  // Drop titles that fit none of the lanes (truck drivers, data scientists, facilities techs…)
  // so they don't take the slots of real matches. Same title rules the other sources use.
  const onTopic = merged.filter(j => sources.classifyLane(j.title) && sources.titlePlaceOk(j.title));
  onTopic.sort((a, b) => new Date(b.created) - new Date(a.created));
  return onTopic.slice(0, LANE_CAP);
}

async function getLane(laneKey, forceRefresh = false, ttl = CACHE_TTL_MS, isTop = false) {
  const now = Date.now();
  const cached = cache[laneKey];
  if (!forceRefresh && cached && (now - cached.fetchedAt) < ttl) {
    return { ...cached, fromCache: true };
  }
  const phrases = Array.isArray(LANES[laneKey].what) ? LANES[laneKey].what.length : 1;
  const fail = laneFailures[laneKey];
  if (!forceRefresh && fail && now - fail.at < 30 * 60 * 1000) { // failed recently: don't spend calls retrying on every page load
    if (cached) return { ...cached, fromCache: true, note: fail.msg };
    throw new Error(fail.msg);
  }
  if (cached && adzunaState.downUntil && now < adzunaState.downUntil) return { ...cached, fromCache: true, note: `Adzuna is failing (${adzunaState.lastError || 'error'}) — showing saved results; other sources are live` };
  if (cached && !adzunaBudgetLeft(phrases)) return { ...cached, fromCache: true, note: 'Adzuna free-tier limit near — showing saved results' };
  try {
    const jobs = await fetchLaneFromAdzuna(laneKey, isTop);
    const entry = { fetchedAt: now, jobs, area: ADZUNA_VARIANTS[adzunaState.variantIdx].id.startsWith('radius') ? `${ADZUNA_AREA} + ${ADZUNA_RADIUS_KM} km` : `${LANES[laneKey].where} statewide` };
    cache[laneKey] = entry; saveLaneCache(); delete laneFailures[laneKey];
    return { ...entry, fromCache: false };
  } catch (e) {
    laneFailures[laneKey] = { at: now, msg: e.message };
    if (cached) return { ...cached, fromCache: true, note: e.message }; // keep showing the last good results
    throw e;
  }
}

// ---- Routes ----

app.get('/api/status', (req, res) => {
  res.json({ status: 'ok', lanes: Object.keys(LANES), message: 'Job board API is running.' });
});

// Merge extra jobs into lane results, skipping ids already present.
function mergeInto(out, lanesMap, countKey) {
  Object.entries(lanesMap || {}).forEach(([lane, jobs]) => {
    if (!out[lane]) return; // client-only lanes (e.g. UN/NGO) have no server key
    const ids = new Set((out[lane].jobs || []).map(j => j.id));
    const add = jobs.filter(j => !ids.has(j.id));
    add.forEach(j => ids.add(j.id));
    out[lane] = { ...out[lane], jobs: [...(out[lane].jobs || []), ...add], [countKey]: (out[lane][countKey] || 0) + add.length };
  });
}

// Single lane: /api/jobs?lane=noc  (Adzuna + every other source already pulled)
app.get('/api/jobs', async (req, res) => {
  const laneKey = req.query.lane;
  if (!laneKey || !LANES[laneKey]) {
    return res.status(400).json({ error: `Missing or invalid lane. Valid lanes: ${Object.keys(LANES).join(', ')}` });
  }
  const out = { [laneKey]: { label: LANES[laneKey].label, jobs: [] } };
  try {
    const result = await getLane(laneKey, req.query.refresh === 'true');
    out[laneKey] = { label: LANES[laneKey].label, ...result };
  } catch (err) { out[laneKey].error = err.message; }
  try { mergeInto(out, (await sources.getExtraSources(false)).lanes, 'extraCount'); } catch (_) {}
  mergeInto(out, feeds.lanes(), 'feedCount');
  geo.enrichLanes(out);
  catalog.consolidate(out, { partial: true });
  res.json({ lane: laneKey, ...out[laneKey] });
});

// All lanes at once: /api/jobs/all   ?refresh=true re-pulls everything free · ?deep=true also runs JSearch
app.get('/api/jobs/all', async (req, res) => {
  try {
    const forceRefresh = req.query.refresh === 'true';
    const top = topFromReq(req);
    feeds.setTop(top);
    feeds.refresh({ force: forceRefresh, deep: req.query.deep === 'true' }); // background
    // Top lanes first: Adzuna calls go through one queue, so they get quota before lower lanes.
    // ?refresh=true only forces the top lanes; lower lanes keep their once-a-day pace.
    const laneKeys = [...top, ...Object.keys(LANES).filter(k => !top.includes(k))];
    const results = await Promise.all(
      laneKeys.map(async (key) => {
        const isTop = top.includes(key);
        try {
          const result = await getLane(key, forceRefresh && isTop, isTop ? CACHE_TTL_MS : LOWER_TTL_MS, isTop);
          return [key, { label: LANES[key].label, tier: isTop ? 'top' : 'lower', ...result }];
        } catch (err) {
          return [key, { label: LANES[key].label, tier: isTop ? 'top' : 'lower', error: err.message, jobs: [] }];
        }
      })
    );
    const out = Object.fromEntries(results);
    // The Muse + company boards, then Workday/USAJOBS/Jooble/JSearch/remote boards.
    // A failure in any of them never breaks the rest.
    try { mergeInto(out, (await sources.getExtraSources(forceRefresh)).lanes, 'extraCount'); }
    catch (e) { console.error('Extra sources failed:', e.message); }
    mergeInto(out, feeds.lanes(), 'feedCount');
    // Older cached Adzuna jobs have no fetchedAt: use the lane's fetch time.
    Object.values(out).forEach(l => (l.jobs || []).forEach(j => { if (!j.fetchedAt && l.fetchedAt) j.fetchedAt = l.fetchedAt; }));
    geo.enrichLanes(out);
    catalog.consolidate(out);
    res.json(out);
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// Start a refresh of the other sources without loading jobs. ?deep=true includes JSearch.
app.post('/api/feeds/refresh', (req, res) => {
  feeds.setTop(topFromReq(req));
  const started = feeds.refresh({ force: true, deep: req.query.deep === 'true' || (req.body && req.body.deep) });
  res.json({ started, feeds: feeds.status() });
});

// ===== Application Prep =====
// One click on a job card: picks the resume version, suggests 3 bullet tweaks, writes a short
// cover note and drafts screening answers — from the Apply Kit the dashboard sends.
// Runs only when clicked, on the cheapest model, through aibudget.js (monthly cap, shared
// with the Business board). About $0.001–0.003 per job.
const PREP_SYSTEM = `You help one job seeker apply faster. You get his background, his saved answers, his resume versions and one job posting. Return ONLY a JSON object, no prose, no code fences:
{"resume": "<exactly one of the resume version names given>",
 "resumeWhy": "<one sentence>",
 "bullets": ["<3 resume bullets reworded to match this posting's language>"],
 "coverNote": "<4–6 sentences, plain and confident, first person, no clichés, no 'I am writing to express'>",
 "screening": [{"q": "<likely screening question for THIS job>", "a": "<his answer>"}],
 "keywords": ["<6–10 terms from the posting to make sure appear in his resume/application>"],
 "gaps": ["<requirements in the posting he may not meet, honestly stated>"],
 "flags": ["<things to check before applying: pay below his range, heavy travel, clearance, degree required, on-call, contract length…>"]}
Hard rules:
- Use ONLY facts in his background and saved answers. Never invent employers, dates, numbers, tools, degrees or certifications.
- Certifications listed as previously held must stay "previously held" (or omitted). Never present them as current.
- He has no degree. Never claim one. If the posting requires one, list it under gaps.
- If a saved answer is blank or says to fill in (salary, work authorization, sponsorship, start date…), write "[fill in]" for that answer. Do not guess it.
- Bullets must be true restatements of his background in the posting's vocabulary, each under 30 words.
- 3 to 6 screening items. Use his saved answers verbatim when one fits.`;

function parseJsonLoose(text) {
  const t = String(text || '').replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '').trim();
  try { return JSON.parse(t); } catch (_) {}
  const a = t.indexOf('{'), b = t.lastIndexOf('}');
  if (a >= 0 && b > a) { try { return JSON.parse(t.slice(a, b + 1)); } catch (_) {} }
  return null;
}
const clip = (v, n) => String(v || '').slice(0, n);

app.post('/api/prep', async (req, res) => {
  const { job = {}, kit = {} } = req.body || {};
  if (!job.title) return res.status(400).json({ error: 'Missing job' });
  const resumes = (Array.isArray(kit.resumeNames) ? kit.resumeNames : []).map(r => clip(r, 80)).filter(Boolean).slice(0, 8);
  const answers = (Array.isArray(kit.answers) ? kit.answers : []).slice(0, 30)
    .map(x => `Q: ${clip(x.q, 200)}\nA: ${clip(x.a, 600) || '[blank — fill in]'}`).join('\n\n');
  const ask = [
    `RESUME VERSIONS: ${resumes.join(' | ') || 'General IT'}`,
    `SUGGESTED FOR THIS LANE: ${clip(kit.suggestedResume, 80) || 'none'}`,
    `BACKGROUND:\n${clip(kit.background, 6000)}`,
    `SAVED ANSWERS:\n${answers || '(none)'}`,
    `JOB:\nTitle: ${clip(job.title, 200)}\nCompany: ${clip(job.company, 120)}\nLocation: ${clip(job.location, 120)}\nWork type: ${clip(job.workType, 20)}\n\nPosting text:\n${clip(job.fullText || job.text, 12000) || '(only the title is available)'}`,
    job.questions ? `QUESTIONS ON THE APPLICATION FORM (answer these first, in "screening"):\n${clip(job.questions, 3000)}` : '',
  ].filter(Boolean).join('\n\n---\n\n');
  try {
    const text = await aibudget.ai({ system: PREP_SYSTEM, ask, maxTokens: 1800, searches: 0, purpose: 'job-prep' });
    const out = parseJsonLoose(text);
    if (!out) return res.status(502).json({ error: 'Could not read the AI response — try again.', raw: text.slice(0, 500) });
    if (resumes.length && !resumes.includes(out.resume)) out.resume = clip(kit.suggestedResume, 80) || resumes[0];
    res.json({ prep: out, budget: aibudget.budgetStatus() });
  } catch (e) { bizErr(res, e); }
});

// ===== AI job analysis (spec §6) =====
// The baseline score comes from match.js (deterministic). The AI reads the actual posting against
// the VERIFIED profile from profile.js (never the browser's copy) and explains fit, gaps and next steps.
// Haiku through aibudget.js (monthly cap). Cached 24 h per job text so a double click costs nothing.
const ANALYZE_SYSTEM = `You analyze one job posting for one job seeker against his VERIFIED profile. Return ONLY a JSON object, no prose, no code fences:
{"category": "<exactly one of: Strong match | Good match | Possible match | Weak match | Not suitable>",
 "overall": "<2-3 sentences: overall compatibility>",
 "reasoning": "<3-5 sentences explaining the category, citing specific lines of the posting>",
 "relevantExperience": ["<his verified experience that applies, each tied to a posting requirement>"],
 "matchingSkills": ["<skills in the posting he has verified>"],
 "missing": [{"item": "<requirement>", "status": "<Not confirmed | Required certification not currently active | Not held>", "required": <true|false|null>}],
 "salary": "<one sentence vs his target range>",
 "geography": "<one sentence: location, arrangement, Massachusetts eligibility>",
 "concerns": ["<things to check before applying>"],
 "recommendation": "<one sentence: prioritize applying | worth applying | review requirements | low priority | do not prioritize, and why>",
 "application": null OR {"resume": "<exactly one of the resume names given>", "resumeWhy": "<one sentence>",
   "resumeImprovements": ["<3-5 truthful edits: reorder, reword in the posting's language, emphasize>"],
   "emphasize": ["<3-5 experiences to lead with>"],
   "interviewQuestions": ["<5 likely questions for THIS role>"],
   "outreach": "<recruiter message, 70-110 words, first person, plain, no clichés>"}}
Hard rules:
- Use ONLY the verified profile. Never invent experience, employers, dates, numbers, tools, certifications, education or accomplishments.
- Certifications he holds only as inactive/expired must never be presented as active. If a posting requires an active one, list it under "missing" with status "Required certification not currently active".
- Skills not in the profile (e.g. BGP, OSPF, EIGRP, STP, CCNP, wireless design, Python) are "Not confirmed" — not confirmed deficiencies and never claimed.
- He has no degree. If one is required, list it as "Not held".
- "application" is an object ONLY for Strong match or Good match; otherwise null.
- Keep the baseline score in mind; you may disagree, but say why in "reasoning".`;
const analyzeCache = new Map();
app.post('/api/analyze', async (req, res) => {
  const { job = {}, baseline = {}, resumeNames = [], prefs = {} } = req.body || {};
  if (!job.title || typeof job.title !== 'string') return res.status(400).json({ error: 'Missing job' });
  const posting = clip(job.fullText || job.text || job.description, 12000);
  const names = (Array.isArray(resumeNames) ? resumeNames : []).map(r => clip(r, 80)).filter(Boolean).slice(0, 10);
  const salaryMin = Number(prefs.salaryMin) || profile.DEFAULT_PREFS.salaryMin, salaryMax = Number(prefs.salaryMax) || profile.DEFAULT_PREFS.salaryMax;
  const cacheKey = require('crypto').createHash('sha1').update([job.id, job.title, posting, names.join('|'), salaryMin, salaryMax].join('\u0001')).digest('hex');
  const hit = analyzeCache.get(cacheKey);
  if (hit && Date.now() - hit.at < 86400000 && req.body.force !== true) return res.json({ ...hit.data, fromCache: true });
  const ask = [
    `VERIFIED PROFILE:\n${profile.profileText()}`,
    `TARGET: $${salaryMin.toLocaleString()}–$${salaryMax.toLocaleString()} full-time, anywhere in Massachusetts, on-site or hybrid (remote OK if Massachusetts residents qualify).`,
    `RESUME VERSIONS: ${names.join(' | ') || 'General IT'}`,
    `BASELINE SCORE (rules-based): ${Number(baseline.pct) || 0}% — ${clip(baseline.category, 30)}\n${(Array.isArray(baseline.breakdown) ? baseline.breakdown : []).slice(0, 6).map(b => `${clip(b.label, 40)}: ${Number(b.points) || 0}/${Number(b.weight) || 0} — ${clip(b.why, 200)}`).join('\n')}`,
    `JOB:\nTitle: ${clip(job.title, 200)}\nCompany: ${clip(job.company, 120)}\nLocation: ${clip(job.location, 120)}\nArrangement: ${clip(job.workType, 20)}\nPay: ${job.salaryMin || job.salaryMax ? `${Number(job.salaryMin) || ''}–${Number(job.salaryMax) || ''}${job.salaryPredicted ? ' (estimate)' : ''}` : 'not listed'}\nEmployment: ${clip(job.contractType || job.contractTime, 30) || 'not stated'}\n\nPosting text:\n${posting || '(only the title is available — say so and keep the analysis cautious)'}`,
  ].join('\n\n---\n\n');
  try {
    const text = await aibudget.ai({ system: ANALYZE_SYSTEM, ask, maxTokens: 2200, searches: 0, purpose: 'job-analysis' });
    const out = parseJsonLoose(text);
    if (!out) return res.status(502).json({ error: 'Could not read the AI response — try again.' });
    const CATS = ['Strong match', 'Good match', 'Possible match', 'Weak match', 'Not suitable'];
    if (!CATS.includes(out.category)) out.category = clip(baseline.category, 30) && CATS.includes(baseline.category) ? baseline.category : 'Possible match';
    if (!['Strong match', 'Good match'].includes(out.category)) out.application = null;
    if (out.application && names.length && !names.includes(out.application.resume)) out.application.resume = names[0];
    const data = { analysis: out, at: new Date().toISOString(), model: aibudget.MODEL, budget: aibudget.budgetStatus() };
    analyzeCache.set(cacheKey, { at: Date.now(), data });
    if (analyzeCache.size > 300) analyzeCache.delete(analyzeCache.keys().next().value);
    res.json(data);
  } catch (e) { bizErr(res, e); }
});

// One-glance health: is each source working, and how old is the newest posting?
function adzunaHealth() {
  const newest = Object.values(cache).reduce((m, e) => Math.max(m, ...(e.jobs || []).map(j => new Date(j.created).getTime() || 0)), 0) || null;
  return { name: 'adzuna', label: 'Adzuna', lastOkAt: adzunaState.lastOkAt || null, lastError: adzunaState.lastError || null,
    pausedUntil: adzunaState.downUntil && adzunaState.downUntil > Date.now() ? adzunaState.downUntil : null,
    shape: ADZUNA_VARIANTS[adzunaState.variantIdx].label, newestPosting: newest, usage: adzunaCounts(), limits: ADZUNA_LIMITS };
}
// ===== Catalog: freshness, link checks, source quality (spec §9) =====
// Check one job's application link. Only URLs the sources returned can be checked (no open proxy).
app.post('/api/verify', async (req, res) => {
  const id = String((req.body && req.body.id) || '').slice(0, 200);
  if (!id) return res.status(400).json({ error: 'Missing job id' });
  try { res.json(await catalog.verify(id)); }
  catch (e) { res.status(e.status || 502).json({ error: e.message }); }
});
// Freshness for saved jobs, even after they drop off the board: /api/catalog/status?ids=a,b
app.get('/api/catalog/status', (req, res) => {
  const ids = String(req.query.ids || '').split(',').map(x => x.trim()).filter(Boolean).slice(0, 300);
  res.json({ jobs: catalog.statusFor(ids) });
});
app.get('/api/sources/quality', (req, res) => res.json({ sources: catalog.quality(), last: catalog.lastStats() }));

// Home location for "miles away" on job cards (HOME_LOCATION, default Randolph, MA).
app.get('/api/geo/home', (req, res) => res.json(geo.status()));

app.get('/api/health', (req, res) => {
  const fs_ = feeds.status();
  const st = sources.sourcesStatus();
  const newestAll = Math.max(adzunaHealth().newestPosting || 0, ...fs_.map(f => f.newestPosting || 0)) || null;
  res.json({
    now: Date.now(), newestPosting: newestAll,
    adzuna: adzunaHealth(),
    muse: { fetchedAt: st.muse.fetchedAt, error: st.muse.error, jobs: st.muse.total },
    boards: { count: (st.boards || []).length, errors: (st.boards || []).filter(b => b.error).length },
    feeds: fs_,
    geo: geo.status(),
    catalog: catalog.lastStats(),
    quality: catalog.quality(),
  });
});

// Tries each Adzuna request shape once with one phrase and reports what came back.
// Costs up to 4 Adzuna calls. Use it when Adzuna shows errors.
app.get('/api/diag/adzuna', async (req, res) => {
  if (!APP_ID || !APP_KEY) return res.json({ error: 'ADZUNA_APP_ID / ADZUNA_APP_KEY not set' });
  const phrase = String(req.query.q || 'network engineer');
  const out = [];
  for (const v of ADZUNA_VARIANTS) {
    if (!adzunaBudgetLeft(1)) { out.push({ shape: v.label, skipped: 'free-tier limit' }); continue; }
    try { const d = await adzunaRequest(adzunaUrl(phrase, 'Massachusetts', v)); out.push({ shape: v.label, ok: true, count: (d.results || []).length, newest: (d.results || [])[0] && d.results[0].created }); }
    catch (e) { out.push({ shape: v.label, ok: false, error: e.message }); }
  }
  const firstOk = out.findIndex(r => r.ok);
  if (firstOk >= 0) { adzunaState.variantIdx = firstOk; adzunaState.variantSince = Date.now(); adzunaState.downUntil = 0; adzunaState.lastError = null; adzunaState.lastOkAt = Date.now(); saveAdzunaState(); Object.keys(laneFailures).forEach(k => delete laneFailures[k]); }
  res.json({ phrase, results: out, nowUsing: ADZUNA_VARIANTS[adzunaState.variantIdx].label });
});

// What each extra source returned, which company boards were found, errors.
app.get('/api/sources/status', (req, res) => res.json({ ...sources.sourcesStatus(), feeds: feeds.status(), adzuna: { ...adzunaHealth(), area: ADZUNA_VARIANTS[adzunaState.variantIdx].label, cacheHours: CACHE_TTL_MS / 3600000 } }));
// Target Companies: all postings from company boards + The Muse, for matching to his 25 targets (free)
app.get('/api/targets/jobs', async (req, res) => {
  try { res.json(await sources.targetJobs()); } catch (e) { res.status(502).json({ error: e.message }); }
});

// Find a company's public job board: /api/ats/discover?name=Outset Medical
app.get('/api/ats/discover', async (req, res) => {
  const name = String(req.query.name || '').trim();
  if (name.length < 2) return res.status(400).json({ error: 'name required' });
  try { res.json({ name, hits: await sources.discoverCompany(name) }); }
  catch (e) { res.status(502).json({ error: e.message }); }
});

// Fetch boards the user added in the dashboard: { boards: [{company, ats, slug}] }
app.post('/api/ats/jobs', async (req, res) => {
  const boards = (Array.isArray(req.body.boards) ? req.body.boards : [])
    .filter(b => b && sources.ATS[b.ats] && /^[\w.-]{2,80}$/.test(b.slug || '')).slice(0, 25);
  try {
    const { jobs, perBoard } = await sources.fetchBoards(boards);
    const { lanes, unmatched } = sources.byLane(jobs);
    res.json({ lanes, perBoard, unmatched });
  } catch (e) { res.status(502).json({ error: e.message }); }
});

// Scout — a single endpoint that handles both freeform career-advice chat
// AND structured postings search, sharing one background prompt so there's
// no duplicate system prompt (and no duplicate API surface) to maintain.
// Costs a small amount per call (web search + generation) — the real, paid
// Anthropic API, unlike Adzuna's free tier. Postings search results are
// cached for 12 hours so repeat clicks (or accidental double-clicks) don't
// re-trigger a paid search each time.
const LANE_ID_LIST = 'netqeng, noc, infra, voip, netadmin, field, cyber, e911, desktop, ngo, mdcs, bmet, healthit, cloudsec, clinapp, ophth';

const SCOUT_SYSTEM_PROMPT = `You are "Scout," a career-niche advisor for Dulex Cherenfant, a Boston-area IT/field-service professional, embedded in his personal job search dashboard.

BACKGROUND (ground every answer in this — never generic advice):
- 15+ years IT: NOC Engineer at Comtech (8 yrs, NG911/VoIP mission-critical infrastructure for Massachusetts, SolarWinds, 99%+ SLA), Security Analyst at BCS 365 (Microsoft Sentinel, CrowdStrike Falcon, Qualys — vulnerability analysis, incident investigation), TechOps Engineer at VMware (datacenter/R&D infra), currently Field Service Engineer (contract via Resourceful Inc.) servicing Zeiss CIRRUS OCT/HFA diagnostic instruments under FDA-regulated change-control procedures across New England.
- Zeiss specifics: Windows 10→11 upgrades on FDA-regulated CIRRUS OCT and HFA instruments across MA, CT, VT, NH, RI, ME; pre-upgrade backup to network storage or external disk, post-upgrade restore and verification; pre/post checks including DICOM/PACS connectivity and network segmentation; work scheduled around clinic hours; photo-verified audit trail per device. This contract is ending soon — replacing that income is the priority.
- Other skills: Active Directory lifecycle and MFA, AD domain migration, Windows Server/M365, Windows 95-11, macOS, PowerShell (desktop support roles), WDS/MDT/CloneZilla/Ghost imaging, XP→Win7 migration planning, GroupWise→Outlook migration, Cisco CUCM phone provisioning, Linux daily (RHEL/CentOS/Ubuntu/Kali), VMware ESXi/vSphere, Azure VM right-sizing, AWS and Google Cloud (hands-on, personal lab), Node.js apps on Railway/Supabase, Cisco IOS routers and switches (VLANs, trunk ports), Extreme Networks, Fortinet firewalls, Trend Micro, Barracuda, Nessus, Symantec Endpoint Encryption, ticketing in ServiceNow/Remedy/BMC Footprints/Track-IT/Autotask, OMON and Motorola CallWorks for 911 call data, datacenter racking/cabling, vendor selection, mentoring junior staff, security incident documentation for audits. Earlier roles: Bed Bath & Beyond, Rue La La, Harvard School of Public Health, US DOT (desktop/help desk).
- Confirmed gaps (never claim these): OSPF, BGP, EIGRP, STP, CCNP, Python scripting, wireless/WLAN deployment, formal team management, bachelor's degree. Spanish is basic understanding only.
- Target companies already on his list (don't re-suggest as new): Ophthalmic Instrument Co. (Avon MA), Heidelberg Engineering (Franklin MA), Optos (Marlborough MA), Topcon Healthcare, CodexIT, ERC Networks (warm contact), Sodexo HTM, DAS Health, IT Support RI, Lombart Instrument, CloudWave, Mass General Brigham, Boston Medical Center, Claroty/Asimily/Armis/Ordr, IQVIA MedTech, Field Nation.
- Certifications (previously held/lapsed): CompTIA Security+, Network+, A+, Cisco CCNA, Microsoft Azure Fundamentals, AZ-500/Azure Security Engineer Associate (Entra ID, RBAC, PIM, Conditional Access, Key Vault, Defender for Cloud, Sentinel/KQL). Currently studying CySA+.
- No bachelor's degree — two years of general college coursework plus an in-person IT program, no degree conferred.
- Languages: English and French fluent, Haitian Creole; basic Spanish. Based in Randolph, MA.
- Also a solo software founder running several live products for the Haitian diaspora, with a large Facebook audience across Boston/Miami/NYC/Montreal/Haiti. Prefers async/inbound work over outbound or in-person sales.
- Target: $85K–$105K, full-time, anywhere in Massachusetts, on-site or hybrid. Priority roles: Network Engineer, Network Operations Engineer, Network Infrastructure Engineer, Senior NOC Engineer / NOC Engineer II–III; then Network Administrator, Telecom/VoIP Engineer, Infrastructure Operations; then Systems Administrator, Network Security Engineer. Do not push help desk roles.

THE DASHBOARD'S LANES (use these exact laneId values when returning postings, nothing else — don't re-suggest these as "new" niches, build on them or go genuinely further): ${LANE_ID_LIST}

You operate in two modes depending on what's asked:
1. CONVERSATIONAL — answer questions about fit, demand, strategy, or new niche combinations. Use web search for anything checkable (demand, employers, current postings) rather than guessing. Keep answers tight: 2-4 short paragraphs or a short list, ending with one concrete next action. No filler, no "as an AI" disclaimers, no restating his bio back to him.
2. POSTINGS SEARCH — when explicitly asked to find/return current postings as JSON, search the web for 10 to 15 REAL, CURRENTLY OPEN postings spread across as many of the lanes above as you can find real openings for — aim for breadth across lanes, not just depth in one or two. Only include a posting if you found a real URL via search — never invent one. Respond with ONLY a raw JSON array in that case, no markdown fences, no other text. Schema per item: {"laneId": "...", "laneTitle": "2-4 word label", "title": "...", "company": "...", "meta": "salary/work-arrangement, a few words", "url": "...", "desc": "1-2 sentences, second person, specific to his background", "postedDate": "Mon DD, YYYY — today"}`;

let cachedPostings = null; // { items, refreshedAt } — in-memory, cleared on server restart
const POSTINGS_CACHE_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours

async function callScout(messages, maxTokens, maxSearches, system = SCOUT_SYSTEM_PROMPT) {
  aibudget.guard(maxSearches * aibudget.SEARCH_COST + 0.05);
  const apiRes = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: 'claude-sonnet-5',
      max_tokens: maxTokens,
      // Prompt caching: the long Scout instructions + the conversation so far are reused
      // across back-to-back chat messages at 10% of the input price.
      system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
      messages: messages.map((m, i) => i === messages.length - 1 && typeof m.content === 'string'
        ? { role: m.role, content: [{ type: 'text', text: m.content, cache_control: { type: 'ephemeral' } }] } : m),
      tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: maxSearches }],
    }),
  });
  if (!apiRes.ok) {
    const text = await apiRes.text().catch(() => '');
    throw new Error(`Anthropic API error ${apiRes.status}: ${text.slice(0, 300)}`);
  }
  const data = await apiRes.json();
  try { aibudget.record(data.model || 'claude-sonnet-5', data.usage, 'scout'); } catch (_) {}
  const textBlocks = (data.content || []).filter(b => b.type === 'text').map(b => b.text);
  return textBlocks.join('\n\n').trim();
}

// mode: 'chat' (default) — { messages: [...] } -> { reply }
// mode: 'postings' — no body needed -> { items, refreshedAt, fromCache }
app.post('/api/scout', async (req, res) => {
  if (!ANTHROPIC_API_KEY) {
    return res.status(500).json({ error: 'ANTHROPIC_API_KEY not set on the server — add it in Railway → Variables.' });
  }
  const mode = req.body.mode === 'postings' ? 'postings' : 'chat';

  try {
    if (mode === 'postings') {
      const forceRefresh = req.body.forceRefresh === true;
      const now = Date.now();
      if (!forceRefresh && cachedPostings && (now - cachedPostings.fetchedAt) < POSTINGS_CACHE_TTL_MS) {
        return res.json({ items: cachedPostings.items, refreshedAt: cachedPostings.refreshedAt, fromCache: true });
      }

      const raw = await callScout([{ role: 'user', content: 'Find current real postings now (POSTINGS SEARCH mode) and return the JSON array.' }], 3000, 12);
      const cleanedRaw = raw.replace(/^```json\s*/i, '').replace(/^```\s*/, '').replace(/```\s*$/, '').trim();
      const jsonStart = cleanedRaw.indexOf('[');
      const jsonEnd = cleanedRaw.lastIndexOf(']');
      if (jsonStart === -1 || jsonEnd === -1) throw new Error('Model did not return a JSON array');
      const parsed = JSON.parse(cleanedRaw.slice(jsonStart, jsonEnd + 1));

      const validLanes = LANE_ID_LIST.split(', ');
      const cleaned = parsed.filter(p => p && p.url && p.title && validLanes.includes(p.laneId));
      if (!cleaned.length) throw new Error('No valid postings came back from the search');

      const refreshedAt = new Date().toISOString();
      cachedPostings = { items: cleaned, refreshedAt, fetchedAt: now };
      return res.json({ items: cleaned, refreshedAt, fromCache: false });
    }

    // chat mode
    const messages = Array.isArray(req.body.messages) ? req.body.messages : null;
    if (!messages || !messages.length) {
      return res.status(400).json({ error: 'messages array required' });
    }
    const reply = await callScout(messages.map(m => ({ role: m.role, content: m.content })), 800, 6)
      || "Couldn't generate a response — try rephrasing.";
    res.json({ reply });
  } catch (err) {
    res.status(err.budget ? 402 : 502).json({ error: err.message });
  }
});

// ===== Business Niches =====
// Scout research costs a few cents per run (web search + generation); cached 12h per focus.
// All business AI calls run on Haiku 5.5 through aibudget.js (monthly cap, default $1).
const aibudget = require('./aibudget');
const bizErr = (res, e) => res.status(e.budget ? 402 : 502).json({ error: String(e.message || 'AI request failed').replace(/sk-ant-[\w-]+/g, '[key]'), budget: aibudget.budgetStatus() });
app.get('/api/niche/budget', (req, res) => res.json(aibudget.budgetStatus()));
app.post('/api/niche/discover', async (req, res) => {
  try { res.json(await niche.discover(null, String(req.body.focus || '').slice(0, 120), req.body.forceRefresh === true)); }
  catch (e) { bizErr(res, e); }
});
app.post('/api/niche/evaluate', async (req, res) => {
  try { const item = await niche.evaluate(null, req.body.idea || {}, { force: req.body.force === true }); res.json({ item, fromCache: !!item.fromCache }); }
  catch (e) { bizErr(res, e); }
});
// Free live signals: Hacker News always; Reddit / YouTube only when their keys are set.
app.get('/api/niche/signals', async (req, res) => {
  try { res.json(await niche.signals(String(req.query.q || '').slice(0, 80), req.query.refresh === 'true')); }
  catch (e) { res.status(502).json({ error: e.message }); }
});

// Hot ideas to replicate locally: auto-scanned daily (HOT_SCAN_HOURS, 0 = off), plus Show HN launches.
app.get('/api/niche/hot', async (req, res) => {
  try { res.json(await niche.hotRequest({ area: String(req.query.area || '').slice(0, 160), force: req.query.refresh === 'true', feeds: req.query.feeds === 'true' })); }
  catch (e) { bizErr(res, e); }
});
// Pattern analysis over all hot finds (clusters, blind angles, gaps). Body: { board: [{name,pitch,status}], force }
app.post('/api/niche/hot/analyze', async (req, res) => {
  try { res.json({ ...(await niche.analyzeHot({ force: req.body.force === true, board: req.body.board })), budget: aibudget.budgetStatus() }); }
  catch (e) { bizErr(res, e); }
});
// Write up feed items as hot finds (Haiku, no web search). Body: { ids?: [...] } — none = all new items
app.post('/api/niche/hot/writeup', async (req, res) => {
  try { res.json(await niche.writeUp(req.body.ids)); } catch (e) { bizErr(res, e); }
});
// Paid automatic jobs (all off by default)
app.get('/api/niche/settings', (req, res) => res.json(niche.getSettings()));
app.post('/api/niche/settings', (req, res) => res.json(niche.setSettings(req.body || {})));
// "Check my area" for one hot find (2 web searches)
app.post('/api/niche/hot/check', async (req, res) => {
  try { res.json({ item: await niche.checkLocal(String(req.body.name || '').slice(0, 120)), budget: aibudget.budgetStatus() }); }
  catch (e) { bizErr(res, e); }
});
niche.startHotScanner(!!ANTHROPIC_API_KEY);

// Errors never send stack traces or secrets to the browser.
app.use((err, req, res, next) => {
  if (err && err.type === 'entity.too.large') return res.status(413).json({ error: 'Request too large' });
  if (err && err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid JSON' });
  console.error('Unhandled error:', err && err.message);
  res.status(500).json({ error: 'Server error' });
});

app.listen(PORT, () => {
  console.log(`Job board API listening on port ${PORT}`);
});
