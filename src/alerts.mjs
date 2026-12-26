import { formatBytes } from './parsers.mjs';

const SEVERITY_RANK = { ok: 0, warn: 1, missed: 2, anomaly: 3, fail: 4 };

export function validateAlertUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    return { ok: false, reason: 'Invalid URL syntax' };
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    return { ok: false, reason: 'Only http:// and https:// webhook URLs are allowed' };
  }
  const host = parsed.hostname.toLowerCase();
  // Block cloud metadata SSRF endpoints (AWS/GCP/Azure/Alibaba IMDS)
  if (
    host === '169.254.169.254' ||
    host.startsWith('169.254.') ||
    host === 'metadata.google.internal' ||
    host === '100.100.100.200' ||
    host.startsWith('fe80:')
  ) {
    return { ok: false, reason: 'Cloud metadata / link-local addresses are blocked (SSRF protection)' };
  }
  return { ok: true, url: parsed.toString() };
}

function buildPayload(channelType, event) {
  const title = `[BackupGrid ${event.severity.toUpperCase()}] ${event.jobName} (${event.host})`;
  const text = `${title}\nClient: ${event.clientName}\nVendor: ${event.vendor}\nSize: ${formatBytes(event.sizeBytes)}\nDetail: ${event.detail}`;

  if (channelType === 'discord') {
    const color = event.severity === 'fail' ? 0xef4444 : event.severity === 'anomaly' ? 0xa855f7 : event.severity === 'missed' ? 0xf97316 : 0xf59e0b;
    return {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'BackupGrid',
        embeds: [{
          title,
          description: event.detail,
          color,
          fields: [
            { name: 'Workspace', value: event.clientName, inline: true },
            { name: 'Vendor', value: event.vendor, inline: true },
            { name: 'Size', value: formatBytes(event.sizeBytes), inline: true }
          ],
          timestamp: event.timestamp
        }]
      })
    };
  }

  if (channelType === 'slack') {
    return {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: `*${title}*\n• Workspace: ${event.clientName}\n• Vendor: ${event.vendor}\n• Size: ${formatBytes(event.sizeBytes)}\n• Detail: ${event.detail}`
      })
    };
  }

  if (channelType === 'teams') {
    return {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        '@type': 'MessageCard',
        '@context': 'https://schema.org/extensions',
        themeColor: event.severity === 'fail' ? 'EF4444' : 'F59E0B',
        summary: title,
        title,
        text
      })
    };
  }

  if (channelType === 'ntfy') {
    return {
      headers: {
        'Content-Type': 'text/plain',
        Title: title,
        Priority: event.severity === 'fail' || event.severity === 'anomaly' ? 'high' : 'default',
        Tags: event.severity === 'fail' ? 'rotating_light' : 'warning'
      },
      body: text
    };
  }

  return {
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      source: 'backupgrid',
      severity: event.severity,
      title,
      client: event.clientName,
      job: event.jobName,
      host: event.host,
      vendor: event.vendor,
      sizeBytes: event.sizeBytes,
      detail: event.detail,
      timestamp: event.timestamp
    })
  };
}

export async function dispatchAlerts(db, { job, run, severity, detail }) {
  const rank = SEVERITY_RANK[severity] ?? 0;
  if (rank <= 0 || job.muted) return [];

  const client = db.prepare('SELECT name FROM clients WHERE id = ?').get(job.client_id);
  const channels = db.prepare('SELECT * FROM alert_channels WHERE enabled = 1 ORDER BY id ASC').all();
  const dispatched = [];

  for (const ch of channels) {
    if (ch.client_id && Number(ch.client_id) !== Number(job.client_id)) continue;
    const minRank = SEVERITY_RANK[ch.min_severity] ?? 1;
    if (rank < minRank) continue;

    // Check consecutive failure threshold
    if (ch.consecutive_threshold > 1) {
      const recent = db.prepare(
        'SELECT status FROM runs WHERE job_id = ? ORDER BY received_at DESC LIMIT ?'
      ).all(job.id, ch.consecutive_threshold);
      const streak = recent.length >= ch.consecutive_threshold && recent.every(r => (SEVERITY_RANK[r.status] ?? 0) >= minRank);
      if (!streak) continue;
    }

    const urlCheck = validateAlertUrl(ch.url);
    const event = {
      severity,
      jobName: job.name,
      host: job.host,
      clientName: client ? client.name : 'Default Workspace',
      vendor: run?.vendor_detected || job.vendor || 'generic',
      sizeBytes: run?.size_bytes ?? job.last_size_bytes ?? null,
      detail: detail || run?.anomaly_reason || run?.subject || `Job reported status: ${severity}`,
      timestamp: new Date().toISOString()
    };

    let delivered = 0;
    let httpStatus = 0;
    let errMsg = '';

    if (!urlCheck.ok) {
      errMsg = urlCheck.reason;
    } else {
      const req = buildPayload(ch.type, event);
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 5000);
      try {
        const res = await fetch(urlCheck.url, {
          method: 'POST',
          headers: req.headers,
          body: req.body,
          signal: ctrl.signal
        });
        httpStatus = res.status;
        delivered = res.ok ? 1 : 0;
        if (!res.ok) errMsg = `HTTP ${res.status}`;
      } catch (err) {
        errMsg = err && err.message ? err.message : 'Network error';
      } finally {
        clearTimeout(timer);
      }
    }

    const nowIso = new Date().toISOString();
    db.prepare(
      'UPDATE alert_channels SET last_sent_at = ?, last_error = ? WHERE id = ?'
    ).run(nowIso, errMsg, ch.id);

    db.prepare(
      `INSERT INTO alert_logs (channel_id, job_id, severity, message, delivered, http_status, error, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(ch.id, job.id, severity, event.detail, delivered, httpStatus, errMsg, nowIso);

    dispatched.push({ channelId: ch.id, delivered: Boolean(delivered), httpStatus, error: errMsg });
  }

  return dispatched;
}
