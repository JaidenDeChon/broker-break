# Broker Break: one image with Bun inside. Users only install Docker.
#
# Targets:
#   app          the default today: pd CLI, no browser
#   app-browser  app plus headless Chromium for agents (phase 2 makes this the default)

FROM oven/bun:1.4-slim AS deps
WORKDIR /app
COPY package.json bun.lock bunfig.toml ./
COPY packages/core/package.json packages/core/
COPY packages/cli/package.json packages/cli/
COPY packages/browser/package.json packages/browser/
RUN bun install --frozen-lockfile --production

FROM oven/bun:1.4-slim AS base
WORKDIR /app
ENV NODE_ENV=production \
    PD_DATA_DIR=/data \
    PD_VAULT_KEY_FILE=/run/secrets/vault_key \
    PD_BROKERS_DIR=/app/brokers \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY packages ./packages
COPY brokers ./brokers
RUN printf '#!/bin/sh\nexec bun /app/packages/cli/src/index.ts "$@"\n' > /usr/local/bin/pd \
 && chmod 755 /usr/local/bin/pd \
 && mkdir -p /data \
 && chown bun:bun /data
VOLUME /data
# Phase 4 replaces this with `pd serve` (dashboard and scheduler). Until then the
# container stays up so `docker compose exec app pd ...` works.
CMD ["sleep", "infinity"]

FROM base AS app-browser
# Headless Chromium and its system libraries, installed by the Playwright
# version pinned in packages/browser.
RUN bunx playwright install --with-deps --only-shell chromium \
 && rm -rf /var/lib/apt/lists/*
USER bun

FROM base AS app
USER bun
