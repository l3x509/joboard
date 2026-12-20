// match.js — transparent, weighted job matching (spec §5). Same code in the browser and on the server.
// Deterministic: identical job + identical preferences → identical score. No AI involved.
//
//   OpsMatch.score(job, prefs) → {
//     pct, category, cls, eligible, ineligibleReason,
//     breakdown: [{ key, label, weight, score (0–1), points, why }],
//     matched: { verified: [...], related: [...] },  gaps: [{ label, status, required }],
//     concerns: [...], thin, summary }
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./profile'));
  else root.OpsMatch = factory(root.OpsProfile);
})(typeof self !== 'undefined' ? self : this, function (P) {

  const CATS = [
    { min: 78, label: 'Strong match', cls: 'strong', advice: 'prioritize applying' },
    { min: 64, label: 'Good match', cls: 'good', advice: 'worth applying' },
    { min: 50, label: 'Possible match', cls: 'possible', advice: 'review requirements' },
    { min: 36, label: 'Weak match', cls: 'weak', advice: 'low priority' },
    { min: -1, label: 'Not suitable', cls: 'nosuit', advice: 'do not prioritize' },
  ];
  const LABELS = { skills: 'Technical skills', experience: 'Relevant experience', responsibilities: 'Job responsibilities', location: 'Geographic compatibility', salary: 'Salary compatibility', arrangement: 'Work arrangement' };

  // Duties he has NOT stated doing. Their presence lowers the responsibilities score; they are not
  // treated as deficiencies, just as "not confirmed".
  const UNVERIFIED_DUTIES = [
    { label: 'Design / architect networks', re: /\b(design(ing)? (and implement\w* )?(the )?(enterprise |campus |data ?center )?networks?|network architect\w*|architect(ing)? (network|infrastructure|solutions))/i },
    { label: 'Lead a team / manage staff', re: /\b(manage (a )?team|direct reports|supervis(e|ing) (staff|engineers|technicians)|people manager|lead (a )?team of)/i },
    { label: 'Write automation / code', re: /\b(develop (scripts|automation)|automate (network|infrastructure)|infrastructure as code|terraform)/i },
    { label: 'Wireless site surveys', re: /\b(wireless|wi-?fi) (site )?surveys?/i },
    { label: 'Own budgets / procurement', re: /\b(manage (the )?budget|budget(ing)? responsibilit|procurement)/i },
  ];

  const text = j => `${j.title || ''}\n${j.fullText || j.text || ''}\n${j.desc || j.description || ''}`;
  const near = (t, idx, re, span = 140) => re.test(t.slice(Math.max(0, idx - span), idx + span));
  const REQUIRED_RE = /\b(required|must have|must possess|minimum|requirement)/i;
  const PREFERRED_RE = /\b(preferred|a plus|nice to have|desired|bonus|ideally)/i;

  function titleTier(title) {
    const t = title || '';
    for (const tier of [1, 2, 3]) if (P.TARGET_TITLES[tier].some(re => re.test(t))) return tier;
    return 0;
  }

  function pay(j, prefs) {
    let lo = Number(j.rawSalaryMin != null ? j.rawSalaryMin : j.salaryMin) || null;
    let hi = Number(j.rawSalaryMax != null ? j.rawSalaryMax : j.salaryMax) || null;
    const notes = [];
    if ((hi && hi < 500) || (lo && lo < 500)) { // hourly
      const k = prefs.hourlyToAnnual || 2080;
      notes.push(`hourly rate × ${k} h/year`);
      lo = lo ? Math.round(lo * k) : lo; hi = hi ? Math.round(hi * k) : hi;
    }
    return { lo, hi, notes };
  }

  function score(job, prefsIn) {
    const prefs = Object.assign({}, P.DEFAULT_PREFS, prefsIn || {});
    const W = Object.assign({}, P.DEFAULT_PREFS.weights, prefs.weights || {});
    const t = text(job);
    const tl = t.toLowerCase();
    const thin = (job.fullText || job.text || job.desc || job.description || '').length < 250;
    const concerns = [];
    const parts = {};

    // ---- Technical skills ----
    const verified = [], related = [];
    P.SKILLS.forEach(s => { if (s.re.test(t)) (s.level === 'verified' ? verified : related).push(s.label); });
    const gaps = [];
    P.GAP_CHECKS.forEach(g => {
      const m = tl.search(g.re);
      if (m < 0) return;
      const required = near(t, m, REQUIRED_RE) ? true : near(t, m, PREFERRED_RE) ? false : null;
      let status = 'Not confirmed';
      if (g.kind === 'cert-inactive') status = 'Required certification not currently active';
      if (g.kind === 'degree') status = 'Not held (no degree)';
      if (g.id === 'ccna' && required === false) status = 'Preferred certification not currently active';
      gaps.push({ id: g.id, label: g.label, status, required, kind: g.kind });
    });
    const techGaps = gaps.filter(g => g.kind === 'tech');
    const denom = verified.length + related.length + techGaps.length;
    const tier = titleTier(job.title);
    let sk, skWhy;
    if (denom) {
      // coverage (share of the asked-for tech he has) × depth (one shared tool isn't a skills match)
      const evidence = verified.length + 0.5 * related.length;
      const coverage = evidence / denom, depth = Math.min(1, evidence / 4);
      sk = coverage * depth;
      skWhy = `${verified.length} verified, ${related.length} related, ${techGaps.length} not confirmed (${techGaps.map(g => g.label).join(', ') || 'none'})${depth < 1 ? ' · few technologies overlap' : ''}`;
    } else {
      sk = tier === 1 ? 0.6 : tier === 2 ? 0.55 : tier === 3 ? 0.5 : 0.3;
      skWhy = 'No specific technologies in the text available; based on the title';
    }
    parts.skills = { score: sk, why: skWhy };

    // ---- Relevant experience (title fit + level) ----
    let ex, exWhy;
    const lowTitle = P.LOW_PRIORITY_TITLE.test(job.title || '');
    if (tier) { ex = { 1: 1, 2: 0.85, 3: 0.7 }[tier]; exWhy = `Priority ${tier} target title`; }
    else if (/\b(network|noc|infrastructure|telecom|voip|systems? (engineer|administrator))\b/i.test(job.title || '')) { ex = 0.55; exWhy = 'Network/infrastructure role outside your target titles'; }
    else if (lowTitle) { ex = 0.2; exWhy = 'Help desk / desktop support — below your target level'; }
    else if (/\b(it|technical|technology|systems|security|field service|support)\b/i.test(job.title || '')) { ex = 0.35; exWhy = 'Other IT role'; }
    else { ex = 0.1; exWhy = 'Not related to your experience'; }
    if (P.TOO_SENIOR_TITLE.test(job.title || '')) { ex *= 0.6; exWhy += '; manager/principal level is above your stated target'; concerns.push('Title is manager/principal level'); }
    else if (/\barchitect\b/i.test(job.title || '')) { ex *= 0.7; exWhy += '; architect roles usually require design ownership'; }
    if (/\b(entry[- ]level|junior|\bjr\b|tier (1|i)\b|level (1|i)\b|associate)\b/i.test(job.title || '')) { ex *= 0.85; exWhy += '; entry-level title'; concerns.push('Entry-level title — likely below your pay target'); }
    const yrs = t.match(/\b(\d{1,2})\+?\s*(?:-|to)?\s*(?:\d{1,2}\s*)?years?\b/i);
    if (yrs && Number(yrs[1]) > 15) { ex *= 0.85; exWhy += `; asks for ${yrs[1]}+ years`; }
    parts.experience = { score: Math.max(0, Math.min(1, ex)), why: exWhy };

    // ---- Job responsibilities ----
    const dutiesHit = P.DUTIES.filter(d => d.re.test(t)).map(d => d.label);
    const dutiesNot = UNVERIFIED_DUTIES.filter(d => d.re.test(t)).map(d => d.label);
    let rs, rsWhy;
    if (dutiesHit.length + dutiesNot.length) {
      rs = dutiesHit.length / (dutiesHit.length + dutiesNot.length);
      rsWhy = `Matches: ${dutiesHit.join(', ') || 'none'}${dutiesNot.length ? ` · Not confirmed: ${dutiesNot.join(', ')}` : ''}`;
    } else { rs = 0.5; rsWhy = 'Responsibilities not described in the text available (neutral)'; }
    dutiesNot.forEach(d => gaps.push({ id: 'duty:' + d, label: d, status: 'Not confirmed', required: null, kind: 'duty' }));
    parts.responsibilities = { score: rs, why: rsWhy };

    // ---- Geography ----
    const loc = job.loc || {};
    const arrangement = loc.arrangement || job.workType || 'onsite';
    const areaList = String(prefs.areaStates || 'MA') === 'NE' ? ['MA', 'RI', 'NH', 'CT', 'VT', 'ME'] : String(prefs.areaStates || 'MA').split(',');
    let lc, lcWhy, eligible = true, ineligibleReason = null;
    const st = loc.state || job.state || null;
    if (job.locationConflict || loc.conflict) { lc = 0; eligible = false; ineligibleReason = `Posting says ${job.locationConflict || loc.conflict}`; lcWhy = ineligibleReason; }
    else if (arrangement === 'remote') {
      const rm = loc.remoteMA || 'unknown';
      if (rm === 'no') { lc = 0; eligible = false; ineligibleReason = 'Remote, but not open to Massachusetts residents'; lcWhy = ineligibleReason; }
      else if (prefs.allowRemote === false) { lc = 0; eligible = false; ineligibleReason = 'Remote roles turned off in Settings'; lcWhy = ineligibleReason; }
      else { lc = rm === 'yes' ? 1 : 0.7; lcWhy = rm === 'yes' ? 'Remote, open to Massachusetts' : 'Remote; whether Massachusetts residents qualify is not stated'; }
    } else if (st === 'MA') { lc = 1; lcWhy = `Massachusetts${loc.city ? ` (${loc.city})` : ''}`; }
    else if (st && areaList.includes(st)) { lc = 0.8; lcWhy = `${st} — inside the area you allowed in Settings`; }
    else if (st && arrangement === 'field' && prefs.fieldArea === 'NE' && ['RI', 'NH', 'CT', 'VT', 'ME'].includes(st)) { lc = 0.7; lcWhy = `${st} — field role, New England allowed`; }
    else if (st) { lc = 0; eligible = false; ineligibleReason = `Outside Massachusetts (${st})`; lcWhy = ineligibleReason; }
    else { lc = 0.6; lcWhy = 'State not confirmed from the listing'; }
    parts.location = { score: lc, why: lcWhy };

    // ---- Salary ----
    const p = pay(job, prefs);
    const top = p.hi || p.lo;
    let sl, slWhy;
    const k = v => '$' + Math.round(v / 1000) + 'K';
    if (!top) { sl = 0.6; slWhy = 'Salary not listed (neutral, not zero)'; }
    else if (top >= prefs.salaryMin) { sl = job.salaryPredicted ? 0.9 : 1; slWhy = `${p.lo && p.hi && p.lo !== p.hi ? k(p.lo) + '–' + k(p.hi) : k(top)}${job.salaryPredicted ? ' (estimate)' : ''} meets your ${k(prefs.salaryMin)}–${k(prefs.salaryMax)} target`; }
    else { const r = top / prefs.salaryMin; sl = Math.max(0, Math.min(1, (r - 0.6) / 0.4)) * (job.salaryPredicted ? 1 : 0.95); slWhy = `${k(top)}${job.salaryPredicted ? ' (estimate)' : ''} is below your ${k(prefs.salaryMin)} minimum`; concerns.push(`Pay ${k(top)} below ${k(prefs.salaryMin)}`); }
    if (p.notes.length) slWhy += ` · ${p.notes.join(', ')}`;
    parts.salary = { score: sl, why: slWhy };

    // ---- Work arrangement (and employment type) ----
    const prefArr = prefs.arrangements || ['onsite', 'hybrid'];
    let ar = prefArr.includes(arrangement) ? 1 : arrangement === 'field' ? 0.9 : arrangement === 'remote' ? 0.7 : 0.8;
    let arWhy = `${arrangement === 'onsite' ? 'On-site' : arrangement === 'hybrid' ? 'Hybrid' : arrangement === 'remote' ? 'Remote' : 'Field / travel'}${prefArr.includes(arrangement) ? ' (preferred)' : ''}`;
    const contract = /contract/i.test(job.contractType || '') || /\b(contract|c2c|w2 contract|\d+[- ]month contract)\b/i.test(job.title || '');
    const part = /part/i.test(job.contractTime || '') || /\bpart[- ]time\b/i.test(job.title || '');
    if ((contract || part) && prefs.employment === 'full_time') { ar *= 0.6; arWhy += `; ${part ? 'part-time' : 'contract'} (you prefer full-time)`; concerns.push(part ? 'Part-time' : 'Contract role'); }
    parts.arrangement = { score: ar, why: arWhy };

    // ---- Total ----
    const wsum = Object.values(W).reduce((a, b) => a + (Number(b) || 0), 0) || 100;
    const breakdown = Object.keys(LABELS).map(key => {
      const w = Number(W[key]) || 0;
      const pts = 100 * w / wsum * parts[key].score;
      return { key, label: LABELS[key], weight: Math.round(100 * w / wsum), score: Math.round(parts[key].score * 100) / 100, points: Math.round(pts * 10) / 10, why: parts[key].why };
    });
    let pct = Math.round(breakdown.reduce((a, b) => a + b.points, 0));
    // Spec: help desk / desktop support must not dominate. Shown as a concern so the cap is visible.
    if (lowTitle && !tier && pct > 45) { pct = 45; concerns.push('Help desk / desktop title — capped at 45% so network roles rank first'); }
    const requiredBlock = gaps.filter(g => g.required === true && (g.kind === 'degree' || g.kind === 'clearance' || g.kind === 'cert-none'));
    if (requiredBlock.length) concerns.push(`Requires: ${requiredBlock.map(g => g.label).join(', ')}`);
    if (gaps.some(g => g.kind === 'cert-inactive' && g.required === true)) concerns.push('Requires a certification you hold only as inactive');
    let cat = CATS.find(c => pct >= c.min);
    if (!eligible) cat = { label: 'Not suitable', cls: 'nosuit', advice: 'not in your primary area' };
    else if (requiredBlock.some(g => g.kind === 'clearance')) cat = CATS[Math.max(CATS.indexOf(cat), 3)]; // clearance he doesn't have caps at Weak
    else if (cat === CATS[0] && gaps.some(g => g.required === true && /^(cert-|degree)/.test(g.kind))) {
      cat = CATS[1]; concerns.push('Capped at Good: a required certification or degree is not currently held');
    }

    const top3 = [...verified].slice(0, 4);
    const summary = `${pct}% · ${cat.label}${top3.length ? ' · ' + top3.join(', ') : ''}${gaps.length ? ' · Not confirmed: ' + gaps.filter(g => g.kind !== 'duty').slice(0, 3).map(g => g.label).join(', ') : ''}`;
    return { pct, category: cat.label, cls: cat.cls, advice: cat.advice, eligible, ineligibleReason, breakdown, matched: { verified, related }, gaps, concerns, thin, tier, summary };
  }

  return { score, titleTier, CATS, LABELS };
});
