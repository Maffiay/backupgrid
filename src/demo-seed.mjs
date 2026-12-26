import { generateJobToken } from './db.mjs';

/**
 * Seeds a realistic 30-day multi-vendor homelab + MSP fleet if the database has zero jobs.
 * Showcases caught silent 0KB/1.4KB size-drop anomaly, Veeam warning, missed RPO, and restore drills.
 */
export function seedDemoFleet(db, { now = new Date() } = {}) {
  const existingJobs = db.prepare('SELECT COUNT(*) AS cnt FROM jobs').get();
  if (existingJobs && existingJobs.cnt > 0) return { seeded: false, reason: 'Database already contains jobs' };

  const isoNow = now.toISOString();
  const defaultClient = db.prepare('SELECT id FROM clients ORDER BY id ASC LIMIT 1').get();
  db.prepare('UPDATE clients SET name = ?, slug = ?, contact_email = ?, sla_target_pct = ? WHERE id = ?')
    .run('Homelab Core', 'homelab-core', 'ops@homelab.local', 99.0, defaultClient.id);

  const client2Id = db.prepare(
    'INSERT INTO clients (name, slug, contact_email, sla_target_pct, created_at) VALUES (?, ?, ?, ?, ?)'
  ).run('Acme Legal LLP', 'acme-legal', 'it@acmelegal.example', 99.5, isoNow).lastInsertRowid;

  const client3Id = db.prepare(
    'INSERT INTO clients (name, slug, contact_email, sla_target_pct, created_at) VALUES (?, ?, ?, ?, ?)'
  ).run('Northstar Clinic', 'northstar-clinic', 'compliance@northstar.example', 99.9, isoNow).lastInsertRowid;

  const fleet = [
    {
      clientId: defaultClient.id, name: 'Proxmox PBS — Prod VMs', host: 'pve-node-01', vendor: 'proxmox',
      baseSize: 48_500_000_000, baseDur: 740, files: 14, drillDaysAgo: 8,
      matchPattern: 'vzdump',
      events: { 11: { status: 'warn', sizeMult: 1.02, durMult: 3.3, reason: 'Duration spike: 40m 42s vs 14d median 12m 20s (3.3x > 3.0x)' } }
    },
    {
      clientId: defaultClient.id, name: 'PostgreSQL Billing Dump', host: 'db-prod-01', vendor: 'sqldump',
      baseSize: 4_820_000_000, baseDur: 185, files: 1, drillDaysAgo: 14,
      matchPattern: 'pg_dump',
      // TODAY (day 0): Silent corruption! Exited 0 ("ok") but dumped only 1,420 bytes!
      events: {
        0: {
          status: 'anomaly', rawStatus: 'ok', exactSize: 1420, durMult: 0.04,
          reason: 'Silent size drop: 1.39 KB vs 14d median 4.49 GB (-100.0%, threshold >=50%)'
        }
      }
    },
    {
      clientId: defaultClient.id, name: 'Restic S3 Offsite — Docker Volumes', host: 'srv-app-02', vendor: 'restic',
      baseSize: 18_400_000_000, baseDur: 245, files: 42810, drillDaysAgo: 19,
      matchPattern: 'restic',
      events: {}
    },
    {
      clientId: client2Id, name: 'Veeam SQL & File Server', host: 'ACME-DC01', vendor: 'veeam',
      baseSize: 142_000_000_000, baseDur: 1320, files: 6, drillDaysAgo: 5,
      matchPattern: 'Veeam',
      events: {
        4: { status: 'warn', sizeMult: 0.98, durMult: 1.4, reason: 'Veeam VSS snapshot retry warning on volume D:' }
      }
    },
    {
      clientId: client2Id, name: 'Synology Hyper Backup — Vault NAS', host: 'ACME-DS923', vendor: 'synology',
      baseSize: 312_000_000_000, baseDur: 2540, files: 189400, drillDaysAgo: 46,
      matchPattern: 'Hyper Backup',
      // TODAY (day 0): Missed RPO window!
      events: {
        0: { status: 'missed', exactSize: null, durMult: 0, reason: 'RPO window missed: no report received for 31.4h (expected every 24h + 120m grace)' }
      }
    },
    {
      clientId: client2Id, name: 'BorgBackup Encrypted — Hetzner Box', host: 'acme-web-01', vendor: 'borg',
      baseSize: 27_600_000_000, baseDur: 310, files: 94120, drillDaysAgo: 12,
      matchPattern: 'Borg',
      events: {}
    },
    {
      clientId: client3Id, name: 'TrueNAS ZFS Replication — EHR Pool', host: 'ns-truenas-01', vendor: 'truenas',
      baseSize: 520_000_000_000, baseDur: 1680, files: 32, drillDaysAgo: 6,
      matchPattern: 'TrueNAS',
      events: {}
    },
    {
      clientId: client3Id, name: 'Duplicati Workstation Archive', host: 'ns-frontdesk-04', vendor: 'duplicati',
      baseSize: 9_300_000_000, baseDur: 490, files: 15220, drillDaysAgo: 38,
      matchPattern: 'Duplicati',
      events: {
        2: { status: 'fail', exactSize: 0, durMult: 0.1, reason: 'Fatal: remote S3 target returned 403 AccessDenied' }
      }
    }
  ];

  const utcToday = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 3, 15, 0);

  for (const item of fleet) {
    const drillIso = new Date(utcToday - item.drillDaysAgo * 86400_000).toISOString();
    const jobId = db.prepare(
      `INSERT INTO jobs (
         client_id, name, host, vendor, schedule_hours, grace_minutes,
         min_size_bytes, size_drop_pct_threshold, duration_spike_multiplier,
         token, match_pattern, baseline_size_bytes, baseline_duration_sec,
         restore_drill_interval_days, last_restore_drill_at, created_at
       ) VALUES (?, ?, ?, ?, 24, 120, 10240, 50, 3.0, ?, ?, ?, ?, 30, ?, ?)`
    ).run(
      item.clientId, item.name, item.host, item.vendor,
      generateJobToken(), item.matchPattern, item.baseSize, item.baseDur,
      drillIso, isoNow
    ).lastInsertRowid;

    let lastStatus = 'ok';
    let lastRunAt = isoNow;
    let lastSize = item.baseSize;
    let lastDur = item.baseDur;

    for (let dayOffset = 29; dayOffset >= 0; dayOffset--) {
      const ts = new Date(utcToday - dayOffset * 86400_000 + (jobId * 317_000) % 3600_000).toISOString();
      const ev = item.events[dayOffset];
      const jitter = 0.96 + (((dayOffset * 17 + jobId * 13) % 11) / 100);
      const status = ev ? ev.status : 'ok';
      const rawStatus = ev?.rawStatus || status;
      const sizeBytes = ev && ev.exactSize !== undefined
        ? ev.exactSize
        : Math.round(item.baseSize * (ev?.sizeMult ?? jitter));
      const durSec = Math.round(item.baseDur * (ev?.durMult ?? jitter));
      const reason = ev?.reason || '';
      const source = item.vendor === 'veeam' || item.vendor === 'synology' || item.vendor === 'proxmox' ? 'smtp' : 'webhook';

      db.prepare(
        `INSERT INTO runs (
           job_id, source, vendor_detected, status, raw_status,
           size_bytes, files_count, duration_sec, anomaly_reason,
           subject, raw_excerpt, received_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        jobId, source, item.vendor, status, rawStatus,
        sizeBytes, item.files, durSec, reason,
        `[${rawStatus.toUpperCase()}] ${item.name} on ${item.host}`,
        reason || `${item.vendor} backup completed cleanly. Size=${sizeBytes} bytes, Duration=${durSec}s.`,
        ts
      );

      lastStatus = status;
      lastRunAt = ts;
      if (sizeBytes !== null) lastSize = sizeBytes;
      lastDur = durSec;
    }

    db.prepare(
      `UPDATE jobs SET last_status = ?, last_run_at = ?, last_size_bytes = ?, last_duration_sec = ? WHERE id = ?`
    ).run(lastStatus, lastRunAt, lastSize, lastDur, jobId);

    db.prepare(
      `INSERT INTO restore_drills (job_id, verified_by, restore_duration_sec, checksum_verified, outcome, notes, drilled_at)
       VALUES (?, ?, ?, 1, 'pass', ?, ?)`
    ).run(
      jobId,
      item.clientId === defaultClient.id ? 'A. Rivera (Lead SRE)' : 'M. Patel (MSP Ops)',
      Math.round(item.baseDur * 0.65),
      `Sandbox test-restore verified SHA-256 checksum & table integrity on ${item.host}.`,
      drillIso
    );
  }

  return { seeded: true, jobsCount: fleet.length };
}
