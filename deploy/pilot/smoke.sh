#!/usr/bin/env bash
# PH-4: build and start the pilot compose stack with throwaway secrets, then check it from inside the compose network.
# Used by CI (job pilot-stack) and runnable locally with Docker. Never points at the pilot host.
#   bash deploy/pilot/smoke.sh            # build, bootstrap, start, check, tear down
#   KEEP=1 bash deploy/pilot/smoke.sh     # leave the stack running afterwards
#   SMOKE_SKIP_BUILD=1 bash deploy/pilot/smoke.sh  # reuse an already built jobguard-pilot:current image
# Checks:
#   1. the sign-in page loads through the front proxy;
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
if [[ "${SMOKE_SKIP_BUILD:-}" != 1 ]]; then compose build api; fi
compose up -d --wait postgres objects
sysid=$(compose exec -T postgres psql -U jobguard_v2_admin -d jobguard_v2_local -tAc "SELECT system_identifier FROM pg_control_system()")
compose --profile bootstrap run --rm bootstrap node tools/v2/pilot-bootstrap.mjs "$sysid"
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
# PILOT-EDGE-3: the front door refuses every page path not on its open list. A Caddy 404 has no "Vary: rsc";
# anything Next answers (even its own 404, e.g. a bad handover token) does. Ask from the api container with fetch.
edge=$(compose exec -T api node --input-type=module -e '
  const id = "00000000-0000-4000-8000-000000000000";
  const open = ["/", "/sign-in", "/today", "/jobs", "/jobs/new", `/jobs/${id}`, `/jobs/${id}/work`, `/jobs/${id}/finish`, `/jobs/${id}/handover`,
    "/money", "/prices", "/value", `/jobs/${id}/value`, "/customer/sign-in", "/customer/quote", "/customer/extras", `/handover/${id}`, "/api/customer-portal/read", "/design/assets/logo-mark.png", "/local-speech/manifest.json"];
  const closed = ["/demo-s", "/demo-s/trial", "/northside", "/practice-company", "/practice-bank", "/practice/" + id, "/classic",
    "/admin/contractor", "/contractor/dashboard", "/supplier-fixtures", "/customer/extra-approvals", `/customer/jobs/${id}`,
    `/extra-approval/${id}/${id}`, `/jobs/${id}/shadow-journey`, `/jobs/${id}/direct-debit-practice`, "/v2-mock", "/meter",
    "/plans", "/reply/x", "/site/extra", "/api/customer-portal/messages", "/api/northside/x", "/a-page-added-later"];
  const byFront = async path => { const r = await fetch("http://front:8080" + path, { redirect: "manual" });
    return r.status === 404 && !/\brsc\b/i.test(r.headers.get("vary") ?? "") && !r.headers.get("x-powered-by"); };
  const bad = [];
  for (const path of open) if (await byFront(path)) bad.push("closed but should be open: " + path);
  for (const path of closed) if (!(await byFront(path))) bad.push("open but should be closed: " + path);
  // fetch normalises "..", so send these raw: each must be refused by the front, never reach a closed page.
  const { request } = await import("node:http");
  const raw = path => new Promise(done => request({ host: "front", port: 8080, path }, r => { r.resume();
    done(r.statusCode === 404 && !/\brsc\b/i.test(r.headers.vary ?? "") && !r.headers["x-powered-by"]); }).on("error", () => done(false)).end());
  for (const path of ["/design/x/../../demo-s", "/handover/x/../../northside", "/local-speech/%2e%2e/classic",
    "/design/..%2fdemo-s", "/handover/x\\..\\..\\demo-s", "/./demo-s", "/handover/%2E%2E/%2E%2E/demo-s"])
    if (!(await raw(path))) bad.push("raw path not refused: " + path);
  console.log(bad.length ? bad.join("; ") : "ok");' || true)
[[ "$edge" == ok ]] || fail "front door page list: $edge"
echo "ok 5b the front door serves only the pilot pages"
sleep 10  # a service that fails at start restarts within this
for service in postgres objects api worker web front; do
  state=$(compose ps --all --format '{{.State}} {{.Status}}' "$service")
  [[ "$state" == running* && "$state" != *Restarting* ]] || fail "$service is not running: $state"
done
echo "ok 6 every service still running"
echo "PILOT SMOKE PASSED"
