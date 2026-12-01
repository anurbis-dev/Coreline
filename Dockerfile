# Server and media worker images. Node.js runs TypeScript sources directly (type stripping, ADR-0004).
# `docker build --target worker` adds ffmpeg for the media worker (ADR-0013); the default target is the server.
FROM node:22-slim AS base
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/server/package.json apps/server/
COPY apps/worker/package.json apps/worker/
RUN npm ci --omit=dev --workspace @coreline/server --workspace @coreline/worker --include-workspace-root=false && npm cache clean --force
COPY packages/shared packages/shared
COPY apps/server apps/server
COPY apps/worker apps/worker
# The web client is served by the server as it is (ADR-0025).
COPY apps/web/src apps/web/src
# Starter schema, roles and notification rules a fresh server applies on its first start (ADR-0044).
COPY templates templates
RUN mkdir -p /data/files && chown node:node /data/files
USER node
EXPOSE 3000
HEALTHCHECK --interval=10s --timeout=3s --retries=5 CMD node -e "fetch('http://127.0.0.1:3000/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
CMD ["node", "apps/server/src/index.ts"]

FROM base AS worker
USER root
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg && rm -rf /var/lib/apt/lists/*
USER node
HEALTHCHECK NONE
CMD ["node", "apps/worker/src/main.ts"]

FROM base AS server
