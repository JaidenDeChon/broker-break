# Broker Break: one image with Bun inside. Users only install Docker.
FROM oven/bun:1.4-slim AS deps
WORKDIR /app
COPY package.json bun.lock bunfig.toml ./
COPY packages/core/package.json packages/core/
COPY packages/cli/package.json packages/cli/
RUN bun install --frozen-lockfile --production

FROM oven/bun:1.4-slim
WORKDIR /app
ENV NODE_ENV=production \
    PD_DATA_DIR=/data \
    PD_VAULT_KEY_FILE=/run/secrets/vault_key \
    PD_BROKERS_DIR=/app/brokers
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY packages ./packages
COPY brokers ./brokers
RUN printf '#!/bin/sh\nexec bun /app/packages/cli/src/index.ts "$@"\n' > /usr/local/bin/pd \
 && chmod 755 /usr/local/bin/pd \
 && mkdir -p /data \
 && chown bun:bun /data
USER bun
VOLUME /data
# Phase 4 replaces this with `pd serve` (dashboard and scheduler). Until then the
# container stays up so `docker compose exec app pd ...` works.
CMD ["sleep", "infinity"]
