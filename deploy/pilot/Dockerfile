# One image for the JobGuard Ultimate pilot: web, API and worker run from it
# with different commands (see compose.yml). Build on the server itself.
FROM node:24.15.0-bookworm-slim
# Baked into the browser bundle at build time: the browser calls the API on
# the same origin, and the front proxy forwards it.
ARG NEXT_PUBLIC_API_URL=/api/v2-backend
ENV NEXT_PUBLIC_API_URL=$NEXT_PUBLIC_API_URL NEXT_TELEMETRY_DISABLED=1 CI=1
# PH-1: the web build reads JOBGUARD_LOCAL_V2 too (apps/web/next.config.mjs bakes the V2 screen flags into the
# browser bundle), so build the same V2 web the containers run. Build-time only; compose sets it at run time.
# JOBGUARD_ENV=pilot_no_charge: any page Next.js renders at build time takes the pilot setting (pilot notice, not the
# practice banner), matching what compose sets at run time. Both are fixed words, never secrets; this image is
# built only for deploy/pilot/compose.yml.
ARG JOBGUARD_LOCAL_V2=1
ARG JOBGUARD_ENV=pilot_no_charge
# Review B7.5: these are the only values this image is built with; an override fails the build.
RUN [ "$JOBGUARD_LOCAL_V2" = 1 ] && [ "$JOBGUARD_ENV" = pilot_no_charge ] \
  || { echo "the pilot image is built only with JOBGUARD_LOCAL_V2=1 and JOBGUARD_ENV=pilot_no_charge" >&2; exit 1; }
RUN corepack enable && apt-get update && apt-get install -y --no-install-recommends ca-certificates \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY . .
# Review B7.3: Dockerfile.dockerignore is what keeps secrets and backups out of the build context (smoke check 0
# proves it through compose's own build path). This later check only refuses to finish a build if one got through
# anyway: COPY has already made its layer by then, so it is a tripwire, not the protection. The server builds
# locally and pushes no image anywhere, so such a layer would stay in the server's own build cache.
RUN found=$(find . -path ./node_modules -prune -o -type f \( -name .env -o \( -name '.env.*' ! -name '*.example' \) \
      -o -name '*.age' -o -name '*.dump' -o -name '*.pem' -o -name '*.key' -o -name 'id_ed25519*' -o -name secrets.txt \) -print | head -5) \
  && [ -z "$found" ] || { echo "secret-looking files reached the build context: $found" >&2; exit 1; }
# --env-mode=loose: turbo's default strict mode drops build arguments it doesn't know (JOBGUARD_LOCAL_V2 and
# JOBGUARD_ENV never reached next build, so the V2 flags were missing from the bundle). Loose mode passes turbo's
# whole environment on, so the build runs under env -i with only these settings (review B7.4). The build is fresh
# each time (.turbo and .next are not in the context), so no cached output from other settings is reused. It then
# fails unless both V2 screen flags were built in (review B7.5/B7.6).
RUN pnpm install --frozen-lockfile \
  && env -i PATH="$PATH" HOME=/root CI=1 NEXT_TELEMETRY_DISABLED=1 NEXT_PUBLIC_API_URL="$NEXT_PUBLIC_API_URL" \
       JOBGUARD_LOCAL_V2="$JOBGUARD_LOCAL_V2" JOBGUARD_ENV="$JOBGUARD_ENV" \
       pnpm turbo run build --env-mode=loose --filter=@jobguard/api... --filter=@jobguard/web... \
  && node -e 'const env = require("./apps/web/.next/required-server-files.json").config.env ?? {}; \
       for (const k of ["NEXT_PUBLIC_JOBGUARD_V2_PROFIT", "NEXT_PUBLIC_JOBGUARD_V2_QUOTE_PROMPTS"]) \
         if (env[k] !== "1") { console.error(`the web app was built without ${k}=1`); process.exit(1); }'
USER node
