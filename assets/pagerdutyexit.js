(function () {
  'use strict';

  const STATE = {
    isPro: (typeof window !== "undefined" && !!window.PAGERDUTY_EXIT_CONFIG && window.PAGERDUTY_EXIT_CONFIG.offlinePro === true),
    proPriceUsd: 19,
    checkoutUrl: '',
    unlockPrefix: 'PDEXIT-PRO-',
    filesLoaded: [],
    lastScan: null
  };

  // Verified PagerDuty public pricing page figures (Dec 2026)
  const PD_PRICING = {
    proAnnualPerSeatMo: 21,
    proMonthlyPerSeatMo: 25,
    platformStarterAnnual: 2800,
    platformEssentialAnnual: 12000
  };

  const SAMPLES = {
    pdExportJson: {
      name: 'pagerduty-escalation-policies.json',
      text: JSON.stringify({
        escalation_policies: [
          {
            id: 'P123ABC',
            name: 'Core API Primary Escalation (example.invalid)',
            num_loops: 2,
            escalation_rules: [
              { escalation_delay_in_minutes: 15, targets: [{ type: 'schedule_reference', summary: 'Primary On-Call Weekly' }] },
              { escalation_delay_in_minutes: 30, targets: [{ type: 'user_reference', summary: 'eng-lead@example.invalid' }] }
            ]
          }
        ],
        services: [
          { id: 'PSVC001', name: 'Checkout API (example.invalid)', escalation_policy: { id: 'P123ABC' } },
          { id: 'PSVC002', name: 'Billing Worker (example.invalid)', escalation_policy: { id: 'P123ABC' } }
        ]
      }, null, 2)
    },
    terraformPd: {
      name: 'infra/pagerduty.tf',
      text: [
        '# Sample Terraform PagerDuty resources (example.invalid)',
        'resource "pagerduty_schedule" "primary" {',
        '  name      = "Primary On-Call"',
        '  time_zone = "UTC"',
        '}',
        'resource "pagerduty_escalation_policy" "core" {',
        '  name      = "Core Escalation"',
        '  num_loops = 2',
        '}',
        'resource "pagerduty_service" "api" {',
        '  name              = "Public API"',
        '  escalation_policy = pagerduty_escalation_policy.core.id',
        '}',
        'resource "pagerduty_service_integration" "prometheus" {',
        '  name    = "Prometheus Alertmanager"',
        '  service = pagerduty_service.api.id',
        '}'
      ].join('\n')
    },
    alertmanagerYml: {
      name: 'monitoring/alertmanager.yml',
      text: [
        '# Sample Prometheus Alertmanager routing (example.invalid)',
        'receivers:',
        '  - name: "pd-critical"',
        '    pagerduty_configs:',
        '      - routing_key: "REDACTED_ROUTING_KEY_EXAMPLE"',
        '        send_resolved: true',
        '  - name: "legacy-oncall-test"',
        '    webhook_configs:',
        '      - url: "https://oncall.example.invalid/grafana-oncall-oss/hook"'
      ].join('\n')
    }
  };

  function calculatePricing(seats, alternatives) {
    const n = Math.max(1, Math.floor(Number(seats) || 1));
    const pdProAnnualMo = n * PD_PRICING.proAnnualPerSeatMo;
    const pdProAnnualYr = pdProAnnualMo * 12;
    const pdProMonthlyMo = n * PD_PRICING.proMonthlyPerSeatMo;
    const pdProMonthlyYr = pdProMonthlyMo * 12;

    const rows = [
      {
        name: 'PagerDuty Incident Management — Professional (Annual)',
        category: 'Per-Seat Plan ($21/user/mo billed annually; 14-day trial)',
        monthly: pdProAnnualMo,
        annual: pdProAnnualYr,
        vsProAnnual: 0
      },
      {
        name: 'PagerDuty Incident Management — Professional (Monthly)',
        category: 'Per-Seat Plan ($25/user/mo billed monthly)',
        monthly: pdProMonthlyMo,
        annual: pdProMonthlyYr,
        vsProAnnual: pdProMonthlyYr - pdProAnnualYr
      },
      {
        name: 'PD Reliability Platform — Starter (Flat Annual Package)',
        category: 'Separate platform tier ($2,800/yr) — NOT a 5-user Professional bill',
        monthly: PD_PRICING.platformStarterAnnual / 12,
        annual: PD_PRICING.platformStarterAnnual,
        vsProAnnual: PD_PRICING.platformStarterAnnual - pdProAnnualYr
      },
      {
        name: 'PD Reliability Platform — Essential (Flat Annual Package)',
        category: 'Separate platform tier ($12,000/yr)',
        monthly: PD_PRICING.platformEssentialAnnual / 12,
        annual: PD_PRICING.platformEssentialAnnual,
        vsProAnnual: PD_PRICING.platformEssentialAnnual - pdProAnnualYr
      }
    ];

    (alternatives || []).forEach((alt) => {
      if (!alt || !alt.name) return;
      const perSeat = Math.max(0, Number(alt.perSeatMo) || 0);
      const baseMo = Math.max(0, Number(alt.baseMo) || 0);
      const m = baseMo + n * perSeat;
      const yr = m * 12;
      rows.push({
        name: alt.name + ' (User-Entered Quote)',
        category: 'Editable comparison ($' + baseMo.toFixed(0) + ' base + $' + perSeat.toFixed(2) + '/seat/mo)',
        monthly: m,
        annual: yr,
        vsProAnnual: yr - pdProAnnualYr
      });
    });

    return { seats: n, pdProAnnualMo, pdProAnnualYr, pdProMonthlyMo, pdProMonthlyYr, rows };
  }

  function scanOnCallFiles(files) {
    const findings = [];
    const summaries = [];

    files.forEach((file) => {
      const text = file.text || '';
      const lines = text.split(/\r?\n/);
      let hits = 0;

      // Try JSON parsing for PagerDuty API exports
      if (file.name.toLowerCase().endsWith('.json') || text.trim().startsWith('{')) {
        try {
          const obj = JSON.parse(text);
          if (Array.isArray(obj.escalation_policies)) {
            obj.escalation_policies.forEach((ep) => {
              hits += 1;
              findings.push({
                file: file.name,
                line: 1,
                type: 'PagerDuty Escalation Policy',
                resource: ep.name || ep.id || 'unnamed_policy',
                action: 'Re-create ' + ((ep.escalation_rules || []).length) + ' escalation layer(s) and repeat loops (' + (ep.num_loops || 0) + ') in target on-call tool.'
              });
            });
          }
          if (Array.isArray(obj.services)) {
            obj.services.forEach((svc) => {
              hits += 1;
              findings.push({
                file: file.name,
                line: 1,
                type: 'PagerDuty Service',
                resource: svc.name || svc.id || 'unnamed_service',
                action: 'Map service integrations & webhooks to new receiver before retiring PagerDuty service.'
              });
            });
          }
          if (Array.isArray(obj.schedules)) {
            obj.schedules.forEach((sch) => {
              hits += 1;
              findings.push({
                file: file.name,
                line: 1,
                type: 'PagerDuty Schedule',
                resource: sch.name || sch.id || 'unnamed_schedule',
                action: 'Export rotation layers & upcoming overrides; mirror in parallel shadow mode.'
              });
            });
          }
        } catch (_err) {
          // Fall through to line-by-line scan
        }
      }

      lines.forEach((line, idx) => {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) return;

        const tfMatch = trimmed.match(/resource\s+"(pagerduty_[a-z0-9_]+)"\s+"([^"]+)"/i);
        if (tfMatch) {
          hits += 1;
          findings.push({
            file: file.name,
            line: idx + 1,
            type: 'Terraform Resource (' + tfMatch[1] + ')',
            resource: tfMatch[2],
            action: 'Replace or decouple Terraform ' + tfMatch[1] + ' resource during vendor cutover.'
          });
        }

        if (/pagerduty_configs|routing_key\s*:|service_key\s*:/i.test(trimmed)) {
          hits += 1;
          findings.push({
            file: file.name,
            line: idx + 1,
            type: 'Alerting Receiver / Routing Key',
            resource: trimmed.slice(0, 80),
            action: 'Add parallel receiver for your new on-call vendor and test page delivery before removing PagerDuty.'
          });
        }

        if (/grafana[-_\s]?oncall/i.test(trimmed)) {
          hits += 1;
          findings.push({
            file: file.name,
            line: idx + 1,
            type: 'Archived OSS Warning (Grafana OnCall OSS)',
            resource: trimmed.slice(0, 80),
            action: 'WARNING: Grafana OnCall OSS was archived on 2026-03-24. Do not target it as an actively maintained self-hosted replacement.'
          });
        }
      });

      summaries.push({
        name: file.name,
        hits,
        status: hits > 0 ? hits + ' Item(s) Mapped' : 'No PagerDuty References Found'
      });
    });

    return { findings, summaries };
  }

  function generateIcs() {
    return [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//PagerDutyExit//On-Call Cutover Review//EN',
      'BEGIN:VEVENT',
      'UID:pagerdutyexit-trial-review@pagerdutyexit.local',
      'DTSTAMP:20261226T161500Z',
      'DTSTART;VALUE=DATE:20270110',
      'DTEND;VALUE=DATE:20270111',
      'SUMMARY:On-Call Pricing & Parallel Cutover Review (Before 14-Day Trial / Renewal)',
      'DESCRIPTION:1) Confirm current PagerDuty account billing status (public pricing page removed Free tier in Dec 2026; verify whether your existing account is unaffected). 2) Compare Professional ($21/seat/mo annual or $25 monthly) vs user-entered alternatives. 3) Verify parallel test pages before retiring old routing keys.',
      'BEGIN:VALARM',
      'TRIGGER:-P3D',
      'ACTION:DISPLAY',
      'DESCRIPTION:3 days before on-call pricing / trial cutover review',
      'END:VALARM',
      'END:VEVENT',
      'END:VCALENDAR'
    ].join('\r\n');
  }

  function escapeCsv(val) {
    const s = String(val == null ? '' : val);
    return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }

  function downloadBlob(filename, content, mime) {
    const blob = new Blob([content], { type: mime || 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  function fmtMoney(n) {
    return '$' + n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }

  function el(id) { return document.getElementById(id); }

  function renderPricing() {
    if (typeof document === 'undefined') return;
    const seats = Number(el('seatCount').value) || 5;
    const alts = [
      { name: el('alt1Name').value.trim(), perSeatMo: el('alt1Seat').value, baseMo: el('alt1Base').value },
      { name: el('alt2Name').value.trim(), perSeatMo: el('alt2Seat').value, baseMo: el('alt2Base').value }
    ].filter((a) => a.name);

    const calc = calculatePricing(seats, alts);
    el('statProAnnual').textContent = fmtMoney(calc.pdProAnnualYr) + ' / yr';
    el('statProMonthly').textContent = fmtMoney(calc.pdProMonthlyYr) + ' / yr';
    el('statStarter').textContent = '$2,800.00 / yr';
    el('statEssential').textContent = '$12,000.00 / yr';

    const tbody = el('pricingBody');
    tbody.innerHTML = '';
    calc.rows.forEach((r) => {
      const tr = document.createElement('tr');
      const diffTxt = r.vsProAnnual === 0
        ? '<span class="badge">Baseline</span>'
        : (r.vsProAnnual < 0
          ? '<span class="badge ok">Saves ' + fmtMoney(Math.abs(r.vsProAnnual)) + '/yr</span>'
          : '<span class="badge warn">+' + fmtMoney(r.vsProAnnual) + '/yr</span>');
      tr.innerHTML =
        '<td><strong>' + r.name + '</strong><div class="small">' + r.category + '</div></td>' +
        '<td>' + fmtMoney(r.monthly) + '</td>' +
        '<td><strong>' + fmtMoney(r.annual) + '</strong></td>' +
        '<td>' + diffTxt + '</td>';
      tbody.appendChild(tr);
    });
  }

  function runScan() {
    const pasted = el('pasteCode').value.trim();
    const files = STATE.filesLoaded.slice();
    if (pasted) {
      files.push({ name: 'pasted-config.txt', text: pasted });
    }
    if (!files.length) {
      el('scanSummary').innerHTML = '<div class="alert warn">Load a synthetic sample or upload/paste a PagerDuty JSON export, Terraform .tf, or Alertmanager YAML file first.</div>';
      el('scanTableBody').innerHTML = '';
      el('fileStatusBody').innerHTML = '';
      return;
    }

    const effectiveFiles = STATE.isPro ? files : files.slice(0, 1);
    const res = scanOnCallFiles(effectiveFiles);
    STATE.lastScan = res;

    let msg = 'Scanned <strong>' + effectiveFiles.length + '</strong> local file(s) — mapped <strong>' + res.findings.length + '</strong> on-call resource / integration item(s).';
    if (!STATE.isPro && files.length > 1) {
      msg += ' (Free mode scans 1 file at a time; unlock Pro for multi-file batch scanning.)';
    }
    el('scanSummary').innerHTML = '<div class="alert ' + (res.findings.length ? 'ok' : 'warn') + '">' + msg + '</div>';

    const fsBody = el('fileStatusBody');
    fsBody.innerHTML = '';
    res.summaries.forEach((s) => {
      const tr = document.createElement('tr');
      tr.innerHTML = '<td><code>' + s.name + '</code></td><td><span class="badge ok">' + s.status + '</span></td>';
      fsBody.appendChild(tr);
    });

    const tbody = el('scanTableBody');
    tbody.innerHTML = '';
    res.findings.forEach((f) => {
      const isArchived = f.type.includes('Archived');
      const tr = document.createElement('tr');
      tr.innerHTML =
        '<td><code>' + f.file + ':' + f.line + '</code></td>' +
        '<td><span class="badge ' + (isArchived ? 'danger' : 'ok') + '">' + f.type + '</span></td>' +
        '<td><code>' + f.resource.replace(/</g, '&lt;') + '</code></td>' +
        '<td>' + f.action + '</td>';
      tbody.appendChild(tr);
    });
  }


  function initDom() {
    if (typeof document === 'undefined') return;

    document.querySelectorAll('.tab-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.tab-btn').forEach((b) => b.classList.remove('active'));
        document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
        btn.classList.add('active');
        el(btn.dataset.tab).classList.add('active');
      });
    });

    ['seatCount', 'alt1Name', 'alt1Seat', 'alt1Base', 'alt2Name', 'alt2Seat', 'alt2Base'].forEach((id) => {
      el(id).addEventListener('input', renderPricing);
      el(id).addEventListener('change', renderPricing);
    });

    el('fileInput').addEventListener('change', (ev) => {
      const list = Array.from(ev.target.files || []);
      STATE.filesLoaded = [];
      Promise.all(list.map((file) => file.text().then((text) => ({ name: file.name, text })))).then((loaded) => {
        STATE.filesLoaded = loaded;
        el('fileCountNote').textContent = loaded.length + ' local file(s) staged (zero upload).';
        runScan();
      });
    });

    el('btnScan').addEventListener('click', runScan);
    el('btnSampleJson').addEventListener('click', () => {
      STATE.filesLoaded = [];
      el('pasteCode').value = SAMPLES.pdExportJson.text;
      runScan();
    });
    el('btnSampleTf').addEventListener('click', () => {
      STATE.filesLoaded = [];
      el('pasteCode').value = SAMPLES.terraformPd.text;
      runScan();
    });
    el('btnSampleAm').addEventListener('click', () => {
      STATE.filesLoaded = [];
      el('pasteCode').value = SAMPLES.alertmanagerYml.text;
      runScan();
    });

    el('btnExportCsv').addEventListener('click', () => {
      if (!STATE.lastScan) runScan();
      if (!STATE.lastScan) return;
      const rows = STATE.isPro ? STATE.lastScan.findings : STATE.lastScan.findings.slice(0, 5);
      const header = ['file', 'line', 'type', 'resource', 'action'];
      const lines = [header.join(',')].concat(rows.map((r) => [r.file, r.line, r.type, r.resource, r.action].map(escapeCsv).join(',')));
      downloadBlob('pagerdutyexit-inventory.csv', lines.join('\n'), 'text/csv;charset=utf-8');
    });

    el('btnExportRunbook').addEventListener('click', () => {
      if (!STATE.isPro) {
        alert('Unlock PagerDutyExit Pro (offline package) to export the Vendor-Neutral On-Call Cutover Runbook.');
        return;
      }
      const seats = Number(el('seatCount').value) || 5;
      const md = [
        '# PagerDuty On-Call Pricing & Cutover Runbook',
        '',
        '- **Team Size**: ' + seats + ' seat(s)',
        '- **PagerDuty Professional (Annual)**: $' + (seats * 21 * 12).toLocaleString() + '/yr ($21/user/mo)',
        '- **PagerDuty Professional (Monthly)**: $' + (seats * 25 * 12).toLocaleString() + '/yr ($25/user/mo)',
        '- **PD Reliability Platform Starter**: $2,800/yr (separate flat platform tier)',
        '- **PD Reliability Platform Essential**: $12,000/yr',
        '',
        '## Accuracy & Architecture Reminders',
        '- Public pricing page removed the Free plan listing between Dec 14 and Dec 21, 2026; verify your existing Free account billing status directly in PagerDuty before assuming forced charges.',
        '- Grafana OnCall OSS was archived on 2026-03-24 — do not target it as an actively maintained self-hosted replacement.'
      ].join('\n');
      downloadBlob('pagerdutyexit-cutover-runbook.md', md, 'text/markdown;charset=utf-8');
    });

    el('btnExportIcs').addEventListener('click', () => {
      if (!STATE.isPro) {
        alert('Unlock PagerDutyExit Pro (offline package) to export the .ics cutover reminder.');
        return;
      }
      downloadBlob('pagerdutyexit-cutover-review.ics', generateIcs(), 'text/calendar;charset=utf-8');
    });



    renderPricing();
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { PD_PRICING, SAMPLES, calculatePricing, scanOnCallFiles, generateIcs,  STATE };
  } else {
    window.addEventListener('DOMContentLoaded', initDom);
  }
})();

;(function () {
  function renderProPurchase() {
    var cfg = window.PAGERDUTY_EXIT_CONFIG || {};
    var box = document.getElementById("pro-purchase");
    if (!box) return;
    var price = cfg.proPriceLabel || ("$" + (cfg.proPriceUsd || cfg.priceUsd));
    if (!/one[ -]?time/i.test(price)) price += " one-time";
    document.getElementById("pro-purchase-price").textContent = price;
    var target = document.getElementById("pro-checkout");
    target.textContent = "";
    var url = typeof cfg.checkoutUrl === "string" ? cfg.checkoutUrl.trim() : "";
    if (url && /^https:\/\//i.test(url)) {
      var link = document.createElement("a");
      link.id = "pro-get-link";
      link.className = "btn";
      link.href = url;
      link.target = "_blank";
      link.rel = "noopener noreferrer";
      link.textContent = "Get Pro";
      target.appendChild(link);
    } else {
      target.textContent = "Coming soon on SellApp";
    }
    if (cfg.offlinePro === true) {
      target.textContent = "You are using the Pro offline package.";
    }
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", renderProPurchase);
  else renderProPurchase();
})();
