#!/usr/bin/env node
import path from 'node:path';
import { startBackupGrid } from '../src/server.mjs';
import { createConsistentSnapshot } from '../src/db.mjs';

const args = process.argv.slice(2);
const subcommand = args[0] && !args[0].startsWith('-') ? args[0] : '';

if (args.includes('--help') || args.includes('-h')) {
  console.log(`BackupGrid v1.1.0 — Self-Hosted Multi-Vendor Backup Audit Grid

Usage:
  backupgrid [options]
  backupgrid snapshot <dest.db> [--data-dir <path>]

Commands:
  snapshot <dest.db>    Take a consistent, single-file online SQLite backup while
                        BackupGrid is running (WAL-safe via node:sqlite backup())

Options:
  --port <num>          HTTP Web UI & API port (default: $PORT or 8080)
  --host <addr>         HTTP bind host (default: $HOST or 0.0.0.0)
  --smtp-port <num>     Built-in SMTP report sink port, 0 to disable (default: $SMTP_PORT or 2525)
  --smtp-host <addr>    SMTP bind host (default: $SMTP_HOST or 0.0.0.0)
  --data-dir <path>     SQLite data directory (default: $BACKUPGRID_DATA_DIR or ./data)
  --out <path>          Output file path for \`backupgrid snapshot\`
  --demo                Seed realistic 30-day multi-vendor demo fleet if database is empty
  --version, -v         Print version
  --help, -h            Show this help
`);
  process.exit(0);
}

if (args.includes('--version') || args.includes('-v')) {
  console.log('1.1.0');
  process.exit(0);
}

function argVal(flag) {
  const i = args.indexOf(flag);
  return i >= 0 && args[i + 1] ? args[i + 1] : undefined;
}

if (subcommand === 'snapshot') {
  const dataDir = path.resolve(argVal('--data-dir') ?? process.env.BACKUPGRID_DATA_DIR ?? './data');
  const positionalOut = args[1] && !args[1].startsWith('-') ? args[1] : undefined;
  const outPath = argVal('--out') ?? positionalOut;
  if (!outPath) {
    console.error('[BackupGrid] Usage: backupgrid snapshot <dest.db> [--data-dir <path>]');
    process.exit(2);
  }
  const srcDb = path.join(dataDir, 'backupgrid.db');
  const res = await createConsistentSnapshot(srcDb, outPath);
  console.log(`[BackupGrid] Consistent SQLite snapshot written: ${res.destPath} (${res.sizeBytes} bytes, ${res.totalPages} pages)`);
  process.exit(0);
}

const port = Number(argVal('--port') ?? process.env.PORT ?? 8080);
const host = argVal('--host') ?? process.env.HOST ?? '0.0.0.0';
const smtpPort = Number(argVal('--smtp-port') ?? process.env.SMTP_PORT ?? 2525);
const smtpHost = argVal('--smtp-host') ?? process.env.SMTP_HOST ?? '0.0.0.0';
const dataDir = path.resolve(argVal('--data-dir') ?? process.env.BACKUPGRID_DATA_DIR ?? './data');
const demoSeed = args.includes('--demo') || process.env.BACKUPGRID_DEMO_SEED === 'true';
const autoDiscoverSmtp = process.env.BACKUPGRID_AUTO_DISCOVER_SMTP !== 'false';
const adminToken = process.env.BACKUPGRID_ADMIN_TOKEN || '';
const envLicenseKey = process.env.BACKUPGRID_LICENSE_KEY || '';

const instance = await startBackupGrid({
  port,
  host,
  smtpPort,
  smtpHost,
  dataDir,
  demoSeed,
  autoDiscoverSmtp,
  adminToken,
  envLicenseKey
});

console.log(`[BackupGrid] HTTP Web UI & API listening on http://${instance.host}:${instance.port}`);
if (instance.smtpPort > 0) {
  console.log(`[BackupGrid] Built-in SMTP report sink listening on ${instance.smtpHost}:${instance.smtpPort}`);
} else {
  console.log('[BackupGrid] Built-in SMTP report sink disabled (--smtp-port 0)');
}
console.log(`[BackupGrid] SQLite database: ${instance.dbPath}`);
console.log(`[BackupGrid] License: ${instance.getLicenseState().active ? `PRO (${instance.getLicenseState().tier.toUpperCase()} - ${instance.getLicenseState().kid})` : 'Community Core (MIT)'}`);

const shutdown = async (sig) => {
  console.log(`\n[BackupGrid] Received ${sig}, shutting down cleanly...`);
  await instance.close();
  process.exit(0);
};
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
