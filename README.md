# BackupGrid

[![License: MIT](https://img.shields.io/badge/License-MIT-10b981.svg)](LICENSE)

**Zero-dependency, single-container self-hosted multi-vendor backup audit grid, built-in SMTP report parser, and silent-failure size-anomaly monitor.**

**[Live Interactive Demo](https://maffiay.github.io/backupgrid/)** · **[Quick Start](#30-second-quick-start)** · **[Single Tool Pro (`¥108` / ~$15)](https://mbd.pub/o/bread/YZaZmZ1ubQ==)** · **[All-5 DevOps Pro Suite (`¥198` / ~$27)](https://mbd.pub/o/bread/YZaZmZ1vZA==)**

Stop paying **$240/month + $495 onboarding** for cloud backup report aggregators — and stop trusting green `exit 0` pings that silently back up a **0 KB / 1.4 KB empty dump**.

---

## Why BackupGrid?

Traditional cron heartbeat monitors (`Healthchecks`, `Uptime Kuma` push) only tell you *whether a script pinged*. They do not:
- Receive and parse **Veeam, Proxmox VE/PBS (`vzdump`), Synology Hyper Backup, TrueNAS, Duplicati, Restic, Borg, Kopia, or `pg_dump`** report emails natively
- Catch **silent corruption** where a backup exits `0` ("Success") while its archive size drops **-99.9%** (`4.8 GB -> 1.4 KB`)
- Render a **30-day Client × Host × Job Compliance Heatmap** across mixed backup vendors in one pane of glass
- Track **Restore-Drill verification sign-offs** and export print-ready **RPO/SLA Compliance Dossiers**

BackupGrid runs on **Node.js 24 + native `node:sqlite`** with **zero external npm runtime dependencies**, **zero Postgres/Redis/Elasticsearch containers**, and **< 60 MB RAM**.

---

## 30-Second Quick Start

### Option 1: Docker Compose (Recommended)

```bash
docker compose up -d
```

Open **http://localhost:8080** — and point any Veeam, Proxmox, Synology, or TrueNAS email alert at **SMTP port `2525`**.

### Option 2: Instant Local Preview with 30-Day Demo Fleet (Node 24+)

```bash
node bin/backupgrid.mjs --demo
```

Open **http://localhost:8080** to inspect a realistic 30-day multi-vendor fleet (including a caught silent `1.39 KB` `pg_dump` anomaly, a Synology missed RPO window, and Veeam/Proxmox/Restic/Borg/TrueNAS logs).

---

## Built-In 10-Vendor Parser Engine (Free in MIT Core)

1. **Veeam Backup & Replication** (SMTP / log)
2. **Proxmox VE (`vzdump`) & Proxmox Backup Server (PBS)** (SMTP / log)
3. **Synology Hyper Backup** (SMTP / log)
4. **Restic** (stdout log / JSON webhook)
5. **BorgBackup** (stdout log / JSON webhook)
6. **Duplicati** (SMTP / log)
7. **Kopia** (log / JSON webhook)
8. **TrueNAS / ZFS Replication** (SMTP / log)
9. **PostgreSQL (`pg_dump`) / MySQL (`mysqldump`) / SQLite** (JSON webhook / cron wrapper)
10. **Generic / cPanel / UrBackup / Healthchecks-Compatible `/ping/:token`**

---

## Open-Core Licensing (No Subscriptions. No Phone-Home.)

BackupGrid is **MIT Open-Core**. Every core monitoring and silent-failure feature is free forever with unlimited jobs.

| Capability | Community Core (MIT — Free) | Pro Offline Lifetime (`¥108` / ~$15 Single · `¥198` / ~$27 All-5 Suite) |
|---|---|---|
| Unlimited Backup Jobs & 30-Day Compliance Heatmap | Yes | Yes |
| Built-in RFC 5321 SMTP Sink (`:2525`) + `/ping/:token` + Webhooks | Yes | Yes |
| All 10 Built-in Vendor Parsers + Silent Size-Drop Anomaly Engine | Yes | Yes |
| Raw Audit CSV Export | Yes | Yes |
| Alert Destinations | 1 Generic Webhook | Unlimited Slack, Discord, Teams, ntfy + Consecutive Thresholds |
| Multi-Client / Multi-Tenant Workspaces | 1 Default Workspace | Up to 10 (Solo) / Unlimited (MSP) |
| Audit-Ready Monthly RPO/SLA Compliance Dossier (Print/PDF HTML) | — | Yes |
| Restore-Drill Verification Ledger & Overdue Warnings | — | Yes |
| Custom Vendor Regex Parser Studio | — | Yes |
| White-Label MSP Branding | — | Yes |
| License Verification | None | **100% Offline ES256 (Zero Phone-Home)** |

### Get Your Offline ES256 Pro License (One-Time, Zero Subscriptions)

- **[Single Tool Lifetime Pro License (`¥108` / ~$15 USD one-time — WeChat Pay / Alipay via mbd.pub)](https://mbd.pub/o/bread/YZaZmZ1ubQ==)** — fill in your team name & email in the pre-checkout form to receive your signed offline `ES256` key for BackupGrid (zero subscriptions, zero phone-home).
- **[All-5 Full-Stack DevOps Pro Suite (`¥198` / ~$27 USD one-time — Save 63%)](https://mbd.pub/o/bread/YZaZmZ1vZA==)** — one lifetime ES256 bundle unlocking **BackupGrid + MetricGuard v1.1 + PayPageGuard + RunnerBillGuard + ChronoLedger**.
- **Global USD / PayPal / Invoice Buyers**: Prefer USD PayPal or a direct company invoice? Email [`yao542223031@gmail.com`](mailto:yao542223031@gmail.com) with your team name and selected license for direct offline `ES256` key fulfillment.
- *(Optional Companion)*: Pair with the **[3-in-1 Engineering Audit AI Skills Pack (`¥79`)](https://mbd.pub/o/bread/YZaZmZ1rZw==)** (API Sunset Auditor + PR Security Gate + Unit-Test Scaffolder).

---

## Backing Up BackupGrid Itself (SQLite WAL Safe Snapshots)

Because BackupGrid runs SQLite in **WAL mode** (`PRAGMA journal_mode = WAL`), committed writes can live in `backupgrid.db-wal` until checkpointed. **Never back up a live instance by copying only `backupgrid.db`** — a naive file copy can miss recent runs or produce an unreadable partial copy.

Use the built-in online snapshot command (powered by Node 24's native `node:sqlite` `backup()` API), which writes a consistent, self-contained single `.db` file atomically while BackupGrid stays online:

```bash
# Local Node 24+
node bin/backupgrid.mjs snapshot ./backups/backupgrid-snapshot.db --data-dir ./data

# Running Docker container
docker exec backupgrid node bin/backupgrid.mjs snapshot /data/backupgrid-snapshot.db --data-dir /data
```

If you prefer filesystem/volume snapshots instead, either capture `backupgrid.db`, `backupgrid.db-wal`, and `backupgrid.db-shm` from the same atomic point-in-time snapshot, or stop BackupGrid cleanly first (graceful shutdown runs `PRAGMA wal_checkpoint(TRUNCATE)` automatically).

---

## Development & Tests

```bash
npm test
```

Runs the full native `node --test` suite (all 10 vendor parsers, silent size-drop anomaly engine, live TCP SMTP ingestion on ephemeral ports, live HTTP REST API E2E, offline ES256 Pro gating, and zero-leak security checks).
