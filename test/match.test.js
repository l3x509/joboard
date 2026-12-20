// Spec §15 matching tests. Run: node --test test/
const test = require('node:test');
const assert = require('node:assert');
const M = require('../match');
const geo = require('../geo');

const job = (o) => { const j = { text: '', ...o }; geo.enrich([j]); return j; };

const cisco = job({ title: 'Network Engineer', company: 'Acme', location: 'Worcester, MA', salaryMin: 90000, salaryMax: 110000,
  text: 'Hybrid. Configure and troubleshoot Cisco routers and switches, VLANs and trunk ports. Install network equipment, firmware upgrades, maintain network documentation. Monitor network health with SolarWinds and meet SLAs. Work with vendors and carriers. Fortinet firewalls a plus. Windows Server and Linux. Full-time.' });
const noc = job({ title: 'Senior NOC Engineer', company: 'Telco', location: 'Quincy, MA', salaryMin: 95000, salaryMax: 105000,
  text: '24x7 network operations center. Monitor network and VoIP infrastructure with SolarWinds, troubleshoot and resolve incidents, escalate to carriers and vendors, ticketing in ServiceNow, maintain SLA. Cisco experience. Document procedures.' });
const helpdesk = job({ title: 'Help Desk Technician', company: 'Clinic', location: 'Boston, MA', salaryMin: 52000, salaryMax: 58000,
  text: 'Answer phones, reset passwords, support end users with Microsoft 365 and printers.' });
const activeCert = job({ title: 'Network Engineer', company: 'Gov Contractor', location: 'Boston, MA',
  text: 'Requirements: active CCNA certification required. Cisco routers and switches, VLANs.' });
const noSalary = job({ title: 'Network Administrator', company: 'School', location: 'Springfield, MA',
  text: 'Maintain Cisco switches, VLANs, DHCP, Active Directory, Windows Server. On-site.' });
const outside = job({ title: 'Network Engineer', company: 'Acme', location: 'Providence, RI', salaryMin: 100000,
  text: 'Cisco routers and switches, VLANs.' });
const routing = job({ title: 'Network Engineer', company: 'ISP', location: 'Waltham, MA', salaryMin: 100000, salaryMax: 120000,
  text: 'Must have BGP and OSPF experience. EIGRP and Spanning Tree required. CCNP preferred. Design and implement enterprise networks. Cisco routers and switches.' });

test('strong Cisco networking match', () => {
  const r = M.score(cisco);
  assert.ok(r.pct >= 78, `pct ${r.pct}`);
  assert.equal(r.category, 'Strong match');
  assert.ok(r.matched.verified.includes('Cisco routers/switches'));
  assert.ok(r.matched.verified.includes('VLANs / segmentation'));
});
test('strong NOC match', () => {
  const r = M.score(noc);
  assert.ok(r.pct >= 78, `pct ${r.pct}`);
  assert.ok(['Strong match'].includes(r.category));
});
test('weak help desk match stays low', () => {
  const r = M.score(helpdesk);
  assert.ok(r.pct < 50, `pct ${r.pct}`);
  assert.ok(['Weak match', 'Not suitable'].includes(r.category), r.category);
  assert.ok(r.concerns.some(c => /below/.test(c)));
});
test('job requiring an active certification is flagged, not claimed', () => {
  const r = M.score(activeCert);
  const g = r.gaps.find(x => x.id === 'ccna');
  assert.ok(g, 'CCNA gap listed');
  assert.equal(g.status, 'Required certification not currently active');
  assert.equal(g.required, true);
  assert.ok(!r.matched.verified.includes('CCNA'));
  assert.notEqual(r.category, 'Strong match'); // a required cert he doesn't hold caps the category
});
test('undisclosed salary is neutral, not zero', () => {
  const r = M.score(noSalary);
  const s = r.breakdown.find(b => b.key === 'salary');
  assert.equal(s.score, 0.6);
  assert.ok(r.pct >= 64, `pct ${r.pct}`);
});
test('job outside Massachusetts is not eligible for primary results', () => {
  const r = M.score(outside);
  assert.equal(r.eligible, false);
  assert.equal(r.category, 'Not suitable');
  assert.match(r.ineligibleReason, /RI/);
});
test('unverified routing technologies are not shown as experience', () => {
  const r = M.score(routing);
  ['BGP', 'OSPF', 'EIGRP', 'Spanning Tree (STP)'].forEach(l => {
    const g = r.gaps.find(x => x.label === l);
    assert.ok(g, l + ' listed as gap'); assert.equal(g.status, 'Not confirmed');
    assert.ok(!r.matched.verified.includes(l));
  });
  assert.ok(r.pct < M.score(cisco).pct, 'scores below the verified Cisco match');
});
test('identical inputs give identical scores', () => {
  assert.deepStrictEqual(M.score(cisco), M.score(cisco));
});
test('weights are configurable', () => {
  const a = M.score(noSalary).pct;
  const b = M.score(noSalary, { weights: { skills: 10, experience: 10, responsibilities: 10, location: 10, salary: 60, arrangement: 0 } }).pct;
  assert.notEqual(a, b);
});
test('hourly pay converts with the documented assumption', () => {
  const r = M.score(job({ title: 'Network Engineer', location: 'Boston, MA', salaryMin: 45, salaryMax: 50, text: 'Cisco' }));
  const s = r.breakdown.find(b => b.key === 'salary');
  assert.match(s.why, /hourly rate × 2080/);
  assert.equal(s.score, 1); // $50/h × 2080 = $104K
});
test('remote not open to MA is ineligible; remote open to US is eligible', () => {
  assert.equal(M.score(job({ title: 'Network Engineer', location: 'Remote', text: 'Remote. Candidates must reside in Texas.' })).eligible, false);
  assert.equal(M.score(job({ title: 'Network Engineer', location: 'Remote', text: 'Fully remote, US-based.' })).eligible, true);
});
