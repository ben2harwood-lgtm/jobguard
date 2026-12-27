# One image for the JobGuard Ultimate pilot: web, API and worker run from it
# with different commands (see compose.yml). Build on the server itself.
FROM node:24.15.0-bookworm-slim
# Baked into the browser bundle at build time: the browser calls the API on
# the same origin, and the front proxy forwards it.
ARG NEXT_PUBLIC_API_URL=/api/v2-backend
ENV NEXT_PUBLIC_API_URL=$NEXT_PUBLIC_API_URL NEXT_TELEMETRY_DISABLED=1 CI=1
# PH-1: the web build reads JOBGUARD_LOCAL_V2 too (apps/web/next.config.mjs bakes the V2 screen flags into the
# browser bundle), so build the same V2 web the containers run. Build-time only; compose sets it at run time.
ARG JOBGUARD_LOCAL_V2=1
RUN corepack enable && apt-get update && apt-get install -y --no-install-recommends ca-certificates \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY . .
RUN pnpm install --frozen-lockfile \
  && pnpm turbo run build --filter=@jobguard/api... --filter=@jobguard/web...
USER node
