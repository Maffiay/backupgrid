import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { createConsistentSnapshot } from '../src/db.mjs';
import { parseBackupReport, parseRawEmail, parseSizeToBytes, parseDurationToSec } from '../src/parsers.mjs';
import { evaluateRunAnomalies, sweepMissedJobs } from '../src/anomaly.mjs';
import { verifyOfflineLicense, BACKUPGRID_PUBLIC_KEY_PEM } from '../src/license.mjs';
import { validateAlertUrl } from '../src/alerts.mjs';
import { startBackupGrid } from '../src/server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_REPO_ROOT = path.resolve(__dirname, '..');

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'backupgrid-test-'));
}

function sendSmtpEmail(port, { from, to, rawEmail }) {
  return new Promise((resolve, reject) => {
    const sock = net.createConnection({ host: '127.0.0.1', port });
    sock.setEncoding('utf8');
    let step = 0;
    const responses = [];
    const commands = [
      'EHLO test.local',
      `MAIL FROM:<${from}>`,
      `RCPT TO:<${to}>`,
      'DATA',
      `${rawEmail}\r\n.`,
      'QUIT'
    ];
    let buf = '';
    sock.on('data', (chunk) => {
      buf += chunk;
      const lines = buf.split('\r\n');
      buf = lines.pop() || '';
      for (const line of lines) {
        if (!line) continue;
        responses.push(line);
        // Wait for final line of multi-line reply (e.g. "250 " instead of "250-")
        if (/^\d{3} /.test(line)) {
          if (step < commands.length) {
            sock.write(commands[step] + '\r\n');
            step++;
          }
        }
      }
    });
    sock.on('end', () => resolve(responses));
    sock.on('error', reject);
  });
}

test('1. Multi-vendor parser accurately parses all 10 backup vendors + MIME email', () => {
  assert.equal(parseSizeToBytes('18.42 GiB'), Math.round(18.42 * 1024 ** 3));
  assert.equal(parseSizeToBytes('1.4 KB'), 1400);
  assert.equal(parseDurationToSec('01:12:45'), 4365);
  assert.equal(parseDurationToSec('12m 34s'), 754);

  const samples = [
    {
      vendor: 'veeam', status: 'ok',
      subject: '[Success] Veeam Backup & Replication — SQL-01',
      body: 'Status: Success\nProcessed objects: 14\nTotal size: 42.8 GB\nDuration: 0:18:42'
    },
    {
      vendor: 'proxmox', status: 'ok',
      subject: 'vzdump backup status (pve-01): backup successful',
      body: 'Total size: 18.42 GiB\nTotal running time: 12m 34s\nGuests: 9'
    },
    {
      vendor: 'synology', status: 'fail',
      subject: '[DS923] Hyper Backup task Vault failed',
      body: 'Synology Hyper Backup failed to back up.\nBackup Size: 0 B\nDuration: 00:01:05'
    },
    {
      vendor: 'restic', status: 'ok',
      subject: 'Restic nightly',
      body: 'processed 12840 files, 18.4 GiB in 3:21\nsnapshot a1b2c3d4 saved'
    },
    {
      vendor: 'borg', status: 'ok',
      subject: 'BorgBackup report',
      body: 'Archive name: srv-2026-12-26\nOriginal size: 42.10 GB\nDuration: 4 minutes 18 seconds\nNumber of files: 94120'
    },
    {
      vendor: 'duplicati', status: 'warn',
      subject: 'Duplicati Backup report',
      body: 'ParsedResult: Warning\nSizeOfExaminedFiles: 9.2 GB\nExaminedFiles: 15200\nDuration: 00:08:12'
    },
    {
      vendor: 'kopia', status: 'ok',
      subject: 'Kopia snapshot',
      body: 'Created snapshot manifest\nTotal size: 6.5 GB\nDuration: 2m 11s\n4120 files'
    },
    {
      vendor: 'truenas', status: 'ok',
      subject: 'TrueNAS Replication task succeeded',
      body: 'ZFS replication sent 14.2 GiB in 00:05:44'
    },
    {
      vendor: 'sqldump', status: 'ok',
      subject: 'pg_dump nightly',
      body: 'pg_dump completed exit code 0\nDump size: 4.82 GB\nDuration: 00:03:05'
    },
    {
      vendor: 'generic', status: 'fail',
      subject: 'cPanel Archive Error',
      body: 'Backup failed with exit code 2\nSize: 128 KB\nDuration: 00:00:04'
    }
  ];

  for (const s of samples) {
    const out = parseBackupReport({ subject: s.subject, body: s.body });
    assert.equal(out.vendor, s.vendor, `Expected vendor ${s.vendor}, got ${out.vendor}`);
    assert.equal(out.status, s.status, `Expected status ${s.status} for ${s.vendor}, got ${out.status}`);
    assert.ok(out.sizeBytes !== null && out.sizeBytes >= 0, `Missing sizeBytes for ${s.vendor}`);
    assert.ok(out.durationSec !== null && out.durationSec > 0, `Missing durationSec for ${s.vendor}`);
  }

  // Test Quoted-Printable + HTML RFC 5322 email parsing
  const qpRaw = [
    'From: backup@nas.local',
    'To: bg_123@backupgrid.local',
    'Subject: [Success] Veeam SQL Daily',
    'Content-Type: text/html; charset=utf-8',
    'Content-Transfer-Encoding: quoted-printable',
    '',
    '<html><body><p>Status: Success</p><p>Total size: 25.5=20GB</p><p>Duration: 0:10:00</p></body></html>'
  ].join('\r\n');
  const parsedMail = parseRawEmail(qpRaw);
  const parsedVeeam = parseBackupReport({ subject: parsedMail.subject, body: parsedMail.body });
  assert.equal(parsedVeeam.vendor, 'veeam');
  assert.equal(parsedVeeam.status, 'ok');
  assert.equal(parsedVeeam.sizeBytes, 25_500_000_000);
});

test('2. Silent size-drop anomaly & duration-spike detector catches 0KB/1.4KB exit-0 corruption', () => {
  const job = { min_size_bytes: 10240, size_drop_pct_threshold: 50, duration_spike_multiplier: 3.0 };
  const baseline = { baselineSizeBytes: 4_820_000_000, baselineDurationSec: 180 };

  // Silent 1.4 KB dump that claimed "ok" -> must flip to "anomaly"
  const corrupt = evaluateRunAnomalies(job, { status: 'ok', sizeBytes: 1420, durationSec: 3 }, baseline);
  assert.equal(corrupt.status, 'anomaly');
  assert.match(corrupt.anomalyReason, /Silent size drop/i);

  // Healthy backup within range -> stays "ok"
  const healthy = evaluateRunAnomalies(job, { status: 'ok', sizeBytes: 4_700_000_000, durationSec: 195 }, baseline);
  assert.equal(healthy.status, 'ok');
  assert.equal(healthy.anomalyReason, '');

  // Duration spike 3.5x -> flags "warn"
  const slow = evaluateRunAnomalies(job, { status: 'ok', sizeBytes: 4_850_000_000, durationSec: 640 }, baseline);
  assert.equal(slow.status, 'warn');
  assert.match(slow.anomalyReason, /Duration spike/i);
});

test('3. Offline ES256 cryptographic verifier validates authentic keys and rejects tampering', () => {
  // Ephemeral test keypair to validate signing/verification math without storing private keys in repo
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', {
    namedCurve: 'prime256v1',
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' }
  });

  const payload = {
    v: 1, product: 'backupgrid-pro', kid: 'TEST-KEY-001', tier: 'msp',
    maxClients: 0, issuedAt: new Date().toISOString(), expiresAt: null,
    features: ['multi_client', 'whitelabel', 'compliance_reports', 'restore_drills', 'custom_parsers', 'multi_channel_alerts']
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const signingInput = `BGPRO1.${payloadB64}`;
  const sig = crypto.sign('sha256', Buffer.from(signingInput, 'utf8'), { key: privateKey, dsaEncoding: 'ieee-p1363' });
  const validToken = `${signingInput}.${sig.toString('base64url')}`;

  // Valid against matching public key
  const ok = verifyOfflineLicense(validToken, publicKey);
  assert.equal(ok.active, true);
  assert.equal(ok.tier, 'msp');
  assert.equal(ok.kid, 'TEST-KEY-001');

  // Rejected against production public key (wrong signer!)
  const wrongSigner = verifyOfflineLicense(validToken, BACKUPGRID_PUBLIC_KEY_PEM);
  assert.equal(wrongSigner.active, false);
  assert.match(wrongSigner.reason, /signature verification failed/i);

  // Tampered payload rejected even against matching public key
  const tamperedPayload = { ...payload, tier: 'enterprise' };
  const tamperedToken = `BGPRO1.${Buffer.from(JSON.stringify(tamperedPayload)).toString('base64url')}.${sig.toString('base64url')}`;
  const tamperedRes = verifyOfflineLicense(tamperedToken, publicKey);
  assert.equal(tamperedRes.active, false);
});

test('4. Live HTTP + Native TCP SMTP Server E2E: ingest, silent anomaly, webhook dispatch, RPO sweep & Pro 402 gates', async () => {
  const dataDir = makeTempDir();
  // Start tiny local webhook receiver to verify real alert delivery
  const receivedAlerts = [];
  const webhookSrv = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    receivedAlerts.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
    res.writeHead(200);
    res.end('ok');
  });
  await new Promise(r => webhookSrv.listen(0, '127.0.0.1', r));
  const whPort = webhookSrv.address().port;

  const bg = await startBackupGrid({
    port: 0,
    host: '127.0.0.1',
    smtpPort: -1, // ephemeral SMTP port
    smtpHost: '127.0.0.1',
    dataDir,
    demoSeed: false,
    watchdogIntervalMs: 0
  });

  const base = `http://127.0.0.1:${bg.port}`;

  try {
    // Health check
    const health = await fetch(`${base}/api/health`).then(r => r.json());
    assert.equal(health.ok, true);
    assert.equal(health.sqlite, 'node:sqlite');
    assert.ok(health.smtpPort > 0);

    // Community Core allows 1 generic webhook
    const whRes = await fetch(`${base}/api/alerts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Local Hook', type: 'webhook', url: `http://127.0.0.1:${whPort}/hook`, minSeverity: 'anomaly' })
    });
    assert.equal(whRes.status, 201);

    // Community Core strictly blocks 2nd channel / Slack with HTTP 402
    const proAlertGate = await fetch(`${base}/api/alerts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Slack Ops', type: 'slack', url: `http://127.0.0.1:${whPort}/slack` })
    });
    assert.equal(proAlertGate.status, 402);

    // Community Core strictly blocks multi-client (>1), compliance dossier, restore drills, custom parsers with HTTP 402
    for (const [method, url, body] of [
      ['POST', '/api/clients', { name: 'Second Client' }],
      ['GET', '/api/reports/compliance', null],
      ['POST', '/api/restore-drills', { jobId: 1, verifiedBy: 'Ops' }],
      ['POST', '/api/parsers', { name: 'Custom', subjectRegex: 'foo' }],
      ['POST', '/api/settings/branding', { brandName: 'MyMSP' }]
    ]) {
      const r = await fetch(`${base}${url}`, {
        method,
        headers: body ? { 'Content-Type': 'application/json' } : undefined,
        body: body ? JSON.stringify(body) : undefined
      });
      assert.equal(r.status, 402, `Expected 402 on ${method} ${url}, got ${r.status}`);
    }

    // Create a PostgreSQL backup job
    const jobCreate = await fetch(`${base}/api/jobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'PG Production', host: 'db-01', vendor: 'sqldump',
        scheduleHours: 24, graceMinutes: 60, sizeDropPctThreshold: 50, matchPattern: 'Veeam-SMTP-Test'
      })
    }).then(r => r.json());
    const job = jobCreate.job;
    assert.ok(job.token.startsWith('bg_'));

    // Push 3 healthy 5GB baselines via /ping/:token and /api/ingest/:token
    for (const sz of [5_000_000_000, 5_100_000_000, 4_950_000_000]) {
      const p = await fetch(`${base}/ping/${job.token}?size=${sz}&duration=180`).then(r => r.json());
      assert.equal(p.status, 'ok');
    }

    // Now push a SILENT CORRUPT 1,200-byte dump claiming status=ok!
    const corrupt = await fetch(`${base}/api/ingest/${job.token}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ vendor: 'sqldump', status: 'ok', size_bytes: 1200, duration_sec: 2 })
    }).then(r => r.json());
    assert.equal(corrupt.run.status, 'anomaly');
    assert.match(corrupt.run.anomaly_reason, /Silent size drop/i);

    // Webhook alert must have fired automatically!
    assert.equal(receivedAlerts.length, 1);
    assert.equal(receivedAlerts[0].severity, 'anomaly');
    assert.equal(receivedAlerts[0].job, 'PG Production');

    // Now test LIVE RFC 5321 TCP SMTP Server ingestion!
    const smtpEmail = [
      'From: veeam@acme.local',
      `To: ${job.token}@backupgrid.local`,
      'Subject: [Success] Veeam Backup — DC01',
      '',
      'Status: Success',
      'Total size: 5.2 GB',
      'Duration: 00:03:10',
      'Processed objects: 4'
    ].join('\r\n');
    const smtpReplies = await sendSmtpEmail(bg.smtpPort, {
      from: 'veeam@acme.local',
      to: `${job.token}@backupgrid.local`,
      rawEmail: smtpEmail
    });
    assert.ok(smtpReplies.some(l => l.startsWith('250 2.0.0 OK')), `Unexpected SMTP replies: ${smtpReplies.join(' | ')}`);

    // Verify SMTP run landed in SQLite and updated matrix
    const detail = await fetch(`${base}/api/jobs/${job.id}`).then(r => r.json());
    assert.equal(detail.runs[0].source, 'smtp');
    assert.equal(detail.runs[0].vendor_detected, 'veeam');
    assert.equal(detail.runs[0].status, 'ok');

    // Test RPO Missed Window Watchdog Sweep (backdate last_run_at by 30 hours)
    const oldIso = new Date(Date.now() - 30 * 3600_000).toISOString();
    bg.db.prepare('UPDATE jobs SET last_run_at = ? WHERE id = ?').run(oldIso, job.id);
    const missed = sweepMissedJobs(bg.db);
    assert.equal(missed.length, 1);
    assert.equal(missed[0].job.last_status, 'missed');

    // Verify CSV export works in Community Core
    const csv = await fetch(`${base}/api/reports/csv?days=30`).then(r => r.text());
    assert.match(csv, /PG Production/);
    assert.match(csv, /Silent size drop/);

    // Verify Static Dark Web UI serves with zero external CDN scripts
    const html = await fetch(`${base}/`).then(r => r.text());
    assert.match(html, /BackupGrid/);
    assert.doesNotMatch(html, /https?:\/\/(?:cdn\.|fonts\.googleapis|unpkg\.com|cdnjs\.)/i);
  } finally {
    await bg.close();
    await new Promise(r => webhookSrv.close(r));
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('5. Security & Public Repo Hygiene Audit: SSRF guard, zero secrets, zero CDN, zero local paths', () => {
  // SSRF metadata blocking
  assert.equal(validateAlertUrl('http://169.254.169.254/latest/meta-data/').ok, false);
  assert.equal(validateAlertUrl('http://metadata.google.internal/computeMetadata/v1/').ok, false);
  assert.equal(validateAlertUrl('file:///etc/passwd').ok, false);
  assert.equal(validateAlertUrl('https://ntfy.sh/backupgrid-ops').ok, true);

  // Scan ALL files in public repo for leaked secrets, private keys, launch tokens, CDN links, or local paths
  const walk = (dir) => {
    const out = [];
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name === '.git' || ent.name === 'node_modules' || ent.name === 'data') continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) out.push(...walk(full));
      else out.push(full);
    }
    return out;
  };

  const files = walk(PUBLIC_REPO_ROOT);
  for (const f of files) {
    const rel = path.relative(PUBLIC_REPO_ROOT, f);
    const content = fs.readFileSync(f, 'utf8');
    assert.doesNotMatch(content, /BEGIN (?:EC |RSA )?PRIVATE KEY/, `Private key leaked in ${rel}`);
    assert.doesNotMatch(content, /BGPRO1\.[A-Za-z0-9_-]{30,}\.[A-Za-z0-9_-]{60,}/, `Signed launch key leaked in ${rel}`);
    assert.doesNotMatch(content, /[A-Za-z]:\\Users\\|\/Users\/[^/\s]+\//i, `Local user path leaked in ${rel}`);
    if (rel.startsWith('public' + path.sep)) {
      assert.doesNotMatch(content, /https?:\/\/(?:cdn|fonts\.googleapis|unpkg|jsdelivr|cdnjs)/i, `External CDN found in ${rel}`);
    }
  }
});

test('7. Online WAL-safe snapshot (backupgrid snapshot) captures live uncommitted-to-main-file WAL rows into a standalone DB', async () => {
  const dir = makeTempDir();
  const srcPath = path.join(dir, 'backupgrid.db');
  const naiveCopyPath = path.join(dir, 'naive-only-db.db');
  const snapPath = path.join(dir, 'online-snapshot.db');
  const cliSnapPath = path.join(dir, 'cli-snapshot.db');

  const liveDb = new DatabaseSync(srcPath);
  try {
    // Reproduce the exact live WAL sidecar caveat: wal_autocheckpoint=0 keeps new schema + 200 rows solely in -wal
    liveDb.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA wal_autocheckpoint = 0;
      CREATE TABLE runs (id INTEGER PRIMARY KEY AUTOINCREMENT, label TEXT NOT NULL);
    `);
    const ins = liveDb.prepare('INSERT INTO runs (label) VALUES (?)');
    for (let i = 0; i < 200; i++) ins.run(`run-${i}`);

    // Confirm WAL file holds the live commits while main .db alone is incomplete
    assert.ok(fs.existsSync(`${srcPath}-wal`), 'Expected live -wal sidecar');
    assert.ok(fs.statSync(`${srcPath}-wal`).size > 0, 'Expected non-empty -wal sidecar');

    // Naive byte-for-byte copy of only backupgrid.db misses the WAL-resident table/rows
    fs.copyFileSync(srcPath, naiveCopyPath);
    const naiveDb = new DatabaseSync(naiveCopyPath, { readOnly: true });
    assert.throws(() => naiveDb.prepare('SELECT COUNT(*) FROM runs').get(), /no such table/i);
    naiveDb.close();

    // 1. Programmatic createConsistentSnapshot from a separate connection while liveDb stays open
    const res = await createConsistentSnapshot(srcPath, snapPath);
    assert.ok(res.sizeBytes > 0);
    assert.equal(fs.existsSync(`${snapPath}-wal`), false, 'Snapshot must be self-contained without -wal');
    const verify1 = new DatabaseSync(snapPath, { readOnly: true });
    assert.equal(verify1.prepare('SELECT COUNT(*) AS c FROM runs').get().c, 200);
    verify1.close();

    // 2. CLI `backupgrid snapshot` subprocess while liveDb stays open
    const cliOut = execFileSync(
      process.execPath,
      [path.join(PUBLIC_REPO_ROOT, 'bin/backupgrid.mjs'), 'snapshot', cliSnapPath, '--data-dir', dir],
      { encoding: 'utf8' }
    );
    assert.match(cliOut, /Consistent SQLite snapshot written/i);
    const verify2 = new DatabaseSync(cliSnapPath, { readOnly: true });
    assert.equal(verify2.prepare('SELECT COUNT(*) AS c FROM runs').get().c, 200);
    verify2.close();
  } finally {
    liveDb.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
