#!/usr/bin/env bash
# DEMO ONLY (never merged). Runs the Tommy demo on the OVH server behind the named Cloudflare tunnel jobguard-pilot,
# whose public hostname pilot.completeworkshq.co.uk points at http://front:8080 (the pilot compose front's address).
# Here "front" is a hosts alias for 127.0.0.1 and socat forwards 8080 to the V2 web on 3400, so the tunnel route
# needs no change now and is already right for the pilot compose stack later.
#   bash tools/tommy-preview/up.sh build        # once per head (about 15 min on the VPS)
#   bash tools/tommy-preview/server.sh          # foreground; run it from systemd (jobguard-demo.service)
# Needs /srv/jobguard/demo.env (mode 600) with:
#   CLOUDFLARE_TUNNEL_TOKEN=...   (from secrets.txt)
#   TOMMY_RELAY_KEY=...           (openssl rand -hex 32; the same value goes into the front Worker's RELAY_KEY)
#   TOMMY_FRONT=https://jobguard-v2-preview.ben2harwood.workers.dev   (front Worker: Workers AI speech + quota)
#   TOMMY_PUBLIC=https://pilot.completeworkshq.co.uk
# Optional: TOMMY_HOSTED_SPEECH=off (on-device speech only).
set -euo pipefail
cd "$(dirname "$0")/../.."
ROOT=$PWD
STATE=$ROOT/.jobguard/tommy
mkdir -p "$STATE"; chmod 700 "$ROOT/.jobguard"  # tommy-start (checkDirectory) needs it private
set -a; . /srv/jobguard/demo.env; set +a
for name in CLOUDFLARE_TUNNEL_TOKEN TOMMY_RELAY_KEY TOMMY_FRONT TOMMY_PUBLIC; do
  [[ -n "${!name:-}" ]] || { echo "demo.env is missing $name"; exit 1; }
done
[[ "$(cat "$STATE/built-head" 2>/dev/null)" == "$(git rev-parse HEAD)" ]] || { echo "run 'up.sh build' for this head first"; exit 1; }
grep -qE '^127\.0\.0\.1[[:space:]].*\bfront\b' /etc/hosts || { echo "add '127.0.0.1 front' to /etc/hosts"; exit 1; }
for port in 3400 3401 3402 8080 56432; do
  if ss -ltnH "sport = :$port" | grep -q .; then echo "port $port is busy"; exit 1; fi
done

pids=()
cleanup() { for pid in "${pids[@]}"; do kill -TERM -- "-$pid" 2>/dev/null || kill "$pid" 2>/dev/null || true; done; wait || true; }
trap cleanup EXIT INT TERM

# 1. The V2 stack (embedded Postgres, API, worker, next start on 127.0.0.1:3400). Its own environment only.
setsid env -i PATH="$PATH" HOME="$HOME" USER="${USER:-ubuntu}" LANG=C.UTF-8 TMPDIR=/tmp \
  JOBGUARD_V2_BACKEND=embedded TOMMY_PUBLIC="$TOMMY_PUBLIC" TOMMY_HOSTED_SPEECH="${TOMMY_HOSTED_SPEECH:-on}" \
  node tools/v2/tommy-start.mjs > "$STATE/stack.log" 2>&1 &
pids+=($!)
for _ in $(seq 600); do grep -q "JobGuard V2 API:" "$STATE/stack.log" && break; kill -0 "${pids[0]}" 2>/dev/null || break; sleep 1; done
grep -q "JobGuard V2 API:" "$STATE/stack.log" || { tail -50 "$STATE/stack.log"; echo "stack did not start"; exit 1; }

# 2. The loopback speech relay (3402) to the front Worker's Workers AI.
TOMMY_FRONT="$TOMMY_FRONT" TOMMY_RELAY_KEY="$TOMMY_RELAY_KEY" setsid node tools/tommy-preview/relay.mjs > "$STATE/relay.log" 2>&1 &
pids+=($!)

# 3. front:8080 -> 3400, then the named tunnel (remotely managed; its route is set in Cloudflare).
setsid socat TCP-LISTEN:8080,bind=127.0.0.1,reuseaddr,fork TCP:127.0.0.1:3400 > "$STATE/socat.log" 2>&1 &
pids+=($!)
setsid cloudflared tunnel --no-autoupdate run --token "$CLOUDFLARE_TUNNEL_TOKEN" > "$STATE/tunnel.log" 2>&1 &
pids+=($!)

# Warm the main pages once so the first visitor meets built routes.
for path in sign-in jobs; do curl -s -o /dev/null --max-time 120 "http://127.0.0.1:3400/$path" || true; done
echo "DEMO READY: $TOMMY_PUBLIC/sign-in"
wait -n
echo "a demo process exited; stopping the rest so systemd restarts the whole demo"
exit 1
