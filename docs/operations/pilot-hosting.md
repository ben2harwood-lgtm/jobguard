# JobGuard Ultimate pilot hosting (3 Jan 2027)

Status: **prepared, not bought.** Nothing here runs until Ben approves the plan and price and signs up himself.

## 1. The choice

| | |
|---|---|
| Server | OVHcloud **VPS-2, UK datacentre**: 4 vCores, 8 GB RAM, 75 GB NVMe, unlimited traffic |
| Price | **£7.40 + VAT = £8.88 a month**, no commitment (ordered 12 Dec 2026), daily backup of the last 24 h included |
| Off-site backup | Cloudflare R2 bucket on Ben's existing account: free up to 10 GB, then about $0.015 per GB a month |
| Front door | Cloudflare Tunnel (free): no open ports on the server, HTTPS on Ben's Cloudflare domain |
| Total | **about £9 a month** |

Why this one: UK data, fits the £5-£20 budget with room to spare, 8 GB runs Postgres + API + web + worker together, and no new vendor beyond OVH (Cloudflare is already Ben's). Vercel is not used. Hetzner was the alternative but has no UK region and raised prices in 2026.

## 2. What runs where

All on the one server, in Docker (`deploy/pilot/compose.yml`):

- `postgres` 16.10, data on a Docker volume, no public port.
- `objects` private MinIO bucket for photos and proof files (same image as `tools/v2/compose.yml`).
- `api` Nest API (`apps/api/dist/main.js`), private only; the web app forwards `/api/v2-backend/*` to it.
- `worker` graphile worker (`apps/api/dist/worker.js`), restarts by itself if it stops.
- `web` Next (`next start`, port 3400 on the private network). `NEXT_PUBLIC_API_URL=/api/v2-backend` is baked in at image build.
- `front` Caddy on port 8080: `/api/v2-backend/*` goes to `api:3401` with the prefix stripped (same as the local V2 rewrite), everything else to `web:3400`.
- `tunnel` cloudflared, carries `https://<pilot hostname>` to `front:8080`.
- `bootstrap` one-shot (profile `bootstrap`): the only service given the migration login.

Each service gets an explicit allowlist of settings in `compose.yml`. No app container sees the Postgres superuser, the migration login, the backup keys or the tunnel token; `.env` stays on the host (mode 600).

## 3. Backups

1. OVH's included daily backup (whole server, last 24 h).
2. `deploy/pilot/backup.sh` nightly at 02:30 UK. It stops front, web, API, worker and the object store (about a minute), takes `pg_dump -Fc` (PG16 client) and a tar of the stopped MinIO volume (every object version and its metadata), starts them again, encrypts both with `age` and copies them to R2. R2 lifecycle: nightly kept 35 days, monthly kept 400 days.
3. Restore drill before go-live and monthly after: section 7.

The `age` private key is made once, stored only in Ben's password manager, and never on the server. Without it the backups cannot be read.

## 4. Ben's hands (about 20 minutes)

1. **OVH** (done 12 Dec): VPS-2, United Kingdom, Ubuntu 24.04, no commitment. First login and hardening: Mac-side script, Ben only saves the emailed login in a local file.
2. **Cloudflare R2**: Dashboard, R2, enable (free tier), create bucket `jobguard-pilot-backups` (location hint Western Europe), then *Manage API tokens*, Object Read and Write, this bucket only. Paste the token to Claude.
3. **Cloudflare Tunnel**: Zero Trust, Networks, Tunnels, *Create a tunnel*, Cloudflared, name `jobguard-pilot`, copy the token; public hostname e.g. `pilot.<domain>` to service `http://front:8080`.
4. Save the age private key in the password manager when Claude shows it once.

## 5. Claude's setup steps (on the server, through the Mac or an SSH-capable session)

1. `apt install docker.io docker-compose-v2 age rclone ufw`; `ufw default deny incoming; ufw allow OpenSSH; ufw enable`; SSH keys only.
2. `git clone` jobguard at the release tag, `cp deploy/pilot/env.example deploy/pilot/.env`, fill it (`chmod 600`).
3. `docker compose -f deploy/pilot/compose.yml --env-file deploy/pilot/.env build`, then `... run --rm bootstrap` (pilot-mode bootstrap, section 6), then `... up -d`.
4. Check `https://pilot.<domain>/sign-in` loads and a request under `/api/v2-backend/` reaches the API.
5. Cron: `30 2 * * * /srv/jobguard/deploy/pilot/backup.sh >> /var/log/jobguard-backup.log 2>&1`.
6. Restore drill (section 7), then the H3 quote-to-payment rehearsal against `https://pilot.<domain>`.

Updates: `git pull` at the next release tag, then `up -d --build`; migrations run by the bootstrap before the new web/api start.

## 6. Open gap: pilot mode (build work, not hosting)

V2 today only runs in practice mode: `tools/v2/bootstrap.mjs` refuses anything but the local rehearsal stack, seeds fictional firms, and the worker's Final Check refuses `JOBGUARD_ENV` other than `synthetic_demo` (`apps/api/src/worker.ts`). Email, text and payment adapters only capture locally. Before real builders use the server, a **pilot-mode packet** must add: a bootstrap that creates roles and runs migrations on `jobguard_pilot` without seeding, a real sign-in email sender, and the pilot `JOBGUARD_ENV` value. The compose file and backups do not depend on how that packet is built.

The packet must also confirm the settings each process parses at start-up (today: API/web need `IDENTITY_DATABASE_URL` as `jobguard_identity`, `AUTH_CODE_SECRET` of 32+ characters and `AUTH_ALLOWED_ORIGIN` per `packages/config/src/identity-environment.ts`; the worker needs `WORKER_`, `GRAPHILE_`, `RUNTIME_` and `SHADOW_DATABASE_URL` per `apps/api/src/worker.ts`) and fail fast if any is missing.

## 7. Restore (drill before go-live, then monthly)

Run on the server against a scratch copy, never over the live volumes, with outbound mail/text/payment off (no `front` or `tunnel` for the scratch stack).

1. Fetch the pair: `rclone copy r2:jobguard-pilot-backups/nightly/ /root/restore/ --include "*-<stamp>.*"` (same `RCLONE_CONFIG_R2_*` settings as `backup.sh`).
2. Decrypt with the age key from Ben's password manager, typed into the terminal only: `age -d -i - db-<stamp>.dump.age > db.dump`, same for `objects-<stamp>.tar.age > objects.tar`. Delete the key from the shell history afterwards.
3. Start a scratch project: `docker compose -p jobguard-restore -f deploy/pilot/compose.yml --env-file deploy/pilot/.env up -d postgres`. Run the pilot-mode bootstrap's role step only (roles are cluster-wide and not in the dump), then `pg_restore --create --exit-on-error -U "$PG_ADMIN_USER" -d postgres db.dump` inside that container.
4. Objects: `docker compose -p jobguard-restore ... run --rm --no-deps -T --entrypoint tar objects -C /bitnami/minio/data -xf - < objects.tar`, then start `objects` and check with `mc ls --versions` that object versions match the source.
5. Check: every foreign key is VALID (`SELECT conname FROM pg_constraint WHERE NOT convalidated` returns nothing), row counts for jobs, quotes and invoices match the live database at the backup time, and a sample of photo/proof hashes match their database records.
6. `docker compose -p jobguard-restore ... down -v`, delete `/root/restore`, and note the date and result in this file's history.

For a real recovery, do steps 1-4 into the `jobguard-pilot` project after `down -v`, then `up -d`. The H2 backup-restore test (`tools/v2/backup-restore.test.mjs`) covers the same dump/restore path on the synthetic seed; real data must bring every FK back VALID with no hold-outs.
