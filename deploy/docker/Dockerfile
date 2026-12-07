# Alternative to the Windows service: a container on a Linux host. Build from the repository root:
#   docker build -f deploy/docker/Dockerfile -t pilot-binder:$(node -p "require('./package.json').version") .
FROM node:22-bookworm-slim AS build
WORKDIR /src
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY web/package.json web/
COPY pilot/package.json pilot/
RUN npm ci
COPY . .
RUN npm run build && npm prune --omit=dev

FROM node:22-bookworm-slim
ENV NODE_ENV=production PB_DATA_DIR=/data PB_BACKUP_DIR=/backups PB_HOST=0.0.0.0 PB_PORT=8443
# Memory (the beta has 512 MB): glibc's allocator otherwise keeps freed memory per thread and hands little of it back,
# so a server whose PDF and OCR threads come and go only ever grew. Two arenas and a fixed mmap threshold let big
# buffers (page pictures, decoded PDFs) go back to the system when they are freed.
ENV MALLOC_ARENA_MAX=2 MALLOC_MMAP_THRESHOLD_=131072 MALLOC_TRIM_THRESHOLD_=131072
WORKDIR /app
COPY --from=build /src/node_modules ./node_modules
COPY --from=build /src/server/dist ./server/dist
COPY --from=build /src/server/package.json ./server/
COPY --from=build /src/web/dist ./web/dist
COPY --from=build /src/pilot/dist ./pilot/dist
COPY --from=build /src/deploy ./deploy
RUN useradd --system --uid 10001 pilotbinder && mkdir -p /data /backups /config && chown pilotbinder /data /backups
USER pilotbinder
VOLUME ["/data", "/backups"]
EXPOSE 8443
HEALTHCHECK --interval=60s --timeout=5s CMD node -e "fetch((process.env.PB_TLS_CERT?'https':'http')+'://127.0.0.1:8443/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
WORKDIR /app/server
# Config comes from an env file and a read-only /config mount (master key, certificates):
#   docker run --env-file pilot-binder.env -v /srv/pb/config:/config:ro -v /srv/pb/data:/data -v /srv/pb/backups:/backups -p 8443:8443 pilot-binder
CMD ["node", "dist/index.js"]
