// profile.js — the ONE place for the owner's verified profile and default search preferences.
// Loaded by the server (require) and by the dashboard (<script src="/shared/profile.js">).
// The dashboard's ☰ Advanced → Settings can override any preference; those overrides are
// saved in the browser (board-settings-v1). Nothing else should hardcode these values.
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.OpsProfile = factory();
})(typeof self !== 'undefined' ? self : this, function () {

  // ---- Default search preferences (spec §1, §10) ----
  const DEFAULT_PREFS = {
    prefsVersion: 2,
    salaryMin: 85000,           // target range low end
    salaryMax: 105000,          // target range high end
    areaStates: 'MA',           // primary results: Massachusetts statewide
    fieldArea: 'same',          // field/travel roles use the same area (set 'NE' to allow New England)
    arrangements: ['onsite', 'hybrid'], // preferred; remote stays eligible when MA-based staff are allowed
    employment: 'full_time',
    seniority: 'mid-senior',
    topLanes: ['netqeng', 'noc', 'infra', 'voip', 'netadmin'],
    // Matching weights (percent). Editable in Settings; must add up to 100.
    weights: { skills: 30, experience: 25, responsibilities: 20, location: 10, salary: 10, arrangement: 5 },
    hourlyToAnnual: 2080,       // 40 h × 52 weeks, used only when a posting gives an hourly rate
  };

  // ---- Target titles by priority (spec §1) ----
  const TARGET_TITLES = {
    1: [/\bnetwork engineer\b/i, /\bnetwork operations engineer\b/i, /\bnetwork infrastructure engineer\b/i, /\b(senior|sr\.?) noc engineer\b/i, /\bnoc engineer\b/i, /\bcisco network engineer\b/i, /\benterprise network engineer\b/i, /\bnetwork (implementation|support) engineer\b/i],
    2: [/\bnetwork administrator\b/i, /\btelecom(munications)? (network )?engineer\b/i, /\bvoip engineer\b/i, /\bvoice (network )?engineer\b/i, /\bunified communications engineer\b/i, /\binfrastructure operations engineer\b/i, /\bit infrastructure engineer\b/i, /\bnetwork operations (specialist|analyst)\b/i, /\bnetwork monitoring engineer\b/i],
    3: [/\bsystems? infrastructure engineer\b/i, /\bnetwork security engineer\b/i, /\bsystems? administrator\b/i, /\btechnical infrastructure engineer\b/i, /\binfrastructure (engineer|support engineer)\b/i],
  };
  // Roles that must not dominate primary results.
  const LOW_PRIORITY_TITLE = /\b(help ?desk|service desk|desktop support|end.user support|deskside|it support (specialist|technician)|technical support (specialist|representative)|support technician|tier (1|i)\b)/i;
  const TOO_SENIOR_TITLE = /\b(director|vice president|vp\b|head of|chief|principal|distinguished|manager)\b/i;

  // ---- Verified experience (spec §2). Never add anything here the owner hasn't stated. ----
  const EXPERIENCE = [
    { employer: 'Comtech', title: 'NOC Engineer', dates: 'May 2017–Sep 2025', points: [
      'Eight years of network operations experience',
      'Supported the Massachusetts statewide Next Generation 911 (NG911) infrastructure',
      'Supported more than 200 Public Safety Answering Points (PSAPs) across Massachusetts',
      'Supported and troubleshot Cisco routers and switches deployed at PSAP locations',
      '24/7 network operations at 99%+ SLA compliance',
      'Network monitoring with SolarWinds',
      'VoIP network operations; analyzed 911 VoIP call data across multiple states',
      'Coordinated field technicians and network vendors',
      'Supported Azure servers and virtual machines'] },
    { employer: 'VMware', title: 'TechOps Engineer', dates: 'Feb 2015–May 2017', points: [
      'Managed, configured and troubleshot Cisco and Extreme Networks routers and switches',
      'Configured VLANs and trunk ports',
      'Installed and configured Fortinet firewalls; installed Trend Micro security appliances',
      'Network equipment installation and cabling; firmware updates; network documentation',
      'Windows and Linux infrastructure support'] },
    { employer: 'Resourceful Inc., on assignment with Carl Zeiss Meditec', title: 'Field Service Engineer', dates: '2026–Present', points: [
      'Upgrade network-connected medical devices from Windows 10 to Windows 11',
      'Configure static IP addresses and DHCP settings on medical devices',
      'BitLocker encryption and decryption',
      'Work with onsite IT teams to establish remote access; map network drives after upgrades',
      'Validate network connectivity and DICOM/PACS communication',
      'System backups and post-upgrade verification',
      'PowerShell for configuration checks and log collection',
      'Document upgrade procedures, configurations and verification results',
      'Develop AI-assisted tools to improve upgrade procedures and team productivity'] },
    { employer: 'BCS365', title: 'Security Analyst (part-time, concurrent with Comtech)', dates: '', points: [
      'Qualys vulnerability management', 'Microsoft Sentinel', 'CrowdStrike Falcon'] },
  ];
  const OTHER_SKILLS = ['VMware ESXi/vSphere', 'Azure and AWS', 'Windows Server', 'Linux', 'Active Directory', 'Microsoft 365'];
  const CERTS = {
    inactive: ['CCNA', 'CompTIA Network+', 'CompTIA Security+', 'CompTIA A+', 'AZ-500', 'Azure Fundamentals'],
    inProgress: ['CompTIA CySA+'],
    active: [],
  };
  const EDUCATION = 'Two years of college coursework and a 1+ year in-person IT training program; no degree.';

  // ---- Skill groups for matching (spec §5). level: 'verified' = in his experience above.
  // 'related' = adjacent to verified work but not stated as done. Unknown groups are never scored as experience.
  const SKILLS = [
    { id: 'cisco', label: 'Cisco routers/switches', level: 'verified', re: /\bcisco\b|\bios[- ]?xe\b|\bcisco (cli|ios|routers?|switch(es|ing)?)\b/i },
    { id: 'vlan', label: 'VLANs / segmentation', level: 'verified', re: /\bvlans?\b|802\.1q|network segmentation/i },
    { id: 'trunk', label: 'Trunk ports', level: 'verified', re: /\btrunk(ing| ports?)?\b/i },
    { id: 'routing-switching', label: 'Routing & switching', level: 'verified', re: /\brout(ing|ers?) (and|&) switch(ing|es)\b|\bswitch(es|ing) (and|&) rout(ing|ers)\b|\blan\/wan\b|\blan and wan\b/i },
    { id: 'noc', label: 'NOC / network operations', level: 'verified', re: /\bnoc\b|network operations|network monitoring|24\s*[x\/]\s*7/i },
    { id: 'troubleshoot', label: 'Network troubleshooting', level: 'verified', re: /network (troubleshooting|issues|outages?)|troubleshoot\w* (network|connectivity)/i },
    { id: 'incident', label: 'Incident response / ticketing', level: 'verified', re: /\bincident (response|management)\b|\bticket(ing)?\b|servicenow|remedy/i },
    { id: 'solarwinds', label: 'SolarWinds', level: 'verified', re: /solarwinds|\borion\b/i },
    { id: 'sla', label: 'SLA / availability', level: 'verified', re: /\bsla\b|service level|uptime|availability/i },
    { id: 'voip', label: 'VoIP / voice', level: 'verified', re: /\bvoip\b|voice (network|infrastructure|over ip)|\bsip\b|telephony/i },
    { id: 'ng911', label: 'NG911 / 911', level: 'verified', re: /\b(ng|e)?911\b|\bpsap\b|public safety/i },
    { id: 'telecom', label: 'Telecom networking', level: 'verified', re: /telecom(munications)?/i },
    { id: 'vmware', label: 'VMware / virtualization', level: 'verified', re: /vmware|esxi|vsphere|virtuali[sz]ation/i },
    { id: 'azure', label: 'Azure', level: 'verified', re: /\bazure\b/i },
    { id: 'aws', label: 'AWS', level: 'verified', re: /\baws\b|amazon web services/i },
    { id: 'winserver', label: 'Windows Server', level: 'verified', re: /windows server/i },
    { id: 'linux', label: 'Linux', level: 'verified', re: /\blinux\b|\brhel\b|centos|ubuntu/i },
    { id: 'ad', label: 'Active Directory', level: 'verified', re: /active directory|\bentra\b/i },
    { id: 'm365', label: 'Microsoft 365', level: 'verified', re: /microsoft 365|\bm365\b|office 365|\bo365\b/i },
    { id: 'fortinet', label: 'Fortinet firewalls', level: 'verified', re: /fortinet|fortigate/i },
    { id: 'extreme', label: 'Extreme Networks', level: 'verified', re: /extreme networks|extremexos|\bexos\b/i },
    { id: 'firmware', label: 'Firmware / installation / cabling', level: 'verified', re: /firmware|cabling|rack(ing)? and stack|install(ation)? of network/i },
    { id: 'docs', label: 'Network documentation', level: 'verified', re: /network diagrams?|documentation/i },
    { id: 'vendors', label: 'Vendor / field coordination', level: 'verified', re: /vendor (management|coordination)|carriers?|dispatch(ing)? (field )?technicians?|coordinat\w+ with vendors/i },
    { id: 'static-dhcp', label: 'Static IP / DHCP', level: 'verified', re: /\bdhcp\b|static ip|ip address(ing)?/i },
    { id: 'remote-access', label: 'Remote access', level: 'verified', re: /remote access/i },
    { id: 'drive-map', label: 'Network drive mapping', level: 'verified', re: /(map|mapping) (of )?network drives?|file shares?/i },
    { id: 'powershell', label: 'PowerShell', level: 'verified', re: /powershell/i },
    { id: 'bitlocker', label: 'BitLocker', level: 'verified', re: /bitlocker/i },
    { id: 'dicom', label: 'DICOM / PACS', level: 'verified', re: /\bdicom\b|\bpacs\b/i },
    { id: 'security-tools', label: 'Qualys / Sentinel / CrowdStrike', level: 'verified', re: /qualys|sentinel|crowdstrike/i },
    { id: 'tcpip', label: 'TCP/IP, DNS', level: 'related', re: /tcp\/ip|\bdns\b|subnet(ting)?/i },
    { id: 'wireshark', label: 'Packet capture', level: 'related', re: /wireshark|packet capture/i },
    { id: 'vpn', label: 'VPN', level: 'related', re: /\bvpns?\b|ipsec/i },
    { id: 'firewall-generic', label: 'Firewalls (general)', level: 'related', re: /\bfirewalls?\b/i },
    { id: 'wan', label: 'WAN / SD-WAN', level: 'related', re: /\bsd-?wan\b|\bwan\b|\bmpls\b/i },
    { id: 'cucm', label: 'Cisco voice (CUCM)', level: 'related', re: /\bcucm\b|call ?manager|webex calling/i },
  ];

  // Requirements to flag when a posting asks for them (spec §5 "Missing requirements").
  const GAP_CHECKS = [
    { id: 'bgp', label: 'BGP', re: /\bbgp\b/i, kind: 'tech' },
    { id: 'ospf', label: 'OSPF', re: /\bospf\b/i, kind: 'tech' },
    { id: 'eigrp', label: 'EIGRP', re: /\beigrp\b/i, kind: 'tech' },
    { id: 'stp', label: 'Spanning Tree (STP)', re: /\bstp\b|spanning[- ]tree/i, kind: 'tech' },
    { id: 'wireless', label: 'Wireless / WLAN', re: /\bwlan\b|wireless (lan|network)|wi-?fi design|\baruba\b|meraki/i, kind: 'tech' },
    { id: 'paloalto', label: 'Palo Alto firewalls', re: /palo alto|pan-os/i, kind: 'tech' },
    { id: 'checkpoint', label: 'Check Point firewalls', re: /check ?point/i, kind: 'tech' },
    { id: 'juniper', label: 'Juniper', re: /juniper|junos/i, kind: 'tech' },
    { id: 'f5', label: 'F5 load balancers', re: /\bf5\b|load balanc/i, kind: 'tech' },
    { id: 'python', label: 'Python / network automation', re: /\bpython\b|ansible|netconf|network automation/i, kind: 'tech' },
    { id: 'nexus', label: 'Cisco Nexus / ACI / data center', re: /\bnexus\b|\baci\b/i, kind: 'tech' },
    { id: 'ccnp', label: 'CCNP', re: /\bccnp\b|\bccie\b/i, kind: 'cert-none' },
    { id: 'ccna', label: 'CCNA', re: /\bccna\b/i, kind: 'cert-inactive' },
    { id: 'netplus', label: 'Network+', re: /network\+/i, kind: 'cert-inactive' },
    { id: 'secplus', label: 'Security+', re: /security\+/i, kind: 'cert-inactive' },
    { id: 'cloudcert', label: 'Cloud certification', re: /\b(az-\d{3}|aws certified|solutions architect (associate|professional))\b/i, kind: 'cert-none' },
    { id: 'degree', label: "Bachelor's degree", re: /bachelor'?s|\bb\.?s\.? (degree|in)\b|\bbs\/ba\b|four[- ]year degree/i, kind: 'degree' },
    { id: 'clearance', label: 'Security clearance', re: /security clearance|secret clearance|\bts\/sci\b/i, kind: 'clearance' },
  ];

  // Responsibility phrases matched against his verified duties (spec §5 "Job responsibilities").
  const DUTIES = [
    { label: 'Monitor network health', re: /monitor\w* (the )?(network|systems|infrastructure|alerts)/i },
    { label: 'Troubleshoot and resolve incidents', re: /troubleshoot|diagnos|resolve (network|incidents|issues)/i },
    { label: 'Configure routers/switches', re: /configur\w* (routers?|switch(es)?|network devices|vlans?)/i },
    { label: 'Install network equipment', re: /install\w* (network|routers?|switch(es)?|firewalls?|equipment|hardware)/i },
    { label: 'Escalate / coordinate with vendors and carriers', re: /escalat|vendors?|carriers?|isp/i },
    { label: 'Maintain documentation', re: /document\w*/i },
    { label: 'Upgrades, patches and firmware', re: /upgrade|patch|firmware/i },
    { label: 'Meet SLAs / 24x7 support', re: /\bsla|24\s*[x\/]\s*7|on-?call|after[- ]hours/i },
    { label: 'Support users and onsite teams', re: /support (end )?users|work with (onsite|site|local) (it|teams)|onsite support/i },
    { label: 'Backups and verification', re: /backups?|restore/i },
  ];

  // Plain-text profile for the AI prompts (built from the same data, never edited separately).
  function profileText() {
    return [
      'VERIFIED EXPERIENCE',
      ...EXPERIENCE.map(e => `${e.title} — ${e.employer}${e.dates ? ` (${e.dates})` : ''}\n${e.points.map(p => `- ${p}`).join('\n')}`),
      `Other verified skills: ${OTHER_SKILLS.join(', ')}.`,
      `Certifications: previously earned, currently INACTIVE/expired: ${CERTS.inactive.join(', ')}. In progress: ${CERTS.inProgress.join(', ')}. No active certifications.`,
      `Education: ${EDUCATION}`,
      'Languages: English and French (fluent), Haitian Creole; basic Spanish.',
      'Location: Randolph, MA. Willing to travel throughout Massachusetts.',
    ].join('\n\n');
  }

  return { DEFAULT_PREFS, TARGET_TITLES, LOW_PRIORITY_TITLE, TOO_SENIOR_TITLE, EXPERIENCE, OTHER_SKILLS, CERTS, EDUCATION, SKILLS, GAP_CHECKS, DUTIES, profileText };
});
