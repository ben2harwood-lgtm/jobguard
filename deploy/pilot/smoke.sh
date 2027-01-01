#!/usr/bin/env bash
# PH-4: build and start the pilot compose stack with throwaway secrets, then check it from inside the compose network.
# Used by CI (job pilot-stack) and runnable locally with Docker. Never points at the pilot host.
#   bash deploy/pilot/smoke.sh            # build, bootstrap, start, check, tear down
#   KEEP=1 bash deploy/pilot/smoke.sh     # leave the stack running afterwards
#   SMOKE_SKIP_BUILD=1 bash deploy/pilot/smoke.sh  # reuse an already built jobguard-pilot:current image
# Checks:
#   0b. the image's PostgreSQL 16 client tools dump the bootstrapped database and read the dump whole;
#   1. the sign-in page loads through the front proxy;
#   1c. it shows the pilot notice, not the practice banner, and the web image was built with the V2 flags;
#   2. the Nest API answers through the front (/api/v2-backend/healthz);
#   3. a request without a session gets 401 from a Nest API route (not one the front sends to Next), and a made-up
#      session cookie on a Next-owned API route is refused by the linked-practice gate (401, not 503 "gate unavailable");
#   3b. a path Next owns (next-routes.caddy, e.g. jobs/:id/task-progress) is answered by Next, not Nest;
#   4. the api, web and worker run in pilot feature mode (v2FeatureMode = "pilot");
#   5. no service publishes a port on the host (the tunnel is the only way in);
#   6. every started service is still running (none restarting or exited).
set -euo pipefail
cd "$(dirname "$0")/../.."
project=jobguard-pilot-smoke
dir=$(mktemp -d)
env_file="$dir/.env"
hex() { openssl rand -hex 24; }
admin=$(hex)
{
  echo "PG_ADMIN_PASSWORD=$admin"
  echo "MIGRATION_DATABASE_URL=postgresql://jobguard_v2_admin:$admin@postgres:5432/jobguard_v2_local"
  for pair in RUNTIME:jobguard_runtime IDENTITY:jobguard_identity WORKER:jobguard_v2_actions \
              GRAPHILE:jobguard_v2_queue SHADOW:jobguard_v2_shadow; do
    echo "${pair%%:*}_DATABASE_URL=postgresql://${pair#*:}:$(hex)@postgres:5432/jobguard_v2_local"
  done
  echo "AUTH_CODE_SECRET=$(hex)"
  echo "AUTH_ALLOWED_ORIGIN=https://pilot-smoke.invalid"
  echo "JOBGUARD_ENV=pilot_no_charge"
  echo "S3_BUCKET=jobguard-pilot-evidence"
  echo "S3_ACCESS_KEY_ID=smoke$(openssl rand -hex 8)"
  echo "S3_SECRET_ACCESS_KEY=$(hex)"
  # The tunnel service is never started here; compose still needs the values to read the file.
  echo "CLOUDFLARE_TUNNEL_TOKEN=unused-in-smoke"
  echo "CLOUDFLARED_TAG=unused-in-smoke"
  # PH-2's mail settings: a made-up key and sender. Nothing here requests a sign-in code, so nothing is sent.
  echo "JOBGUARD_PILOT_BREVO_KEY=smoke-not-a-key-$(hex)"
  echo "JOBGUARD_PILOT_SENDER=no-reply@pilot-smoke.invalid"
} > "$env_file"
chmod 600 "$env_file"
compose() { docker compose -p "$project" -f deploy/pilot/compose.yml --env-file "$env_file" "$@"; }
cleanup() {
  status=$?
  if [[ $status -ne 0 ]]; then compose logs --no-color --tail 80 api web front worker 2>/dev/null | sed -E 's/[0-9a-f]{48}/<redacted>/g' || true; fi
  if [[ "${KEEP:-}" != 1 ]]; then compose --profile bootstrap down -v --remove-orphans >/dev/null 2>&1 || true; rm -rf "$dir"; fi
  exit $status
}
trap cleanup EXIT
fail() { echo "PILOT SMOKE FAILED: $*" >&2; exit 1; }

# The committed route list must match the Next routes in this checkout (compose mounts the committed file).
bash deploy/pilot/next-api-routes.sh
git diff --quiet -- deploy/pilot/next-routes.caddy ||
  fail "deploy/pilot/next-routes.caddy is out of date: run deploy/pilot/next-api-routes.sh and commit it"
# Review Q4 B7.3: prove Dockerfile.dockerignore keeps secrets and backups out of the build context, through the same
# compose build path (context ../.., dockerfile deploy/pilot/Dockerfile) as the pilot image, before any real build.
# A failing in-image guard runs after COPY has made its layer; this proves the files never reach the context at all.
probe=$(mktemp -d)
mkdir -p "$probe/deploy/pilot/backups" "$probe/apps/x"
cp deploy/pilot/Dockerfile.dockerignore "$probe/deploy/pilot/"
printf 'FROM postgres:16.10-alpine\nCOPY . /c\nRUN cd /c && find . -type f | sort\n' > "$probe/deploy/pilot/Dockerfile"
printf 'services:\n  p:\n    build:\n      context: ../..\n      dockerfile: deploy/pilot/Dockerfile\n' > "$probe/deploy/pilot/compose.yml"
for f in deploy/pilot/.env .env apps/x/.env.local a.dump.age b.dump x.pem y.key id_ed25519_jobguard_pilot secrets.txt \
  deploy/pilot/backups/n.tar apps/x/.env.example; do echo planted > "$probe/$f"; done
seen=$(docker compose -p "$project-ctx" --project-directory "$probe/deploy/pilot" -f "$probe/deploy/pilot/compose.yml" \
  build --no-cache --progress plain p 2>&1 | sed -n 's/^#[0-9]* [0-9.]* \.\//\.\//p' | sort | tr '\n' ' ')
docker image rm "$project-ctx-p" >/dev/null 2>&1 || true
rm -rf "$probe"
[[ "$seen" == "./apps/x/.env.example ./deploy/pilot/Dockerfile ./deploy/pilot/Dockerfile.dockerignore ./deploy/pilot/compose.yml " ]] ||
  fail "the pilot build context is not what Dockerfile.dockerignore should leave: $seen"
echo "ok 0 secrets and backups stay out of the pilot build context"
if [[ "${SMOKE_SKIP_BUILD:-}" != 1 ]]; then compose build api; fi
compose up -d --wait postgres objects
sysid=$(compose exec -T postgres psql -U jobguard_v2_admin -d jobguard_v2_local -tAc "SELECT system_identifier FROM pg_control_system()")
compose --profile bootstrap run --rm bootstrap node tools/v2/pilot-bootstrap.mjs "$sysid"
# The update and its recovery dump and restore with the image's own PostgreSQL 16 client tools (#1652, review
# A13.5/A13.6): they run, are version 16, and dump the bootstrapped database in a form pg_restore reads whole.
tools=$(compose --profile bootstrap run --rm --no-deps -T bootstrap sh -c \
  'pg_dump --version && pg_restore --version && psql --version && pg_dump -Fc -d "$MIGRATION_DATABASE_URL" | pg_restore --list | grep -c "TABLE DATA"' 2>&1) ||
  fail "the image's PostgreSQL client tools could not dump and read the database: $tools"
grep -Eq '^pg_dump \(PostgreSQL\) 16\.' <<<"$tools" && grep -Eq '^pg_restore \(PostgreSQL\) 16\.' <<<"$tools" ||
  fail "the image's PostgreSQL client tools are not version 16: $tools"
(( $(tail -1 <<<"$tools") > 0 )) || fail "the image's pg_dump wrote no table data: $tools"
echo "ok 0b the image's PostgreSQL 16 client tools dump the database and read the dump whole"
compose up -d api worker web front

# Every check runs from inside the compose network (the front container's busybox wget); nothing is published.
fetch() { compose exec -T front wget -q -S -O - "http://front:8080$1" 2>&1; }
# busybox wget exits non-zero on any 4xx/5xx, so only the status line counts.
status_with_cookie() { { compose exec -T front wget -q -S -O /dev/null --header "Cookie: jg_session=$2" "http://front:8080$1" 2>&1 || true; } | awk '/^ *HTTP\//{code=$2} END{print code}'; }
status_of() { { compose exec -T front wget -q -S -O /dev/null "http://front:8080$1" 2>&1 || true; } | awk '/^ *HTTP\//{code=$2} END{print code}'; }
ready=""
for _ in $(seq 90); do
  if [[ "$(status_of /api/v2-backend/healthz)" == 200 && "$(status_of /sign-in)" == 200 ]]; then ready=1; break; fi
  sleep 2
done
[[ -n "$ready" ]] || echo "the stack was not ready after 3 minutes; checking anyway" >&2

[[ "$(status_of /sign-in)" == 200 ]] || fail "the sign-in page did not load through the front"
fetch /sign-in | grep -q "Complete Works" || fail "the sign-in page did not show the product name"
echo "ok 1 sign-in page through the front"
# The image is built in pilot mode too (Dockerfile JOBGUARD_LOCAL_V2 + JOBGUARD_ENV): a page rendered at build time
# must show the pilot notice, never the practice banner, and the V2 screen flags must be in the built web config.
signin=$(fetch /sign-in)
grep -q 'aria-label="Pilot notice"' <<<"$signin" || fail "the sign-in page does not show the pilot notice"
! grep -q 'aria-label="Practice sandbox notice"' <<<"$signin" || fail "the sign-in page shows the practice banner"
# Both V2 screen flags, each checked on its own; an unreadable build config fails too (review B7.6).
flags=$(compose exec -T web node -e '
  const env = require("/app/apps/web/.next/required-server-files.json").config.env ?? {};
  console.log(["NEXT_PUBLIC_JOBGUARD_V2_PROFIT", "NEXT_PUBLIC_JOBGUARD_V2_QUOTE_PROMPTS"].map(k => `${k}=${env[k] ?? "missing"}`).join(" "))' 2>&1 || true)
[[ "$flags" == "NEXT_PUBLIC_JOBGUARD_V2_PROFIT=1 NEXT_PUBLIC_JOBGUARD_V2_QUOTE_PROMPTS=1" ]] ||
  fail "the web image was not built with both V2 screen flags (JOBGUARD_LOCAL_V2 did not reach next build): $flags"
# A page next build rendered ahead of time freezes the notice it had at build time, so none may carry the practice
# banner (review Q4 B7.6). Since CW-47 (09643c7cd) the root layout is force-dynamic and the notice is read per request,
# which the served /sign-in check above proves; if /sign-in is still prerendered, its built copy must be the pilot one.
# An unreadable build (no prerender manifest) fails rather than passing.
render=$(compose exec -T web node -e '
  const r = require("/app/apps/web/.next/prerender-manifest.json").routes["/sign-in"];
  console.log(r && r.compute === "static" ? "static" : "dynamic")' 2>&1 || true)
[[ "$render" == static || "$render" == dynamic ]] || fail "the web image has no readable prerender manifest: $render"
practice=$(compose exec -T web node -e '
  const fs = require("fs"), path = require("path"), hits = [];
  const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name);
    if (e.isDirectory()) walk(p); else if (p.endsWith(".html") && fs.readFileSync(p, "utf8").includes("aria-label=\"Practice sandbox notice\"")) hits.push(p); } };
  walk("/app/apps/web/.next/server/app"); console.log(hits.length ? hits.join(" ") : "none")' 2>&1 || true)
[[ "$practice" == none ]] || fail "pages built into the image show the practice banner (JOBGUARD_ENV did not reach next build): $practice"
if [[ "$render" == static ]]; then
  built=$(compose exec -T web cat /app/apps/web/.next/server/app/sign-in.html 2>/dev/null || true)
  grep -q 'aria-label="Pilot notice"' <<<"$built" && ! grep -q 'aria-label="Practice sandbox notice"' <<<"$built" ||
    fail "the sign-in page built into the image is not the pilot one (JOBGUARD_ENV did not reach next build)"
fi
echo "ok 1c sign-in shows the pilot notice; the web image was built in V2 pilot mode"
[[ "$(status_of /api/v2-backend/healthz)" == 200 ]] || fail "the API did not answer through the front (/api/v2-backend/healthz)"
echo "ok 2 API through the front"
unauth=$(status_of /api/v2-backend/jobs/00000000-0000-4000-8000-000000000000/readiness)
[[ "$unauth" == 401 ]] || fail "a request without a session got $unauth, not 401"
gated=$(status_with_cookie /api/v2-backend/price-book "smoke-$(openssl rand -hex 8)")
[[ "$gated" == 401 ]] || fail "a made-up session on a Next API route got $gated, not 401 (503 = practice gate not loaded)"
echo "ok 3 no session or a made-up one, 401"
# Next answers with "Vary: rsc..."; Nest (Express) with "X-Powered-By: Express". A stale route list sends it to Nest.
# (busybox wget prints no headers on a 4xx, so ask from the api container with fetch.)
owner=$(compose exec -T api node --input-type=module -e \
  'const r = await fetch("http://front:8080/api/v2-backend/jobs/00000000-0000-4000-8000-000000000000/task-progress");
   console.log(r.headers.get("x-powered-by") ? "nest" : /\brsc\b/.test(r.headers.get("vary") ?? "") ? "next" : "unknown");' || true)
[[ "$owner" == next ]] || fail "jobs/:id/task-progress was answered by '$owner', not the web app (is next-routes.caddy current?)"
echo "ok 3b a Next-owned API path reaches the web app"
for service in api web worker; do
  mode=$(compose exec -T "$service" node --input-type=module -e \
    'const { v2FeatureMode } = await import("/app/packages/core/dist/v2-feature-mode.js"); console.log(v2FeatureMode(process.env));' || true)
  [[ "$mode" == pilot ]] || fail "$service runs in feature mode '$mode', not pilot"
done
echo "ok 4 api, web and worker in pilot feature mode"
published=$(docker ps --filter "label=com.docker.compose.project=$project" --format '{{.Names}} {{.Ports}}' | grep -E -- '->' || true)
[[ -z "$published" ]] || fail "a service publishes a host port: $published"
echo "ok 5 nothing published on the host"
sleep 10  # a service that fails at start restarts within this
for service in postgres objects api worker web front; do
  state=$(compose ps --all --format '{{.State}} {{.Status}}' "$service")
  [[ "$state" == running* && "$state" != *Restarting* ]] || fail "$service is not running: $state"
done
echo "ok 6 every service still running"
echo "PILOT SMOKE PASSED"
