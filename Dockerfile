# syntax=docker/dockerfile:1.7
# FortuneSheet self-hosted app: React frontend + Node.js API/WebSocket server, one image, one port.
# Build:  docker build -t fortune-sheet .      Run: see docker-compose.yml / DEPLOYMENT.md

ARG NODE_VERSION=22

# ---------- 1. build everything (frontend + backend) ----------
FROM node:${NODE_VERSION}-bookworm-slim AS build
WORKDIR /repo
ENV CI=true YARN_ENABLE_TELEMETRY=0
RUN corepack enable

# dependency layer: only manifests, so source edits don't invalidate the install cache
COPY package.json yarn.lock .npmrc lerna.json ./
COPY packages/core/package.json packages/core/
COPY packages/react/package.json packages/react/
COPY packages/formula-parser/package.json packages/formula-parser/
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
RUN yarn install --frozen-lockfile --ignore-scripts --network-timeout 300000

COPY . .
# the formula parser is a workspace package that must be compiled before the web build
RUN yarn lerna run build --scope=@fortune-sheet/formula-parser \
 && yarn workspace @fortune-sheet/app-server build \
 && yarn workspace @fortune-sheet/app-web build \
 && node_modules/.bin/tsc -p apps/sdk/tsconfig.esm.json \
 && mkdir -p apps/web/dist/sdk \
 && cp apps/sdk/dist/esm/index.js apps/web/dist/sdk/fortunesheet-embed.esm.js

# ---------- 2. production dependencies of the server only ----------
FROM node:${NODE_VERSION}-bookworm-slim AS deps
WORKDIR /deps
ENV CI=true
RUN corepack enable
COPY yarn.lock .npmrc ./
COPY apps/server/package.json ./package.json
RUN yarn install --production --frozen-lockfile --ignore-scripts --network-timeout 300000 \
 && yarn cache clean

# ---------- 3. minimal runtime ----------
FROM node:${NODE_VERSION}-alpine AS runtime
ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    STATIC_DIR=/app/public
WORKDIR /app
COPY --from=deps  --chown=node:node /deps/node_modules ./node_modules
COPY --from=build --chown=node:node /repo/apps/server/dist ./dist
COPY --from=build --chown=node:node /repo/apps/server/package.json ./package.json
COPY --from=build --chown=node:node /repo/apps/web/dist ./public
COPY --chown=node:node LICENSE ./LICENSE

USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

# node is PID 1 and handles SIGTERM itself (graceful shutdown in src/index.ts)
CMD ["node", "dist/index.js"]
