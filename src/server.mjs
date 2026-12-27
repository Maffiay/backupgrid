import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDatabase, checkpointWalTruncate, generateJobToken, slugify, getSetting, setSetting, buildComplianceMatrix } from './db.mjs';
import { verifyOfflineLicense, hasProFeature, proGateError, PRO_FEATURES } from './license.mjs';
import { BUILTIN_VENDORS, parseBackupReport, parseRawEmail } from './parsers.mjs';
import { ingestRun, sweepMissedJobs } from './anomaly.mjs';
import { startSmtpSink } from './smtp.mjs';
import { dispatchAlerts, validateAlertUrl } from './alerts.mjs';
import { generateComplianceDossierHtml, generateCsvExport } from './reports.mjs';
import { seedDemoFleet } from './demo-seed.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '../public');
const MAX_BODY_BYTES = 2 * 1024 * 1024;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png'
};

function readRequestBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        req.destroy();
        reject(new Error('PAYLOAD_TOO_LARGE'));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'SAMEORIGIN'
  });
  res.end(body);
}

function sendText(res, statusCode, text, contentType = 'text/plain; charset=utf-8', extraHeaders = {}) {
  res.writeHead(statusCode, {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    ...extraHeaders
  });
  res.end(text);
}

function matchJobForEmail(db, { envelope, email }) {
  // 1. Check RCPT TO token: bg_<hex>@... or job+bg_<hex>@...
  for (const rcpt of (envelope.rcptTo || [])) {
    const m = rcpt.match(/(bg_[a-f0-9]{16,32})/i);
    if (m) {
      const byTok = db.prepare('SELECT * FROM jobs WHERE token = ?').get(m[1]);
      if (byTok) return byTok;
    }
  }

  // 2. Match against job match_pattern (substring or regex against subject + from)
  const hay = `${email.subject}\n${email.from}`;
  const jobs = db.prepare("SELECT * FROM jobs WHERE match_pattern != '' ORDER BY id ASC").all();
  for (const j of jobs) {
    try {
      if (new RegExp(j.match_pattern, 'i').test(hay)) return j;
    } catch {
      if (hay.toLowerCase().includes(j.match_pattern.toLowerCase())) return j;
    }
  }

  return null;
}

export async function startBackupGrid({
  port = 8080,
  host = '127.0.0.1',
  smtpPort = 2525,
  smtpHost = '127.0.0.1',
  dataDir = './data',
  demoSeed = false,
  autoDiscoverSmtp = true,
  adminToken = '',
  envLicenseKey = '',
  watchdogIntervalMs = 60_000
} = {}) {
  const { db, dbPath } = createDatabase(dataDir);

  if (envLicenseKey && !getSetting(db, 'license_key')) {
    const check = verifyOfflineLicense(envLicenseKey);
    if (check.active) setSetting(db, 'license_key', envLicenseKey.trim());
  }

  if (demoSeed) {
    seedDemoFleet(db);
  }

  const sseClients = new Set();
  const broadcast = (eventName, data) => {
    const msg = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
    for (const res of sseClients) {
      try { res.write(msg); } catch { sseClients.delete(res); }
    }
  };

  const getLicenseState = () => {
    const key = getSetting(db, 'license_key') || envLicenseKey || '';
    return verifyOfflineLicense(key);
  };

  const getCustomParsers = () => {
    if (!hasProFeature(getLicenseState(), 'custom_parsers')) return [];
    return db.prepare('SELECT * FROM custom_parsers WHERE enabled = 1 ORDER BY id ASC').all();
  };

  const handleIngestEmail = async ({ envelope = { mailFrom: '', rcptTo: [] }, email, source = 'smtp', explicitJobId = null }) => {
    const parsed = parseBackupReport({
      subject: email.subject,
      body: email.body,
      customParsers: getCustomParsers()
    });

    let job = explicitJobId
      ? db.prepare('SELECT * FROM jobs WHERE id = ?').get(Number(explicitJobId))
      : matchJobForEmail(db, { envelope, email });

    if (!job && autoDiscoverSmtp) {
      const defClient = db.prepare('SELECT id FROM clients ORDER BY id ASC LIMIT 1').get();
      const rawName = (email.subject || `${parsed.vendor} backup`).replace(/^\[[^\]]+\]\s*/g, '').trim().slice(0, 64) || 'Discovered Backup Job';
      const hostMatch = (email.from || '').match(/@([a-z0-9.-]+)/i);
      const inferredHost = hostMatch ? hostMatch[1] : 'smtp-host';
      const info = db.prepare(
        `INSERT INTO jobs (client_id, name, host, vendor, token, match_pattern, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      ).run(defClient.id, rawName, inferredHost, parsed.vendor, generateJobToken(), rawName.slice(0, 24), new Date().toISOString());
      job = db.prepare('SELECT * FROM jobs WHERE id = ?').get(info.lastInsertRowid);
    }

    if (!job) {
      return { matched: false, parsed };
    }

    const res = ingestRun(db, job, parsed, { source });
    if (res.run.status !== 'ok') {
      await dispatchAlerts(db, {
        job: res.job,
        run: res.run,
        severity: res.run.status,
        detail: res.run.anomaly_reason || res.run.subject
      });
    }
    broadcast('run', { jobId: res.job.id, status: res.run.status, runId: res.run.id });
    return { matched: true, parsed, ...res };
  };

  let smtpHandle = null;
  if (smtpPort >= 0 && smtpPort !== 0) {
    smtpHandle = await startSmtpSink({
      host: smtpHost,
      port: smtpPort,
      onMessage: ({ envelope, email }) => handleIngestEmail({ envelope, email, source: 'smtp' })
    });
  } else if (smtpPort === -1) {
    // Ephemeral port mode for automated tests
    smtpHandle = await startSmtpSink({
      host: smtpHost,
      port: 0,
      onMessage: ({ envelope, email }) => handleIngestEmail({ envelope, email, source: 'smtp' })
    });
  }

  const requireAuth = (req, res, pathname) => {
    if (!adminToken) return true;
    // Public ingest endpoints authenticate via per-job secret token in URL
    if (pathname === '/api/health' || pathname.startsWith('/ping/') || pathname.startsWith('/api/ingest/bg_')) {
      return true;
    }
    if (!pathname.startsWith('/api/')) return true;
    const hdr = req.headers.authorization || '';
    const xTok = req.headers['x-backupgrid-token'] || '';
    const provided = hdr.startsWith('Bearer ') ? hdr.slice(7).trim() : String(xTok).trim();
    if (provided !== adminToken) {
      sendJson(res, 401, { error: 'UNAUTHORIZED', message: 'Valid admin token required' });
      return false;
    }
    return true;
  };

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
    const pathname = reqUrl.pathname;
    const method = (req.method || 'GET').toUpperCase();

    try {
      if (!requireAuth(req, res, pathname)) return;

      // 1. Health check
      if (method === 'GET' && pathname === '/api/health') {
        const lic = getLicenseState();
        return sendJson(res, 200, {
          ok: true,
          service: 'backupgrid',
          version: '1.0.0',
          node: process.version,
          sqlite: 'node:sqlite',
          smtpPort: smtpHandle ? smtpHandle.port : 0,
          licenseTier: lic.tier,
          licenseActive: lic.active,
          uptimeSec: Math.round(process.uptime())
        });
      }

      // 2. Live SSE stream
      if (method === 'GET' && pathname === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive'
        });
        res.write('event: connected\ndata: {"ok":true}\n\n');
        sseClients.add(res);
        req.on('close', () => sseClients.delete(res));
        return;
      }

      // 3. Healthchecks-compatible Ping Endpoints: GET/POST /ping/:token and /ping/:token/fail
      const pingMatch = pathname.match(/^\/ping\/([a-zA-Z0-9_-]+)(?:\/(fail|warn))?$/);
      if (pingMatch && (method === 'GET' || method === 'POST')) {
        const token = pingMatch[1];
        const suffix = pingMatch[2] || '';
        const job = db.prepare('SELECT * FROM jobs WHERE token = ?').get(token);
        if (!job) return sendJson(res, 404, { error: 'JOB_NOT_FOUND' });

        const rawBody = method === 'POST' ? await readRequestBody(req) : '';
        let jsonBody = null;
        if (rawBody.trim().startsWith('{')) {
          try { jsonBody = JSON.parse(rawBody); } catch {}
        }

        const qSize = reqUrl.searchParams.get('size') ?? reqUrl.searchParams.get('bytes');
        const qDur = reqUrl.searchParams.get('duration') ?? reqUrl.searchParams.get('duration_sec');
        const qFiles = reqUrl.searchParams.get('files');
        const qStatus = suffix || reqUrl.searchParams.get('status') || '';

        const parsed = jsonBody
          ? parseBackupReport({ payload: { ...jsonBody, status: qStatus || jsonBody.status }, vendorHint: job.vendor, customParsers: getCustomParsers() })
          : parseBackupReport({
              subject: `${job.name} ping${qStatus ? ` [${qStatus}]` : ''}`,
              body: rawBody || [qSize ? `size: ${qSize}` : '', qDur ? `duration: ${qDur}s` : '', qFiles ? `files: ${qFiles}` : ''].filter(Boolean).join('\n'),
              vendorHint: job.vendor,
              payload: (qSize || qDur || qFiles || qStatus) && !rawBody
                ? { status: qStatus || 'ok', size_bytes: qSize ?? undefined, duration_sec: qDur ?? undefined, files_count: qFiles ?? undefined }
                : null,
              customParsers: getCustomParsers()
            });

        if (suffix === 'fail') { parsed.status = 'fail'; parsed.rawStatus = 'fail'; }
        else if (suffix === 'warn' && parsed.status === 'ok') { parsed.status = 'warn'; parsed.rawStatus = 'warn'; }

        const out = ingestRun(db, job, parsed, { source: 'ping' });
        if (out.run.status !== 'ok') {
          await dispatchAlerts(db, {
            job: out.job,
            run: out.run,
            severity: out.run.status,
            detail: out.run.anomaly_reason || out.run.subject
          });
        }
        broadcast('run', { jobId: out.job.id, status: out.run.status, runId: out.run.id });
        return sendJson(res, 200, {
          ok: true,
          jobId: out.job.id,
          runId: out.run.id,
          status: out.run.status,
          anomalyReason: out.run.anomaly_reason || null,
          sizeBytes: out.run.size_bytes,
          durationSec: out.run.duration_sec
        });
      }

      // 4. Tokenized Webhook Ingest: POST /api/ingest/:token (JSON or Raw Log/Email)
      const ingestTokMatch = pathname.match(/^\/api\/ingest\/(bg_[a-f0-9]+)$/i);
      if (method === 'POST' && ingestTokMatch) {
        const job = db.prepare('SELECT * FROM jobs WHERE token = ?').get(ingestTokMatch[1]);
        if (!job) return sendJson(res, 404, { error: 'JOB_NOT_FOUND' });

        const rawBody = await readRequestBody(req);
        const ct = (req.headers['content-type'] || '').toLowerCase();
        let parsed;
        if (ct.includes('application/json') || rawBody.trim().startsWith('{')) {
          let payload;
          try { payload = JSON.parse(rawBody); } catch { return sendJson(res, 400, { error: 'INVALID_JSON' }); }
          parsed = parseBackupReport({ payload, vendorHint: job.vendor, customParsers: getCustomParsers() });
        } else {
          const email = parseRawEmail(rawBody);
          parsed = parseBackupReport({ subject: email.subject || job.name, body: email.body || rawBody, vendorHint: job.vendor, customParsers: getCustomParsers() });
        }

        const out = ingestRun(db, job, parsed, { source: 'webhook' });
        if (out.run.status !== 'ok') {
          await dispatchAlerts(db, {
            job: out.job,
            run: out.run,
            severity: out.run.status,
            detail: out.run.anomaly_reason || out.run.subject
          });
        }
        broadcast('run', { jobId: out.job.id, status: out.run.status, runId: out.run.id });
        return sendJson(res, 201, { ok: true, run: out.run, job: out.job });
      }

      // 5. Raw Email / Log Ingest Simulator (UI Ingest Lab)
      if (method === 'POST' && pathname === '/api/ingest/email') {
        const body = JSON.parse(await readRequestBody(req) || '{}');
        const rawEmail = String(body.rawEmail || '');
        const email = rawEmail && (rawEmail.includes('Subject:') || rawEmail.includes('\n\n'))
          ? parseRawEmail(rawEmail)
          : { subject: String(body.subject || ''), from: String(body.from || 'backup@host.local'), to: String(body.to || ''), body: String(body.body || rawEmail) };

        if (body.dryRun) {
          const parsed = parseBackupReport({ subject: email.subject, body: email.body, vendorHint: body.vendorHint || 'auto', customParsers: getCustomParsers() });
          return sendJson(res, 200, { ok: true, dryRun: true, parsed });
        }

        const out = await handleIngestEmail({
          envelope: { mailFrom: email.from, rcptTo: email.to ? [email.to] : [] },
          email,
          source: 'manual',
          explicitJobId: body.jobId || null
        });
        return sendJson(res, out.matched ? 201 : 404, out);
      }

      // 6. Meta / Bootstrap state
      if (method === 'GET' && pathname === '/api/bootstrap') {
        const lic = getLicenseState();
        const clients = db.prepare('SELECT * FROM clients ORDER BY id ASC').all();
        const brand = {
          name: hasProFeature(lic, 'whitelabel') ? getSetting(db, 'brand_name', 'BackupGrid') : 'BackupGrid',
          accent: hasProFeature(lic, 'whitelabel') ? getSetting(db, 'brand_accent', '#10b981') : '#10b981'
        };
        return sendJson(res, 200, {
          version: '1.0.0',
          smtpPort: smtpHandle ? smtpHandle.port : 0,
          vendors: BUILTIN_VENDORS,
          proFeatures: PRO_FEATURES,
          license: lic,
          brand,
          clients
        });
      }

      // 7. Compliance Matrix
      if (method === 'GET' && pathname === '/api/matrix') {
        const clientId = reqUrl.searchParams.get('clientId');
        const days = Number(reqUrl.searchParams.get('days') || 30);
        const matrix = buildComplianceMatrix(db, { clientId: clientId ? Number(clientId) : null, days });
        return sendJson(res, 200, matrix);
      }

      // 8. Clients CRUD (Multi-client >1 gated to Pro)
      if (method === 'GET' && pathname === '/api/clients') {
        const clients = db.prepare(
          `SELECT c.*, (SELECT COUNT(*) FROM jobs j WHERE j.client_id = c.id) AS job_count
           FROM clients c ORDER BY c.id ASC`
        ).all();
        return sendJson(res, 200, { clients });
      }

      if (method === 'POST' && pathname === '/api/clients') {
        const lic = getLicenseState();
        const existingCount = db.prepare('SELECT COUNT(*) AS cnt FROM clients').get().cnt;
        if (existingCount >= 1 && !hasProFeature(lic, 'multi_client')) {
          return sendJson(res, 402, proGateError('multi_client'));
        }
        if (lic.active && lic.maxClients > 0 && existingCount >= lic.maxClients) {
          return sendJson(res, 402, {
            error: 'CLIENT_LIMIT_REACHED',
            message: `Solo Pro license supports up to ${lic.maxClients} client workspaces. Upgrade to MSP Lifetime for unlimited clients.`
          });
        }
        const body = JSON.parse(await readRequestBody(req) || '{}');
        const name = String(body.name || '').trim();
        if (!name) return sendJson(res, 400, { error: 'NAME_REQUIRED' });
        const slug = slugify(body.slug || name) + '-' + Math.random().toString(36).slice(2, 6);
        const info = db.prepare(
          'INSERT INTO clients (name, slug, contact_email, sla_target_pct, created_at) VALUES (?, ?, ?, ?, ?)'
        ).run(name, slug, String(body.contactEmail || ''), Number(body.slaTargetPct || 99.0), new Date().toISOString());
        const client = db.prepare('SELECT * FROM clients WHERE id = ?').get(info.lastInsertRowid);
        broadcast('clients', { action: 'created', id: client.id });
        return sendJson(res, 201, { client });
      }

      // 9. Jobs CRUD & Run History
      if (method === 'GET' && pathname === '/api/jobs') {
        const jobs = db.prepare(
          `SELECT j.*, c.name AS client_name FROM jobs j JOIN clients c ON c.id = j.client_id ORDER BY j.id DESC`
        ).all();
        return sendJson(res, 200, { jobs });
      }

      if (method === 'POST' && pathname === '/api/jobs') {
        const body = JSON.parse(await readRequestBody(req) || '{}');
        const name = String(body.name || '').trim();
        const host = String(body.host || '').trim();
        if (!name || !host) return sendJson(res, 400, { error: 'NAME_AND_HOST_REQUIRED' });
        const defClient = db.prepare('SELECT id FROM clients ORDER BY id ASC LIMIT 1').get();
        const clientId = Number(body.clientId || defClient.id);
        const token = generateJobToken();
        const info = db.prepare(
          `INSERT INTO jobs (
             client_id, name, host, vendor, schedule_hours, grace_minutes,
             min_size_bytes, size_drop_pct_threshold, duration_spike_multiplier,
             token, match_pattern, restore_drill_interval_days, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).run(
          clientId,
          name,
          host,
          String(body.vendor || 'auto'),
          Number(body.scheduleHours ?? 24),
          Number(body.graceMinutes ?? 120),
          Number(body.minSizeBytes ?? 1024),
          Number(body.sizeDropPctThreshold ?? 50),
          Number(body.durationSpikeMultiplier ?? 3.0),
          token,
          String(body.matchPattern || ''),
          Number(body.restoreDrillIntervalDays ?? 30),
          new Date().toISOString()
        );
        const job = db.prepare('SELECT * FROM jobs WHERE id = ?').get(info.lastInsertRowid);
        broadcast('jobs', { action: 'created', id: job.id });
        return sendJson(res, 201, { job });
      }

      const jobIdMatch = pathname.match(/^\/api\/jobs\/(\d+)$/);
      if (jobIdMatch && method === 'GET') {
        const id = Number(jobIdMatch[1]);
        const job = db.prepare(
          `SELECT j.*, c.name AS client_name FROM jobs j JOIN clients c ON c.id = j.client_id WHERE j.id = ?`
        ).get(id);
        if (!job) return sendJson(res, 404, { error: 'JOB_NOT_FOUND' });
        const runs = db.prepare('SELECT * FROM runs WHERE job_id = ? ORDER BY received_at DESC LIMIT 60').all(id);
        const drills = db.prepare('SELECT * FROM restore_drills WHERE job_id = ? ORDER BY drilled_at DESC LIMIT 15').all(id);
        return sendJson(res, 200, { job, runs, drills });
      }

      if (jobIdMatch && method === 'DELETE') {
        const id = Number(jobIdMatch[1]);
        db.prepare('DELETE FROM jobs WHERE id = ?').run(id);
        broadcast('jobs', { action: 'deleted', id });
        return sendJson(res, 200, { ok: true, deletedId: id });
      }

      // 10. RPO Watchdog Sweep (on-demand)
      if (method === 'POST' && pathname === '/api/sweep') {
        const missed = sweepMissedJobs(db);
        for (const item of missed) {
          await dispatchAlerts(db, { job: item.job, run: null, severity: 'missed', detail: item.reason });
        }
        if (missed.length > 0) broadcast('sweep', { missedCount: missed.length });
        return sendJson(res, 200, { ok: true, newlyMissed: missed.length, items: missed });
      }

      // 11. Restore Drills Ledger (Pro)
      if (method === 'GET' && pathname === '/api/restore-drills') {
        const drills = db.prepare(
          `SELECT d.*, j.name AS job_name, j.host, c.name AS client_name
           FROM restore_drills d JOIN jobs j ON j.id = d.job_id JOIN clients c ON c.id = j.client_id
           ORDER BY d.drilled_at DESC LIMIT 100`
        ).all();
        return sendJson(res, 200, { drills, proUnlocked: hasProFeature(getLicenseState(), 'restore_drills') });
      }

      if (method === 'POST' && pathname === '/api/restore-drills') {
        if (!hasProFeature(getLicenseState(), 'restore_drills')) {
          return sendJson(res, 402, proGateError('restore_drills'));
        }
        const body = JSON.parse(await readRequestBody(req) || '{}');
        const jobId = Number(body.jobId);
        const verifiedBy = String(body.verifiedBy || '').trim();
        if (!jobId || !verifiedBy) return sendJson(res, 400, { error: 'JOB_AND_VERIFIER_REQUIRED' });
        const drilledAt = new Date().toISOString();
        const outcome = body.outcome === 'fail' ? 'fail' : 'pass';
        const info = db.prepare(
          `INSERT INTO restore_drills (job_id, verified_by, restore_duration_sec, checksum_verified, outcome, notes, drilled_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        ).run(jobId, verifiedBy, Number(body.restoreDurationSec || 0), body.checksumVerified ? 1 : 0, outcome, String(body.notes || ''), drilledAt);
        if (outcome === 'pass') {
          db.prepare('UPDATE jobs SET last_restore_drill_at = ? WHERE id = ?').run(drilledAt, jobId);
        }
        const drill = db.prepare('SELECT * FROM restore_drills WHERE id = ?').get(info.lastInsertRowid);
        return sendJson(res, 201, { drill });
      }

      // 12. Custom Regex Parsers Studio (Pro)
      if (method === 'GET' && pathname === '/api/parsers') {
        const parsers = db.prepare('SELECT * FROM custom_parsers ORDER BY id DESC').all();
        return sendJson(res, 200, { parsers, proUnlocked: hasProFeature(getLicenseState(), 'custom_parsers') });
      }

      if (method === 'POST' && pathname === '/api/parsers') {
        if (!hasProFeature(getLicenseState(), 'custom_parsers')) {
          return sendJson(res, 402, proGateError('custom_parsers'));
        }
        const body = JSON.parse(await readRequestBody(req) || '{}');
        const name = String(body.name || '').trim();
        const subjectRegex = String(body.subjectRegex || '').trim();
        if (!name || !subjectRegex) return sendJson(res, 400, { error: 'NAME_AND_REGEX_REQUIRED' });
        // Validate regex compilation
        try { new RegExp(subjectRegex, 'i'); } catch { return sendJson(res, 400, { error: 'INVALID_REGEX' }); }
        const info = db.prepare(
          `INSERT INTO custom_parsers (name, subject_regex, ok_regex, warn_regex, fail_regex, size_regex, duration_regex, files_regex, enabled, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`
        ).run(
          name, subjectRegex,
          String(body.okRegex || ''), String(body.warnRegex || ''), String(body.failRegex || ''),
          String(body.sizeRegex || ''), String(body.durationRegex || ''), String(body.filesRegex || ''),
          new Date().toISOString()
        );
        const parser = db.prepare('SELECT * FROM custom_parsers WHERE id = ?').get(info.lastInsertRowid);
        return sendJson(res, 201, { parser });
      }

      const parserDelMatch = pathname.match(/^\/api\/parsers\/(\d+)$/);
      if (parserDelMatch && method === 'DELETE') {
        db.prepare('DELETE FROM custom_parsers WHERE id = ?').run(Number(parserDelMatch[1]));
        return sendJson(res, 200, { ok: true });
      }

      // 13. Alert Channels & Logs (1 generic webhook free; >1 or Slack/Discord/Teams/ntfy Pro)
      if (method === 'GET' && pathname === '/api/alerts') {
        const channels = db.prepare(
          `SELECT a.*, c.name AS client_name FROM alert_channels a LEFT JOIN clients c ON c.id = a.client_id ORDER BY a.id DESC`
        ).all();
        const logs = db.prepare(
          `SELECT l.*, a.name AS channel_name, j.name AS job_name
           FROM alert_logs l LEFT JOIN alert_channels a ON a.id = l.channel_id LEFT JOIN jobs j ON j.id = l.job_id
           ORDER BY l.id DESC LIMIT 50`
        ).all();
        return sendJson(res, 200, { channels, logs });
      }

      if (method === 'POST' && pathname === '/api/alerts') {
        const body = JSON.parse(await readRequestBody(req) || '{}');
        const name = String(body.name || '').trim();
        const type = String(body.type || 'webhook').toLowerCase();
        const urlCheck = validateAlertUrl(body.url);
        if (!name) return sendJson(res, 400, { error: 'NAME_REQUIRED' });
        if (!urlCheck.ok) return sendJson(res, 400, { error: 'INVALID_WEBHOOK_URL', message: urlCheck.reason });

        const lic = getLicenseState();
        const existingCount = db.prepare('SELECT COUNT(*) AS cnt FROM alert_channels').get().cnt;
        const needsPro = existingCount >= 1 || type !== 'webhook' || Boolean(body.clientId) || Number(body.consecutiveThreshold || 1) > 1;
        if (needsPro && !hasProFeature(lic, 'multi_channel_alerts')) {
          return sendJson(res, 402, proGateError('multi_channel_alerts'));
        }

        const info = db.prepare(
          `INSERT INTO alert_channels (name, type, url, client_id, min_severity, consecutive_threshold, enabled, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 1, ?)`
        ).run(
          name, type, urlCheck.url,
          body.clientId ? Number(body.clientId) : null,
          String(body.minSeverity || 'warn'),
          Math.max(1, Number(body.consecutiveThreshold || 1)),
          new Date().toISOString()
        );
        const channel = db.prepare('SELECT * FROM alert_channels WHERE id = ?').get(info.lastInsertRowid);
        return sendJson(res, 201, { channel });
      }

      const alertDelMatch = pathname.match(/^\/api\/alerts\/(\d+)$/);
      if (alertDelMatch && method === 'DELETE') {
        db.prepare('DELETE FROM alert_channels WHERE id = ?').run(Number(alertDelMatch[1]));
        return sendJson(res, 200, { ok: true });
      }

      // 14. Reports: CSV (Community + Pro) & Executive Compliance Dossier HTML/PDF (Pro)
      if (method === 'GET' && pathname === '/api/reports/csv') {
        const clientId = reqUrl.searchParams.get('clientId');
        const days = Number(reqUrl.searchParams.get('days') || 30);
        const csv = generateCsvExport(db, { clientId: clientId ? Number(clientId) : null, days });
        return sendText(res, 200, csv, 'text/csv; charset=utf-8', {
          'Content-Disposition': `attachment; filename="backupgrid-audit-${days}d.csv"`
        });
      }

      if (method === 'GET' && pathname === '/api/reports/compliance') {
        const lic = getLicenseState();
        if (!hasProFeature(lic, 'compliance_reports')) {
          return sendJson(res, 402, proGateError('compliance_reports'));
        }
        const clientId = reqUrl.searchParams.get('clientId');
        const days = Number(reqUrl.searchParams.get('days') || 30);
        const html = generateComplianceDossierHtml(db, {
          clientId: clientId ? Number(clientId) : null,
          days,
          licenseState: lic
        });
        return sendText(res, 200, html, 'text/html; charset=utf-8');
      }

      // 15. Offline ES256 License Activation & Inspection
      if (method === 'GET' && pathname === '/api/license') {
        return sendJson(res, 200, { license: getLicenseState() });
      }

      if (method === 'POST' && pathname === '/api/license') {
        const body = JSON.parse(await readRequestBody(req) || '{}');
        const key = String(body.licenseKey || '').trim();
        if (!key) {
          setSetting(db, 'license_key', '');
          return sendJson(res, 200, { ok: true, license: getLicenseState() });
        }
        const verified = verifyOfflineLicense(key);
        if (!verified.active) {
          return sendJson(res, 400, { ok: false, error: 'INVALID_LICENSE', message: verified.reason });
        }
        setSetting(db, 'license_key', key);
        broadcast('license', { active: true, tier: verified.tier });
        return sendJson(res, 200, { ok: true, license: verified });
      }

      // 16. White-Label Branding Settings (Pro)
      if (method === 'POST' && pathname === '/api/settings/branding') {
        if (!hasProFeature(getLicenseState(), 'whitelabel')) {
          return sendJson(res, 402, proGateError('whitelabel'));
        }
        const body = JSON.parse(await readRequestBody(req) || '{}');
        const brandName = String(body.brandName || 'BackupGrid').trim().slice(0, 48);
        const brandAccent = /^#[0-9a-fA-F]{6}$/.test(String(body.brandAccent || '')) ? body.brandAccent : '#10b981';
        setSetting(db, 'brand_name', brandName);
        setSetting(db, 'brand_accent', brandAccent);
        return sendJson(res, 200, { ok: true, brand: { name: brandName, accent: brandAccent } });
      }

      // 17. One-click Demo Fleet Seed (when user clicks "Load Demo Fleet")
      if (method === 'POST' && pathname === '/api/demo/seed') {
        const result = seedDemoFleet(db);
        broadcast('demo', result);
        return sendJson(res, 200, { ok: true, ...result });
      }

      // 18. Static Embedded Zero-CDN Dark Web UI
      if (method === 'GET' && !pathname.startsWith('/api/')) {
        const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
        const resolved = path.resolve(PUBLIC_DIR, rel);
        if (!resolved.startsWith(PUBLIC_DIR) || !fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
          const fallback = path.join(PUBLIC_DIR, 'index.html');
          const content = fs.readFileSync(fallback);
          res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'",
            'X-Content-Type-Options': 'nosniff',
            'X-Frame-Options': 'DENY'
          });
          res.end(content);
          return;
        }
        const ext = path.extname(resolved).toLowerCase();
        const content = fs.readFileSync(resolved);
        res.writeHead(200, {
          'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
          'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'",
          'X-Content-Type-Options': 'nosniff',
          'X-Frame-Options': 'DENY'
        });
        res.end(content);
        return;
      }

      sendJson(res, 404, { error: 'NOT_FOUND' });
    } catch (err) {
      if (err && err.message === 'PAYLOAD_TOO_LARGE') {
        return sendJson(res, 413, { error: 'PAYLOAD_TOO_LARGE' });
      }
      if (err instanceof SyntaxError) {
        return sendJson(res, 400, { error: 'INVALID_JSON' });
      }
      sendJson(res, 500, { error: 'INTERNAL_ERROR', message: err?.message || 'Unexpected error' });
    }
  });

  const watchdog = watchdogIntervalMs > 0
    ? setInterval(() => {
        try {
          const missed = sweepMissedJobs(db);
          for (const item of missed) {
            dispatchAlerts(db, { job: item.job, run: null, severity: 'missed', detail: item.reason }).catch(() => {});
          }
          if (missed.length > 0) broadcast('sweep', { missedCount: missed.length });
        } catch {}
      }, watchdogIntervalMs)
    : null;
  if (watchdog) watchdog.unref();

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });

  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  const actualHost = typeof addr === 'object' && addr ? addr.address : host;

  return {
    server,
    db,
    dbPath,
    host: actualHost,
    port: actualPort,
    smtpHost: smtpHandle ? smtpHandle.host : '',
    smtpPort: smtpHandle ? smtpHandle.port : 0,
    getLicenseState,
    close: async () => {
      if (watchdog) clearInterval(watchdog);
      for (const c of sseClients) { try { c.end(); } catch {} }
      sseClients.clear();
      if (smtpHandle) await smtpHandle.close();
      await new Promise((r) => server.close(() => r()));
      checkpointWalTruncate(db);
      db.close();
    }
  };
}
