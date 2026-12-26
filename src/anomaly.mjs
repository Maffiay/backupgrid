import { computeRollingBaseline } from './db.mjs';
import { formatBytes, formatDuration } from './parsers.mjs';

/**
 * Silent-Corruption & Duration Anomaly Detector.
 * Catches the #1 backup disaster: a job exits 0 ("ok") while dumping 0 KB or a tiny corrupt stub.
 */
export function evaluateRunAnomalies(job, parsedRun, baseline) {
  let finalStatus = parsedRun.status;
  const reasons = [];

  if (finalStatus === 'ok') {
    const size = parsedRun.sizeBytes;
    const minFloor = Number(job.min_size_bytes || 0);
    const dropPctThreshold = Number(job.size_drop_pct_threshold ?? 50);

    // 1. Absolute minimum floor breach (e.g., 0-byte or <1KB stub dump)
    if (size !== null && minFloor > 0 && size < minFloor) {
      finalStatus = 'anomaly';
      reasons.push(
        `Silent empty/stub backup: ${formatBytes(size)} is below minimum floor ${formatBytes(minFloor)}`
      );
    }

    // 2. Rolling 14-day median size-drop detection
    if (
      size !== null &&
      baseline &&
      baseline.baselineSizeBytes &&
      baseline.baselineSizeBytes > 0 &&
      dropPctThreshold > 0
    ) {
      const dropPct = ((baseline.baselineSizeBytes - size) / baseline.baselineSizeBytes) * 100;
      if (dropPct >= dropPctThreshold) {
        finalStatus = 'anomaly';
        reasons.push(
          `Silent size drop: ${formatBytes(size)} vs 14d median ${formatBytes(baseline.baselineSizeBytes)} (-${dropPct.toFixed(1)}%, threshold >=${dropPctThreshold}%)`
        );
      }
    }

    // 3. Duration spike detection (only downgrades ok -> warn, never masks anomaly)
    const dur = parsedRun.durationSec;
    const durMult = Number(job.duration_spike_multiplier ?? 3.0);
    if (
      finalStatus === 'ok' &&
      dur !== null &&
      baseline &&
      baseline.baselineDurationSec &&
      baseline.baselineDurationSec >= 30 &&
      durMult > 1 &&
      dur > baseline.baselineDurationSec * durMult
    ) {
      finalStatus = 'warn';
      reasons.push(
        `Duration spike: ${formatDuration(dur)} vs 14d median ${formatDuration(baseline.baselineDurationSec)} (${(dur / baseline.baselineDurationSec).toFixed(1)}x > ${durMult}x)`
      );
    }
  }

  return {
    status: finalStatus,
    anomalyReason: reasons.join('; ')
  };
}

export function ingestRun(db, job, parsedRun, { source = 'webhook', receivedAt = new Date().toISOString() } = {}) {
  const baseline = computeRollingBaseline(db, job.id, 14);
  const effectiveBaseline = {
    baselineSizeBytes: baseline.baselineSizeBytes ?? job.baseline_size_bytes,
    baselineDurationSec: baseline.baselineDurationSec ?? job.baseline_duration_sec
  };

  const evalResult = evaluateRunAnomalies(job, parsedRun, effectiveBaseline);

  const info = db.prepare(
    `INSERT INTO runs (
       job_id, source, vendor_detected, status, raw_status,
       size_bytes, files_count, duration_sec, anomaly_reason,
       subject, raw_excerpt, received_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    job.id,
    source,
    parsedRun.vendor || job.vendor || 'generic',
    evalResult.status,
    parsedRun.rawStatus || parsedRun.status,
    parsedRun.sizeBytes ?? null,
    parsedRun.filesCount ?? null,
    parsedRun.durationSec ?? null,
    evalResult.anomalyReason,
    parsedRun.subject || '',
    parsedRun.excerpt || '',
    receivedAt
  );

  const nextBaseline = computeRollingBaseline(db, job.id, 14);

  db.prepare(
    `UPDATE jobs SET
       last_status = ?,
       last_run_at = ?,
       last_size_bytes = COALESCE(?, last_size_bytes),
       last_duration_sec = COALESCE(?, last_duration_sec),
       baseline_size_bytes = COALESCE(?, baseline_size_bytes),
       baseline_duration_sec = COALESCE(?, baseline_duration_sec)
     WHERE id = ?`
  ).run(
    evalResult.status,
    receivedAt,
    parsedRun.sizeBytes ?? null,
    parsedRun.durationSec ?? null,
    nextBaseline.baselineSizeBytes,
    nextBaseline.baselineDurationSec,
    job.id
  );

  const runRow = db.prepare('SELECT * FROM runs WHERE id = ?').get(info.lastInsertRowid);
  const updatedJob = db.prepare('SELECT * FROM jobs WHERE id = ?').get(job.id);

  return { run: runRow, job: updatedJob, baseline: effectiveBaseline };
}

export function sweepMissedJobs(db, now = new Date()) {
  const nowMs = now.getTime();
  const jobs = db.prepare('SELECT * FROM jobs WHERE muted = 0 AND last_run_at IS NOT NULL').all();
  const newlyMissed = [];

  for (const job of jobs) {
    if (job.last_status === 'missed') continue;
    const lastMs = Date.parse(job.last_run_at);
    if (!Number.isFinite(lastMs)) continue;
    const deadlineMs = (Number(job.schedule_hours || 24) * 3600 + Number(job.grace_minutes || 120) * 60) * 1000;
    if (nowMs - lastMs > deadlineMs) {
      const overdueHours = ((nowMs - lastMs - deadlineMs) / 3600_000).toFixed(1);
      const reason = `RPO window missed: no report received for ${((nowMs - lastMs) / 3600_000).toFixed(1)}h (expected every ${job.schedule_hours}h + ${job.grace_minutes}m grace; overdue by ${overdueHours}h)`;
      const receivedAt = now.toISOString();
      db.prepare(
        `INSERT INTO runs (
           job_id, source, vendor_detected, status, raw_status,
           anomaly_reason, subject, raw_excerpt, received_at
         ) VALUES (?, 'watchdog', ?, 'missed', 'missed', ?, ?, ?, ?)`
      ).run(job.id, job.vendor, reason, `Missed RPO: ${job.name}`, reason, receivedAt);

      db.prepare(`UPDATE jobs SET last_status = 'missed' WHERE id = ?`).run(job.id);
      const updated = db.prepare('SELECT * FROM jobs WHERE id = ?').get(job.id);
      newlyMissed.push({ job: updated, reason });
    }
  }

  return newlyMissed;
}
