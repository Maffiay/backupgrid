/**
 * Zero-dependency multi-vendor backup report parser & RFC 5322 email decoder.
 * Supports: Veeam, Proxmox VE/PBS, Synology Hyper Backup, Restic, BorgBackup,
 * Duplicati, Kopia, TrueNAS/ZFS, PostgreSQL/MySQL/SQLite dumps, Generic & Custom Regex.
 */

const BYTE_UNITS = {
  b: 1,
  byte: 1,
  bytes: 1,
  k: 1024,
  kb: 1000,
  kib: 1024,
  m: 1024 ** 2,
  mb: 1000 ** 2,
  mib: 1024 ** 2,
  g: 1024 ** 3,
  gb: 1000 ** 3,
  gib: 1024 ** 3,
  t: 1024 ** 4,
  tb: 1000 ** 4,
  tib: 1024 ** 4,
  p: 1024 ** 5,
  pb: 1000 ** 5,
  pib: 1024 ** 5
};

export function parseSizeToBytes(input) {
  if (typeof input === 'number' && Number.isFinite(input) && input >= 0) {
    return Math.round(input);
  }
  const s = String(input || '').trim();
  if (!s) return null;
  if (/^\d+$/.test(s)) return Number(s);
  const m = s.match(/(\d+(?:[.,]\d+)?)\s*(pib|tib|gib|mib|kib|pb|tb|gb|mb|kb|bytes|byte|p|t|g|m|k|b)\b/i);
  if (!m) return null;
  const num = Number(m[1].replace(',', '.'));
  const unit = m[2].toLowerCase();
  if (!Number.isFinite(num) || !(unit in BYTE_UNITS)) return null;
  return Math.round(num * BYTE_UNITS[unit]);
}

export function formatBytes(bytes) {
  if (bytes === null || bytes === undefined || !Number.isFinite(Number(bytes))) return '—';
  const n = Number(bytes);
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB', 'PB'];
  let val = n;
  let idx = -1;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val >= 100 ? val.toFixed(0) : val >= 10 ? val.toFixed(1) : val.toFixed(2)} ${units[idx]}`;
}

export function parseDurationToSec(input) {
  if (typeof input === 'number' && Number.isFinite(input) && input >= 0) {
    return Math.round(input * 10) / 10;
  }
  const s = String(input || '').trim();
  if (!s) return null;

  // HH:MM:SS(.ms) or MM:SS
  const hms = s.match(/\b(\d{1,3}):(\d{2})(?::(\d{2})(?:\.\d+)?)?\b/);
  if (hms) {
    if (hms[3] !== undefined) {
      return Number(hms[1]) * 3600 + Number(hms[2]) * 60 + Number(hms[3]);
    }
    return Number(hms[1]) * 60 + Number(hms[2]);
  }

  // Natural units: "1h 12m 34s" or "4 minutes 18 seconds"
  let total = 0;
  let matched = false;
  const h = s.match(/(\d+(?:\.\d+)?)\s*(?:hours?|hrs?|h)\b/i);
  const m = s.match(/(\d+(?:\.\d+)?)\s*(?:minutes?|mins?|m)\b/i);
  const sec = s.match(/(\d+(?:\.\d+)?)\s*(?:seconds?|secs?|s)\b/i);
  if (h) { total += Number(h[1]) * 3600; matched = true; }
  if (m) { total += Number(m[1]) * 60; matched = true; }
  if (sec) { total += Number(sec[1]); matched = true; }
  if (matched) return Math.round(total * 10) / 10;

  if (/^\d+(?:\.\d+)?$/.test(s)) return Math.round(Number(s) * 10) / 10;
  return null;
}

export function formatDuration(sec) {
  if (sec === null || sec === undefined || !Number.isFinite(Number(sec))) return '—';
  const n = Math.max(0, Math.round(Number(sec)));
  if (n < 60) return `${n}s`;
  const h = Math.floor(n / 3600);
  const m = Math.floor((n % 3600) / 60);
  const s = n % 60;
  if (h > 0) return `${h}h ${m}m ${s}s`;
  return `${m}m ${s}s`;
}

function decodeQuotedPrintable(str) {
  return str
    .replace(/=\r?\n/g, '')
    .replace(/=([0-9A-Fa-f]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

function stripHtml(html) {
  return String(html || '')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<\/(?:tr|p|div|li|br|h\d)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function parseRawEmail(rawMessage) {
  const text = String(rawMessage || '');
  const splitIdx = text.search(/\r?\n\r?\n/);
  const headerBlock = splitIdx >= 0 ? text.slice(0, splitIdx) : '';
  let body = splitIdx >= 0 ? text.slice(splitIdx).replace(/^\r?\n\r?\n/, '') : text;

  const headers = {};
  const unfolded = headerBlock.replace(/\r?\n[ \t]+/g, ' ');
  for (const line of unfolded.split(/\r?\n/)) {
    const idx = line.indexOf(':');
    if (idx > 0) {
      const k = line.slice(0, idx).trim().toLowerCase();
      const v = line.slice(idx + 1).trim();
      headers[k] = v;
    }
  }

  const contentType = headers['content-type'] || '';
  const boundaryMatch = contentType.match(/boundary="?([^";\s]+)"?/i);
  if (boundaryMatch) {
    const parts = body.split(`--${boundaryMatch[1]}`).slice(1);
    let plain = '';
    let html = '';
    for (const part of parts) {
      if (part.startsWith('--')) break;
      const pIdx = part.search(/\r?\n\r?\n/);
      if (pIdx < 0) continue;
      const pHdr = part.slice(0, pIdx).toLowerCase();
      let pBody = part.slice(pIdx).replace(/^\r?\n\r?\n/, '').trim();
      if (pHdr.includes('content-transfer-encoding: base64')) {
        try { pBody = Buffer.from(pBody.replace(/\s+/g, ''), 'base64').toString('utf8'); } catch {}
      } else if (pHdr.includes('content-transfer-encoding: quoted-printable')) {
        pBody = decodeQuotedPrintable(pBody);
      }
      if (pHdr.includes('text/plain') && !plain) plain = pBody;
      else if (pHdr.includes('text/html') && !html) html = pBody;
    }
    body = plain || stripHtml(html) || body;
  } else {
    const cte = (headers['content-transfer-encoding'] || '').toLowerCase();
    if (cte.includes('base64')) {
      try { body = Buffer.from(body.replace(/\s+/g, ''), 'base64').toString('utf8'); } catch {}
    } else if (cte.includes('quoted-printable')) {
      body = decodeQuotedPrintable(body);
    }
    if (contentType.toLowerCase().includes('text/html')) {
      body = stripHtml(body);
    }
  }

  return {
    subject: headers.subject || '',
    from: headers.from || '',
    to: headers.to || '',
    body: body.trim()
  };
}

function safeRegexMatch(pattern, text) {
  if (!pattern || pattern.length > 300) return null;
  try {
    const re = new RegExp(pattern, 'i');
    return text.match(re);
  } catch {
    return null;
  }
}

export const BUILTIN_VENDORS = [
  { id: 'veeam', name: 'Veeam Backup & Replication' },
  { id: 'proxmox', name: 'Proxmox VE / PBS (vzdump)' },
  { id: 'synology', name: 'Synology Hyper Backup' },
  { id: 'restic', name: 'Restic' },
  { id: 'borg', name: 'BorgBackup' },
  { id: 'duplicati', name: 'Duplicati' },
  { id: 'kopia', name: 'Kopia' },
  { id: 'truenas', name: 'TrueNAS / ZFS Replication' },
  { id: 'sqldump', name: 'PostgreSQL / MySQL / SQLite Dump' },
  { id: 'generic', name: 'Generic / cPanel / UrBackup / Cron' }
];

function extractFirstSize(text, patterns) {
  for (const re of patterns) {
    const m = text.match(re);
    if (m && m[1]) {
      const b = parseSizeToBytes(m[1]);
      if (b !== null) return b;
    }
  }
  return null;
}

function extractFirstDuration(text, patterns) {
  for (const re of patterns) {
    const m = text.match(re);
    if (m && m[1]) {
      const d = parseDurationToSec(m[1]);
      if (d !== null) return d;
    }
  }
  return null;
}

function extractFirstInt(text, patterns) {
  for (const re of patterns) {
    const m = text.match(re);
    if (m && m[1]) {
      const n = Number(m[1].replace(/,/g, ''));
      if (Number.isFinite(n)) return Math.round(n);
    }
  }
  return null;
}

function detectVendor(subject, body, hint = 'auto') {
  if (hint && hint !== 'auto') return hint.toLowerCase();
  const combined = `${subject}\n${body}`.toLowerCase();
  if (/veeam|backup & replication|processed objects|data transferred/i.test(combined)) return 'veeam';
  if (/vzdump|proxmox|pbs|pve-backup|datastore\s+\S+/i.test(combined)) return 'proxmox';
  if (/synology|hyper backup|diskstation|rackstation/i.test(combined)) return 'synology';
  if (/\brestic\b|added to the repository|snapshot [0-9a-f]{8} saved/i.test(combined)) return 'restic';
  if (/\bborgbackup\b|\bborg\b|deduplicated size|archive name:/i.test(combined)) return 'borg';
  if (/duplicati|parsedresult:|bytesuploaded:|examinedfiles:/i.test(combined)) return 'duplicati';
  if (/\bkopia\b|created snapshot|snapshot manifest/i.test(combined)) return 'kopia';
  if (/truenas|freenas|zfs\s+(?:send|replication)|replication task/i.test(combined)) return 'truenas';
  if (/pg_dump|pg_basebackup|mysqldump|mariabackup|sqlite3?\.backup|sql dump/i.test(combined)) return 'sqldump';
  return 'generic';
}

export function parseBackupReport({ subject = '', body = '', vendorHint = 'auto', payload = null, customParsers = [] }) {
  // Structured JSON webhook payload path
  if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    const rawText = [payload.subject, payload.summary, payload.message, payload.log, payload.body].filter(Boolean).join('\n');
    const inferred = rawText ? parseBackupReport({ subject: payload.subject || '', body: rawText, vendorHint: payload.vendor || vendorHint, customParsers }) : null;
    const rawSt = String(payload.status ?? payload.result ?? (payload.exit_code === 0 ? 'ok' : payload.exit_code > 0 ? 'fail' : inferred?.status ?? 'ok')).toLowerCase();
    let status = 'ok';
    if (/fail|error|fatal|crit|abort|down/.test(rawSt)) status = 'fail';
    else if (/warn|partial|degrad/.test(rawSt)) status = 'warn';
    else if (/miss|timeout|overdue/.test(rawSt)) status = 'missed';

    const sizeBytes = payload.size_bytes !== undefined
      ? parseSizeToBytes(payload.size_bytes)
      : payload.size !== undefined
        ? parseSizeToBytes(payload.size)
        : (inferred?.sizeBytes ?? null);
    const durationSec = payload.duration_sec !== undefined
      ? parseDurationToSec(payload.duration_sec)
      : payload.duration !== undefined
        ? parseDurationToSec(payload.duration)
        : (inferred?.durationSec ?? null);
    const filesCount = payload.files_count !== undefined
      ? Number(payload.files_count)
      : payload.files !== undefined
        ? Number(payload.files)
        : (inferred?.filesCount ?? null);

    return {
      vendor: detectVendor(payload.subject || '', rawText, payload.vendor || vendorHint),
      status,
      rawStatus: rawSt,
      sizeBytes: Number.isFinite(sizeBytes) ? sizeBytes : null,
      filesCount: Number.isFinite(filesCount) ? filesCount : null,
      durationSec: Number.isFinite(durationSec) ? durationSec : null,
      subject: payload.subject || inferred?.subject || `${payload.vendor || 'webhook'} backup report`,
      excerpt: (rawText || JSON.stringify(payload)).slice(0, 1200),
      parserMatched: 'json-structured'
    };
  }

  const combined = `${subject}\n${body}`;

  // 1. Check enabled Pro custom regex parsers first
  for (const cp of customParsers) {
    if (!cp || !cp.enabled) continue;
    if (safeRegexMatch(cp.subject_regex, combined)) {
      let status = 'ok';
      if (cp.fail_regex && safeRegexMatch(cp.fail_regex, combined)) status = 'fail';
      else if (cp.warn_regex && safeRegexMatch(cp.warn_regex, combined)) status = 'warn';
      else if (cp.ok_regex && safeRegexMatch(cp.ok_regex, combined)) status = 'ok';

      const sizeMatch = cp.size_regex ? safeRegexMatch(cp.size_regex, combined) : null;
      const durMatch = cp.duration_regex ? safeRegexMatch(cp.duration_regex, combined) : null;
      const filesMatch = cp.files_regex ? safeRegexMatch(cp.files_regex, combined) : null;

      return {
        vendor: `custom:${cp.name}`,
        status,
        rawStatus: status,
        sizeBytes: sizeMatch ? parseSizeToBytes(sizeMatch[1] || sizeMatch[0]) : null,
        durationSec: durMatch ? parseDurationToSec(durMatch[1] || durMatch[0]) : null,
        filesCount: filesMatch ? Number(String(filesMatch[1] || filesMatch[0]).replace(/,/g, '')) : null,
        subject: subject || cp.name,
        excerpt: body.slice(0, 1200),
        parserMatched: `custom:${cp.name}`
      };
    }
  }

  // 2. Built-in 10-vendor parser dispatch
  const vendor = detectVendor(subject, body, vendorHint);
  let status = 'ok';
  let sizeBytes = null;
  let durationSec = null;
  let filesCount = null;

  if (vendor === 'veeam') {
    if (/\[failed\]|\bfailed\b|\berror\b/i.test(subject) || /status:\s*failed/i.test(body)) status = 'fail';
    else if (/\[warning\]|\bwarning\b/i.test(subject) || /status:\s*warning/i.test(body)) status = 'warn';
    sizeBytes = extractFirstSize(combined, [
      /(?:total\s+size|data\s+read|backup\s+size|transferred)\s*[:=]\s*([0-9.,]+\s*[a-z]+)/i
    ]);
    durationSec = extractFirstDuration(combined, [
      /(?:duration|elapsed)\s*[:=]\s*([0-9:]+|[0-9.\s]+(?:hours?|hrs?|h|minutes?|mins?|m|seconds?|secs?|s)[\w\s]*)/i
    ]);
    filesCount = extractFirstInt(combined, [/(?:processed\s+objects|objects\s+processed|vms)\s*[:=]\s*([0-9,]+)/i]);
  } else if (vendor === 'proxmox') {
    if (/backup\s+failed|task\s+error|failed\s+with\s+exit|error:/i.test(combined)) status = 'fail';
    else if (/warning:/i.test(combined)) status = 'warn';
    sizeBytes = extractFirstSize(combined, [
      /(?:total\s+size|archive\s+size|transferred)\s*[:=]\s*([0-9.,]+\s*[a-z]+)/i,
      /\b([0-9.,]+\s*(?:GiB|MiB|TiB|KiB|GB|MB|TB|KB))\b/i
    ]);
    durationSec = extractFirstDuration(combined, [
      /(?:total\s+running\s+time|duration|elapsed)\s*[:=]\s*([0-9:]+|[0-9.\s]+(?:h|m|s|hours?|minutes?|seconds?)[\w\s]*)/i
    ]);
    filesCount = extractFirstInt(combined, [/(?:guests|vms|containers|chunks)\s*[:=]\s*([0-9,]+)/i]);
  } else if (vendor === 'synology') {
    if (/failed|unsuccessful|error|exception|aborted/i.test(combined)) status = 'fail';
    else if (/partially\s+completed|warning/i.test(combined)) status = 'warn';
    sizeBytes = extractFirstSize(combined, [
      /(?:backup\s+size|total\s+size|increased\s+target\s+size)\s*[:=]\s*([0-9.,]+\s*[a-z]+)/i
    ]);
    durationSec = extractFirstDuration(combined, [
      /(?:duration|time\s+elapsed|elapsed)\s*[:=]\s*([0-9:]+|[0-9.\s]+(?:h|m|s|hours?|minutes?|seconds?)[\w\s]*)/i
    ]);
    filesCount = extractFirstInt(combined, [/(?:files?\s+(?:backed\s+up|processed|total))\s*[:=]\s*([0-9,]+)/i]);
  } else if (vendor === 'restic') {
    if (/fatal:|error:|failed|exit\s+code\s+[1-9]/i.test(combined)) status = 'fail';
    else if (/warning:/i.test(combined)) status = 'warn';
    sizeBytes = extractFirstSize(combined, [
      /processed\s+[0-9,]+\s+files?,\s*([0-9.,]+\s*[a-z]+)/i,
      /added\s+to\s+the\s+repository:\s*([0-9.,]+\s*[a-z]+)/i,
      /total\s+size:\s*([0-9.,]+\s*[a-z]+)/i
    ]);
    durationSec = extractFirstDuration(combined, [
      /processed\s+[0-9,]+\s+files?,\s*[0-9.,]+\s*[a-z]+\s+in\s+([0-9:]+|[0-9.\s]+[hms]+)/i,
      /duration:\s*([0-9:]+|[0-9.\s]+[hms]+)/i
    ]);
    filesCount = extractFirstInt(combined, [/processed\s+([0-9,]+)\s+files?/i]);
  } else if (vendor === 'borg') {
    if (/error|critical|terminated\s+with\s+error|exit\s+code\s+[2-9]/i.test(combined)) status = 'fail';
    else if (/warning|exit\s+code\s+1\b/i.test(combined)) status = 'warn';
    sizeBytes = extractFirstSize(combined, [
      /this\s+archive:\s*([0-9.,]+\s*[a-z]+)/i,
      /original\s+size:\s*([0-9.,]+\s*[a-z]+)/i,
      /deduplicated\s+size:\s*([0-9.,]+\s*[a-z]+)/i
    ]);
    durationSec = extractFirstDuration(combined, [
      /duration:\s*([0-9:]+|[0-9.\s]+(?:hours?|minutes?|seconds?|h|m|s)[\w\s]*)/i
    ]);
    filesCount = extractFirstInt(combined, [/number\s+of\s+files:\s*([0-9,]+)/i]);
  } else if (vendor === 'duplicati') {
    if (/parsedresult:\s*(?:fatal|error)|failed/i.test(combined)) status = 'fail';
    else if (/parsedresult:\s*warning/i.test(combined)) status = 'warn';
    sizeBytes = extractFirstSize(combined, [
      /(?:sizeOfExaminedFiles|bytesUploaded|knownFileSize|backupSize)\s*[:=]\s*([0-9.,]+\s*[a-z]*)/i
    ]);
    durationSec = extractFirstDuration(combined, [/duration\s*[:=]\s*([0-9:]+)/i]);
    filesCount = extractFirstInt(combined, [/(?:examinedFiles|addedFiles)\s*[:=]\s*([0-9,]+)/i]);
  } else if (vendor === 'kopia') {
    if (/error|failed/i.test(combined)) status = 'fail';
    else if (/warning/i.test(combined)) status = 'warn';
    sizeBytes = extractFirstSize(combined, [/(?:total\s+size|uploaded|size)\s*[:=]\s*([0-9.,]+\s*[a-z]+)/i]);
    durationSec = extractFirstDuration(combined, [/(?:duration|elapsed|in)\s*[:=]?\s*([0-9:]+|[0-9.]+s|[0-9]+m\s*[0-9]+s)/i]);
    filesCount = extractFirstInt(combined, [/([0-9,]+)\s+files?/i]);
  } else if (vendor === 'truenas') {
    if (/failed|error|broken\s+pipe/i.test(combined)) status = 'fail';
    else if (/warning/i.test(combined)) status = 'warn';
    sizeBytes = extractFirstSize(combined, [/(?:sent|transferred|size)\s*[:=]?\s*([0-9.,]+\s*[a-z]+)/i]);
    durationSec = extractFirstDuration(combined, [/(?:duration|in)\s*[:=]?\s*([0-9:]+|[0-9.\s]+[hms]+)/i]);
  } else {
    // sqldump & generic fallback
    if (/\bfailed\b|\bfatal\b|\berror\b|exit\s*(?:code|status)\s*[:=]?\s*[1-9]/i.test(combined)) status = 'fail';
    else if (/\bwarning\b|\bpartial\b/i.test(combined)) status = 'warn';
    sizeBytes = extractFirstSize(combined, [
      /(?:size|archive\s+size|dump\s+size|backup\s+size|bytes|transferred)\s*[:=]\s*([0-9.,]+\s*[a-z]*)/i,
      /\b([0-9.,]+\s*(?:TiB|GiB|MiB|KiB|TB|GB|MB|KB|B))\b/i
    ]);
    durationSec = extractFirstDuration(combined, [
      /(?:duration|elapsed|took|time)\s*[:=]?\s*([0-9:]+|[0-9.\s]+(?:hours?|minutes?|seconds?|h|m|s)[\w\s]*)/i
    ]);
    filesCount = extractFirstInt(combined, [/(?:files?|objects?|tables?)\s*[:=]?\s*([0-9,]+)/i]);
  }

  return {
    vendor,
    status,
    rawStatus: status,
    sizeBytes,
    filesCount,
    durationSec,
    subject: subject || `${vendor} backup report`,
    excerpt: body.slice(0, 1200),
    parserMatched: `builtin:${vendor}`
  };
}
