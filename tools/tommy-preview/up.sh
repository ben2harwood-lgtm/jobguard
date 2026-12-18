#!/usr/bin/env bash
# PREVIEW ONLY (Tommy preview, never merged). Starts the whole Tommy preview on Ben's Mac, from this checkout:
#   bash tools/tommy-preview/up.sh build   # once per new head: install, build packages, API and web (production)
#   TOMMY_HOSTED_SPEECH=off bash tools/tommy-preview/up.sh start   # same, on-device speech only
#   bash tools/tommy-preview/up.sh start   # quick tunnel + front Worker upload + speech relay + V2 stack (stays running)
# Uses ports 3400 (web), 3401 (API), 3402 (relay), 56432 (embedded Postgres). Leaves 3000, 4777, 4778, 55432,
# the existing cloudflared, caffeinate and the sq-preview / jobguard-demo Workers alone.
set -euo pipefail
cd "$(dirname "$0")/../.."
ROOT=$PWD
STATE=$ROOT/.jobguard/tommy
FRONT_NAME=jobguard-v2-preview
mkdir -p "$STATE"; chmod 700 "$ROOT/.jobguard"  # tommy-start (checkDirectory) needs it private

if [[ "${1:-}" == build ]]; then
  corepack pnpm install --frozen-lockfile
  corepack pnpm --recursive --workspace-concurrency=2 --filter "@jobguard/web^..." --filter "!@jobguard/mobile" run build
  (cd apps/web && NODE_OPTIONS=--max-old-space-size=6144 NEXT_TELEMETRY_DISABLED=1 JOBGUARD_ENV=synthetic_demo NEXT_PUBLIC_DEMO_HIDE_PRACTICE_TOOLS=1 \
     NEXT_PUBLIC_API_URL=/api/v2-backend node node_modules/next/dist/bin/next build)
  git rev-parse HEAD > "$STATE/built-head"
  echo "built $(cat "$STATE/built-head")"; exit 0
fi
if [[ "${1:-}" == stop ]]; then
  for name in stack relay tunnel; do pid=$(cat "$STATE/$name.pid" 2>/dev/null || true); [[ -n "$pid" ]] && kill "$pid" 2>/dev/null || true; done
  echo "stopped (the front Worker now shows the 'having a rest' page once the tunnel is gone)"; exit 0
fi
[[ "${1:-}" == start ]] || { echo "usage: up.sh build|start|stop"; exit 2; }
[[ "$(cat "$STATE/built-head" 2>/dev/null)" == "$(git rev-parse HEAD)" ]] || { echo "run 'up.sh build' for this head first"; exit 1; }
for port in 3400 3401 3402 56432; do
  if lsof -nP -iTCP:$port -sTCP:LISTEN >/dev/null 2>&1; then echo "port $port is busy; stop the old preview first (up.sh stop)"; exit 1; fi
done
[[ -s "$STATE/relay-key" ]] || { openssl rand -hex 32 > "$STATE/relay-key"; chmod 600 "$STATE/relay-key"; }
KEY=$(cat "$STATE/relay-key")

# 1. A quick tunnel of our own (no account sign-in; its URL changes on every start, so the front Worker is re-uploaded).
cloudflared tunnel --no-autoupdate --url http://127.0.0.1:3400 > "$STATE/tunnel.log" 2>&1 &
echo $! > "$STATE/tunnel.pid"
for _ in $(seq 60); do TUNNEL=$(grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' "$STATE/tunnel.log" | head -1 || true); [[ -n "$TUNNEL" ]] && break; sleep 1; done
[[ -n "${TUNNEL:-}" ]] || { echo "quick tunnel did not start; see $STATE/tunnel.log"; exit 1; }
echo "tunnel: $TUNNEL"

# 2. The front Worker (stable link + speech relay). A separate Worker; never jobguard-demo.
(cd apps/web && node node_modules/wrangler/bin/wrangler.js deploy -c "$ROOT/tools/tommy-preview/wrangler.jsonc" \
   --var "ORIGIN:$TUNNEL" --var "RELAY_KEY:$KEY") | tee "$STATE/deploy.log"
FRONT=$(grep -oE "https://$FRONT_NAME\.[a-z0-9-]+\.workers\.dev" "$STATE/deploy.log" | head -1)
[[ -n "$FRONT" ]] || { echo "could not read the workers.dev link from the deploy"; exit 1; }
echo "$FRONT" > "$STATE/front"

# 3. The loopback speech relay, then 4. the V2 stack (embedded Postgres, API, worker, next start).
TOMMY_FRONT=$FRONT TOMMY_RELAY_KEY=$KEY node tools/tommy-preview/relay.mjs > "$STATE/relay.log" 2>&1 &
echo $! > "$STATE/relay.pid"
env -i PATH="$PATH" HOME="$HOME" USER="${USER:-}" LANG="${LANG:-en_GB.UTF-8}" TMPDIR="${TMPDIR:-/tmp}" \
  JOBGUARD_V2_BACKEND=embedded TOMMY_PUBLIC="$FRONT" TOMMY_HOSTED_SPEECH="${TOMMY_HOSTED_SPEECH:-on}" node tools/v2/tommy-start.mjs > "$STATE/stack.log" 2>&1 &
echo $! > "$STATE/stack.pid"
caffeinate -i -w "$(cat "$STATE/stack.pid")" &
for _ in $(seq 120); do grep -q "JobGuard V2 API:" "$STATE/stack.log" && break; sleep 1; done
grep -q "JobGuard V2 API:" "$STATE/stack.log" || { echo "stack did not start; see $STATE/stack.log"; exit 1; }
echo "PREVIEW READY: $FRONT/sign-in"
