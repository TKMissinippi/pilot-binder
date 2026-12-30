# The hosted beta (made-up demo data): the same build as deploy/docker/Dockerfile, plus a start script that makes
# the hosting service's disk writable for the app's own user. Used by render.yaml at the repository root.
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
# Two proxies in front on Render: Cloudflare, then Render's own router. PB_TRUST_PROXY=2 so the visitor's own
# address is recorded (audit log, sign-in limits), not Cloudflare's.
ENV NODE_ENV=production PB_DATA_DIR=/data/binder PB_BACKUP_DIR=/data/backups PB_HOST=0.0.0.0 PB_PORT=8443 \
    PB_BETA=true PB_STORAGE=local PB_AUTH_MODES=local PB_TRUST_PROXY=2 PB_TIMEZONE=America/Winnipeg
# Memory (the beta has 512 MB): glibc's allocator otherwise keeps freed memory per thread and hands little of it back,
# so a server whose PDF and OCR threads come and go only ever grew. Two arenas and a fixed mmap threshold let big
# buffers (page pictures, decoded PDFs) go back to the system when they are freed.
ENV MALLOC_ARENA_MAX=2 MALLOC_MMAP_THRESHOLD_=131072 MALLOC_TRIM_THRESHOLD_=131072
# A smaller young generation for each JavaScript thread (main, PDF worker, OCR engine): about 40 MB less at the peak.
# A ceiling of 160 MB on each thread's JavaScript memory: by default Node lets each thread grow to half of the 512 MB
# and tidies up late, so the server and its PDF worker together could reach 512 MB and Render restarted the beta
# ("exceeded its memory limit"). With the ceiling it tidies up in time (deploy/beta/memory.mjs checks it).
ENV NODE_OPTIONS="--max-semi-space-size=2 --max-old-space-size=160"
WORKDIR /app
COPY --from=build /src/node_modules ./node_modules
COPY --from=build /src/server/dist ./server/dist
COPY --from=build /src/server/package.json ./server/
COPY --from=build /src/web/dist ./web/dist
COPY --from=build /src/pilot/dist ./pilot/dist
COPY deploy/beta/start.sh /app/start.sh
RUN useradd --system --user-group --uid 10001 pilotbinder && mkdir -p /data && chmod 755 /app/start.sh
EXPOSE 8443
WORKDIR /app/server
# start.sh runs as root only to hand the mounted disk to pilotbinder, then runs the app as that user.
CMD ["/app/start.sh"]
