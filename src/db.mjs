import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync, backup as sqliteBackup } from 'node:sqlite';

export function createDatabase(dataDir) {
  fs.mkdirSync(dataDir, { recursive: true });
  const dbPath = path.join(dataDir, 'backupgrid.db');
  const db = new DatabaseSync(dbPath);

  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS clients (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      slug TEXT NOT NULL UNIQUE,
      contact_email TEXT DEFAULT '',
      sla_target_pct REAL DEFAULT 99.0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      client_id INTEGER NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      host TEXT NOT NULL,
      vendor TEXT NOT NULL DEFAULT 'auto',
      schedule_hours REAL NOT NULL DEFAULT 24,
      grace_minutes INTEGER NOT NULL DEFAULT 120,
      min_size_bytes INTEGER NOT NULL DEFAULT 1024,
      size_drop_pct_threshold REAL NOT NULL DEFAULT 50,
      duration_spike_multiplier REAL NOT NULL DEFAULT 3.0,
      token TEXT NOT NULL UNIQUE,
      match_pattern TEXT DEFAULT '',
      last_status TEXT DEFAULT 'pending',
      last_run_at TEXT,
      last_size_bytes INTEGER,
      last_duration_sec REAL,
      baseline_size_bytes INTEGER,
      baseline_duration_sec REAL,
      restore_drill_interval_days INTEGER NOT NULL DEFAULT 30,
      last_restore_drill_at TEXT,
      muted INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
      source TEXT NOT NULL DEFAULT 'webhook',
      vendor_detected TEXT NOT NULL DEFAULT 'generic',
      status TEXT NOT NULL,
      raw_status TEXT NOT NULL,
      size_bytes INTEGER,
      files_count INTEGER,
      duration_sec REAL,
      anomaly_reason TEXT DEFAULT '',
      subject TEXT DEFAULT '',
      raw_excerpt TEXT DEFAULT '',
      received_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_runs_job_received ON runs(job_id, received_at DESC);
    CREATE INDEX IF NOT EXISTS idx_runs_received ON runs(received_at DESC);

    CREATE TABLE IF NOT EXISTS restore_drills (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id INTEGER NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
      verified_by TEXT NOT NULL,
      restore_duration_sec REAL DEFAULT 0,
      checksum_verified INTEGER NOT NULL DEFAULT 1,
      outcome TEXT NOT NULL DEFAULT 'pass',
      notes TEXT DEFAULT '',
      drilled_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS custom_parsers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      subject_regex TEXT NOT NULL,
      ok_regex TEXT DEFAULT '',
      warn_regex TEXT DEFAULT '',
      fail_regex TEXT DEFAULT '',
      size_regex TEXT DEFAULT '',
      duration_regex TEXT DEFAULT '',
      files_regex TEXT DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS alert_channels (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      type TEXT NOT NULL DEFAULT 'webhook',
      url TEXT NOT NULL,
      client_id INTEGER REFERENCES clients(id) ON DELETE SET NULL,
      min_severity TEXT NOT NULL DEFAULT 'warn',
      consecutive_threshold INTEGER NOT NULL DEFAULT 1,
      enabled INTEGER NOT NULL DEFAULT 1,
      last_sent_at TEXT,
      last_error TEXT DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS alert_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      channel_id INTEGER REFERENCES alert_channels(id) ON DELETE SET NULL,
      job_id INTEGER REFERENCES jobs(id) ON DELETE SET NULL,
      severity TEXT NOT NULL,
      message TEXT NOT NULL,
      delivered INTEGER NOT NULL DEFAULT 0,
      http_status INTEGER DEFAULT 0,
      error TEXT DEFAULT '',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);

  // Ensure default workspace exists
  const existingDefault = db.prepare('SELECT id FROM clients ORDER BY id ASC LIMIT 1').get();
  if (!existingDefault) {
    db.prepare(
      'INSERT INTO clients (name, slug, contact_email, sla_target_pct, created_at) VALUES (?, ?, ?, ?, ?)'
    ).run('Default Workspace', 'default', '', 99.0, new Date().toISOString());
  }

  return { db, dbPath };
}

export function checkpointWalTruncate(db) {
  try {
    const row = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
    return {
      busy: Number(row?.busy ?? 0),
      log: Number(row?.log ?? 0),
      checkpointed: Number(row?.checkpointed ?? 0)
    };
  } catch {
    return { busy: -1, log: 0, checkpointed: 0 };
  }
}

export async function createConsistentSnapshot(sourceDbOrPath, destPath) {
  if (!destPath || !String(destPath).trim()) {
    throw new Error('Snapshot destination path is required.');
  }
  const resolvedDest = path.resolve(String(destPath));
  let ownDb = false;
  let db = sourceDbOrPath;

  if (typeof sourceDbOrPath === 'string') {
    const resolvedSrc = path.resolve(sourceDbOrPath);
    if (!fs.existsSync(resolvedSrc)) {
      throw new Error(`Source SQLite database not found: ${resolvedSrc}`);
    }
    if (resolvedSrc.toLowerCase() === resolvedDest.toLowerCase()) {
      throw new Error('Snapshot destination must be different from the live SQLite database path.');
    }
    db = new DatabaseSync(resolvedSrc);
    db.exec('PRAGMA busy_timeout = 5000;');
    ownDb = true;
  }

  fs.mkdirSync(path.dirname(resolvedDest), { recursive: true });
  const tmpPath = `${resolvedDest}.tmp-${process.pid}-${Date.now()}`;
  try {
    const totalPages = await sqliteBackup(db, tmpPath);
    if (fs.existsSync(resolvedDest)) fs.rmSync(resolvedDest, { force: true });
    fs.renameSync(tmpPath, resolvedDest);
    const sizeBytes = fs.statSync(resolvedDest).size;
    return { destPath: resolvedDest, totalPages, sizeBytes };
  } catch (err) {
    try { fs.rmSync(tmpPath, { force: true }); } catch {}
    throw err;
  } finally {
    if (ownDb) {
      try { db.close(); } catch {}
    }
  }
}

export function generateJobToken() {
  return 'bg_' + crypto.randomBytes(12).toString('hex');
}

export function slugify(text) {
  return String(text || 'workspace')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48) || 'workspace';
}

export function getSetting(db, key, fallback = '') {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : fallback;
}

export function setSetting(db, key, value) {
  db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  ).run(key, String(value ?? ''));
}

export function median(values) {
  const nums = values.filter(v => typeof v === 'number' && Number.isFinite(v) && v >= 0).sort((a, b) => a - b);
  if (nums.length === 0) return null;
  const mid = Math.floor(nums.length / 2);
  return nums.length % 2 === 1 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
}

export function computeRollingBaseline(db, jobId, days = 14) {
  const cutoff = new Date(Date.now() - days * 86400_000).toISOString();
  const rows = db.prepare(
    `SELECT size_bytes, duration_sec
     FROM runs
     WHERE job_id = ? AND status = 'ok' AND received_at >= ?
     ORDER BY received_at DESC
     LIMIT 60`
  ).all(jobId, cutoff);

  const sizeMedian = median(rows.map(r => r.size_bytes).filter(v => v !== null && v > 0));
  const durationMedian = median(rows.map(r => r.duration_sec).filter(v => v !== null && v >= 0));
  return {
    sampleCount: rows.length,
    baselineSizeBytes: sizeMedian !== null ? Math.round(sizeMedian) : null,
    baselineDurationSec: durationMedian !== null ? Math.round(durationMedian * 10) / 10 : null
  };
}

const STATUS_SEVERITY = {
  fail: 5,
  anomaly: 4,
  missed: 3,
  warn: 2,
  ok: 1,
  none: 0
};

export function buildComplianceMatrix(db, { clientId = null, days = 30, now = new Date() } = {}) {
  const safeDays = Math.min(90, Math.max(7, Number(days) || 30));
  const dayKeys = [];
  const utcToday = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  for (let i = safeDays - 1; i >= 0; i--) {
    const d = new Date(utcToday - i * 86400_000);
    dayKeys.push(d.toISOString().slice(0, 10));
  }
  const cutoffIso = dayKeys[0] + 'T00:00:00.000Z';

  const jobsSql = clientId
    ? `SELECT j.*, c.name AS client_name, c.slug AS client_slug, c.sla_target_pct
       FROM jobs j JOIN clients c ON c.id = j.client_id
       WHERE j.client_id = ?
       ORDER BY c.name ASC, j.host ASC, j.name ASC`
    : `SELECT j.*, c.name AS client_name, c.slug AS client_slug, c.sla_target_pct
       FROM jobs j JOIN clients c ON c.id = j.client_id
       ORDER BY c.name ASC, j.host ASC, j.name ASC`;

  const jobs = clientId ? db.prepare(jobsSql).all(Number(clientId)) : db.prepare(jobsSql).all();
  const runs = db.prepare(
    `SELECT id, job_id, source, vendor_detected, status, raw_status, size_bytes, files_count, duration_sec, anomaly_reason, subject, received_at
     FROM runs
     WHERE received_at >= ?
     ORDER BY received_at ASC`
  ).all(cutoffIso);

  const runsByJob = new Map();
  for (const r of runs) {
    if (!runsByJob.has(r.job_id)) runsByJob.set(r.job_id, []);
    runsByJob.get(r.job_id).push(r);
  }

  let totalOkCells = 0;
  let totalEvaluatedCells = 0;
  let anomaliesCount = 0;
  let failsCount = 0;
  let missedCount = 0;
  let warnsCount = 0;
  let totalProtectedBytes = 0;
  let restoreOverdueCount = 0;

  const rows = jobs.map(job => {
    const jobRuns = runsByJob.get(job.id) || [];
    const byDay = new Map();
    for (const r of jobRuns) {
      const dk = r.received_at.slice(0, 10);
      const prev = byDay.get(dk);
      if (!prev) {
        byDay.set(dk, { count: 1, worst: r.status, latest: r });
      } else {
        prev.count++;
        prev.latest = r;
        if ((STATUS_SEVERITY[r.status] || 0) >= (STATUS_SEVERITY[prev.worst] || 0)) {
          prev.worst = r.status;
        }
      }
    }

    let jobOk = 0;
    let jobEval = 0;
    const cells = dayKeys.map(dk => {
      const entry = byDay.get(dk);
      if (!entry) {
        return { date: dk, status: 'none', count: 0 };
      }
      jobEval++;
      totalEvaluatedCells++;
      if (entry.worst === 'ok') {
        jobOk++;
        totalOkCells++;
      } else if (entry.worst === 'anomaly') {
        anomaliesCount++;
      } else if (entry.worst === 'fail') {
        failsCount++;
      } else if (entry.worst === 'missed') {
        missedCount++;
      } else if (entry.worst === 'warn') {
        warnsCount++;
      }
      return {
        date: dk,
        status: entry.worst,
        count: entry.count,
        sizeBytes: entry.latest.size_bytes,
        durationSec: entry.latest.duration_sec,
        anomalyReason: entry.latest.anomaly_reason || '',
        vendor: entry.latest.vendor_detected
      };
    });

    if (typeof job.last_size_bytes === 'number' && job.last_size_bytes > 0) {
      totalProtectedBytes += job.last_size_bytes;
    }

    const drillDays = job.last_restore_drill_at
      ? Math.floor((now.getTime() - Date.parse(job.last_restore_drill_at)) / 86400_000)
      : null;
    const drillOverdue = drillDays === null || drillDays > (job.restore_drill_interval_days || 30);
    if (drillOverdue) restoreOverdueCount++;

    const slaPct = jobEval > 0 ? Math.round((jobOk / jobEval) * 1000) / 10 : 100.0;
    return {
      ...job,
      slaPct,
      drillDaysAgo: drillDays,
      drillOverdue,
      cells
    };
  });

  const fleetSlaPct = totalEvaluatedCells > 0
    ? Math.round((totalOkCells / totalEvaluatedCells) * 1000) / 10
    : 100.0;

  return {
    generatedAt: now.toISOString(),
    days: safeDays,
    dayKeys,
    summary: {
      totalJobs: jobs.length,
      fleetSlaPct,
      healthyJobs: jobs.filter(j => j.last_status === 'ok').length,
      anomaliesCount,
      failsCount,
      missedCount,
      warnsCount,
      activeAlerts: jobs.filter(j => ['fail', 'anomaly', 'missed'].includes(j.last_status)).length,
      totalProtectedBytes,
      restoreOverdueCount
    },
    rows
  };
}
