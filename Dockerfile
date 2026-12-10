# Broker Break: one image with Bun inside. Users only install Docker.
#
# Targets:
#   app-browser  the default: pd, Chromium on a virtual screen, the Playwright MCP server and Claude Code
#   app          pd only, for running agents elsewhere

# Only the manifests, so dependency layers are cached until a package.json changes.
FROM oven/bun:1.4-slim AS manifests
WORKDIR /app
COPY package.json bun.lock bunfig.toml ./
COPY packages/core/package.json packages/core/
COPY packages/cli/package.json packages/cli/
COPY packages/browser/package.json packages/browser/
COPY packages/server/package.json packages/server/
COPY packages/web/package.json packages/web/

FROM manifests AS deps
RUN bun install --frozen-lockfile --production

# The dashboard's pages, built once; only the static files go in the image.
FROM manifests AS web
RUN bun install --frozen-lockfile --filter @broker-break/web
COPY packages/web packages/web
RUN bun run --cwd packages/web build

FROM oven/bun:1.4-slim AS base
WORKDIR /app
ENV NODE_ENV=production \
    PD_DATA_DIR=/data \
    PD_VAULT_KEY_FILE=/run/secrets/vault_key \
    PD_UNLOCKED_KEY_FILE=/run/broker-break/vault.key \
    PD_CLAUDE_TOKEN_FILE=/run/secrets/claude_token \
    PD_BROKERS_DIR=/app/brokers \
    PD_LISTEN_HOST=0.0.0.0 \
    PD_CONTAINER=1 \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
COPY --from=deps /app/node_modules ./node_modules
COPY package.json AGENTS.md ./
COPY packages/core ./packages/core
COPY packages/cli ./packages/cli
COPY packages/browser ./packages/browser
COPY packages/server ./packages/server
COPY --from=web /app/packages/web/dist ./packages/web/dist
COPY brokers ./brokers
COPY agents ./agents
RUN printf '#!/bin/sh\nexec bun /app/packages/cli/src/index.ts "$@"\n' > /usr/local/bin/pd \
 && chmod 755 /usr/local/bin/pd \
 && mkdir -p /data \
 && chown bun:bun /data
VOLUME /data
# 4321: the dashboard. 4322: one-time phone links for a redacted ID, open only while a link is.
EXPOSE 4321 4322
# Healthy once the dashboard answers (it waits for "pd init" on a first run).
HEALTHCHECK --interval=1m --timeout=10s --start-period=30s \
  CMD ["bun", "-e", "fetch('http://127.0.0.1:4321/api/session').then(r => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
# The dashboard and the hourly scheduler. Compose publishes the port on localhost only.
CMD ["pd", "serve"]

FROM base AS app
USER bun
# Last, so a new version doesn't rebuild the layers above.
ARG PD_VERSION=""
ENV PD_VERSION=$PD_VERSION

FROM base AS app-browser
ARG CLAUDE_CODE_VERSION=2.1.337
# Full Chromium (not the stripped headless shell, which names itself
# HeadlessChrome) and its system libraries, from the Playwright version pinned
# in packages/browser, plus a virtual screen to run it headed and common fonts,
# so sites see an ordinary browser. The symlink gives the Playwright MCP server
# a fixed path. Firefox's system libraries too, for Camoufox, which a person
# downloads into the data folder from Settings.
RUN bunx playwright install --with-deps --no-shell chromium \
 && bunx playwright install-deps firefox \
 && apt-get install -y --no-install-recommends curl ca-certificates xvfb fonts-dejavu-core fonts-noto-core \
 && rm -rf /var/lib/apt/lists/* \
 && ln -s "$(find /ms-playwright -path '*chrome-linux*' -name chrome -type f | head -n 1)" /usr/local/bin/chromium \
 && test -x /usr/local/bin/chromium \
 && command -v Xvfb
ENV PLAYWRIGHT_CHROMIUM=/usr/local/bin/chromium \
    PATH=/home/bun/.local/bin:$PATH \
    DISABLE_AUTOUPDATER=1
USER bun
# Claude Code, pinned, from Anthropic's official installer.
RUN curl -fsSL https://claude.ai/install.sh | bash -s "$CLAUDE_CODE_VERSION" \
 && claude --version
# Last, so a new version doesn't rebuild the layers above.
ARG PD_VERSION=""
ENV PD_VERSION=$PD_VERSION
