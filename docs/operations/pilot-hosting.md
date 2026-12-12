# JobGuard Ultimate pilot hosting (3 Jan 2027)

Status: **prepared, not bought.** Nothing here runs until Ben approves the plan and price and signs up himself.

## 1. The choice

| | |
|---|---|
| Server | OVHcloud **VPS-2, UK datacentre**: 4 vCores, 8 GB RAM, 75 GB NVMe, unlimited traffic |
| Price | **£6.29 + VAT = £7.55 a month** (OVH UK VPS page, checked 12 Dec 2026), no commitment, daily backup of the last 24 h included |
| Off-site backup | Cloudflare R2 bucket on Ben's existing account: free up to 10 GB, then about $0.015 per GB a month |
| Front door | Cloudflare Tunnel (free): no open ports on the server, HTTPS on Ben's Cloudflare domain |
| Total | **about £8 a month** |

Why this one: UK data, fits the £5-£20 budget with room to spare, 8 GB runs Postgres + API + web + worker together, and no new vendor beyond OVH (Cloudflare is already Ben's). Vercel is not used. Hetzner was the alternative but has no UK region and raised prices in 2026.

## 2. What runs where

All on the one server, in Docker (`deploy/pilot/compose.yml`):

- `postgres` 16.10, data on a Docker volume, no public port.
- `objects` private MinIO bucket for photos and proof files (same image as `tools/v2/compose.yml`).
- `api` Nest API (`apps/api/dist/main.js`), private only; the web app forwards `/api/v2-backend/*` to it.
- `worker` graphile worker (`apps/api/dist/worker.js`), restarts by itself if it stops.
- `web` Next (`next start`, port 3400 on the private network).
- `tunnel` cloudflared, carries `https://<pilot hostname>` to `web:3400`.

## 3. Backups

1. OVH's included daily backup (whole server, last 24 h).
2. `deploy/pilot/backup.sh` nightly at 02:30 UK: `pg_dump -Fc` (PG16 client, as H2 requires) and the object store, both encrypted with `age`, copied to R2. R2 lifecycle: nightly kept 35 days, monthly kept 400 days.
3. Restore drill before go-live: follow `/mnt/project-files/jobguard-v2/hardening/backup-restore-runbook.md` against a fresh `jobguard_pilot` database on the same server, and check every FK comes back VALID.

The `age` private key is made once, stored only in Ben's password manager, and never on the server. Without it the backups cannot be read.

## 4. Ben's hands (about 20 minutes)

1. **OVH**: sign up at ovhcloud.com/en-gb, order **VPS-2**, location **United Kingdom**, image **Ubuntu 24.04**, paste the SSH public key Claude gives you, pay monthly by card.
2. **Cloudflare R2**: Dashboard, R2, enable (free tier), create bucket `jobguard-pilot-backups` (location hint Western Europe), then *Manage API tokens*, Object Read and Write, this bucket only. Paste the token to Claude.
3. **Cloudflare Tunnel**: Zero Trust, Networks, Tunnels, *Create a tunnel*, Cloudflared, name `jobguard-pilot`, copy the token; public hostname e.g. `pilot.<domain>` to service `http://web:3400`.
4. Save the age private key in the password manager when Claude shows it once.

## 5. Claude's setup steps (on the server, through the Mac or an SSH-capable session)

1. `apt install docker.io docker-compose-v2 age rclone ufw`; `ufw default deny incoming; ufw allow OpenSSH; ufw enable`; SSH keys only.
2. `git clone` jobguard at the release tag, `cp deploy/pilot/env.example deploy/pilot/.env`, fill it (`chmod 600`).
3. `docker compose -f deploy/pilot/compose.yml --env-file deploy/pilot/.env up -d --build`.
4. First-boot database setup with the pilot-mode bootstrap (see Open gap).
5. Cron: `30 2 * * * /srv/jobguard/deploy/pilot/backup.sh >> /var/log/jobguard-backup.log 2>&1`.
6. Restore drill (section 3), then the H3 quote-to-payment rehearsal against `https://pilot.<domain>`.

Updates: `git pull` at the next release tag, then `up -d --build`; migrations run by the bootstrap before the new web/api start.

## 6. Open gap: pilot mode (build work, not hosting)

V2 today only runs in practice mode: `tools/v2/bootstrap.mjs` refuses anything but the local rehearsal stack, seeds fictional firms, and the worker's Final Check refuses `JOBGUARD_ENV` other than `synthetic_demo` (`apps/api/src/worker.ts`). Email, text and payment adapters only capture locally. Before real builders use the server, a **pilot-mode packet** must add: a bootstrap that creates roles and runs migrations on `jobguard_pilot` without seeding, a real sign-in email sender, and the pilot `JOBGUARD_ENV` value. The compose file and backups do not depend on how that packet is built.
