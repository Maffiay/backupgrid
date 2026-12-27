import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const DOCS_DIR = path.join(REPO_ROOT, 'docs');
const DOCS_INDEX = path.join(DOCS_DIR, 'index.html');
const DOCS_NOJEKYLL = path.join(DOCS_DIR, '.nojekyll');
const README_PATH = path.join(REPO_ROOT, 'README.md');
const LICENSE_PATH = path.join(REPO_ROOT, 'LICENSE');

test('6. GitHub Pages docs/index.html: zero external CDNs, zero ../src escapes, zero secrets/placeholders & live Pro links', () => {
  assert.ok(fs.existsSync(DOCS_NOJEKYLL), 'docs/.nojekyll must exist for GitHub Pages');
  assert.ok(fs.existsSync(DOCS_INDEX), 'docs/index.html must exist');

  const html = fs.readFileSync(DOCS_INDEX, 'utf8');

  // 1. Zero external CDN assets / stylesheets / scripts / fonts
  assert.doesNotMatch(
    html,
    /https?:\/\/(?:cdn\.|cdnjs\.|unpkg\.com|cdn\.jsdelivr\.net|fonts\.googleapis\.com|fonts\.gstatic\.com|esm\.sh|ajax\.googleapis\.com|stackpath\.|maxcdn\.)/i,
    'docs/index.html must contain zero external CDNs'
  );
  assert.doesNotMatch(
    html,
    /<script[^>]+src\s*=\s*["']https?:\/\//i,
    'docs/index.html must not load external scripts'
  );
  assert.doesNotMatch(
    html,
    /<link[^>]+rel\s*=\s*["']stylesheet["'][^>]+href\s*=\s*["']https?:\/\//i,
    'docs/index.html must not load external stylesheets'
  );

  // 2. Inline SVG favicon present
  assert.match(html, /rel="icon"[^>]+data:image\/svg\+xml/i, 'Inline SVG favicon must be present');

  // 3. Zero ../src/ or ../public/ path escapes
  assert.doesNotMatch(html, /\.\.\/(?:src|public|bin|tests)\//i, 'docs/index.html must have zero ../src/ path escapes');

  // 4. Zero secrets, private keys, signed launch keys, local paths, or placeholders
  assert.doesNotMatch(html, /BEGIN (?:EC |RSA )?PRIVATE KEY/, 'Private key leak detected');
  assert.doesNotMatch(html, /BGPRO1\.[A-Za-z0-9_-]{30,}\.[A-Za-z0-9_-]{60,}/, 'Signed Pro key leak detected');
  assert.doesNotMatch(html, /[A-Za-z]:\\Users\\|\/Users\/[^/\s]+\//i, 'Local user path leaked');
  assert.doesNotMatch(html, /\b(?:TODO|FIXME|PLACEHOLDER|REPLACE_ME|TBD|LOREM IPSUM)\b/i, 'Unresolved placeholder detected');

  // 5. Required 6-job fleet, collectors, incident codes & interactive simulator controls
  for (const token of [
    'prod-postgres-pgdump',
    'stripe-ledger-s3-sync',
    'erp-mysql-nightly',
    'redis-rdb-snapshot',
    'k8s-etcd-backup',
    'minio-archive-tar',
    'SMTP / IMAP',
    'HTTP Webhook',
    'S3/R2',
    'Simulate 0 KB Silent Dump',
    'Simulate Missing Nightly Heartbeat',
    'Simulate 85% Sudden Shrinkage',
    'Reset All Healthy',
    'SIZE_ZERO_SILENT_FAIL',
    'MISSED_WINDOW_DEADMAN',
    'ANOMALY_SIZE_DROP',
    'backupgrid.config.json',
    'docker-compose.yml'
  ]) {
    assert.ok(html.includes(token), `docs/index.html missing required element: ${token}`);
  }

  // 6. Exact live Pro checkout URLs, GitHub repo URL, and PayPal/invoice email
  assert.ok(html.includes('https://github.com/Maffiay/backupgrid'), 'Missing GitHub repo link');
  assert.ok(html.includes('https://mbd.pub/o/bread/YZaZmZ1ubQ=='), 'Missing Single Tool Pro ¥108 link');
  assert.ok(html.includes('https://mbd.pub/o/bread/YZaZmZ1vZA=='), 'Missing All-5 DevOps Pro Suite ¥198 link');
  assert.ok(html.includes('yao542223031@gmail.com'), 'Missing global PayPal/invoice email');

  // 7. README.md links cleanly to GitHub Pages live demo + retains live checkout links
  const readme = fs.readFileSync(README_PATH, 'utf8');
  assert.ok(readme.includes('https://maffiay.github.io/backupgrid/'), 'README.md missing live GitHub Pages demo link');
  assert.ok(readme.includes('https://mbd.pub/o/bread/YZaZmZ1ubQ=='), 'README.md missing ¥108 checkout link');
  assert.ok(readme.includes('https://mbd.pub/o/bread/YZaZmZ1vZA=='), 'README.md missing ¥198 checkout link');

  // 8. Pure 21-line SPDX MIT LICENSE untouched
  const licenseLines = fs.readFileSync(LICENSE_PATH, 'utf8').trimEnd().split(/\r?\n/);
  assert.equal(licenseLines.length, 21, 'LICENSE must remain pure 21-line SPDX MIT');
  assert.equal(licenseLines[0], 'MIT License');
});
