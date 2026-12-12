# One image for the JobGuard Ultimate pilot: web, API and worker run from it
# with different commands (see compose.yml). Build on the server itself.
FROM node:24.15.0-bookworm-slim
ENV NEXT_TELEMETRY_DISABLED=1 CI=1
RUN corepack enable && apt-get update && apt-get install -y --no-install-recommends ca-certificates \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY . .
RUN pnpm install --frozen-lockfile \
  && pnpm turbo run build --filter=@jobguard/api... --filter=@jobguard/web...
USER node
