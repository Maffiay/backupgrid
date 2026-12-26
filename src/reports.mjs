import { buildComplianceMatrix, getSetting } from './db.mjs';
import { formatBytes, formatDuration } from './parsers.mjs';

export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function generateCsvExport(db, { clientId = null, days = 30 } = {}) {
  const cutoff = new Date(Date.now() - Math.min(365, Math.max(1, Number(days) || 30)) * 86400_000).toISOString();
  const sql = clientId
    ? `SELECT r.received_at, c.name AS client_name, j.host, j.name AS job_name, r.vendor_detected, r.source, r.status, r.raw_status, r.size_bytes, r.files_count, r.duration_sec, r.anomaly_reason, r.subject
       FROM runs r JOIN jobs j ON j.id = r.job_id JOIN clients c ON c.id = j.client_id
       WHERE j.client_id = ? AND r.received_at >= ?
       ORDER BY r.received_at DESC`
    : `SELECT r.received_at, c.name AS client_name, j.host, j.name AS job_name, r.vendor_detected, r.source, r.status, r.raw_status, r.size_bytes, r.files_count, r.duration_sec, r.anomaly_reason, r.subject
       FROM runs r JOIN jobs j ON j.id = r.job_id JOIN clients c ON c.id = j.client_id
       WHERE r.received_at >= ?
       ORDER BY r.received_at DESC`;

  const rows = clientId ? db.prepare(sql).all(Number(clientId), cutoff) : db.prepare(sql).all(cutoff);
  const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const headers = ['received_at', 'client', 'host', 'job', 'vendor', 'source', 'status', 'raw_status', 'size_bytes', 'files_count', 'duration_sec', 'anomaly_reason', 'subject'];
  const lines = [headers.join(',')];
  for (const r of rows) {
    lines.push([
      r.received_at, r.client_name, r.host, r.job_name, r.vendor_detected,
      r.source, r.status, r.raw_status, r.size_bytes ?? '', r.files_count ?? '',
      r.duration_sec ?? '', r.anomaly_reason, r.subject
    ].map(esc).join(','));
  }
  return '\uFEFF' + lines.join('\n') + '\n';
}

export function generateComplianceDossierHtml(db, { clientId = null, days = 30, licenseState } = {}) {
  const matrix = buildComplianceMatrix(db, { clientId, days });
  const brandName = getSetting(db, 'brand_name', 'BackupGrid');
  const brandAccent = getSetting(db, 'brand_accent', '#10b981');
  const safeAccent = /^#[0-9a-fA-F]{6}$/.test(brandAccent) ? brandAccent : '#10b981';

  const clientTitle = clientId && matrix.rows[0]
    ? matrix.rows[0].client_name
    : 'All Managed Workspaces';

  const incidentsSql = clientId
    ? `SELECT r.received_at, c.name AS client_name, j.host, j.name AS job_name, r.status, r.size_bytes, r.anomaly_reason, r.subject
       FROM runs r JOIN jobs j ON j.id = r.job_id JOIN clients c ON c.id = j.client_id
       WHERE j.client_id = ? AND r.status IN ('fail', 'anomaly', 'missed', 'warn') AND r.received_at >= ?
       ORDER BY r.received_at DESC LIMIT 40`
    : `SELECT r.received_at, c.name AS client_name, j.host, j.name AS job_name, r.status, r.size_bytes, r.anomaly_reason, r.subject
       FROM runs r JOIN jobs j ON j.id = r.job_id JOIN clients c ON c.id = j.client_id
       WHERE r.status IN ('fail', 'anomaly', 'missed', 'warn') AND r.received_at >= ?
       ORDER BY r.received_at DESC LIMIT 40`;
  const cutoffIso = matrix.dayKeys[0] + 'T00:00:00.000Z';
  const incidents = clientId ? db.prepare(incidentsSql).all(Number(clientId), cutoffIso) : db.prepare(incidentsSql).all(cutoffIso);

  const drillsSql = clientId
    ? `SELECT d.*, j.name AS job_name, j.host, c.name AS client_name
       FROM restore_drills d JOIN jobs j ON j.id = d.job_id JOIN clients c ON c.id = j.client_id
       WHERE j.client_id = ? ORDER BY d.drilled_at DESC LIMIT 30`
    : `SELECT d.*, j.name AS job_name, j.host, c.name AS client_name
       FROM restore_drills d JOIN jobs j ON j.id = d.job_id JOIN clients c ON c.id = j.client_id
       ORDER BY d.drilled_at DESC LIMIT 30`;
  const drills = clientId ? db.prepare(drillsSql).all(Number(clientId)) : db.prepare(drillsSql).all();

  const statusColor = (st) => ({
    ok: '#10b981',
    warn: '#f59e0b',
    anomaly: '#a855f7',
    missed: '#f97316',
    fail: '#ef4444',
    none: '#e2e8f0'
  }[st] || '#cbd5e1');

  const jobRowsHtml = matrix.rows.map(r => {
    const dots = r.cells.map(c =>
      `<span title="${escapeHtml(`${c.date}: ${c.status.toUpperCase()}`)}" style="display:inline-block;width:9px;height:14px;border-radius:2px;margin-right:2px;background:${statusColor(c.status)}"></span>`
    ).join('');
    return `<tr>
      <td><strong>${escapeHtml(r.name)}</strong><div class="sub">${escapeHtml(r.client_name)} · ${escapeHtml(r.host)}</div></td>
      <td><span class="tag">${escapeHtml(r.vendor)}</span></td>
      <td class="num">${r.slaPct.toFixed(1)}%</td>
      <td class="num">${escapeHtml(formatBytes(r.last_size_bytes))}</td>
      <td>${dots}</td>
      <td>${r.drillOverdue ? '<span class="pill warn">Overdue</span>' : `<span class="pill ok">${r.drillDaysAgo}d ago</span>`}</td>
    </tr>`;
  }).join('\n');

  const incRowsHtml = incidents.length === 0
    ? '<tr><td colspan="5" style="text-align:center;color:#64748b;padding:16px">Zero failures, silent anomalies, or missed RPO windows during this audit period.</td></tr>'
    : incidents.map(i => `<tr>
        <td class="mono">${escapeHtml(i.received_at.replace('T', ' ').slice(0, 19))} UTC</td>
        <td><strong>${escapeHtml(i.job_name)}</strong> (${escapeHtml(i.host)})</td>
        <td><span class="pill ${escapeHtml(i.status)}">${escapeHtml(i.status.toUpperCase())}</span></td>
        <td class="num">${escapeHtml(formatBytes(i.size_bytes))}</td>
        <td>${escapeHtml(i.anomaly_reason || i.subject || '—')}</td>
      </tr>`).join('\n');

  const drillRowsHtml = drills.length === 0
    ? '<tr><td colspan="6" style="text-align:center;color:#64748b;padding:16px">No restore drills recorded yet.</td></tr>'
    : drills.map(d => `<tr>
        <td class="mono">${escapeHtml(d.drilled_at.slice(0, 10))}</td>
        <td><strong>${escapeHtml(d.job_name)}</strong> (${escapeHtml(d.host)})</td>
        <td>${escapeHtml(d.verified_by)}</td>
        <td class="num">${escapeHtml(formatDuration(d.restore_duration_sec))}</td>
        <td>${d.checksum_verified ? 'Verified' : 'Skipped'} · <strong>${escapeHtml(d.outcome.toUpperCase())}</strong></td>
        <td>${escapeHtml(d.notes)}</td>
      </tr>`).join('\n');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>${escapeHtml(brandName)} — Backup Compliance & RPO Audit Dossier</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; padding: 32px; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; color: #0f172a; background: #f8fafc; line-height: 1.5; }
  .sheet { max-width: 1080px; margin: 0 auto; background: #ffffff; border: 1px solid #e2e8f0; border-radius: 12px; padding: 36px; box-shadow: 0 6px 24px rgba(15,23,42,0.06); }
  .hdr { display: flex; justify-content: space-between; align-items: flex-start; border-bottom: 3px solid ${safeAccent}; padding-bottom: 20px; margin-bottom: 24px; }
  .brand { font-size: 24px; font-weight: 800; letter-spacing: -0.02em; color: #0f172a; }
  .brand span { color: ${safeAccent}; }
  .meta { text-align: right; font-size: 13px; color: #475569; }
  .kpis { display: grid; grid-template-columns: repeat(5, 1fr); gap: 12px; margin-bottom: 28px; }
  .kpi { background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 8px; padding: 14px; }
  .kpi .lbl { font-size: 11px; text-transform: uppercase; letter-spacing: 0.06em; color: #64748b; font-weight: 600; }
  .kpi .val { font-size: 24px; font-weight: 800; margin-top: 4px; font-variant-numeric: tabular-nums; }
  h2 { font-size: 15px; text-transform: uppercase; letter-spacing: 0.06em; color: #334155; margin: 28px 0 12px; border-bottom: 1px solid #e2e8f0; padding-bottom: 6px; }
  table { width: 100%; border-collapse: collapse; font-size: 13px; }
  th { text-align: left; font-size: 11px; text-transform: uppercase; letter-spacing: 0.05em; color: #64748b; padding: 8px 10px; border-bottom: 1px solid #cbd5e1; background: #f8fafc; }
  td { padding: 10px; border-bottom: 1px solid #f1f5f9; vertical-align: middle; }
  .sub { font-size: 11px; color: #64748b; }
  .num { font-variant-numeric: tabular-nums; font-weight: 600; white-space: nowrap; }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: 12px; }
  .tag { display: inline-block; padding: 2px 8px; border-radius: 99px; background: #f1f5f9; color: #334155; font-size: 11px; font-weight: 600; text-transform: uppercase; }
  .pill { display: inline-block; padding: 2px 8px; border-radius: 4px; font-size: 11px; font-weight: 700; }
  .pill.ok { background: #dcfce7; color: #166534; }
  .pill.warn { background: #fef3c7; color: #92400e; }
  .pill.fail { background: #fee2e2; color: #991b1b; }
  .pill.anomaly { background: #f3e8ff; color: #6b21a8; }
  .pill.missed { background: #ffedd5; color: #9a3412; }
  .footer { margin-top: 28px; padding-top: 14px; border-top: 1px solid #e2e8f0; display: flex; justify-content: space-between; font-size: 11px; color: #64748b; }
  .print-btn { background: ${safeAccent}; color: #fff; border: 0; border-radius: 6px; padding: 8px 16px; font-weight: 700; cursor: pointer; }
  @media print { body { background: #fff; padding: 0; } .sheet { border: 0; box-shadow: none; padding: 12px; } .no-print { display: none !important; } }
</style>
</head>
<body>
<div class="sheet">
  <div class="hdr">
    <div>
      <div class="brand">${escapeHtml(brandName)} <span>Compliance Dossier</span></div>
      <div style="font-size:14px;color:#475569;margin-top:4px">Scope: <strong>${escapeHtml(clientTitle)}</strong> · Rolling ${matrix.days}-Day Backup & RPO Audit</div>
    </div>
    <div class="meta">
      <div>Generated: <strong>${escapeHtml(matrix.generatedAt.replace('T', ' ').slice(0, 19))} UTC</strong></div>
      <div>Period: ${escapeHtml(matrix.dayKeys[0])} to ${escapeHtml(matrix.dayKeys[matrix.dayKeys.length - 1])}</div>
      <div class="no-print" style="margin-top:8px"><button class="print-btn" onclick="window.print()">Print / Save PDF</button></div>
    </div>
  </div>

  <div class="kpis">
    <div class="kpi"><div class="lbl">Fleet SLA Pass Rate</div><div class="val" style="color:${matrix.summary.fleetSlaPct >= 95 ? '#059669' : '#d97706'}">${matrix.summary.fleetSlaPct.toFixed(1)}%</div></div>
    <div class="kpi"><div class="lbl">Monitored Jobs</div><div class="val">${matrix.summary.totalJobs}</div></div>
    <div class="kpi"><div class="lbl">Silent Anomalies Caught</div><div class="val" style="color:#7c3aed">${matrix.summary.anomaliesCount}</div></div>
    <div class="kpi"><div class="lbl">Failures / Missed RPO</div><div class="val" style="color:#dc2626">${matrix.summary.failsCount + matrix.summary.missedCount}</div></div>
    <div class="kpi"><div class="lbl">Protected Footprint</div><div class="val">${escapeHtml(formatBytes(matrix.summary.totalProtectedBytes))}</div></div>
  </div>

  <h2>1. ${matrix.days}-Day Backup Compliance Matrix</h2>
  <table>
    <thead><tr><th>Backup Job / Host</th><th>Vendor</th><th>SLA %</th><th>Last Size</th><th>Daily Status Strip (${matrix.days}d)</th><th>Restore Drill</th></tr></thead>
    <tbody>${jobRowsHtml || '<tr><td colspan="6" style="text-align:center;color:#64748b">No jobs configured.</td></tr>'}</tbody>
  </table>

  <h2>2. Exceptions, Silent Size-Drop Anomalies & Missed RPO Log</h2>
  <table>
    <thead><tr><th>Timestamp</th><th>Job / Host</th><th>Severity</th><th>Size</th><th>Forensic Detail</th></tr></thead>
    <tbody>${incRowsHtml}</tbody>
  </table>

  <h2>3. Restore-Drill Verification Sign-Off Ledger</h2>
  <table>
    <thead><tr><th>Date</th><th>Job / Host</th><th>Verified By</th><th>RTO</th><th>Checksum / Result</th><th>Notes</th></tr></thead>
    <tbody>${drillRowsHtml}</tbody>
  </table>

  <div class="footer">
    <div>Issued by ${escapeHtml(brandName)} Self-Hosted Audit Engine · Offline License: ${escapeHtml(licenseState?.kid || 'PRO')}</div>
    <div>100% Local SQLite Audit Trail · Zero Cloud Telemetry</div>
  </div>
</div>
</body>
</html>`;
}
