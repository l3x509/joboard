// catalog.js — one record per real opening, across every source and lane (spec §8, §9).
//
// consolidate(out) runs on every /api/jobs/all response:
//   1. Groups postings that are the same opening:
//        same source + same external id, OR the same direct application URL, OR
//        (different sources AND same normalized company + title + city).
//      Two postings from the SAME source with different ids are never merged, even with an
//      identical title, employer and city — those can be two real openings.
//   2. Keeps one record per group: the employer's own link when any source has it, the longest
//      description, employer-posted pay over estimates, the earliest posted date, and every source URL.
//   3. Puts that record in every lane its title fits (and every lane that found it), same id everywhere.
//   4. Tracks freshness: first discovered, last checked, verification result → status.
// The catalog file lives in DATA_DIR. If it is lost (redeploy without a volume), ids still stay
// stable because the record keeps the id of its first-seen member when that member is present.

const fs = require('fs');
const path = require('path');
const os = require('os');
const fetch = require('node-fetch');
const { classifyLanes } = require('./sources');

const FILE = path.join(process.env.DATA_DIR || os.tmpdir(), 'opsboard-catalog.json');
const DAY = 86400000;
const KEEP_DAYS = 75;
const store = (() => { try { return JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch (_) { return {}; } })();
store.idOf = store.idOf || {};     // "source:externalId" → canonical id
store.jobs = store.jobs || {};     // canonical id → { firstSeen, lastChecked, url, title, company, sources[], verify }
store.sources = store.sources || {}; // source → { runs: [batch ts], lastSuccess }
store.last = store.last || null;   // stats of the most recent consolidation
let dirty = false, saveTimer = null;
function save() {
  dirty = true;
  if (saveTimer) return;
  saveTimer = setTimeout(() => { saveTimer = null; if (!dirty) return; dirty = false; try { fs.writeFileSync(FILE, JSON.stringify(store)); } catch (e) { console.error('catalog save', e.message); } }, 2000);
}

// ---------- normalization ----------
const AGGREGATOR_HOST = /(^|\.)(adzuna|jooble|indeed|linkedin|glassdoor|ziprecruiter|simplyhired|careerbuilder|monster|talent|neuvoo|jobrapido|themuse|dice|snagajob|jobs2careers|lensa|remotive|himalayas|jobicy|remoteok|google)\./i;
function sourceFamily(src) {
  const s = String(src || 'Adzuna');
  const m = s.match(/\((Greenhouse|Lever|Ashby|SmartRecruiters|Workday)\)$/);
  return m ? `${s}` : s.split(' · ')[0];
}
function normCompany(c) {
  return String(c || '').toLowerCase().split('—')[0]
    .replace(/&/g, 'and')
    .replace(/\b(inc|llc|ltd|corp|corporation|co|company|incorporated|plc|lp|l\.p|usa|us|north america|americas|holdings|group)\b\.?/g, '')
    .replace(/[^a-z0-9]/g, '');
}
function normTitle(t) {
  return String(t || '').toLowerCase()
    .replace(/\(.*?\)|\[.*?\]/g, ' ')                       // "(Hybrid)", "[Req 12345]"
    .replace(/\s[-–|]\s.*$/, ' ')                            // "Network Engineer - Boston, MA"
    .replace(/\bsr\.?\b/g, 'senior').replace(/\bjr\.?\b/g, 'junior')
    .replace(/\b(iii)\b/g, '3').replace(/\b(ii)\b/g, '2').replace(/\b(i)\b/g, '1')
    .replace(/\b(remote|hybrid|on-?site|onsite|w2|c2c|contract|contract to hire|full[- ]time|part[- ]time|urgent|immediate(ly)?|hiring|now)\b/g, ' ')
    .replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
}
function normCity(j) {
  const c = (j.loc && j.loc.city) || String(j.location || '').split(',')[0];
  return String(c || '').toLowerCase().replace(/[^a-z]/g, '');
}
function urlKey(u) {
  try {
    const x = new URL(u);
    if (AGGREGATOR_HOST.test(x.hostname)) return null; // redirect links are unique per listing, not per opening
    const p = x.pathname.replace(/\/+$/, '').toLowerCase();
    if (p.length < 6) return null;
    const keepQ = ['gh_jid', 'jobid', 'job_id', 'id', 'jid', 'req'].map(k => x.searchParams.get(k)).filter(Boolean).join(',');
    return `${x.hostname.replace(/^www\./, '').toLowerCase()}${p}${keepQ ? '?' + keepQ : ''}`;
  } catch (_) { return null; }
}
function isDirect(u) { try { return !AGGREGATOR_HOST.test(new URL(u).hostname); } catch (_) { return false; } }
function dupKey(j) {
  const c = normCompany(j.company);
  if (!c || c === 'unknown' || c === 'unknowncompany' || c === 'confidential') return null;
  return `${c}|${normTitle(j.title)}|${normCity(j)}`;
}

// ---------- grouping ----------
function consolidate(out, opts = {}) {
  const now = Date.now();
  const all = [];
  Object.entries(out || {}).forEach(([lane, res]) => (res && Array.isArray(res.jobs) ? res.jobs : []).forEach(j => all.push({ j, lane })));
  const fetched = all.length;

  // Union-find over postings
  const parent = all.map((_, i) => i);
  const find = i => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  const union = (a, b) => { a = find(a); b = find(b); if (a !== b) parent[b] = a; };
  const byExt = new Map(), byUrl = new Map(), byKey = new Map();
  all.forEach(({ j }, i) => {
    const fam = sourceFamily(j.source);
    const ext = `${fam}:${j.id}`;
    if (byExt.has(ext)) union(byExt.get(ext), i); else byExt.set(ext, i);
    const uk = urlKey(j.url);
    if (uk) { if (byUrl.has(uk)) union(byUrl.get(uk), i); else byUrl.set(uk, i); }
    const k = dupKey(j);
    if (k) {
      const list = byKey.get(k) || [];
      // Merge only across different sources, and never into a group that already holds a
      // posting from this same source with this same key (that could be a second opening).
      const famOf = x => sourceFamily(all[x].j.source);
      const other = list.find(x => famOf(x) !== fam && !list.some(y => find(y) === find(x) && famOf(y) === fam && all[y].j.id !== j.id));
      if (other !== undefined) union(other, i);
      list.push(i); byKey.set(k, list);
    }
  });
  const groups = new Map();
  all.forEach((x, i) => { const r = find(i); if (!groups.has(r)) groups.set(r, []); groups.get(r).push(x); });

  const records = [];
  const srcStats = {};
  for (const members of groups.values()) {
    const uniqMembers = [];
    const seenExt = new Set();
    members.forEach(m => { const e = `${sourceFamily(m.j.source)}:${m.j.id}`; if (!seenExt.has(e)) { seenExt.add(e); uniqMembers.push(m); } });
    const families = new Set(uniqMembers.map(m => sourceFamily(m.j.source)));
    uniqMembers.forEach(m => {
      const s = srcStats[sourceFamily(m.j.source)] = srcStats[sourceFamily(m.j.source)] || { returned: 0, alsoElsewhere: 0, withSalary: 0, lastFetched: 0 };
      s.returned++; if (families.size > 1) s.alsoElsewhere++;
      if ((m.j.salaryMin || m.j.salaryMax) && !m.j.salaryPredicted) s.withSalary++;
      s.lastFetched = Math.max(s.lastFetched, m.j.fetchedAt || 0);
    });

    // Stable id: reuse the canonical id any member had before.
    let cid = null;
    for (const m of uniqMembers) { const e = `${sourceFamily(m.j.source)}:${m.j.id}`; if (store.idOf[e]) { cid = store.idOf[e]; break; } }
    const byText = [...uniqMembers].sort((a, b) => String(b.j.text || '').length - String(a.j.text || '').length);
    const direct = uniqMembers.find(m => isDirect(m.j.url));
    const primary = (cid && uniqMembers.find(m => String(m.j.id) === String(cid))) || direct || byText[0];
    if (!cid) cid = String(primary.j.id);
    uniqMembers.forEach(m => { store.idOf[`${sourceFamily(m.j.source)}:${m.j.id}`] = cid; });

    const posted = uniqMembers.find(m => (m.j.salaryMin || m.j.salaryMax) && !m.j.salaryPredicted);
    const est = uniqMembers.find(m => m.j.salaryMin || m.j.salaryMax);
    const pay = posted || est;
    const createdAll = uniqMembers.map(m => m.j.created).filter(Boolean).map(d => new Date(d).getTime()).filter(Number.isFinite);
    const lastChecked = Math.max(...uniqMembers.map(m => m.j.fetchedAt || 0)) || null;
    const longest = byText[0].j;
    const rec = {
      ...primary.j,
      id: cid,
      url: (direct || primary).j.url,
      text: longest.text || primary.j.text,
      description: longest.description || primary.j.description,
      salaryMin: pay ? pay.j.salaryMin : null, salaryMax: pay ? pay.j.salaryMax : null,
      salaryPredicted: pay ? !!pay.j.salaryPredicted : false,
      created: createdAll.length ? new Date(Math.min(...createdAll)).toISOString() : primary.j.created,
      sources: uniqMembers.map(m => ({ source: m.j.source || 'Adzuna', url: m.j.url, id: String(m.j.id) })),
      foundBy: [...new Set(uniqMembers.map(m => m.lane))],
      dupKey: dupKey(primary.j) || `id:${cid}`,
    };
    rec.lanes = [...new Set([...classifyLanes(rec.title), ...rec.foundBy])];
    // Location fields come from the primary; a conflict on ANY member wins (don't trust the listed place).
    const conflict = uniqMembers.find(m => m.j.locationConflict);
    if (conflict && !rec.locationConflict) { rec.locationConflict = conflict.j.locationConflict; rec.loc = conflict.j.loc; delete rec.state; delete rec.lat; delete rec.lon; }

    // Freshness
    const meta = store.jobs[cid] = store.jobs[cid] || { firstSeen: now };
    meta.lastChecked = Math.max(meta.lastChecked || 0, lastChecked || 0) || meta.lastChecked || now;
    meta.lastListed = now;
    meta.url = rec.url; meta.title = rec.title; meta.company = rec.company;
    meta.sources = rec.sources.map(s => s.source);
    rec.firstSeen = meta.firstSeen;
    rec.lastChecked = meta.lastChecked;
    rec.verify = meta.verify || null;
    rec.status = statusOf(meta, now);
    records.push(rec);
  }

  // Rebuild lanes: each record in every lane it belongs to (lanes the server knows).
  const laneKeys = Object.keys(out);
  laneKeys.forEach(k => { out[k] = { ...out[k], jobs: [] }; });
  records.forEach(r => r.lanes.forEach(l => { if (out[l]) out[l].jobs.push(r); }));

  // Source runs: count each distinct fetch batch (10-minute buckets) that returned jobs.
  if (!opts.partial) Object.entries(srcStats).forEach(([src, s]) => {
    const st = store.sources[src] = store.sources[src] || { runs: [] };
    if (s.lastFetched) {
      const bucket = Math.floor(s.lastFetched / 600000) * 600000;
      if (!st.runs.includes(bucket)) st.runs.push(bucket);
      st.runs = st.runs.filter(t => now - t < 30 * DAY).slice(-500);
      st.lastSuccess = Math.max(st.lastSuccess || 0, s.lastFetched);
    }
    st.last = s;
  });
  prune(now);
  const crossSource = records.reduce((n, r) => n + Math.max(0, r.sources.length - 1), 0);
  const stats = { at: now, fetched, unique: records.length, duplicatesRemoved: fetched - records.length, crossSource,
    multiLane: records.filter(r => r.lanes.length > 1).length };
  if (!opts.partial) store.last = stats;
  save();
  return stats;
}

function statusOf(meta, now = Date.now()) {
  const v = meta.verify;
  if (v && v.status === 'expired') return 'Expired';
  if (v && v.status === 'unavailable' && now - v.at < 7 * DAY) return 'Application link unavailable';
  if (now - (meta.firstSeen || now) < 2 * DAY) return 'New';
  if (v && v.status === 'ok' && now - v.at < 3 * DAY) return 'Recently verified';
  if (meta.lastChecked && now - meta.lastChecked > 5 * DAY) return 'Possibly expired'; // its source hasn't confirmed it in 5+ days
  if (meta.lastListed && now - meta.lastListed > 3 * DAY) return 'Possibly expired';  // dropped out of every source
  return 'Active';
}
function prune(now) {
  for (const [id, m] of Object.entries(store.jobs)) if (now - (m.lastListed || m.firstSeen) > KEEP_DAYS * DAY) delete store.jobs[id];
  const live = new Set(Object.keys(store.jobs));
  for (const [e, id] of Object.entries(store.idOf)) if (!live.has(id)) delete store.idOf[e];
}

// ---------- link verification (on request; only URLs the sources gave us) ----------
const CLOSED_RE = /(no longer (accepting applications|available|open|active)|position has been filled|job (has )?expired|this (job|posting|position) (is )?(closed|no longer)|job not found|the job you('| a)re looking for|has been removed)/i;
let verifyTail = Promise.resolve();
const verifyCalls = [];
async function verify(id) {
  const meta = store.jobs[String(id)];
  if (!meta || !meta.url) { const e = new Error('Unknown job — refresh the board first'); e.status = 404; throw e; }
  const now = Date.now();
  while (verifyCalls.length && now - verifyCalls[0] > DAY) verifyCalls.shift();
  if (verifyCalls.length >= Number(process.env.VERIFY_DAILY_LIMIT || 300)) { const e = new Error('Daily link-check limit reached'); e.status = 429; throw e; }
  verifyCalls.push(now);
  const run = verifyTail.then(async () => {
    let result;
    let target;
    try { target = new URL(meta.url); } catch (_) { target = null; }
    const host = target ? target.hostname.toLowerCase() : '';
    if (!target || !/^https?:$/.test(target.protocol) || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.railway.internal')
      || /^(127\.|10\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host) || host.startsWith('[') || /^\d+$/.test(host)) {
      meta.verify = { status: 'unavailable', code: 0, note: 'Not a public web address', at: Date.now() }; save();
      return { id: String(id), verify: meta.verify, status: statusOf(meta) };
    }
    try {
      const res = await fetch(meta.url, { redirect: 'follow', timeout: 12000, size: 400000, headers: { 'User-Agent': 'Mozilla/5.0 (compatible; OpsBoard personal job dashboard; single user)', Accept: 'text/html,application/json' } });
      const body = res.ok ? (await res.text().catch(() => '')).slice(0, 300000) : '';
      if (res.status === 404 || res.status === 410) result = { status: 'expired', code: res.status };
      else if (!res.ok) result = { status: 'unavailable', code: res.status };
      else if (CLOSED_RE.test(body)) result = { status: 'expired', code: res.status, note: 'Page says the job is closed' };
      else result = { status: 'ok', code: res.status };
    } catch (e) { result = { status: 'unavailable', code: 0, note: String(e.message).replace(/https?:\/\/\S+/g, '[url]').slice(0, 120) }; }
    meta.verify = { ...result, at: Date.now() };
    (meta.sources || []).forEach(src => {
      const st = store.sources[src] = store.sources[src] || { runs: [] };
      st.checked = (st.checked || 0) + 1; if (result.status !== 'ok') st.broken = (st.broken || 0) + 1;
    });
    save();
    return { id: String(id), verify: meta.verify, status: statusOf(meta) };
  });
  verifyTail = run.then(() => new Promise(r => setTimeout(r, 1500)), () => new Promise(r => setTimeout(r, 1500)));
  return run;
}

// Status for saved jobs that may have dropped off the board.
function statusFor(ids) {
  const now = Date.now();
  const outp = {};
  (ids || []).slice(0, 300).forEach(id => {
    const m = store.jobs[String(id)];
    if (m) outp[id] = { status: statusOf(m, now), firstSeen: m.firstSeen, lastChecked: m.lastChecked, lastListed: m.lastListed, verify: m.verify || null };
  });
  return outp;
}

function quality() {
  const now = Date.now();
  return Object.entries(store.sources).map(([source, s]) => {
    const l = s.last || {};
    return {
      source,
      successfulRuns: (s.runs || []).length,           // distinct fetches that returned jobs, last 30 days
      lastSuccess: s.lastSuccess || null,
      jobsReturned: l.returned || 0,
      duplicatePct: l.returned ? Math.round(100 * l.alsoElsewhere / l.returned) : 0,
      salaryPct: l.returned ? Math.round(100 * l.withSalary / l.returned) : 0,
      linksChecked: s.checked || 0,
      brokenPct: s.checked ? Math.round(100 * (s.broken || 0) / s.checked) : null,
      stale: s.lastSuccess ? now - s.lastSuccess > 2 * DAY : true,
    };
  }).sort((a, b) => b.jobsReturned - a.jobsReturned);
}

module.exports = { consolidate, verify, statusFor, quality, lastStats: () => store.last, _norm: { normTitle, normCompany, dupKey, urlKey } };
