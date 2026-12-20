// Starts server.js with every outside API replaced by fixtures (no keys, no quota used).
// Used by the end-to-end checks: node test/mock-server.js  (PORT defaults to 3999)
const Module = require('module');
const calls = [];
const now = new Date().toISOString();
const A = (id, title, company, loc, area, extra = {}) => ({ id, title, company: { display_name: company }, location: { display_name: loc, area: ['US', area] },
  created: now, redirect_url: `https://www.adzuna.com/land/ad/${id}`, description: extra.description || `${title} role.`, salary_min: extra.min, salary_max: extra.max,
  salary_is_predicted: extra.predicted ? '1' : '0', contract_time: extra.time || 'full_time', contract_type: extra.type || 'permanent', latitude: extra.lat, longitude: extra.lon });
function adzuna(u) {
  const q = u.searchParams.get('title_only') || u.searchParams.get('what');
  const page = u.pathname.split('/').pop();
  calls.push({ api: 'adzuna', q, where: u.searchParams.get('where'), titleOnly: u.searchParams.has('title_only'), page });
  const T = 'Configure and troubleshoot Cisco routers and switches, VLANs and trunk ports. Monitor network health with SolarWinds, meet SLAs, document changes, work with vendors. Hybrid, 3 days in office.';
  if (/^network engineer$/i.test(q)) {
    if (page === '2') return { results: [A('ne-p2', 'Network Engineer II', 'Baystate Health', 'Springfield, Hampden County', 'Massachusetts', { description: T, min: 92000, max: 110000 })] };
    const fill = Array.from({ length: 47 }, (_, i) => A(`fill-${i}`, 'Network Engineer', `Filler Co ${i}`, 'Boston, MA', 'Massachusetts', { description: 'Network engineer.' }));
    return { results: [
      A('ne-1', 'Network Engineer', 'Armis, Inc.', 'Worcester, Worcester County', 'Massachusetts', { description: T, min: 95000, max: 115000 }),
      A('ne-2', 'Senior Network Engineer', 'Berkshire Bank', 'Pittsfield, Berkshire County', 'Massachusetts', { description: T + ' BGP and OSPF required.', min: 105000, max: 125000 }),
      A('ne-ri', 'Network Engineer', 'Ocean State Co', 'Providence, RI', 'Rhode Island', { description: T, min: 100000 }),
      ...fill] };
  }
  if (/^NOC$/i.test(q)) return { results: [A('noc-1', 'NOC Engineer III', 'Telco Inc', 'Quincy, Norfolk County', 'Massachusetts', { description: '24x7 network operations center. Monitor network and VoIP with SolarWinds, troubleshoot and resolve incidents, ServiceNow tickets, escalate to carriers.', min: 88000, max: 98000, predicted: true })] };
  if (/^network administrator$/i.test(q)) return { results: [A('na-1', 'Network Administrator', 'City of New Bedford', 'New Bedford, Bristol County', 'Massachusetts', { description: 'Maintain Cisco switches, VLANs, DHCP, Active Directory, Windows Server. On-site. Must have active CCNA certification required.' })] };
  if (/^VoIP$/i.test(q)) return { results: [A('v-1', 'VoIP Engineer', 'Cape Cod Healthcare', 'Hyannis, Barnstable County', 'Massachusetts', { description: 'VoIP, SIP, Cisco CUCM, voice infrastructure. Contract 6 months.', min: 45, max: 55, type: 'contract' })] };
  if (/^desktop support$/i.test(q)) return { results: [A('hd-1', 'Help Desk Technician', 'Clinic', 'Boston, MA', 'Massachusetts', { description: 'Reset passwords, support end users with Microsoft 365.', min: 52000, max: 58000 })] };
  return { results: [] };
}
function greenhouseLike(u) {
  // Same opening as Adzuna ne-1, from the employer's own board → must merge into one record.
  if (u.hostname.includes('greenhouse') && u.pathname.includes('armissecurity')) return { jobs: [{ id: 501, title: 'Network Engineer (Hybrid)', absolute_url: 'https://boards.greenhouse.io/armissecurity/jobs/501', location: { name: 'Worcester, MA' }, updated_at: now, content: '&lt;p&gt;Full employer description: Cisco routers and switches, VLANs, trunk ports, Fortinet, SolarWinds, documentation, vendors.&lt;/p&gt;' }] };
  return { jobs: [] };
}
const fakeFetch = async (url, opts = {}) => {
  const u = new URL(typeof url === 'string' ? url : url.url);
  let body;
  if (u.hostname === 'api.adzuna.com') body = adzuna(u);
  else if (u.hostname === 'api.anthropic.com') {
    calls.push({ api: 'anthropic' });
    const ask = JSON.parse(opts.body).messages[0].content;
    body = { model: 'claude-haiku-5-5', usage: { input_tokens: 2000, output_tokens: 600 }, content: [{ type: 'text', text: JSON.stringify({
      category: 'Strong match', overall: 'Fixture analysis.', reasoning: ask.includes('VERIFIED PROFILE') ? 'Used verified profile.' : 'NO PROFILE', relevantExperience: ['Comtech NOC'], matchingSkills: ['Cisco'],
      missing: [{ item: 'BGP', status: 'Not confirmed', required: true }], salary: 'In range.', geography: 'Worcester, MA.', concerns: [], recommendation: 'prioritize applying',
      application: { resume: 'Network Engineer', resumeWhy: 'fits', resumeImprovements: ['a'], emphasize: ['b'], interviewQuestions: ['q1'], outreach: 'Hello' } }) }] };
  }
  else if (u.hostname.includes('greenhouse')) body = greenhouseLike(u);
  else if (u.hostname.includes('nominatim')) body = [];
  else body = u.hostname.includes('themuse') ? { results: [], page_count: 1 } : { jobs: [], results: [], data: [], jobPostings: [], total: 0 };
  const txt = JSON.stringify(body);
  return { ok: true, status: 200, headers: { get: () => 'application/json' }, text: async () => txt, json: async () => JSON.parse(txt) };
};
const orig = Module._load;
Module._load = function (req, ...a) { if (req === 'node-fetch') return fakeFetch; return orig.call(this, req, ...a); };
const fs = require('fs');
process.env.DATA_DIR = process.env.DATA_DIR || '/tmp/opsmock'; fs.rmSync(process.env.DATA_DIR, { recursive: true, force: true }); fs.mkdirSync(process.env.DATA_DIR, { recursive: true });
process.env.ADZUNA_APP_ID = 'test-id'; process.env.ADZUNA_APP_KEY = 'test-key'; process.env.ANTHROPIC_API_KEY = 'sk-ant-test';
process.env.PORT = process.env.PORT || '3999';
const express = require('express');
const origListen = express.application.listen;
express.application.listen = function (...a) {
  this.get('/__test/calls', (req, res) => res.json(calls));
  return origListen.apply(this, a);
};
require('../server.js');
