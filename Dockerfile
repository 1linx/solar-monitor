# Collector image for the NAS (Portainer). The website runs under PM2 on Scaleway instead (see DEPLOY.md).
# Built for amd64 + arm64 by .github/workflows/collector-image.yml. Local build: docker buildx build --platform linux/amd64 -t solar-collector .
FROM node:24-bookworm-slim AS deps
WORKDIR /app
# better-sqlite3 falls back to compiling if there's no prebuilt binary for this platform
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

FROM node:24-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production \
    COLLECTOR_DB_PATH=/data/collector.db
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY collector ./collector
COPY migrations ./migrations
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
# SIGTERM → the collector closes the dongle socket and checkpoints SQLite cleanly
STOPSIGNAL SIGTERM
CMD ["node", "--import", "tsx", "collector/main.ts"]
