# The real PTR on a hosting service that runs a Dockerfile with one data disk (Sevalla, docs/SEVALLA.md). Real data:
# no demo seeding, PB_ENV=production. The same build as deploy/docker/Dockerfile; the start script makes the mounted
# disk writable for the app's own user, and can make the first admin once (PB_FIRST_ADMIN_EMAIL).
FROM node:22-bookworm-slim AS build
WORKDIR /src
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY web/package.json web/
COPY pilot/package.json pilot/
RUN npm ci
COPY . .
RUN npm run build && node deploy/beta/stamp-version.mjs && npm prune --omit=dev

FROM node:22-bookworm-slim
# One disk, mounted at /var/lib/ptr: the database and server copies under data/, backups under backups/ (the
# off-site copy goes to SharePoint, PB_OFFSITE_SHAREPOINT_FOLDER). No PB_PORT: the host's PORT is used.
# PB_HOST=0.0.0.0 with PB_TRUST_PROXY: HTTPS ends at the host's proxies (Cloudflare, then the host's router).
ENV NODE_ENV=production PB_ENV=production PB_DATA_DIR=/var/lib/ptr/data PB_BACKUP_DIR=/var/lib/ptr/backups \
    PB_HOST=0.0.0.0 PB_TRUST_PROXY=2 PB_TIMEZONE=America/Winnipeg
ENV MALLOC_ARENA_MAX=2 MALLOC_MMAP_THRESHOLD_=131072 MALLOC_TRIM_THRESHOLD_=131072
WORKDIR /app
COPY --from=build /src/node_modules ./node_modules
COPY --from=build /src/server/dist ./server/dist
COPY --from=build /src/server/package.json ./server/
COPY --from=build /src/web/dist ./web/dist
COPY --from=build /src/pilot/dist ./pilot/dist
COPY --from=build /src/deploy ./deploy
COPY deploy/cloud/start.sh /app/start.sh
RUN useradd --system --user-group --uid 10001 pilotbinder && mkdir -p /var/lib/ptr && chmod 755 /app/start.sh
EXPOSE 8080
WORKDIR /app/server
# start.sh runs as root only to hand the mounted disk to pilotbinder, then runs everything as that user.
CMD ["/app/start.sh"]
