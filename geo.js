// geo.js
//
// Adds two things to every job before it goes to the dashboard:
//   workType  'remote' | 'hybrid' | 'onsite' | 'field' (travels a territory) — from title, location, text
//   lat, lon  where the job is, so the dashboard can show miles from home
//
// Coordinates come from the source when it has them (Adzuna, USAJOBS, JSearch).
// Otherwise the town ("Quincy, MA", "Boxborough, Middlesex County") is looked up once
// with OpenStreetMap Nominatim, inside a New England box, and cached on disk.
// Nominatim's usage policy is followed: one request per second, an identifying
// User-Agent, results cached, and a daily cap. Lookups run in the background;
// a job without coordinates yet just shows "distance unknown" until the next load.

const fetch = require('node-fetch');
const fs = require('fs');
const path = require('path');
const os = require('os');

const DATA_DIR = process.env.DATA_DIR || os.tmpdir();
const CACHE_FILE = path.join(DATA_DIR, 'opsboard-geo.json');
const UA = 'OpsBoard personal job dashboard (single user; github.com/l3x509/joboard)';
const DAILY_CAP = Number(process.env.GEOCODE_DAILY_LIMIT || 400);
const HOME_LABEL = process.env.HOME_LOCATION || 'Randolph, MA';
// Randolph, MA. Used until the lookup above confirms it (or if HOME_LOCATION is unset).
const HOME_FALLBACK = { lat: 42.1626, lon: -71.0412 };
// lon/lat box around New England plus a margin (Albany-ish to Down East Maine).
const VIEWBOX = '-74.0,47.6,-66.7,40.8';

const cache = (() => { try { return JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')); } catch (_) { return {}; } })();
cache.places = cache.places || {};
cache.calls = (cache.calls || []).filter(t => Date.now() - t < 86400000);
function save() { try { fs.writeFileSync(CACHE_FILE, JSON.stringify(cache)); } catch (_) {} }

// ---------------------------------------------------------------------------
// Remote / hybrid / on-site
// ---------------------------------------------------------------------------
// "Remote support" and "remote monitoring" are IT skills, not work arrangements, so
// plain "remote" only counts in the title or location. The text needs a clear phrase.
const REMOTE_HEAD = /\b(remote|work from home|wfh|telecommute|home[- ]based)\b/i; // not "virtual": VDI/virtualization titles
const REMOTE_TEXT = /\b(fully remote|100% remote|remote (position|role|job|opportunity|first|eligible)|this (is a|role is|position is) remote|work from home|work-from-home|telecommut\w+|remote[- ]based)\b/i;
const NOT_REMOTE = /\b(not (a )?remote|no remote|remote (work )?(is )?not (available|an option))\b/i;
const HYBRID = /\bhybrid\b(?! cloud| infrastructure| environment| it| network| identity| azure| aws)/i;
const HYBRID_TEXT = /\b(hybrid (schedule|work|role|position|model|arrangement)|\d\s*days? (per week |a week )?(in|on)[- ]?(the )?(office|site)|in[- ]office \d)\b/i;

// Field roles (GE, Philips…) are often listed as "Remote" because the engineer is home-based
// and drives a territory. That's travel work, not a desk at home, so it gets its own type.
const FIELD_ROLE = /\b(field (service|engineer|technician|support|application\w*)|service engineer|service technician|installation (engineer|technician)|on-?site (technician|engineer|support)|territory)\b/i;

function workType(j) {
  const head = `${j.title || ''} ${j.location || ''}`;
  const text = `${j.text || ''} ${j.description || ''}`;
  if (FIELD_ROLE.test(j.title || '') && !/\b(remote service|remote support engineer)\b/i.test(j.title || '')) return 'field';
  if (j.remote === true) return 'remote';
  if (HYBRID.test(head) || HYBRID_TEXT.test(text)) return 'hybrid';
  if (REMOTE_HEAD.test(head) && !NOT_REMOTE.test(text)) return 'remote';
  if (REMOTE_TEXT.test(text) && !NOT_REMOTE.test(text)) return 'remote';
  return 'onsite';
}

// ---------------------------------------------------------------------------
// Location conflicts
// ---------------------------------------------------------------------------
// Aggregators sometimes place a job by a word in its title: "Field Service Engineer - Boston"
// was listed in Boston while the posting says "Raleigh, North Carolina area". If the title or
// text names a place outside New England and names no New England place, the listed location
// is not trusted: the job gets locationConflict, no coordinates, and stays out of Today/Top Fit.
const OTHER_STATE_NAMES = 'alabama|alaska|arizona|arkansas|california|colorado|delaware|florida|georgia|hawaii|idaho|illinois|indiana|iowa|kansas|kentucky|louisiana|maryland|michigan|minnesota|mississippi|missouri|montana|nebraska|nevada|new jersey|new mexico|new york|north carolina|north dakota|ohio|oklahoma|oregon|pennsylvania|south carolina|south dakota|tennessee|texas|utah|virginia|west virginia|wisconsin|wyoming|puerto rico';
const OTHER_CITIES = 'raleigh|raliegh|durham|charlotte|greensboro|austin|dallas|houston|san antonio|fort worth|sacramento|san jose|san francisco|los angeles|san diego|seattle|denver|phoenix|atlanta|chicago|detroit|minneapolis|nashville|orlando|tampa|miami|philadelphia|pittsburgh|baltimore|columbus|cleveland|cincinnati|indianapolis|kansas city|st\\.? louis|salt lake city|las vegas|albuquerque|richmond|norfolk|jacksonville|louisville|memphis|milwaukee|omaha|tulsa|oklahoma city|boise|silicon valley|bay area|research triangle';
const PLACE_OUT_RE = new RegExp(`\\b(${OTHER_STATE_NAMES}|${OTHER_CITIES})\\b`, 'i');
// "Austin, TX" style. Codes are case-sensitive so words like "in, OR" don't count.
const CODE_OUT_RE = /\b[A-Z][a-zA-Z.]+(?: [A-Z][a-zA-Z.]+)*,\s*(AL|AK|AZ|AR|CA|CO|DE|FL|GA|HI|ID|IL|IN|IA|KS|KY|LA|MD|MI|MN|MS|MO|MT|NE|NV|NJ|NM|NY|NC|ND|OH|OK|OR|PA|SC|SD|TN|TX|UT|VA|WA|WV|WI|WY)\b/;
const LOCATED_IN_CODE_RE = /\b(located|based|onsite|on-site|work(?:ing)?) in (AL|AK|AZ|AR|CA|CO|FL|GA|IL|IN|KS|KY|LA|MD|MI|MN|MO|NC|NJ|NV|NY|OH|OK|OR|PA|SC|TN|TX|UT|VA|WA|WI)\b/;
const NE_TEXT_RE = /\b(massachusetts|rhode island|new hampshire|connecticut|maine|vermont|new england|boston|cambridge|quincy|worcester|springfield|lowell|providence|warwick|hartford|new haven|stamford|nashua|manchester, nh|portland, me|burlington, vt|cape cod)\b|,\s*(MA|RI|NH|CT|ME|VT)\b/i;

function locationConflict(j) {
  const text = `${j.title || ''} ${String(j.text || j.description || '').slice(0, 1500)}`;
  if (NE_TEXT_RE.test(text.replace(j.title || '', ''))) return null; // the text itself names a New England place
  const m = text.match(PLACE_OUT_RE) || text.match(CODE_OUT_RE) || text.match(LOCATED_IN_CODE_RE);
  if (!m) return null;
  const place = m[0].replace(/^(located|based|onsite|on-site|working|work) in /i, '');
  return place.replace(/\braliegh\b/i, 'Raleigh').replace(/\b\w/g, c => c.toUpperCase());
}

// ---------------------------------------------------------------------------
// Coordinates
// ---------------------------------------------------------------------------
const STATE = { massachusetts: 'MA', 'rhode island': 'RI', 'new hampshire': 'NH', connecticut: 'CT', maine: 'ME', vermont: 'VT' };
// Turns the many location styles into one lookup key, or null if it isn't a place.
function placeKey(loc) {
  let l = String(loc || '').split(/;|\|/)[0]
    .replace(/\b(united states( of america)?|usa|us)\b/ig, '')
    .replace(/\(.*?\)/g, '').replace(/\s+/g, ' ').replace(/[,\s-]+$/, '').trim();
  if (!l || /^(remote|anywhere|multiple|\d+\s+locations?|various|nationwide)/i.test(l) || /remote/i.test(l)) return null;
  Object.entries(STATE).forEach(([name, code]) => { l = l.replace(new RegExp(`\\b${name}\\b`, 'i'), code); });
  l = l.replace(/^(state of|commonwealth of)\s+/i, '');
  const parts = l.split(',').map(x => x.trim()).filter(Boolean);
  if (!parts.length) return null;
  if (parts.length === 1 && /^(ma|ri|nh|ct|me|vt|new england)$/i.test(parts[0])) return null; // whole state: no single point
  // "Boston, MA, US" → "boston, ma"; "Boxborough, Middlesex County" → "boxborough, middlesex county"
  return parts.slice(0, 2).join(', ').toLowerCase();
}

let queue = [], working = false;
function enqueue(key) {
  if (!key || key in cache.places || queue.includes(key)) return;
  queue.push(key);
  if (!working) work();
}
async function work() {
  working = true;
  while (queue.length) {
    cache.calls = cache.calls.filter(t => Date.now() - t < 86400000);
    if (cache.calls.length >= DAILY_CAP) break; // try the rest tomorrow
    const key = queue.shift();
    try {
      cache.calls.push(Date.now());
      let u;
      if (key.startsWith('rev:')) {
        // Which state a point is in (zoom 5 = state level). Key is coordinates rounded to ~1 km.
        const [lat, lon] = key.slice(4).split(',');
        u = new URL('https://nominatim.openstreetmap.org/reverse');
        u.searchParams.set('lat', lat); u.searchParams.set('lon', lon); u.searchParams.set('zoom', '5'); u.searchParams.set('format', 'jsonv2');
      } else {
        u = new URL('https://nominatim.openstreetmap.org/search');
        u.searchParams.set('q', key); u.searchParams.set('format', 'jsonv2'); u.searchParams.set('limit', '1'); u.searchParams.set('addressdetails', '1');
        u.searchParams.set('countrycodes', 'us'); u.searchParams.set('viewbox', VIEWBOX); u.searchParams.set('bounded', '1');
      }
      const r = await fetch(u.toString(), { timeout: 15000, headers: { 'User-Agent': UA, Accept: 'application/json' } });
      if (r.status === 429 || r.status >= 500) { queue.push(key); await sleep(60000); continue; }
      const d = r.ok ? await r.json() : (key.startsWith('rev:') ? {} : []);
      if (key.startsWith('rev:')) {
        cache.places[key] = d && d.address && d.address.state ? { state: stateCode(d.address.state) } : null;
      } else {
        // null = looked up, not in New England (or not a place). Not retried.
        cache.places[key] = d[0] ? { lat: Number(d[0].lat), lon: Number(d[0].lon), state: stateCode((d[0].address || {}).state) } : null;
      }
      save();
    } catch (_) { /* network blip: leave it for the next request */ }
    await sleep(1100); // Nominatim: max 1 request per second
  }
  working = false;
}
function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function coords(j) {
  if (Number.isFinite(j.lat) && Number.isFinite(j.lon)) return { lat: j.lat, lon: j.lon };
  const key = placeKey(j.location);
  if (!key) return null;
  if (key in cache.places) return cache.places[key];
  enqueue(key);
  return null;
}

// ---------------------------------------------------------------------------
// State of a job: from the location text, the source (Adzuna sends it), or the map
// ---------------------------------------------------------------------------
const STATE_NAMES = { alabama: 'AL', alaska: 'AK', arizona: 'AZ', arkansas: 'AR', california: 'CA', colorado: 'CO', connecticut: 'CT', delaware: 'DE', 'district of columbia': 'DC', florida: 'FL', georgia: 'GA', hawaii: 'HI', idaho: 'ID', illinois: 'IL', indiana: 'IN', iowa: 'IA', kansas: 'KS', kentucky: 'KY', louisiana: 'LA', maine: 'ME', maryland: 'MD', massachusetts: 'MA', michigan: 'MI', minnesota: 'MN', mississippi: 'MS', missouri: 'MO', montana: 'MT', nebraska: 'NE', nevada: 'NV', 'new hampshire': 'NH', 'new jersey': 'NJ', 'new mexico': 'NM', 'new york': 'NY', 'north carolina': 'NC', 'north dakota': 'ND', ohio: 'OH', oklahoma: 'OK', oregon: 'OR', pennsylvania: 'PA', 'rhode island': 'RI', 'south carolina': 'SC', 'south dakota': 'SD', tennessee: 'TN', texas: 'TX', utah: 'UT', vermont: 'VT', virginia: 'VA', washington: 'WA', 'west virginia': 'WV', wisconsin: 'WI', wyoming: 'WY', 'puerto rico': 'PR' };
const CODES = new Set(Object.values(STATE_NAMES));
function stateCode(name) { if (!name) return null; const n = String(name).trim(); if (CODES.has(n.toUpperCase()) && n.length === 2) return n.toUpperCase(); return STATE_NAMES[n.toLowerCase()] || null; }
// Counties that exist in only one New England state (Adzuna writes "Town, County").
const NE_COUNTY = { barnstable: 'MA', berkshire: 'MA', dukes: 'MA', hampden: 'MA', hampshire: 'MA', nantucket: 'MA', norfolk: 'MA', plymouth: 'MA', suffolk: 'MA', worcester: 'MA',
  fairfield: 'CT', hartford: 'CT', litchfield: 'CT', 'new haven': 'CT', 'new london': 'CT', tolland: 'CT',
  kent: 'RI', newport: 'RI', providence: 'RI',
  belknap: 'NH', carroll: 'NH', cheshire: 'NH', coos: 'NH', grafton: 'NH', hillsborough: 'NH', merrimack: 'NH', rockingham: 'NH', strafford: 'NH', sullivan: 'NH',
  addison: 'VT', bennington: 'VT', caledonia: 'VT', chittenden: 'VT', 'grand isle': 'VT', lamoille: 'VT', orleans: 'VT', rutland: 'VT', windsor: 'VT',
  androscoggin: 'ME', aroostook: 'ME', cumberland: 'ME', hancock: 'ME', kennebec: 'ME', knox: 'ME', lincoln: 'ME', oxford: 'ME', penobscot: 'ME', piscataquis: 'ME', sagadahoc: 'ME', somerset: 'ME', waldo: 'ME', york: 'ME' };
function stateFromText(loc) {
  const l = String(loc || '');
  const code = l.match(/,\s*([A-Z]{2})\b/); if (code && CODES.has(code[1])) return code[1];
  const name = l.toLowerCase().match(new RegExp(`\\b(${Object.keys(STATE_NAMES).sort((a, b) => b.length - a.length).join('|')})\\b`));
  if (name) return STATE_NAMES[name[1]];
  const county = l.toLowerCase().match(/,\s*([a-z ]+?) county\b/); if (county && NE_COUNTY[county[1].trim()]) return NE_COUNTY[county[1].trim()];
  return null;
}
function stateFromPoint(lat, lon) {
  const key = `rev:${Number(lat).toFixed(2)},${Number(lon).toFixed(2)}`;
  if (key in cache.places) return cache.places[key] ? cache.places[key].state : null;
  enqueue(key); return null;
}

// Mutates and returns the job list. Cheap: regexes plus a cache lookup per job.
function enrich(jobs) {
  for (const j of jobs || []) {
    j.workType = workType(j);
    const conflict = j.workType === 'remote' ? null : locationConflict(j);
    if (conflict) { j.locationConflict = conflict; delete j.lat; delete j.lon; delete j.state; normalizeLocation(j); continue; } // don't trust the listed place
    const c = j.workType === 'remote' ? null : coords(j);
    if (c) { j.lat = c.lat; j.lon = c.lon; }
    if (j.workType !== 'remote') {
      // Ambiguous counties (Middlesex: MA or CT; Bristol: MA or RI…) fall through to the map.
      j.state = stateCode(j.state) || stateFromText(j.location) || (c && c.state) || (c ? stateFromPoint(c.lat, c.lon) : null) || undefined;
    }
    normalizeLocation(j);
  }
  return jobs;
}
// ---------------------------------------------------------------------------
// Normalized location (spec §3): city, state, ZIP, arrangement, physically in Massachusetts?
// Never guesses MA: RI/NH/CT jobs keep their own state, and an unknown state stays unknown.
// ---------------------------------------------------------------------------
const MUST_LIVE_ELSEWHERE = /\b(must (reside|live|be located) in|residents of|only (open|available) to candidates in)\s+(?!(the )?(united states|us|usa|massachusetts|ma\b|new england))([A-Z][a-z]+)/;
function cityOf(loc) {
  const key = placeKey(loc);
  if (!key) return null;
  const first = key.split(',')[0].trim();
  if (!first || /county$/.test(first) || /^(ma|ri|nh|ct|me|vt)$/.test(first)) return null;
  return first.replace(/\b\w/g, c => c.toUpperCase());
}
function zipOf(j) {
  const m = String(j.location || '').match(/\b(\d{5})(?:-\d{4})?\b/) || String(j.zip || '').match(/\b(\d{5})\b/);
  return m ? m[1] : null;
}
// Remote jobs: is a Massachusetts-based employee allowed? 'yes' | 'no' | 'unknown'
function remoteForMA(j) {
  const text = `${j.location || ''} ${String(j.text || j.description || '').slice(0, 1500)}`;
  if (MUST_LIVE_ELSEWHERE.test(text)) return 'no';
  if (/\b(massachusetts|new england|\bma\b|northeast|east coast|eastern time|\best\b)/i.test(text)) return 'yes';
  if (/\b(united states|usa|us[- ]based|anywhere in the (us|u\.s\.)|nationwide|us remote)\b/i.test(text)) return 'yes';
  return 'unknown';
}
function normalizeLocation(j) {
  const arrangement = j.workType || workType(j);
  const loc = {
    city: j.locationConflict ? null : cityOf(j.location),
    state: j.state || null,
    zip: zipOf(j),
    arrangement,                                    // onsite | hybrid | remote | field
    inMA: !j.locationConflict && arrangement !== 'remote' && j.state === 'MA',
    stateKnown: !!j.state,
    remoteMA: arrangement === 'remote' ? remoteForMA(j) : null,
    conflict: j.locationConflict || null,
  };
  j.loc = loc;
  return loc;
}

function enrichLanes(out) { Object.values(out || {}).forEach(l => { if (l && Array.isArray(l.jobs)) enrich(l.jobs); }); return out; }

function home() {
  const key = placeKey(HOME_LABEL);
  const c = key && cache.places[key];
  if (key && !(key in cache.places)) enqueue(key);
  return { label: HOME_LABEL, ...(c || HOME_FALLBACK) };
}
function status() { return { home: home(), cachedPlaces: Object.keys(cache.places).length, queued: queue.length, callsToday: cache.calls.length, dailyCap: DAILY_CAP }; }

module.exports = { normalizeLocation, remoteForMA, enrich, enrichLanes, workType, placeKey, locationConflict, stateFromText, home, status };
