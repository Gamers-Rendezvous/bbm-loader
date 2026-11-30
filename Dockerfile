# syntax=docker/dockerfile:1
# ============================================================================
# Better Bot Maker - THIN LOADER image (the only image that is ever published).
# Proprietary - All rights reserved (see LICENSE). Contains NO Better Bot Maker app code:
# just node:24-slim + the loader (loader.js, lib/, healthcheck.js, bbm). Build context is
# THIS folder only (deploy/loader), and .dockerignore allow-lists the loader files, so app
# code cannot end up in the image even by accident.
#
# On start the loader downloads the current headless release from the Better Bot Maker
# backend into the /data volume, verifies it (sha256 + Ed25519 signature bound to version and
# CPU, pinned key), re-verifies it on every start, and runs it. See README.md.
# ============================================================================

FROM node:24-slim

LABEL org.opencontainers.image.title="Better Bot Maker (loader)" \
      org.opencontainers.image.description="Downloads, signature-verifies and runs the official Better Bot Maker headless server. Proprietary, all rights reserved." \
      org.opencontainers.image.licenses="LicenseRef-Proprietary" \
      org.opencontainers.image.url="https://make-a-bot.app"

WORKDIR /opt/bbm-loader
COPY loader.js healthcheck.js package.json LICENSE README.md ./
COPY lib/ ./lib/
COPY bbm /usr/local/bin/bbm

# Same uid/gid and data layout as before: uid 10001, data in /data. A host that forces a
# ROOT start (Railway RAILWAY_RUN_UID=0, Unraid --user 0:0) gets /data handed to
# BBM_RUN_UID:BBM_RUN_GID and the loader drops root before it downloads or runs anything.
RUN sed -i 's/\r$//' /usr/local/bin/bbm \
    && chmod 0755 /usr/local/bin/bbm \
    && chmod -R a+rX,go-w /opt/bbm-loader \
    && groupadd --gid 10001 bbm \
    && useradd --uid 10001 --gid bbm --shell /usr/sbin/nologin --no-create-home bbm \
    && mkdir -p /data \
    && chown bbm:bbm /data \
    && chmod 0700 /data

# BBM_PORT deliberately unset: the app resolves --port > BBM_PORT > PORT > SERVER_PORT > 8787.
ENV NODE_ENV=production \
    BBM_DATA_DIR=/data \
    BBM_BIND=0.0.0.0 \
    BBM_RUN_UID=10001 \
    BBM_RUN_GID=10001

VOLUME ["/data"]
EXPOSE 8787
USER bbm

# First start downloads the release (tens of MB), so give it a generous start period.
HEALTHCHECK --interval=30s --timeout=5s --start-period=180s --retries=3 \
    CMD ["node", "/opt/bbm-loader/healthcheck.js"]

CMD ["node", "/opt/bbm-loader/loader.js"]
