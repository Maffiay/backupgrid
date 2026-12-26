const state = {
  bootstrap: null,
  matrix: null,
  selectedClientId: '',
  activeJobId: null
};

let jsErrors = 0;
window.addEventListener('error', () => {
  jsErrors++;
  document.body.setAttribute('data-js-errors', String(jsErrors));
});
window.addEventListener('unhandledrejection', () => {
  jsErrors++;
  document.body.setAttribute('data-js-errors', String(jsErrors));
});

const $ = (id) => document.getElementById(id);

function esc(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtBytes(b) {
  if (b === null || b === undefined || !Number.isFinite(Number(b))) return '—';
  let v = Number(b);
  if (v < 1024) return `${v} B`;
  const u = ['KB', 'MB', 'GB', 'TB', 'PB'];
  let i = -1;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v >= 100 ? v.toFixed(0) : v >= 10 ? v.toFixed(1) : v.toFixed(2)} ${u[i]}`;
}

function fmtDur(sec) {
  if (sec === null || sec === undefined || !Number.isFinite(Number(sec))) return '—';
  const n = Math.max(0, Math.round(Number(sec)));
  if (n < 60) return `${n}s`;
  const h = Math.floor(n / 3600);
  const m = Math.floor((n % 3600) / 60);
  const s = n % 60;
  return h > 0 ? `${h}h ${m}m` : `${m}m ${s}s`;
}

let toastTimer;
function showToast(msg, kind = 'ok') {
  const el = $('toast');
  el.textContent = msg;
  el.className = `toast show ${kind}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.className = 'toast'; }, 3600);
}

async function api(url, opts = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { data = { raw: text }; }
  if (!res.ok) {
    const err = new Error(data?.message || data?.error || `HTTP ${res.status}`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

function switchView(viewName) {
  document.querySelectorAll('.nav-tab').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.view === viewName);
  });
  document.querySelectorAll('.view').forEach(sec => {
    sec.classList.toggle('active', sec.id === `view-${viewName}`);
  });
  if (viewName === 'alerts') loadAlerts();
  if (viewName === 'drills') loadDrills();
  if (viewName === 'parsers') loadParsers();
}

function renderBrandAndLicense() {
  const b = state.bootstrap;
  if (!b) return;
  $('brandName').textContent = b.brand.name || 'BackupGrid';
  document.documentElement.style.setProperty('--accent', b.brand.accent || '#10b981');
  $('brandNameInput').value = b.brand.name || 'BackupGrid';
  $('brandAccentInput').value = b.brand.accent || '#10b981';
  $('smtpPortLabel').textContent = b.smtpPort > 0 ? `:${b.smtpPort}` : 'Disabled';

  const lic = b.license;
  const badge = $('licenseBadge');
  const pill = $('licStatusPill');
  if (lic.active) {
    badge.textContent = `PRO · ${lic.tier.toUpperCase()}`;
    badge.classList.add('pro');
    pill.textContent = `VERIFIED OFFLINE (${lic.kid})`;
    pill.className = 'status-pill status-ok';
    $('licDetailsBox').textContent = [
      `Status:     ACTIVE (100% Offline Cryptographic Verification — Zero Phone-Home)`,
      `Algorithm:  ${lic.algorithm}`,
      `Key ID:     ${lic.kid}`,
      `Tier:       ${lic.label}`,
      `Workspaces: ${lic.maxClients === 0 ? 'Unlimited Clients (MSP)' : `Up to ${lic.maxClients} Workspaces`}`,
      `Issued:     ${lic.issuedAt || '—'}   Expires: ${lic.expiresAt || 'Never (Lifetime)'}`
    ].join('\n');
  } else {
    badge.textContent = 'Community Core';
    badge.classList.remove('pro');
    pill.textContent = 'COMMUNITY CORE (MIT)';
    pill.className = 'status-pill status-pending';
    $('licDetailsBox').textContent = 'Tier: Community Core (MIT) — Unlimited jobs in 1 workspace, built-in SMTP sink, 10 vendor parsers, silent size-drop anomaly engine, 1 webhook alert, CSV export.';
  }

  document.querySelectorAll('[data-pro-chip]').forEach(el => {
    const unlocked = lic.active;
    el.classList.toggle('unlocked', unlocked);
    el.textContent = unlocked ? 'PRO ✓' : 'PRO';
  });
  $('drillsProLock').style.display = lic.active ? 'none' : 'flex';
  $('parsersProLock').style.display = lic.active ? 'none' : 'flex';

  // Populate client selects
  const cOpts = b.clients.map(c => `<option value="${c.id}">${esc(c.name)}</option>`).join('');
  $('clientFilter').innerHTML = `<option value="">All Workspaces (${b.clients.length})</option>${cOpts}`;
  $('clientFilter').value = state.selectedClientId;
  $('jobClient').innerHTML = cOpts;
  $('reportClientSelect').innerHTML = `<option value="">All Workspaces</option>${cOpts}`;

  $('clientsList').innerHTML = b.clients.map(c => `
    <div style="display:flex;justify-content:space-between;align-items:center;padding:8px 10px;border:1px solid var(--border);border-radius:8px;margin-bottom:6px;background:#0c1322">
      <div><strong>${esc(c.name)}</strong> <span class="job-meta">${esc(c.contact_email || c.slug)}</span></div>
      <span class="mono" style="font-size:11px;color:var(--text-muted)">SLA ${c.sla_target_pct}%</span>
    </div>
  `).join('');

  // Vendors dropdown
  $('jobVendor').innerHTML = `<option value="auto">Auto-Detect (Recommended)</option>` +
    b.vendors.map(v => `<option value="${v.id}">${esc(v.name)}</option>`).join('');
}

function renderMatrix() {
  const m = state.matrix;
  if (!m) return;
  const s = m.summary;
  $('kpiSla').textContent = `${s.fleetSlaPct.toFixed(1)}%`;
  $('kpiSlaSub').textContent = `${m.days}-day compliance window`;
  $('kpiJobs').textContent = String(s.totalJobs);
  $('kpiHealthySub').textContent = `${s.healthyJobs} healthy · ${s.activeAlerts} need attention`;
  $('kpiAnomalies').textContent = String(s.anomaliesCount);
  $('kpiFails').textContent = String(s.failsCount + s.missedCount);
  $('kpiMissedSub').textContent = `${s.failsCount} failed · ${s.missedCount} missed RPO`;
  $('kpiBytes').textContent = fmtBytes(s.totalProtectedBytes);
  $('kpiDrills').textContent = String(s.restoreOverdueCount);
  $('matrixRangeLabel').textContent = `${m.dayKeys[0]} → ${m.dayKeys[m.dayKeys.length - 1]}`;

  // Anomaly highlight banner
  const urgent = m.rows.find(r => r.last_status === 'anomaly' || r.last_status === 'fail' || r.last_status === 'missed');
  if (urgent) {
    const latestCell = [...urgent.cells].reverse().find(c => c.status !== 'none');
    $('anomalyBanner').style.display = 'flex';
    $('anomalyBannerText').textContent = `${urgent.name} (${urgent.host}) — ${latestCell?.anomalyReason || urgent.last_status.toUpperCase()}`;
    $('btnJumpAnomaly').onclick = () => openJobDrawer(urgent.id);
  } else {
    $('anomalyBanner').style.display = 'none';
  }

  // Update job dropdowns for simulator & restore drills
  const jobOpts = m.rows.map(r => `<option value="${r.id}">${esc(r.name)} (${esc(r.host)})</option>`).join('');
  $('simJobId').innerHTML = `<option value="">Auto-match by subject / auto-discover</option>${jobOpts}`;
  $('drillJobId').innerHTML = jobOpts || '<option value="">Create a job first</option>';

  if (m.rows.length === 0) {
    $('matrixBody').innerHTML = '';
    $('emptyGrid').style.display = 'block';
    return;
  }
  $('emptyGrid').style.display = 'none';

  $('matrixBody').innerHTML = m.rows.map(row => {
    const cellsHtml = row.cells.map(c => {
      const tip = c.status === 'none'
        ? `${c.date}: No report`
        : `${c.date} · ${c.status.toUpperCase()} · Size: ${fmtBytes(c.sizeBytes)} · Dur: ${fmtDur(c.durationSec)}${c.anomalyReason ? ' · ' + c.anomalyReason : ''}`;
      return `<div class="hm-cell hm-${esc(c.status)}" title="${esc(tip)}"></div>`;
    }).join('');

    const drillHtml = row.drillOverdue
      ? `<span class="status-pill status-warn">${row.drillDaysAgo === null ? 'NEVER' : `${row.drillDaysAgo}d OVERDUE`}</span>`
      : `<span class="status-pill status-ok">${row.drillDaysAgo}d AGO</span>`;

    return `<tr class="job-row" data-job-id="${row.id}">
      <td>
        <div class="job-name">${esc(row.name)}</div>
        <div class="job-meta">${esc(row.client_name)} · ${esc(row.host)} · RPO ${row.schedule_hours}h</div>
      </td>
      <td><span class="vendor-tag">${esc(row.vendor)}</span></td>
      <td><span class="status-pill status-${esc(row.last_status || 'pending')}">${esc(row.last_status || 'pending')}</span></td>
      <td class="num">
        <div><strong>${fmtBytes(row.last_size_bytes)}</strong></div>
        <div class="job-meta">14d med: ${fmtBytes(row.baseline_size_bytes)}</div>
      </td>
      <td class="num" style="font-weight:800;color:${row.slaPct >= 95 ? '#34d399' : '#fbbf24'}">${row.slaPct.toFixed(1)}%</td>
      <td><div class="heatmap-strip">${cellsHtml}</div></td>
      <td>${drillHtml}</td>
    </tr>`;
  }).join('');

  document.querySelectorAll('.job-row').forEach(tr => {
    tr.addEventListener('click', () => openJobDrawer(Number(tr.dataset.jobId)));
  });
}

function renderSparkline(runs, baselineBytes) {
  const pts = [...runs].reverse().filter(r => r.size_bytes !== null && r.size_bytes !== undefined);
  if (pts.length === 0) return '<div class="job-meta">No numeric payload size samples yet.</div>';
  const w = 560;
  const h = 92;
  const maxVal = Math.max(1, baselineBytes || 0, ...pts.map(p => p.size_bytes));
  const step = pts.length > 1 ? (w - 24) / (pts.length - 1) : 0;

  const coords = pts.map((p, i) => {
    const x = 12 + i * step;
    const y = h - 14 - ((p.size_bytes / maxVal) * (h - 28));
    return { x, y, status: p.status, size: p.size_bytes, date: p.received_at.slice(0, 10) };
  });
  const poly = coords.map(c => `${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(' ');
  const baseY = baselineBytes ? (h - 14 - ((baselineBytes / maxVal) * (h - 28))) : null;

  const dots = coords.map(c => {
    const col = c.status === 'anomaly' ? '#a855f7' : c.status === 'fail' ? '#ef4444' : c.status === 'warn' ? '#f59e0b' : '#10b981';
    return `<circle cx="${c.x.toFixed(1)}" cy="${c.y.toFixed(1)}" r="${c.status === 'anomaly' || c.status === 'fail' ? 4.5 : 2.6}" fill="${col}"><title>${esc(c.date)}: ${fmtBytes(c.size)} (${c.status})</title></circle>`;
  }).join('');

  return `<svg viewBox="0 0 ${w} ${h}" width="100%" height="${h}" role="img" aria-label="Backup size trend">
    ${baseY !== null ? `<line x1="10" y1="${baseY.toFixed(1)}" x2="${w - 10}" y2="${baseY.toFixed(1)}" stroke="#38bdf8" stroke-dasharray="4 4" stroke-opacity="0.55" />` : ''}
    <polyline fill="none" stroke="#10b981" stroke-width="2" stroke-opacity="0.8" points="${poly}" />
    ${dots}
  </svg>`;
}

async function openJobDrawer(jobId) {
  state.activeJobId = jobId;
  const data = await api(`/api/jobs/${jobId}`);
  const j = data.job;
  $('drawerTitle').textContent = j.name;
  $('drawerSub').textContent = `${j.client_name} · ${j.host} · vendor=${j.vendor} · RPO=${j.schedule_hours}h (+${j.grace_minutes}m) · drop-threshold=${j.size_drop_pct_threshold}%`;
  $('drawerBaselineText').textContent = `14d median: ${fmtBytes(j.baseline_size_bytes)}`;
  $('drawerSparkline').innerHTML = renderSparkline(data.runs, j.baseline_size_bytes);

  const origin = window.location.origin;
  const smtpPort = state.bootstrap?.smtpPort || 2525;
  $('drawerEndpoints').textContent = [
    `SMTP Target:   ${j.token}@backupgrid.local  (port ${smtpPort})`,
    `JSON Webhook:  POST ${origin}/api/ingest/${j.token}`,
    `Ping (HC-ok):  GET  ${origin}/ping/${j.token}?size=<bytes>&duration=<sec>`
  ].join('\n');

  $('drawerRunsBody').innerHTML = data.runs.map(r => `<tr>
    <td class="mono" style="font-size:11px;white-space:nowrap">${esc(r.received_at.replace('T', ' ').slice(0, 19))}</td>
    <td><span class="status-pill status-${esc(r.status)}">${esc(r.status)}</span></td>
    <td class="num">${fmtBytes(r.size_bytes)}</td>
    <td class="num">${fmtDur(r.duration_sec)}</td>
    <td style="font-size:12px;color:${r.anomaly_reason ? '#e9d5ff' : 'var(--text-muted)'}">${esc(r.anomaly_reason || r.subject || '—')}</td>
  </tr>`).join('') || '<tr><td colspan="5" style="text-align:center;color:var(--text-muted)">No runs recorded yet.</td></tr>';

  $('jobDrawerBackdrop').classList.add('open');
}

async function loadAlerts() {
  const data = await api('/api/alerts');
  $('alertChannelsList').innerHTML = data.channels.length === 0
    ? '<div style="color:var(--text-muted)">No alert channels configured yet.</div>'
    : data.channels.map(ch => `
      <div style="display:flex;justify-content:space-between;align-items:center;gap:10px;padding:10px;border:1px solid var(--border);border-radius:8px;margin-bottom:8px;background:#0c1322">
        <div>
          <strong>${esc(ch.name)}</strong> <span class="vendor-tag">${esc(ch.type)}</span>
          <div class="job-meta">${esc(ch.url)} · min=${esc(ch.min_severity)} · streak=${ch.consecutive_threshold}</div>
        </div>
        <button class="btn btn-danger btn-sm" data-del-alert="${ch.id}" type="button">Remove</button>
      </div>
    `).join('');
  document.querySelectorAll('[data-del-alert]').forEach(btn => {
    btn.addEventListener('click', async () => {
      await api(`/api/alerts/${btn.dataset.delAlert}`, { method: 'DELETE' });
      showToast('Alert channel removed');
      loadAlerts();
    });
  });

  $('alertLogsList').textContent = data.logs.length === 0
    ? 'No alerts dispatched yet.'
    : data.logs.map(l => `[${l.created_at.slice(0, 19)}] [${l.severity.toUpperCase()}] ${l.channel_name || 'channel'} -> ${l.delivered ? 'OK ' + l.http_status : 'ERR ' + l.error} | ${l.message}`).join('\n');
}

async function loadDrills() {
  const data = await api('/api/restore-drills');
  $('drillsBody').innerHTML = data.drills.map(d => `<tr>
    <td class="mono" style="font-size:12px">${esc(d.drilled_at.slice(0, 10))}</td>
    <td><strong>${esc(d.job_name)}</strong><div class="job-meta">${esc(d.host)} · ${esc(d.client_name)}</div></td>
    <td>${esc(d.verified_by)}</td>
    <td class="num">${fmtDur(d.restore_duration_sec)}</td>
    <td><span class="status-pill status-${d.outcome === 'pass' ? 'ok' : 'fail'}">${esc(d.outcome)}</span></td>
  </tr>`).join('') || '<tr><td colspan="5" style="text-align:center;color:var(--text-muted)">No restore drills logged yet.</td></tr>';
}

async function loadParsers() {
  const data = await api('/api/parsers');
  $('parsersList').innerHTML = data.parsers.length === 0
    ? '<div style="color:var(--text-muted)">No custom regex parsers configured yet.</div>'
    : data.parsers.map(p => `
      <div style="display:flex;justify-content:space-between;align-items:center;padding:10px;border:1px solid var(--border);border-radius:8px;margin-bottom:8px;background:#0c1322">
        <div>
          <strong>${esc(p.name)}</strong>
          <div class="job-meta">match=/${esc(p.subject_regex)}/i · size=/${esc(p.size_regex || '—')}/</div>
        </div>
        <button class="btn btn-danger btn-sm" data-del-parser="${p.id}" type="button">Delete</button>
      </div>
    `).join('');
  document.querySelectorAll('[data-del-parser]').forEach(btn => {
    btn.addEventListener('click', async () => {
      await api(`/api/parsers/${btn.dataset.delParser}`, { method: 'DELETE' });
      showToast('Custom parser deleted');
      loadParsers();
    });
  });
}

async function refreshAll() {
  state.bootstrap = await api('/api/bootstrap');
  renderBrandAndLicense();
  const q = state.selectedClientId ? `?clientId=${encodeURIComponent(state.selectedClientId)}&days=30` : '?days=30';
  state.matrix = await api(`/api/matrix${q}`);
  renderMatrix();
}

const SIM_PRESETS = {
  pgdump_corrupt: {
    subject: '[OK] PostgreSQL Billing Dump on db-prod-01',
    body: 'pg_dump completed with exit code 0\nDump size: 1.2 KB\nDuration: 00:00:02\nNote: Silent empty dump after schema permission drift!'
  },
  veeam: {
    subject: '[Success] Veeam Backup & Replication — ACME-DC01',
    body: 'Status: Success\nProcessed objects: 6\nTotal size: 144.2 GB\nDuration: 0:21:18\nRepository: Offsite-S3-Immutable'
  },
  proxmox: {
    subject: 'vzdump backup status (pve-node-01): backup successful',
    body: 'Proxmox Backup Server vzdump task completed.\nTotal size: 49.1 GiB\nTotal running time: 12m 15s\nGuests: 14'
  },
  synology: {
    subject: '[ACME-DS923] Hyper Backup task Vault-NAS failed',
    body: 'Synology Hyper Backup failed to back up shared folder /volume1/cases.\nError: Destination S3 quota exceeded.\nBackup Size: 0 B\nDuration: 00:01:12'
  },
  restic: {
    subject: 'Restic S3 Offsite Snapshot Completed',
    body: 'Files: 412 new, 19 changed, 42380 unmodified\nAdded to the repository: 1.42 GiB\nprocessed 42811 files, 18.6 GiB in 4:08\nsnapshot 9f8a7c6b saved'
  }
};

function bindEvents() {
  document.querySelectorAll('.nav-tab').forEach(btn => {
    btn.addEventListener('click', () => switchView(btn.dataset.view));
  });
  document.querySelectorAll('[data-goto]').forEach(btn => {
    btn.addEventListener('click', () => switchView(btn.dataset.goto));
  });

  $('clientFilter').addEventListener('change', async (e) => {
    state.selectedClientId = e.target.value;
    await refreshAll();
  });

  $('btnSweep').addEventListener('click', async () => {
    const r = await api('/api/sweep', { method: 'POST' });
    showToast(`RPO watchdog sweep finished: ${r.newlyMissed} newly missed jobs.`);
    await refreshAll();
  });

  const openModal = () => $('jobModalBackdrop').classList.add('open');
  $('btnNewJob').addEventListener('click', openModal);
  $('btnEmptyNewJob').addEventListener('click', openModal);
  $('btnCloseJobModal').addEventListener('click', () => $('jobModalBackdrop').classList.remove('open'));
  $('btnCloseDrawer').addEventListener('click', () => $('jobDrawerBackdrop').classList.remove('open'));

  $('btnDeleteJob').addEventListener('click', async () => {
    if (!state.activeJobId) return;
    await api(`/api/jobs/${state.activeJobId}`, { method: 'DELETE' });
    $('jobDrawerBackdrop').classList.remove('open');
    showToast('Backup job deleted');
    await refreshAll();
  });

  $('btnLoadDemo').addEventListener('click', async () => {
    await api('/api/demo/seed', { method: 'POST' });
    showToast('Loaded 30-day multi-vendor sample fleet');
    await refreshAll();
  });

  $('jobForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/jobs', {
        method: 'POST',
        body: JSON.stringify({
          name: $('jobName').value,
          host: $('jobHost').value,
          clientId: Number($('jobClient').value),
          vendor: $('jobVendor').value,
          scheduleHours: Number($('jobSchedule').value),
          graceMinutes: Number($('jobGrace').value),
          sizeDropPctThreshold: Number($('jobDropPct').value),
          matchPattern: $('jobMatch').value
        })
      });
      $('jobForm').reset();
      $('jobModalBackdrop').classList.remove('open');
      showToast('Backup job created');
      await refreshAll();
    } catch (err) { showToast(err.message, 'err'); }
  });

  // Ingest lab presets
  document.querySelectorAll('[data-preset]').forEach(btn => {
    btn.addEventListener('click', () => {
      const p = SIM_PRESETS[btn.dataset.preset];
      if (!p) return;
      $('simSubject').value = p.subject;
      $('simBody').value = p.body;
    });
  });

  const runSim = async (dryRun) => {
    try {
      const out = await api('/api/ingest/email', {
        method: 'POST',
        body: JSON.stringify({
          jobId: $('simJobId').value ? Number($('simJobId').value) : null,
          subject: $('simSubject').value,
          body: $('simBody').value,
          dryRun
        })
      });
      $('simResultBox').style.display = 'block';
      $('simResultBox').textContent = JSON.stringify(out, null, 2);
      if (!dryRun) {
        showToast(`Ingested report -> status: ${out.run?.status?.toUpperCase() || 'OK'}`);
        await refreshAll();
      }
    } catch (err) { showToast(err.message, 'err'); }
  };
  $('btnSimDryRun').addEventListener('click', () => runSim(true));
  $('btnSimIngest').addEventListener('click', () => runSim(false));

  $('alertForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/alerts', {
        method: 'POST',
        body: JSON.stringify({
          name: $('alertName').value,
          type: $('alertType').value,
          url: $('alertUrl').value,
          minSeverity: $('alertSeverity').value,
          consecutiveThreshold: Number($('alertConsecutive').value)
        })
      });
      $('alertForm').reset();
      showToast('Alert channel saved');
      loadAlerts();
    } catch (err) { showToast(err.message, 'err'); }
  });

  $('drillForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/restore-drills', {
        method: 'POST',
        body: JSON.stringify({
          jobId: Number($('drillJobId').value),
          verifiedBy: $('drillBy').value,
          restoreDurationSec: Number($('drillDur').value),
          outcome: $('drillOutcome').value,
          checksumVerified: true,
          notes: $('drillNotes').value
        })
      });
      $('drillForm').reset();
      showToast('Restore drill recorded');
      await Promise.all([loadDrills(), refreshAll()]);
    } catch (err) { showToast(err.message, 'err'); }
  });

  $('parserForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/parsers', {
        method: 'POST',
        body: JSON.stringify({
          name: $('cpName').value,
          subjectRegex: $('cpSubject').value,
          failRegex: $('cpFail').value,
          warnRegex: $('cpWarn').value,
          sizeRegex: $('cpSize').value,
          durationRegex: $('cpDur').value
        })
      });
      $('parserForm').reset();
      showToast('Custom parser saved');
      loadParsers();
    } catch (err) { showToast(err.message, 'err'); }
  });

  $('licenseForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      const r = await api('/api/license', {
        method: 'POST',
        body: JSON.stringify({ licenseKey: $('licenseKeyInput').value })
      });
      $('licenseKeyInput').value = '';
      showToast(`Offline ES256 Pro license activated (${r.license.kid})!`);
      await refreshAll();
    } catch (err) { showToast(err.message, 'err'); }
  });

  $('btnClearLicense').addEventListener('click', async () => {
    await api('/api/license', { method: 'POST', body: JSON.stringify({ licenseKey: '' }) });
    $('licenseKeyInput').value = '';
    showToast('Reverted to Community Core (MIT)');
    await refreshAll();
  });

  $('clientForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/clients', {
        method: 'POST',
        body: JSON.stringify({ name: $('clientName').value, contactEmail: $('clientEmail').value })
      });
      $('clientForm').reset();
      showToast('Client workspace created');
      await refreshAll();
    } catch (err) { showToast(err.message, 'err'); }
  });

  $('brandForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    try {
      await api('/api/settings/branding', {
        method: 'POST',
        body: JSON.stringify({ brandName: $('brandNameInput').value, brandAccent: $('brandAccentInput').value })
      });
      showToast('White-label branding updated');
      await refreshAll();
    } catch (err) { showToast(err.message, 'err'); }
  });

  const exportCsv = () => {
    const q = state.selectedClientId ? `?clientId=${encodeURIComponent(state.selectedClientId)}&days=30` : '?days=30';
    window.location.href = `/api/reports/csv${q}`;
  };
  $('btnExportCsv').addEventListener('click', exportCsv);
  $('btnDownloadCsv2').addEventListener('click', exportCsv);

  $('btnOpenDossier').addEventListener('click', async () => {
    const cid = $('reportClientSelect').value;
    const url = `/api/reports/compliance?days=30${cid ? `&clientId=${encodeURIComponent(cid)}` : ''}`;
    try {
      const res = await fetch(url);
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        throw new Error(d.message || 'Pro license required for compliance dossier');
      }
      window.open(url, '_blank', 'noopener');
    } catch (err) { showToast(err.message, 'err'); }
  });

  // Live SSE updates (can be disabled with ?nosse=1 for static capture/testing)
  if (!new URLSearchParams(window.location.search).has('nosse')) {
    try {
      const es = new EventSource('/api/events');
      es.addEventListener('run', () => refreshAll().catch(() => {}));
      es.addEventListener('sweep', () => refreshAll().catch(() => {}));
    } catch {}
  }
}

bindEvents();
refreshAll().then(() => {
  const params = new URLSearchParams(window.location.search);
  const view = params.get('view');
  if (view) switchView(view);
  const openJob = params.get('openJob');
  if (openJob) openJobDrawer(Number(openJob)).catch(() => {});
  const preset = params.get('preset');
  if (preset && SIM_PRESETS[preset]) {
    $('simSubject').value = SIM_PRESETS[preset].subject;
    $('simBody').value = SIM_PRESETS[preset].body;
  }
}).catch(err => showToast(err.message, 'err'));
